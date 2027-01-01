// Gateway order is meaningful within one Session. After reconnect only the
// official timestamp is comparable. Keep the previous streams for ties so an
// old Session cannot come back and undo another change in the same second.
function newer (event, last) {
  if (!last) return true
  if (event.stream === last.stream && Number.isSafeInteger(last.seq)) return event.seq > last.seq
  if (event.at < last.at) return false
  if (event.at > last.at) return true
  return !event.replay && !last.earlier?.includes(event.stream)
}

function checkpoint ({ stream, seq, at }, last) {
  // A higher sequence can have an earlier timestamp. Keep the high-water
  // timestamp for comparisons with other Sessions only.
  if (last?.stream === stream) at = Math.max(at, last.at)
  const earlier = last?.at === at && (last.stream === stream ? last.earlier : [...(last.earlier || []), last.stream])
  return { stream, seq, at, ...(earlier && { earlier }) }
}

const identifier = value => typeof value === 'string' && value.trim()
const validPermission = value => Boolean(identifier(value))

// A role snapshot replaces the list, except for newer permission deltas
// which arrived ahead of it.
function mergePermissions (state, changes) {
  const permissions = new Map(state.admin_permissions?.map(item => [item.permission, item]))
  for (const { permission, enabled } of changes) {
    permissions.set(permission, { ...permissions.get(permission), permission, group_authorized: enabled })
  }
  state.admin_permissions = [...permissions.values()]
}

function roleSnapshot (data) {
  const snapshot = Array.isArray(data.admin_permissions) ? data.admin_permissions : []
  return snapshot.filter(item => validPermission(item?.permission) && typeof item.group_authorized === 'boolean')
    .map(({ permission, group_authorized }) => ({ permission, group_authorized }))
}

// A partial HTTP snapshot may confirm individual fields before identifying
// the bot. Keep those values as the rollback point for provisional events.
// Retain old event clocks for retries, but retire only the deltas this read
// covered. Events arriving during the request still need identity matching.
export function updateProvisionalState (saved, data, state, previous, changed = () => false) {
  const before = { ...saved.provisional.before }
  const proactive = typeof data.allow_proactive_msg === 'boolean'
  const receive = data.recv_msg_setting != null
  const permissions = state.admin_permissions !== previous.admin_permissions
  if (proactive) Object.assign(before, { allow_proactive_msg: state.allow_proactive_msg,
    allow_proactive_msg_known: state.allow_proactive_msg_known, proactive_unavailable: state.proactive_unavailable === true })
  if (receive) before.recv_msg_setting = state.recv_msg_setting
  if (permissions) before.admin_permissions = state.admin_permissions
  const provisional = { ...saved.provisional, before }
  const clocks = { ...saved, provisional }
  for (const [key, stamp] of Object.entries(saved)) {
    if (!key.startsWith('pending:') || changed(key, true)) continue
    if ((proactive && stamp.field === 'allow_proactive_msg') || (receive && stamp.field === 'recv_msg_setting') ||
        (permissions && stamp.field.startsWith('permission:'))) clocks[key] = { ...stamp, superseded: true }
  }
  if (provisional.roles && (data.member_role || permissions)) {
    provisional.roles = { ...provisional.roles }
    for (const [key, role] of Object.entries(provisional.roles)) {
      if (changed(key, true)) continue
      const remaining = { ...role }
      if (data.member_role) delete remaining.member_role
      if (permissions) delete remaining.admin_permissions
      provisional.roles[key] = remaining
    }
  }
  return clocks
}

// Before HTTP identifies the bot, changes are visible provisionally. Remember
// the prior fields and each target's deltas separately so a different bot's
// sequence cannot hide a change for this bot, even across a restart.
export function resolveGroupStateIdentity (saved, previous, member, changed) {
  const { provisional, ...clocks } = saved
  const state = { ...previous, ...provisional.before }
  const identity = member.toUpperCase(), roleKey = `role:${identity}`
  const role = provisional.roles?.[roleKey]
  const fields = new Map()
  if (role) {
    clocks.member_role = clocks.admin_permissions = clocks[roleKey]
    fields.set('member_role', roleKey)
    fields.set('admin_permissions', roleKey)
    Object.assign(state, role, { member_openid: member, member_role_received: true })
  }
  for (const [key, stamp] of Object.entries(saved)) {
    if (!key.startsWith('pending:')) continue
    delete clocks[key]
    const { name, target, field, value, superseded, ...clock } = stamp
    if (target !== identity) {
      const foreign = `${name}:${target}`
      if (newer(clock, clocks[foreign])) clocks[foreign] = clock
      continue
    }
    fields.set(field, key)
    clocks[field] = clock
    if (superseded) continue
    if (field === 'allow_proactive_msg') {
      state.allow_proactive_msg = value
      state.allow_proactive_msg_known = true
      delete state.proactive_unavailable
    } else if (field === 'recv_msg_setting') state.recv_msg_setting = value
    else if (field.startsWith('permission:') && newer(clock, clocks.admin_permissions)) {
      mergePermissions(state, [{ permission: field.slice('permission:'.length), enabled: value }])
    }
  }
  return { state, clocks, changed: field => changed(fields.get(field) || field, true) }
}

export function mergeGroupStateEvent (name, data, event, membership, previous, saved = {}) {
  if (!newer(event, membership) || (event.at === membership?.at && saved.retired?.includes(event.stream))) return null
  const state = { ...previous, account_scope: event.scope }, clocks = { ...saved }
  const member = previous?.member_openid?.toUpperCase()
  const pending = !member && name !== 'GROUP_MEMBER_ROLE_CHANGE' && identifier(data.bot_openid) && data.bot_openid.toUpperCase()
  const keyOf = field => pending ? `pending:${pending}:${field}` : field
  // A gateway retry can arrive after the state commit but before the caller
  // recorded its business receipt. Only the matching field can certify it.
  const retry = field => event.replayBusiness && clocks[keyOf(field)]?.stream === event.stream && clocks[keyOf(field)].seq === event.seq
  const receipt = field => retry(field) ? { dispatchOnly: true } : null
  const update = (field, value) => {
    const key = keyOf(field)
    if (!newer(event, clocks[key])) return false
    const stamp = checkpoint(event, clocks[key])
    if (pending) {
      const before = { ...clocks.provisional?.before }
      const remember = field => {
        if (!Object.hasOwn(before, field)) before[field] = previous?.[field] ?? null
      }
      if (field === 'allow_proactive_msg') {
        remember(field)
        remember('allow_proactive_msg_known')
        remember('proactive_unavailable')
      } else if (field === 'recv_msg_setting') remember(field)
      else if (field.startsWith('permission:')) remember('admin_permissions')
      clocks.provisional = { ...clocks.provisional, before }
      clocks[key] = { ...stamp, target: pending, field, name, value }
    } else clocks[key] = stamp
    return true
  }
  let recheck = !member
  if (['GROUP_BOT_PROACTIVE_MSG_CHANGE', 'GROUP_BOT_RECV_SCOPE_CHANGE', 'GROUP_BOT_PERMISSION_CHANGE'].includes(name)) {
    if (!identifier(data.bot_openid)) return null
    const target = data.bot_openid.toUpperCase()
    if (member && member !== target) {
      const field = `${name}:${target}`
      return update(field) ? { clocks } : receipt(field)
    }
  }
  switch (name) {
    case 'GROUP_BOT_PROACTIVE_MSG_CHANGE':
      if (typeof data.allow_proactive_msg !== 'boolean') return null
      if (!update('allow_proactive_msg', data.allow_proactive_msg)) return receipt('allow_proactive_msg')
      state.allow_proactive_msg = data.allow_proactive_msg
      state.allow_proactive_msg_known = true
      delete state.proactive_unavailable
      if (previous?.proactive_unavailable) state.error = null
      break
    case 'GROUP_BOT_RECV_SCOPE_CHANGE':
      if (!identifier(data.recv_msg_setting)) return null
      if (!update('recv_msg_setting', data.recv_msg_setting)) return receipt('recv_msg_setting')
      state.recv_msg_setting = data.recv_msg_setting
      break
    case 'GROUP_BOT_PERMISSION_CHANGE': {
      if (!Array.isArray(data.changes) || !newer(event, clocks.admin_permissions)) return null
      if (!data.changes.length) {
        if (!update('empty_changes')) return receipt('empty_changes')
        return { clocks, recheck: true }
      }
      // The empty notice starts a full permission recheck. Its watermark
      // survives the HTTP response and also gates this bot's role snapshots.
      const changes = newer(event, clocks[keyOf('empty_changes')])
        ? data.changes.filter(item => validPermission(item?.permission) && typeof item.enabled === 'boolean' && update(`permission:${item.permission}`, item.enabled)) : []
      if (!changes.length) return data.changes.some(item => retry(`permission:${item?.permission}`)) ? { dispatchOnly: true } : null
      recheck ||= !Array.isArray(state.admin_permissions)
      mergePermissions(state, changes)
      break
    }
    case 'GROUP_MEMBER_ROLE_CHANGE': {
      if (!identifier(data.member_openid) || !['owner', 'admin', 'member'].includes(data.member_role)) return null
      const target = data.member_openid.toUpperCase()
      const empty = member === target ? clocks.empty_changes : !member && clocks[`pending:${target}:empty_changes`]
      if (empty && !newer(event, empty)) return receipt(`role:${target}`)
      // Even a different member's notice needs a durable dispatch receipt.
      if (!update(`role:${target}`)) return receipt(`role:${target}`)
      if (!member) {
        const roles = { ...clocks.provisional?.roles, [`role:${target}`]: { member_role: data.member_role, admin_permissions: roleSnapshot(data) } }
        clocks.provisional = { ...clocks.provisional, roles }
      }
      if (member !== target) return { clocks, recheck }
      clocks.member_role = clocks[`role:${target}`]
      state.member_role = data.member_role
      state.member_role_received = true
      if (!state.proactive_unavailable) state.error = data.member_role === 'member' ? { message: '不是管理员', at: new Date().toISOString() } : null
      clocks.admin_permissions = clocks.member_role
      const keep = state.admin_permissions?.filter(item => !newer(event, clocks[`permission:${item.permission}`])) || []
      const snapshot = Array.isArray(data.admin_permissions) ? data.admin_permissions : []
      state.admin_permissions = roleSnapshot(data)
      // An empty admin snapshot is inconclusive. Drop old grants and ask the
      // HTTP endpoint, without suppressing this notice or newer deltas.
      recheck = data.member_role !== 'member' && (!state.admin_permissions.length || state.admin_permissions.length !== snapshot.length)
      mergePermissions(state, keep.map(({ permission, group_authorized }) => ({ permission, enabled: group_authorized })))
      break
    }
    default: return null
  }
  return { clocks, state, recheck }
}
