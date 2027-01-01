import { setTimeout as pause } from 'node:timers/promises'
import { attachErrorContext, normalizeError, privateErrorContext } from './errorLog.js'
import { confirmedQQBotData } from './officialAck.js'
import { apiCode, dayEnd, finalApiCode, friendAbsent, privateVeto } from './apiErrorPolicy.js'

export const USER_PROFILE_TTL = 24 * 60 * 60 * 1000
export const USER_PERMISSION_TTL = 5 * 60 * 1000
export const USER_NEGATIVE_TTL = 10 * 60 * 1000
const RETRY_TTL = 30 * 1000

export function userInfoOpenid (value, selfId = '', sep = ':') {
  let text = String(value || '').trim()
  if (/^[a-f0-9]{32}$/i.test(text)) return text
  const prefix = selfId && sep ? `${selfId}${sep}` : ''
  if (prefix && text.startsWith(prefix)) text = text.slice(prefix.length)
  return /^[a-f0-9]{32}$/i.test(text) ? text : ''
}

// The generic parser also serves group maps. Canonicalize only the friend
// identity shared by permission notices, profile requests and send guards.
const friendOpenid = (value, id, sep) => userInfoOpenid(value, id, sep).toUpperCase()

export function userAvatar (value) {
  if (typeof value !== 'string' || value.length > 4096) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : ''
  } catch { return '' }
}

const nickname = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) : ''
const eventTime = (value, now) => {
  if (typeof value !== 'number' && typeof value !== 'string') return 0
  let parsed
  if (typeof value === 'number' || /^\d+$/.test(value)) {
    const numeric = Number(value)
    parsed = numeric < 1e11 ? numeric * 1000 : numeric
  } else {
    // Date.parse silently moves dates such as February 31 into March.
    const date = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?$/.exec(value)
    if (!date || !Number.isFinite(Date.parse(date[1])) || new Date(date[1]).toISOString().slice(0, 10) !== date[1]) return 0
    parsed = Date.parse(value)
  }
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= now ? parsed : 0
}

const sameSession = (a, b) => Boolean(a?.stream && a.stream === b?.stream && Number.isSafeInteger(a.seq) && Number.isSafeInteger(b.seq))
const sameSecond = (a, b) => Math.floor(a / 1000) === Math.floor(b / 1000)
export function compareNickname (at, event, priorAt, prior) {
  return sameSecond(at, priorAt) && sameSession(event, prior) ? event.seq - prior.seq : (at || 0) - (priorAt || 0)
}
const laterNotice = (at, previous) => at > previous && !sameSecond(at, previous)
const noFriendError = error => friendAbsent(apiCode(error))
function profileRateLimited (record) {
  const errCode = Number(record?.err_code)
  const effectiveCode = Number.isSafeInteger(errCode) && errCode > 0 ? errCode : Number(record?.code)
  return record?.status === 429 || [100017, 40034100, 40023001, 40011003].includes(effectiveCode)
}

// A private message can confirm contact without supplying a name or avatar.
// Keep only the highest sequence per Session for the current relation second.
function privateMessageHeads (rows, at) {
  const heads = new Map()
  for (const row of rows) {
    for (const event of row.private_message_events || []) {
      if (!sameSecond(event.at, at)) continue
      const previous = heads.get(event.stream)
      if (!previous || event.seq > previous.seq) heads.set(event.stream, event)
    }
  }
  return heads
}

// Keep one notice per Session within the account row. The visible notice is
// stored in the original fields, the other heads must survive JSON round trips.
function relationNotices (rows, info, priority) {
  const heads = new Map()
  const prefer = (a, b) => {
    const x = a.relation_event_at, y = b.relation_event_at
    const left = a.relation_gateway_event?.stream, right = b.relation_gateway_event?.stream
    if ((x === y || (left && right && sameSecond(x, y))) && a.relation_event_friend !== b.relation_event_friend) {
      return a.relation_event_friend ? b : a
    }
    const order = x - y || priority(a) - priority(b)
    return order ? (order > 0 ? a : b) : (left || '') <= (right || '') ? a : b
  }
  for (const row of rows) {
    for (const candidate of [row, ...(row.relation_heads || [])]) {
      if (!candidate.relation_event_at || typeof candidate.relation_event_friend !== 'boolean') continue
      const event = candidate.relation_gateway_event
      const stream = event?.stream && Number.isSafeInteger(event.seq) ? event.stream : ''
      const previous = heads.get(stream)
      const order = stream && previous ? event.seq - previous.relation_gateway_event.seq : 0
      if (!previous || order > 0 || (!order && prefer(candidate, previous) === candidate)) heads.set(stream, candidate)
    }
  }
  let notice
  for (const [stream, head] of heads) if (stream) notice = notice ? prefer(notice, head) : head
  if (heads.has('')) notice = notice ? prefer(notice, heads.get('')) : heads.get('')
  const fields = row => ({ relation_event_at: row.relation_event_at, relation_event_friend: row.relation_event_friend,
    relation_event_timed: row.relation_event_timed, relation_gateway_event: row.relation_gateway_event,
    relation_evidence_only: row.relation_evidence_only })
  if (notice) Object.assign(info, fields(notice))
  if (heads.size > 1) info.relation_heads = [...heads.values()].filter(row => row !== notice).map(fields)
  else delete info.relation_heads
  return { notice, heads }
}

// A gateway sequence only orders notices. Keep independent lower bounds from
// HTTP and private messages even after another notice advances the sequence.
function observedAt (info, kind) {
  const saved = info[`${kind}_observed_at`]
  if (saved != null) return saved
  // Older records may carry a gateway checkpoint across a later HTTP refresh.
  if (kind === 'permission' && info.permission_source === 'http') return info.permission_at || (!info.error && info.checked_at) || 0
  const at = info[`${kind}_at`] || 0
  if (!info[`${kind}_event_at`] || at === info.checked_at) return at
  if (kind === 'relation' && (info.friend !== info.relation_event_friend || info.permission_source === 'http')) return at
  return 0
}

function relationFromNotice (row) {
  return row.relation_from_notice ?? Boolean(row.relation_event_at && row.friend === row.relation_event_friend &&
    (row.relation_at === row.relation_event_at || observedAt(row, 'relation') < row.relation_at))
}

const relationTime = row => (relationFromNotice(row) ? row.relation_event_at : row.relation_at) || 0

// A subsequent gateway REJECT takes ownership of the current value, but its
// sequence cannot order a RECEIVE relative to the earlier HTTP veto.
function httpVetoAt (info) {
  return info.http_veto_at ?? (info.permission_source === 'http' && info.allow_proactive_msg === false ? observedAt(info, 'permission') : 0)
}

// A grant may arrive before the ADD it belongs to. Apply the same ordering in
// both directions, without comparing sequence numbers from different Sessions.
function grantFollowsAdd (grant, relation) {
  const permission = grant.permission_gateway_event, add = relation.relation_gateway_event
  // An HTTP refresh of this very ADD can complete in the same millisecond.
  if (grant.permission_source === 'http' && grant.relation_event_friend === true &&
      grant.relation_event_at === relation.relation_event_at && grant.relation_gateway_event?.stream === add?.stream &&
      grant.relation_gateway_event?.seq === add?.seq) return true
  if (grant.permission_event_allowed === true && grant.permission_source !== 'http') {
    if (sameSession(permission, add)) return permission.seq > add.seq
    return grant.permission_event_timed !== false && relation.relation_event_timed !== false && laterNotice(grant.permission_event_at, relation.relation_event_at)
  }
  return grant.permission_at > relation.relation_event_at
}

const scopeOf = ctx => ctx?.accountScope || (ctx ? `${ctx.appid}:${ctx.environment || ''}` : '')

function legacyScopePrefix (scope) {
  if (!scope?.startsWith('[')) return
  try {
    const [, appid, sandbox] = JSON.parse(scope)
    if (typeof appid === 'string' && typeof sandbox === 'boolean') return `${appid}:${sandbox}:`
  } catch {}
}

// Older stores kept independent checkpoints for each HTTP base of one account.
// Select relation and permission separately: a profile refresh on one domain
// must not undo a later opt-out on another. Restrictive values win clock ties.
export function scopedUserInfo (user, scope) {
  if (!user || !scope) return
  const scopes = user.user_info_scopes
  const scoped = scopes?.[scope]
  if (scoped && !scoped.scope) return { ...scoped, scope }
  if (scoped?.scope === scope) return scoped
  if (user.user_info?.scope === scope) return user.user_info
  if (!(scopes || user.user_info?.scope)) return
  const prefix = legacyScopePrefix(scope)
  if (!prefix) return
  const rows = Object.entries({ ...(user.user_info?.scope && { [user.user_info.scope]: user.user_info }), ...scopes })
    .filter(([key, row]) => key.startsWith(prefix) && row?.scope === key).map(([, row]) => row)
  if (rows.length) return mergeInfo(rows, scope)
}

// friendContacts folds aliases one at a time. Keep the scoped inputs of an
// intermediate result until that view is discarded, without persisting them.
const mergedSources = new WeakMap()

function mergeInfo (inputs, scope, canonical) {
  const rows = inputs.flatMap(row => {
    const sources = mergedSources.get(row)
    canonical ??= sources?.canonical
    return sources?.rows || [row]
  })
  const info = { scope, profile_at: 0 }
  mergedSources.set(info, { rows, canonical })
  // New notices are written to the canonical spelling. For tied ADDs keep
  // that checkpoint, or, without an owner, the ADD still awaiting a grant.
  // For tied grants keep the proof that actually follows the selected ADD.
  const tie = (kind, row) => {
    if (kind === 'relation' && row.relation_event_friend === true) {
      if (row === canonical) return 2
      return row.allow_proactive_msg === true && grantFollowsAdd(row, row) ? 0 : 1
    }
    if (kind === 'permission' && info.relation_event_friend === true && (row.permission_event_allowed === true || row.allow_proactive_msg === true)) {
      return grantFollowsAdd(row, info) ? 1 : 0
    }
    return 0
  }
  const latest = (clock, priority, kind, fromNotice) => {
    // Sequence order and cross-Session clock order are not transitive. Resolve
    // each Session first, leaving independent HTTP observations in the race.
    const gateway = `${kind}_gateway_event`, sessions = new Map(), candidates = []
    const prefer = (a, b) => {
      const order = clock(a) - clock(b) || priority(a) - priority(b)
      if (order || !kind) return order >= 0 ? a : b
      const evidence = tie(kind, a) - tie(kind, b)
      if (evidence) return evidence > 0 ? a : b
      // For equivalent outcomes keep a stable checkpoint across key orders.
      return (a[gateway]?.stream || '') <= (b[gateway]?.stream || '') ? a : b
    }
    if (!kind) return rows.reduce(prefer)
    for (const row of rows) {
      const event = row[gateway]
      if (!event?.stream || !Number.isSafeInteger(event.seq) || (fromNotice && !fromNotice(row))) {
        candidates.push(row)
        continue
      }
      const previous = sessions.get(event.stream)
      if (!previous || event.seq > previous[gateway].seq) sessions.set(event.stream, row)
      else if (event.seq === previous[gateway].seq) sessions.set(event.stream, prefer(previous, row))
    }
    return candidates.concat([...sessions.values()]).reduce(prefer)
  }
  const clock = value => Number.isFinite(value) && value > 0 ? value : 0
  // Only an ADD that actually consumed a known no-friend result may break
  // the clock tie with that result on a different spelling.
  const clearedAt = rows.reduce((at, row) => Math.max(at, row.no_friend_cleared_at || 0), 0)
  if (clearedAt) info.no_friend_cleared_at = clearedAt
  const clearedNegative = row => clearedAt && !row.no_friend_cleared_at && row.friend === false && noFriendError(row.error) &&
    (row.checked_at || row.error.at || row.relation_at) <= clearedAt
  const { notice, heads } = relationNotices(rows, info, row => tie('relation', row))
  // Compare actual event clocks, never the cache high-water mark left by a
  // superseded sequence. HTTP and private observations have millisecond clocks.
  let relation = notice ? { friend: notice.relation_event_friend, relation_at: notice.relation_event_at } : {}
  info.relation_from_notice = Boolean(notice)
  for (const row of rows) {
    if (typeof row.friend !== 'boolean' || clearedNegative(row) || relationFromNotice(row)) continue
    if (clock(row.relation_at) > clock(relation.relation_at) ||
        (clock(row.relation_at) === clock(relation.relation_at) && (!row.friend || relation.friend !== false))) {
      relation = row
      info.relation_from_notice = false
    }
  }
  // A local reconciliation edits only the canonical key. Keep alias clocks
  // for replay checks, without letting a retired notice revive its old value.
  const local = rows.find(row => row.relation_job)
  if (local) {
    relation = local
    info.relation_job = local.relation_job
    info.relation_from_notice = false
  }
  if (relation.relation_time != null) info.relation_time = relation.relation_time
  info.relation_observed_at = rows.reduce((at, row) => Math.max(at, observedAt(row, 'relation')), 0)
  info.permission_observed_at = rows.reduce((at, row) => Math.max(at, observedAt(row, 'permission')), 0)
  const permissionNotice = latest(row => row.permission_event_at || 0,
    row => row.permission_event_allowed === false ? 2 : row.permission_event_allowed === true ? 1 : 0, 'permission')
  if (permissionNotice.permission_event_at) Object.assign(info, { permission_event_at: permissionNotice.permission_event_at,
    permission_event_allowed: permissionNotice.permission_event_allowed, permission_gateway_event: permissionNotice.permission_gateway_event,
    permission_event_timed: permissionNotice.permission_event_timed })
  const permissionAt = row => typeof row.allow_proactive_msg === 'boolean'
    ? clock(row.permission_at) || (!row.error && clock(row.checked_at)) || 0 : 0
  const permission = latest(permissionAt,
    row => row.allow_proactive_msg === false ? 2 : row.allow_proactive_msg === true ? 0 : 1, 'permission',
    row => row.permission_source !== 'http' && typeof row.allow_proactive_msg === 'boolean' && row.allow_proactive_msg === row.permission_event_allowed)
  // A later friendship retires a no-friend retry even if an alias still has
  // the original error. Keep other errors and the actual HTTP check time.
  const retired = row => relation.friend === true && noFriendError(row.error) &&
    (clearedNegative(row) || relation.relation_at > (row.checked_at || row.error.at || row.relation_at || 0))
  const checked = latest(row => row.checked_at || 0, row => retired(row) ? 0 : row.retry_at || 0)
  // The recall reconciliation hook needs the monotonic clock of the selected
  // row even when a profile-only alias forces another merge on read.
  const relationAt = info.relation_from_notice && relationFromNotice(notice)
    ? Math.max(relation.relation_at, notice.relation_at || 0) : relation.relation_at
  const messages = privateMessageHeads(rows, relationAt)
  if (messages.size) info.private_message_events = [...messages.values()]
  Object.assign(info, { friend: relation.friend, relation_at: relationAt,
    allow_proactive_msg: permission.allow_proactive_msg, permission_at: permissionAt(permission), permission_source: permission.permission_source,
    checked_at: checked.checked_at, profile_checked_at: checked.profile_checked_at, retry_at: checked.retry_at, error: checked.error })
  if (retired(checked)) { info.error = null; info.retry_at = 0 }
  if (permission.delivery_veto) info.delivery_veto = true
  info.http_veto_at = rows.reduce((at, row) => Math.max(at, httpVetoAt(row)), 0)
  info.http_veto_released_at = rows.reduce((at, row) => Math.max(at, row.http_veto_released_at || 0), 0)
  if (info.http_veto_released_at > info.http_veto_at) info.http_veto_at = 0
  // A deletion invalidates earlier grants, including after a subsequent re-add.
  let removedAt = 0
  for (const row of rows) {
    if (row.proactive_limit?.expires_at > (info.proactive_limit?.expires_at || 0)) info.proactive_limit = row.proactive_limit
    info.profile_at = Math.max(info.profile_at, row.profile_at || 0)
    // A sequenced re-add supersedes its own earlier DEL even if their clocks
    // tie. The grant still has to follow that ADD (or refresh it over HTTP).
    if (clearedNegative(row)) continue
    if (row.friend === false && !relationFromNotice(row)) removedAt = Math.max(removedAt, row.relation_at || 0)
  }
  for (const head of heads.values()) if (!head.relation_event_friend) removedAt = Math.max(removedAt, head.relation_event_at)
  const cleared = rows.some(row => !clearedNegative(row) && row.permission_source === 'http' && row.allow_proactive_msg === null && row.checked_at >= info.permission_at)
  if (info.allow_proactive_msg === true && (info.friend === false || cleared || removedAt >= info.permission_at ||
      (info.relation_event_friend === true && !grantFollowsAdd(permission, info)))) {
    info.allow_proactive_msg = null
    info.permission_at = Math.max(removedAt, info.relation_event_at || 0)
  }
  return info
}

// Merge every spelling in one pass. Activity, raw IDs and group membership
// remain owned by their original records.
export function friendData (user, legacy, scope) {
  const current = scopedUserInfo(user, scope), rows = current ? [current] : []
  let canonical = user?.openid && user.openid === friendOpenid(user.openid) ? current : undefined
  let profile = user?.profile_scopes?.[scope]
  if ((profile?.nickname || profile?.official_nickname) && profile.nickname_at == null) profile = { ...profile, nickname_at: current?.profile_at || 0 }
  if (profile?.avatar && profile.avatar_at == null) profile = { ...profile, avatar_at: current?.profile_at || 0 }
  for (const alias of Array.isArray(legacy) ? legacy : [legacy]) {
    const old = scopedUserInfo(alias, scope), previous = alias?.profile_scopes?.[scope]
    if (old) rows.push(old)
    if (alias?.openid && alias.openid === friendOpenid(alias.openid)) canonical = old
    if (!previous) continue
    const at = previous.nickname_at ?? old?.profile_at ?? 0
    const newer = compareNickname(at, previous.nickname_event, profile?.nickname_at ?? current?.profile_at, profile?.nickname_event) > 0
    if ((previous.official_nickname || previous.nickname) && (!(profile?.official_nickname || profile?.nickname) || newer)) {
      profile = { ...profile, nickname: previous.nickname, official_nickname: previous.official_nickname, nickname_at: at, nickname_event: previous.nickname_event }
    }
    const avatarAt = previous.avatar_at ?? old?.profile_at ?? 0
    if (previous.avatar && (!profile?.avatar || compareNickname(avatarAt, previous.avatar_event, profile.avatar_at, profile.avatar_event) > 0)) {
      profile = { ...profile, avatar: previous.avatar, avatar_at: avatarAt, avatar_event: previous.avatar_event }
    }
  }
  return { info: rows.length > 1 ? mergeInfo(rows, scope, canonical) : rows[0] || { scope }, profile }
}

// Durable data belongs to the store; only bounded in-flight work and per-AppID
// request slots live here. No new SDK, gateway connection, or token cache.
export function createUserInfoService ({ store, context, request, onUpdate = () => {}, onError = () => {}, secrets = () => [], now = Date.now, delay = pause, limit = 500 } = {}) {
  const pending = new Map(), writes = new Map(), notices = new Map(), slots = new Map(), guards = new Map()
  const sending = new Map()
  let inFlight = 0
  const keyOf = (id, openid, ctx) => JSON.stringify([String(id), scopeOf(ctx), openid])
  const current = (id, ctx) => {
    const latest = context(id)
    if (!ctx || !latest || latest.identity !== ctx.identity || latest.generation !== ctx.generation ||
        latest.signal !== ctx.signal || scopeOf(latest) !== scopeOf(ctx)) return false
    // A terminal notification owns a separate verified HTTP transport. The
    // aborted SDK signal still identifies the exact lifecycle that stopped.
    return ctx.stoppedProfile ? ctx.signal?.aborted && latest.baseURL === ctx.baseURL && ctx.isCurrent() : !ctx.signal?.aborted
  }
  // Remember only mixed-case keys for synchronous peeks. Always re-enumerate
  // on asynchronous reads and writes so newly imported records are visible.
  const mixedKeys = new Map()
  const aliases = async (id, openid, ctx) => {
    const lower = openid.toLowerCase()
    if (lower === openid || !store.listUserOpenidAliases) return []
    const names = await store.listUserOpenidAliases(id, openid)
    const mixed = [...new Set(names.filter(name => name !== openid && name !== lower && friendOpenid(name) === openid))].sort()
    const key = keyOf(id, openid, ctx)
    mixedKeys.delete(key)
    if (mixed.length) mixedKeys.set(key, mixed)
    if (mixedKeys.size > 4096) mixedKeys.delete(mixedKeys.keys().next().value)
    return mixed
  }
  const peekLegacy = (id, openid) => openid !== openid.toLowerCase() ? store.peekUser(id, openid.toLowerCase()) : null
  const peekAliases = (id, openid, ctx) => [peekLegacy(id, openid),
    ...(mixedKeys.get(keyOf(id, openid, ctx)) || []).map(name => store.peekUser(id, name))]
  const read = (id, openid, user, ctx = context(id), legacy = peekAliases(id, openid, ctx)) => {
    const { info, profile } = friendData(user, legacy, scopeOf(ctx))
    const time = now()
    const username = profile?.official_nickname || profile?.nickname || '', avatar = userAvatar(profile?.avatar)
    const fresh = at => Boolean(at && time - at < USER_PROFILE_TTL)
    // A successful partial response limits ordinary lookups, but does not
    // renew omitted fields. checked_at includes failed requests as well.
    const profileFresh = Boolean(username && avatar && fresh(profile.nickname_at) && fresh(profile.avatar_at))
    return {
      user_openid: openid, username, avatar,
      friend: typeof info.friend === 'boolean' ? info.friend : null,
      ...(info.proactive_limit?.expires_at > time && { proactive_limit: { ...info.proactive_limit } }),
      ...(info.delivery_veto && { delivery_veto: true }),
      allow_proactive_msg: typeof info.allow_proactive_msg === 'boolean' ? info.allow_proactive_msg : null,
      nickname_at: profile?.nickname_at ?? info.profile_at ?? 0,
      ...(profile?.nickname_event && { nickname_event: profile.nickname_event }),
      ...(profile?.avatar && { avatar_at: profile.avatar_at ?? info.profile_at ?? 0 }),
      ...(profile?.avatar_event && { avatar_event: profile.avatar_event }),
      profile_at: info.profile_at || 0, permission_at: info.permission_at || 0, relation_at: info.relation_at || 0,
      ...(relationFromNotice(info) && { relation_event_at: info.relation_event_at }),
      checked_at: info.checked_at || 0, retry_at: info.retry_at || 0, error: info.error || null,
      profile_fresh: profileFresh, profile_checked_at: info.profile_checked_at || 0,
      permission_fresh: Boolean(info.permission_at && time - info.permission_at < USER_PERMISSION_TTL),
      relation_fresh: Boolean(info.relation_at && time - info.relation_at < USER_NEGATIVE_TTL)
    }
  }
  const peek = (id, value) => {
    const openid = friendOpenid(value, id, context(id)?.sep)
    return openid ? read(id, openid, store.peekUser(id, openid)) : null
  }
  const get = async (id, value, ctx = context(id), guard) => {
    const openid = friendOpenid(value, id, ctx?.sep)
    if (!openid) return null
    try {
      const mixed = await aliases(id, openid, ctx)
      const names = [...new Set([openid, openid.toLowerCase(), ...mixed])]
      const [user, ...legacy] = await Promise.all(names.map(name => store.getUser(id, name)))
      if (guard) {
        guard.user = user
        guard.legacy = names.slice(1).map((name, index) => [name, legacy[index]])
      }
      return read(id, openid, user, ctx, legacy)
    } catch (error) {
      if (!current(id, ctx)) return null
      if (guard) guard.failed = true
      onError(id, error)
      const record = normalizeError(id, error, {}, secrets(id))
      return { ...peek(id, openid), error: { status: record.status, code: record.code, err_code: record.err_code, message: record.message, trace_id: record.trace_id, at: now() } }
    }
  }
  const update = async (id, openid, ctx, change, { durable = false, syncProfile = false, delivery, onWriteFailure, onSaved } = {}) => {
    const checkDelivery = () => {
      if (delivery?.isCurrent?.() === false) throw new DOMException('好友权限事件所属 Session 已失效', 'AbortError')
    }
    checkDelivery()
    if (!current(id, ctx)) return null
    let snapshot
    try {
      const names = await aliases(id, openid, ctx)
      const mixed = await Promise.all(names.map(name => store.getUser(id, name)))
      const saved = await store.updateUserInfo(id, openid, (user, legacy = peekLegacy(id, openid)) => {
        checkDelivery()
        if (!current(id, ctx)) return null
        const scope = scopeOf(ctx)
        const { info: old, profile: previous } = friendData(user, [legacy, ...mixed], scope)
        const patch = change(user, old, previous)
        if (!patch?.user_info) return patch
        const { user_info, relationNotice, permissionConfirmed, ...profile } = patch
        if (relationNotice || old.friend !== user_info.friend || old.relation_at !== user_info.relation_at ||
            old.relation_gateway_event !== user_info.relation_gateway_event || old.private_message_events !== user_info.private_message_events) {
          delete user_info.relation_job
          if (relationNotice || old.friend !== user_info.friend) delete user_info.relation_time
        }
        // Only live transports need a revision. This also catches a DEL/ADD
        // pair within one second with identical displayed relationship times.
        const active = sending.get(keyOf(id, openid, ctx))
        if (active) {
          const changed = name => old[name] !== patch.user_info[name]
          if (['friend', 'relation_at', 'relation_gateway_event', 'private_message_events'].some(changed)) active.relation++
          // A private message or profile-only read confirms contact but says
          // nothing about a push veto. A new friendship invalidates both.
          const friendshipBoundary = changed('friend') && (old.friend === false || user_info.friend === false)
          if (friendshipBoundary || relationNotice || permissionConfirmed || changed('delivery_veto')) active.permission++
        }
        const scopes = { ...user.user_info_scopes }
        if (user.user_info?.scope) scopes[user.user_info.scope] ??= user.user_info
        if (ctx.accountScope && !scopes[scope] && (user.user_info_scopes || user.user_info?.scope)) {
          const prefix = legacyScopePrefix(scope)
          if (prefix) for (const key of Object.keys(scopes)) if (key.startsWith(prefix) && scopes[key]?.scope === key) delete scopes[key]
        }
        scopes[scope] = patch.user_info
        const nicknameAt = profile.official_nickname ? profile.nickname_at ?? user_info.profile_at : previous?.nickname_at ?? ((previous?.nickname || previous?.official_nickname) && old.profile_at)
        const updated = { ...previous, ...profile, ...(nicknameAt && { nickname_at: nicknameAt }) }
        if (profile.official_nickname && !profile.nickname_event) delete updated.nickname_event
        if (profile.avatar) {
          updated.avatar_at = profile.avatar_at ?? user_info.profile_at
          if (!profile.avatar_event) delete updated.avatar_event
        }
        snapshot = { openid, user_info, profile_scopes: { [scope]: updated } }
        return { user_info, user_info_scopes: scopes, profile_scopes: { ...user.profile_scopes, [scope]: updated } }
      }, { durable: durable || syncProfile, includeLowercase: true, onRetry: async saved => {
        try {
          // The retry publishes a committed profile, not an old HTTP request.
          // A replacement connection may take it over only for the same account.
          const owner = current(id, ctx) ? ctx : context(id)
          if (scopeOf(owner) === scopeOf(ctx) && current(id, owner)) await onUpdate(id, openid, read(id, openid, saved, owner))
        } catch (error) { onError(id, error) }
      } })
      if (onSaved && snapshot && (saved || (saved === undefined && store.peekUser(id, openid)?.user_info === snapshot.user_info))) onSaved()
    } catch (error) {
      if (durable) {
        if (delivery) delivery.stage = delivery.friendNoticeEvent ? 'friend-relation-persistence' : 'friend-permission-persistence'
        throw Object.assign(new Error('好友状态尚未保存，等待重放', { cause: error }), { code: 'QQBOT_HISTORY_RETRY' })
      }
      onWriteFailure?.()
      onError(id, error)
      const record = normalizeError(id, error, {}, secrets(id))
      return { ...peek(id, openid), error: { status: record.status, code: record.code, err_code: record.err_code, message: record.message, trace_id: record.trace_id, at: now() } }
    }
    checkDelivery()
    if (!current(id, ctx)) return null
    // Keep the successful write for sends currently awaiting I/O. Even the
    // canonical cache entry can disappear before the update hook returns.
    const active = guards.get(keyOf(id, openid, ctx))
    if (active && snapshot) active.user = snapshot
    const result = read(id, openid, store.peekUser(id, openid) || snapshot, ctx)
    try { await onUpdate(id, openid, result) } catch (error) { onError(id, error) }
    return result
  }
  function observe (id, value, profile = {}, options = {}) {
    const ctx = context(id), openid = friendOpenid(value, id, ctx?.sep)
    if (!ctx || !openid) return Promise.resolve(null)
    const key = keyOf(id, openid, ctx), received = now(), official = eventTime(options.at, received), at = official || received
    let relationApplied = false, relationChanged = false, relationEventAt
    const work = update(id, openid, ctx, (user, old, previousProfile) => {
      const info = { ...old }, patch = {}
      let permissionApplied = false
      const name = nickname(profile.official_nickname || profile.username)
      const avatar = userAvatar(profile.avatar)
      const message = options.messageEvent
      const newerName = !(previousProfile?.nickname || previousProfile?.official_nickname) ||
        compareNickname(at, message, previousProfile.nickname_at ?? old.profile_at, previousProfile.nickname_event) >= 0
      if (name && newerName) Object.assign(patch, { official_nickname: name, nickname: name, nickname_at: at, nickname_event: message })
      if (avatar && (!previousProfile?.avatar || compareNickname(at, message, previousProfile.avatar_at, previousProfile.avatar_event) >= 0)) {
        Object.assign(patch, { avatar, avatar_at: at, avatar_event: message })
      }
      if (patch.nickname || patch.avatar) info.profile_at = Math.max(at, old.profile_at || 0)
      // Notice timestamps have seconds precision. Preserve a separate event
      // clock so a duplicate notice cannot override a later HTTP observation.
      const gateway = options.delivery?.friendNoticeEvent, previous = old.relation_gateway_event
      const sameStream = sameSession(gateway, previous)
      const reachesObservation = kind => {
        const observed = observedAt(old, kind)
        if (at >= observed) return true
        // Only a whole-second wire timestamp can tie a later millisecond in
        // that second. Explicit millisecond timestamps retain their precision.
        if (!official || at % 1000 || observed - at >= 1000) return false
        return Number(options.at) * 1000 === official || (typeof options.at === 'string' && options.at.includes('T') && !options.at.includes('.'))
      }
      if (sameStream && previous.seq === gateway.seq) {
        // The relation commit can precede a failed invite-table write. On
        // replay keep the event eligible for unfinished work, without changing
        // its clock or letting it supersede a later relationship change.
        relationApplied = !old.relation_job && !old.relation_evidence_only && old.friend === options.friend && old.relation_event_friend === options.friend
        relationEventAt = old.relation_event_at
        return { user_info: info }
      }
      const sources = mergedSources.get(old)
      if (gateway && !sameStream && old.relation_heads?.some(row => sameSession(gateway, row.relation_gateway_event) &&
        gateway.seq <= row.relation_gateway_event.seq)) return { user_info: info }
      // A profile-only write can copy the alias ADD to the canonical key.
      // That copy cannot prove that a new Session's ADD was already handled.
      const replacesAlias = options.notice && options.friend && old.friend === true && old.relation_event_friend === true && at === old.relation_event_at &&
        gateway?.stream && previous?.stream && gateway.stream !== previous.stream && Number.isSafeInteger(gateway.seq) &&
        (scopedUserInfo(user, scopeOf(ctx))?.relation_event_at !== at || sources?.rows.some(row => row !== sources.canonical &&
          row.relation_event_friend === true && row.relation_event_at === at && sameSession(previous, row.relation_gateway_event) &&
          previous.seq === row.relation_gateway_event.seq))
      let friend = options.friend, effectiveAt = at
      if (options.notice) {
        if (sameStream && gateway.seq < previous.seq) return { user_info: info }
        const incoming = { relation_gateway_event: gateway, relation_event_at: at,
          relation_event_timed: Boolean(official), relation_event_friend: friend }
        if (!reachesObservation('relation')) {
          // A private message may already confirm this friendship. Keep the
          // ADD's sequence even though it cannot advance the observed state or
          // start business on this delivery (or a replay of the same frame).
          if (friend && old.friend === true && !relationFromNotice(old) && gateway?.stream && Number.isSafeInteger(gateway.seq)) {
            incoming.relation_evidence_only = true
            info.relation_from_notice = false
            info.relation_observed_at = observedAt(old, 'relation')
            relationNotices([old, incoming], info, row => row === old ? 1 : 0)
          }
          return { user_info: info }
        }
        const { notice } = relationNotices([old, incoming], info, row => row === old ? 1 : row === incoming && replacesAlias ? 2 : 0)
        if (notice === old) return { user_info: info }
        // Advancing a Session can expose another Session's earlier notice.
        // Reconcile its value without dispatching business for the losing frame.
        relationApplied = notice === incoming
        friend = notice.relation_event_friend
        effectiveAt = notice.relation_event_at
      }
      const previousAt = relationTime(old)
      const messages = !options.notice && friend === true && message?.stream && Number.isSafeInteger(message.seq)
        ? privateMessageHeads([old], at) : null
      const lastMessage = messages?.get(message.stream)
      const replay = lastMessage && message.seq <= lastMessage.seq
      const applies = options.notice || at > previousAt || (at === previousAt && old.friend !== false)
      // A whole-second timestamp can trail an HTTP check by milliseconds.
      // Advance the Session head without moving the observed clock backwards
      // or turning a tied deletion into a new friendship.
      const tiedContact = old.friend === true && sameSecond(at, previousAt) && (lastMessage || at % 1000 === 0)
      if (messages && !replay && (applies || tiedContact)) {
        messages.set(message.stream, { stream: message.stream, seq: message.seq, at })
        info.private_message_events = [...messages.values()]
        relationApplied = true
      }
      if (!replay && typeof friend === 'boolean' && applies) {
        if (!options.notice) relationApplied = true
        info.friend = friend; info.relation_at = Math.max(effectiveAt, old.relation_at || 0)
        info.relation_from_notice = Boolean(options.notice)
        info.relation_observed_at = options.notice ? observedAt(old, 'relation') : at
        if (options.notice) {
          relationChanged = true
          relationEventAt = effectiveAt
          if (friend && old.allow_proactive_msg === true && !grantFollowsAdd(old, info)) {
            info.allow_proactive_msg = null
            info.permission_at = 0
          }
        }
        if (friend && old.friend === false && noFriendError(old.error)) {
          if (options.notice) info.no_friend_cleared_at = old.checked_at || old.error.at || old.relation_at
          info.error = null; info.retry_at = 0
        } else if (!friend && reachesObservation('permission') && (sameStream || Math.floor(effectiveAt / 1000) >= Math.floor((old.permission_at || 0) / 1000))) {
          info.permission_observed_at = observedAt(old, 'permission')
          info.allow_proactive_msg = null; info.permission_at = Math.max(effectiveAt, old.permission_at || 0)
        }
      }
      if (typeof options.allowProactive === 'boolean') {
        const permission = options.delivery?.friendPermissionEvent, lastPermission = old.permission_gateway_event
        // Sequence numbers only order events within one Session. Across
        // Sessions a grant must postdate the current friendship, even on ties.
        const sequenced = sameSession(permission, previous), samePermission = sameSession(permission, lastPermission)
        const staleRelation = sequenced
          ? previous.seq >= permission.seq
          : options.allowProactive && old.relation_event_friend === true && (!official || old.relation_event_timed === false || !laterNotice(at, old.relation_event_at))
        // A permission from an earlier friendship cannot veto a grant ordered
        // after the new ADD. A newer opt-out in another Session still can.
        const followsAdd = sequenced && old.relation_event_friend === true && ((old.permission_event_at || 0) < old.relation_event_at ||
          (old.permission_event_at === old.relation_event_at && (samePermission || old.permission_event_allowed !== false)))
        // A sequence cannot date a grant relative to an HTTP opt-out. A
        // confirmed later ADD can establish a new friendship on this stream.
        const observed = observedAt(old, 'permission')
        const afterObservation = followsAdd && old.relation_event_timed && old.relation_event_at > observed
        // HTTP exposes the current flag without a change timestamp. A grant
        // in the same wire second cannot prove it came after an observed veto.
        const vetoAt = httpVetoAt(old)
        const unprovenGrant = options.allowProactive && ((vetoAt && (official ? at <= vetoAt : !afterObservation)) ||
          (!official && ((!samePermission && !followsAdd) ||
            (old.permission_source === 'http' && old.allow_proactive_msg !== true && !afterObservation))))
        const permissionNewer = samePermission ? permission.seq > lastPermission.seq
          : followsAdd || (Math.floor(at / 1000) >= Math.floor((old.permission_at || 0) / 1000) &&
            (at > (old.permission_event_at || 0) || (at === old.permission_event_at && options.allowProactive === false && old.permission_event_allowed !== false)))
        if (info.friend !== false && !staleRelation && !unprovenGrant && permissionNewer && reachesObservation('permission')) {
          permissionApplied = true
          info.http_veto_at = options.allowProactive ? 0 : vetoAt
          if (vetoAt && options.allowProactive) info.http_veto_released_at = official || old.relation_event_at
          info.permission_observed_at = observedAt(old, 'permission')
          info.allow_proactive_msg = options.allowProactive; info.permission_at = Math.max(at, old.permission_at || 0)
          if (options.allowProactive) delete info.delivery_veto
          info.permission_event_at = at; info.permission_event_allowed = options.allowProactive
          info.permission_event_timed = Boolean(official)
          info.permission_source = 'notice'
          if (permission) info.permission_gateway_event = permission
          else delete info.permission_gateway_event
        }
      }
      const active = pending.get(key)
      if (active) {
        // A private message supersedes a no-friend result, but carries no
        // push permission. Keep the HTTP check even across negative expiry.
        if (relationChanged || permissionApplied || (relationApplied && !friend)) active.invalidated = true
        else {
          // A group profile update owns only the fields it actually supplied.
          if (patch.nickname) active.nicknameObserved = true
          if (patch.avatar) active.avatarObserved = true
          if (relationApplied) active.contactObserved = true
        }
      }
      return { ...patch, user_info: info, relationNotice: relationChanged, permissionConfirmed: permissionApplied }
    }, options).then(state => options.notice && state
      ? { ...state, relation_applied: relationApplied, relation_changed: relationChanged, ...(relationEventAt && { relation_event_at: relationEventAt }) } : state)
    // Alias reads can still be pending when an older send is rejected. Wait for
    // their sequence checks, without treating a replay as a new relationship.
    const active = !options.notice && options.friend === true && sending.get(key)
    if (active) {
      const contacts = active.contacts ??= new Set()
      contacts.add(work)
      work.finally(() => contacts.delete(work)).catch(() => {})
    }
    writes.set(key, work)
    work.finally(() => { if (writes.get(key) === work) writes.delete(key) }).catch(() => {})
    return work
  }
  // Only the transport and its completed write can confirm a batch result.
  // A foreground lookup may still be reading the cache when we join it. Let
  // the batch leave as soon as that lookup queues for a future AppID slot.
  function batchResult (job, onLimited, onUnsaved) {
    if (job.waiting) return 'busy'
    // Applying an official removal can itself invalidate the roster entry.
    // The caller still checks the live account, operator and task generation.
    const done = job.promise.then(() => {
      if (job.invalidated || (job.outcome !== 'absent' && !job.owned())) return 'stale'
      if (job.limitedUntil) { onLimited?.(job.limitedUntil); return 'busy' }
      if (job.unsavedRemoval) onUnsaved?.()
      return job.outcome
    })
    if (job.started || job.background) return done
    job.deferred ??= new Promise(resolve => { job.defer = resolve })
    return Promise.race([done, job.deferred])
  }
  async function refreshFriend (id, value, { isCurrent = () => true, onLimited, onUnsaved } = {}) {
    const ctx = context(id)
    const account = () => current(id, ctx) && context(id)?.baseURL === ctx.baseURL
    const valid = () => isCurrent() && account()
    if (!valid()) return 'stale'
    try {
      const outcome = await refresh(id, value, { force: true, permission: true, isCurrent, onLimited, onUnsaved }, ctx, true)
      if (outcome === 'absent' && account()) return outcome
      return valid() ? outcome : 'stale'
    } catch (error) {
      if (!valid()) return 'stale'
      onError(id, error)
      return 'failed'
    }
  }
  async function refresh (id, value, { force = false, permission = false, isCurrent = () => true, onLimited, onUnsaved } = {}, ctx = context(id), background = false) {
    const openid = friendOpenid(value, id, ctx?.sep)
    if (!openid) throw new Error('用户OpenID无效，必须是当前机器人的完整32位OpenID')
    const owned = () => (isCurrent() || job.foreground?.()) && current(id, ctx) && context(id)?.baseURL === ctx?.baseURL
    const job = { owned, force, permission, background, app: String(ctx?.appid), invalidated: false, outcome: 'failed' }
    if (!isCurrent() || (ctx && !current(id, ctx))) return background ? 'stale' : null
    const key = keyOf(id, openid, ctx)
    if (background && (notices.has(key) || writes.has(key))) return 'busy'
    // A prior observation invalidates only queries that predate it. Let it
    // finish before joining or publishing a query for the resulting state.
    while (writes.has(key)) {
      await writes.get(key)
      if (!owned()) return null
    }
    const active = pending.get(key)
    if (background && active) return active.owned() && !active.invalidated ? batchResult(active, onLimited, onUnsaved) : 'busy'
    if (active && !active.owned()) active.invalidated = true
    if (active && active.owned() && !active.invalidated) {
      // A joined foreground caller may still need the response after the
      // initiating batch is cancelled. Its own account checks remain in force.
      if (active.background) {
        if (!active.foreground?.()) active.foreground = owned
        const state = await active.promise
        // If the batch yielded before sending, let the foreground lookup
        // choose its own cache policy and reserve a slot only if necessary.
        if (active.started || active.outcome !== 'busy') return state
        return owned() ? refresh(id, value, { force, permission, isCurrent }, ctx) : null
      }
      const stronger = (force && !active.force) || (permission && !active.permission)
      if (stronger && active.usedProfileCache) {
        await active.promise
        if (!owned()) return null
        return refresh(id, value, { force, permission, isCurrent }, ctx)
      }
      active.force ||= force
      active.permission ||= permission
      return active.promise
    }
    if (active?.invalidated && inFlight >= limit) {
      await active.promise
      return owned() ? refresh(id, value, { force, permission, isCurrent }, ctx) : null
    }
    if (!ctx || inFlight >= limit) return background ? 'busy' : get(id, openid, ctx)
    // Storage can fail even before the row updater runs. Keep an explicit
    // denial for the sends awaiting this query, without caching an unsaved grant.
    const saveRefresh = (denial, change) => update(id, openid, ctx, change, {
      syncProfile: denial === 'removed' && background,
      onSaved () { job.outcome = job.receipt },
      onWriteFailure () {
        if (denial === 'removed') job.unsavedRemoval = true
        const guard = guards.get(key)
        if (guard && denial && owned() && !job.invalidated && !(denial === 'removed' && job.contactObserved)) guard[denial] = true
      }
    })
    pending.set(key, job)
    inFlight++
    job.promise = (async () => {
      const cached = await get(id, openid, ctx)
      if (!owned()) return null
      if (cached.retry_at > now() || (cached.friend === false && cached.relation_fresh)) {
        job.outcome = cached.retry_at > now() && profileRateLimited(cached.error) ? 'busy' : 'skipped'
        // 重试落盘时原账号可能离线。手动刷新只同步已保存的关系，不绕过负缓存。
        if ((!background || job.foreground) && job.force && !job.invalidated && cached.friend === false && cached.relation_fresh && !store.hasPendingUserInfo?.(id, openid)) {
          try { await onUpdate(id, openid, cached) } catch (error) { onError(id, error) }
        }
        return owned() ? cached : null
      }
      const recentlyChecked = cached.profile_checked_at && now() - cached.profile_checked_at < USER_PROFILE_TTL
      if (!job.force && !cached.error && cached.friend !== false && (cached.profile_fresh || recentlyChecked) && (!job.permission || cached.permission_fresh)) {
        job.usedProfileCache = true
        job.outcome = 'busy'
        return cached
      }
      const app = job.app, slot = slots.get(app) || { next: 0, epoch: 0 }
      if (background) {
        if (job.invalidated) return null
        job.outcome = 'busy'
        if (slot.next > now() || notices.has(key) || writes.has(key)) return cached
        for (const other of pending.values()) {
          if (other !== job && other.app === app && !other.started && !other.invalidated && !other.background) return cached
        }
      }
      slots.set(app, slot)
      // Re-reserve queued starts after a 429; already waiting jobs must not
      // ignore the new cooldown or all restart together at its boundary.
      let epoch
      do {
        epoch = slot.epoch
        const start = Math.max(now(), slot.next)
        if (start - now() > (background ? 0 : 60000)) { job.outcome = 'busy'; return cached }
        slot.next = start + 200 // conservative 5 QPS, shared by an AppID
        if (start > now()) {
          job.waiting = true
          job.defer?.('busy')
          await delay(start - now())
          job.waiting = false
        }
        if (!owned() || job.invalidated) { await writes.get(key); return owned() ? get(id, openid, ctx) : null }
      } while (epoch !== slot.epoch)
      try {
        const checkCurrent = () => {
          if (!owned() || job.invalidated) throw new DOMException('好友资料请求所属事件或账号已失效', 'AbortError')
        }
        checkCurrent()
        job.started = true
        job.outcome = 'failed'
        // Messages received while waiting for an AppID slot predate this read.
        job.contactObserved = job.nicknameObserved = job.avatarObserved = false
        const response = ctx.stoppedProfile ? await ctx.stoppedProfile() : await request(id, `/v2/users/${openid}/info`, ctx, checkCurrent)
        const data = response?.data
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw attachErrorContext(new Error('好友资料响应不是有效对象'), response?.config, response, secrets(id))
        }
        if (!confirmedQQBotData(response)) {
          throw attachErrorContext(new Error(data.message || data.msg || '好友资料查询失败'), response.config, response, secrets(id))
        }
        if ([data.user_openid, data.openid].some(value => value !== undefined &&
          (typeof value !== 'string' || value.toUpperCase() !== openid.toUpperCase()))) throw new Error('好友资料响应与请求用户不一致')
        if (!nickname(data.username) && !userAvatar(data.avatar) && typeof data.allow_proactive_msg !== 'boolean') throw new Error('好友资料响应缺少有效资料字段')
        if (background && !job.foreground && (!owned() || job.invalidated)) return null
        return await saveRefresh(data.allow_proactive_msg === false && 'veto', (user, old) => {
          if (!owned() || job.invalidated) return null
          const explicit = typeof data.allow_proactive_msg === 'boolean'
          const at = now(), info = { ...old, checked_at: at, profile_checked_at: at, error: null, retry_at: 0 }
          const patch = { user_info: info, permissionConfirmed: explicit }
          // Keep newer contact evidence and leave unknown group-only contacts
          // unclassified. A successful recheck can retire an expired denial.
          if (!job.contactObserved && (old.friend === false || !(job.nicknameObserved || job.avatarObserved))) {
            Object.assign(info, { friend: true, relation_at: at, relation_observed_at: at, relation_from_notice: false })
          }
          const name = !job.nicknameObserved && nickname(data.username), avatar = !job.avatarObserved && userAvatar(data.avatar)
          if (name) patch.official_nickname = patch.nickname = name
          if (avatar) patch.avatar = avatar
          if (name || avatar) info.profile_at = at
          job.receipt = name || avatar || explicit ? 'success' : 'stale'
          // A profile-only response neither revokes nor extends a live opt-out.
          if (explicit || (!old.delivery_veto && (old.allow_proactive_msg !== false || !old.permission_at || at - old.permission_at >= USER_PERMISSION_TTL))) {
            info.allow_proactive_msg = explicit ? data.allow_proactive_msg : null
            info.permission_source = 'http'
            info.permission_observed_at = at
            info.permission_at = explicit ? at : 0
            if (explicit) {
              if (data.allow_proactive_msg) delete info.delivery_veto
              info.http_veto_at = data.allow_proactive_msg ? 0 : at
              info.http_veto_released_at = data.allow_proactive_msg ? at : 0
            }
          }
          return patch // union_openid is deliberately neither stored nor exposed.
        })
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') { await writes.get(key); return owned() ? get(id, openid, ctx) : null }
        const record = normalizeError(id, error, {}, secrets(id))
        const rateLimited = profileRateLimited(record)
        // A newer relationship or permission notice supersedes the user
        // result, but the request still consumed this AppID's quota.
        if (rateLimited) { slot.next = Math.max(slot.next, now() + 60000); slot.epoch++; job.limitedUntil = slot.next }
        if (!owned()) {
          if (rateLimited && current(id, ctx)) onError(id, error)
          return null
        }
        // The public, sanitized error omits pending and nested status fields.
        const response = privateErrorContext(error).response || error
        const noFriend = friendAbsent(finalApiCode(response, { user: openid }))
        const superseded = () => job.invalidated || (noFriend && job.contactObserved)
        if (superseded()) {
          job.outcome = 'stale'
          if (rateLimited) onError(id, error)
          if (background && !job.foreground) return null
          await writes.get(key)
          return owned() ? get(id, openid, ctx) : null
        }
        const result = await saveRefresh(noFriend && 'removed', (user, old) => {
          if (!owned() || superseded()) { job.outcome = 'stale'; return null }
          job.receipt = noFriend ? 'absent' : rateLimited ? 'busy' : 'failed'
          if (noFriend) globalThis.Bot?.makeLog?.('info', `[好友关系复核] ${openid} 当前无有效好友关系（${apiCode(record)}）`, id)
          const at = now(), info = { ...old, checked_at: at, retry_at: at + (noFriend ? USER_NEGATIVE_TTL : rateLimited ? 60000 : RETRY_TTL),
            error: { status: record.status, code: record.code, err_code: record.err_code, message: record.message, trace_id: record.trace_id, at } }
          if (noFriend) Object.assign(info, { friend: false, relation_at: at, relation_observed_at: at, relation_from_notice: false, profile_checked_at: 0,
            allow_proactive_msg: null, permission_at: at, permission_observed_at: at, permission_source: 'http' })
          return { user_info: info }
        })
        onError(id, error)
        return result
      }
    })().finally(() => {
      inFlight--
      if (pending.get(key) === job) pending.delete(key)
    })
    return background ? batchResult(job, onLimited, onUnsaved) : job.promise
  }
  const schedule = (id, openid, options) => { void refresh(id, openid, options).catch(error => onError(id, error)) }
  async function sendObserved (id, openid, ctx, send, owned, proactive) {
    if (!send) return
    const key = keyOf(id, openid, ctx)
    const active = sending.get(key) || { count: 0, relation: 0, permission: 0 }
    sending.set(key, active)
    active.count++
    const { relation, permission } = active
    const started = now()
    const settle = async response => {
      const code = finalApiCode(response, { user: openid }), removed = friendAbsent(code), limited = proactive && code === 40034145
      if (!removed && !limited && !privateVeto(code)) return
      // A push veto changes permission only. It cannot supersede a concurrent
      // friendship loss. A new friendship invalidates both kinds of receipt.
      const valid = () => owned() && (limited || (removed ? active.relation === relation : active.permission === permission))
      if (removed && active.contacts?.size) await Promise.allSettled(active.contacts)
      if (!valid()) return
      const work = update(id, openid, ctx, (_, old) => {
        if (!valid()) return null
        const info = { ...old }, at = now()
        if (limited) {
          if (at >= dayEnd(started)) return null
          info.proactive_limit = { code, observed_at: started, expires_at: dayEnd(started) }
        } else {
          const query = pending.get(key)
          if (query) query.invalidated = true
          if (removed) {
            // finalApiCode already validated the wire envelope. Preserve the
            // original code fields (including legacy pairs) in diagnostics.
            const body = typeof response.data === 'string' || Buffer.isBuffer(response.data) ? JSON.parse(response.data) : response.data
            const { code, err_code, trace_id, traceId } = body
            const record = normalizeError(id, { response: { status: response.status, headers: response.headers,
              data: { code, err_code, trace_id, traceId } } }, {}, secrets(id), false)
            Object.assign(info, { friend: false, relation_at: at, relation_observed_at: at, relation_from_notice: false,
              profile_checked_at: 0, retry_at: at + USER_NEGATIVE_TTL, error: { source: 'send', status: record.status, code: record.code,
                err_code: record.err_code, trace_id: record.trace_id, at, message: '好友关系已失效' } })
          } else { info.delivery_veto = true; info.http_veto_at = at; info.http_veto_released_at = 0 }
          Object.assign(info, { allow_proactive_msg: removed ? null : false, permission_at: at, permission_observed_at: at, permission_source: 'http' })
        }
        globalThis.Bot?.makeLog?.('info', `[私聊发送] ${openid} ${limited ? '今日主动消息达到上限' : removed ? '好友关系已失效' : '用户关闭主动推送'}（${code}）`, id)
        return { user_info: info }
      })
      writes.set(key, work)
      try { await work } finally { if (writes.get(key) === work) writes.delete(key) }
    }
    let response
    try {
      try { response = await send(); return response } catch (error) {
        response = privateErrorContext(error).response || error?.response
        throw error
      }
    } finally {
      try { await settle(response) } catch (error) { onError(id, error) }
      if (!--active.count && sending.get(key) === active) sending.delete(key)
    }
  }
  async function assertCanSend (id, value, payload = {}, { strict = false, send, isCurrent = () => true, stoppedProfile } = {}) {
    // Only actual outgoing wire fields classify a passive reply. An incoming
    // event sitting on data.raw is not proof that the outgoing payload uses it.
    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      try { payload = JSON.parse(payload) } catch { payload = {} }
    }
    const passive = [payload?.msg_id, payload?.event_id].some(value => typeof value === 'string' && value.trim())
    const account = context(id), openid = friendOpenid(value, id, account?.sep)
    const ctx = stoppedProfile ? { ...account, stoppedProfile, isCurrent } : account
    const owned = () => isCurrent() && (!ctx || current(id, ctx))
    const check = () => { if (!owned()) throw new DOMException('好友权限检查所属账号已失效', 'AbortError') }
    const key = keyOf(id, openid, ctx)
    if (passive) return openid && ctx ? sendObserved(id, openid, ctx, send, owned, false) : send?.()
    if (!openid) throw new Error('用户OpenID无效，无法发送私信')
    await (notices.get(key) || writes.get(key))
    check()
    const guard = {}, active = guards.get(key) || { count: 0 }
    active.count++
    guards.set(key, active)
    let state
    try {
      const cached = await get(id, openid, ctx, guard)
      check()
      state = (cached.friend === false && cached.relation_fresh) || (cached.permission_fresh && typeof cached.allow_proactive_msg === 'boolean')
        ? cached : await refresh(id, openid, { permission: true, isCurrent: owned }, ctx)
      let writing
      while ((writing = notices.get(key) || writes.get(key))) await writing
    } finally {
      active.count--
      if (!active.count) guards.delete(key)
    }
    check()
    // A gateway notice can change the decision while get/refresh is awaiting I/O.
    // Loading any spelling can evict another one, including the canonical
    // record. Prefer live writes, retaining this send's read on a cache miss.
    const savedUser = store.peekUser(id, openid) || active.user || guard.user
    const legacy = guard.legacy?.map(([name, row]) => store.peekUser(id, name) || row) || peekAliases(id, openid, ctx)
    const latest = savedUser || legacy.some(Boolean) ? read(id, openid, savedUser, ctx, legacy) : state
    let message = '', code = ''
    if (active.removed || latest?.friend === false) { message = '无好友关系，已跳过发送'; code = 'QQBOT_NOT_FRIEND' }
    else if (!payload?.is_wakeup && latest?.proactive_limit?.expires_at > now()) { message = '该用户今日主动消息已达上限（40034145）'; code = 'QQBOT_DAILY_LIMIT' }
    else if (!payload?.is_wakeup && (active.veto || latest?.delivery_veto || (latest?.allow_proactive_msg === false && latest.permission_fresh))) { message = '用户已关闭主动消息推送，已跳过发送'; code = 'QQBOT_PROACTIVE_DISABLED' }
    else if (strict && !payload?.is_wakeup && (guard.failed || !latest?.permission_fresh || latest.allow_proactive_msg !== true)) { message = '无法确认用户主动消息权限，已跳过发送'; code = 'QQBOT_PROACTIVE_UNKNOWN' }
    if (message) throw Object.assign(new Error(message), { name: 'QQBotPrivatePermissionError', code, skipped: true })
    return sendObserved(id, openid, ctx, send, owned, !payload?.is_wakeup)
  }
  async function notice (id, event, payload = {}, delivery, beforeObserve) {
    const ctx = context(id), openid = friendOpenid(payload.openid || payload.user_id, id, ctx?.sep)
    if (!ctx || !openid) {
      if (beforeObserve) await beforeObserve()
      return null
    }
    const key = keyOf(id, openid, ctx)
    // Reserve the user's turn before journaling DAU. Release it as soon as
    // state is saved so slow business handlers cannot block a later revocation.
    const apply = async () => {
      if (beforeObserve) await beforeObserve()
      if (!current(id, ctx) || delivery?.isCurrent?.() === false) throw new DOMException('好友事件所属 Session 已失效', 'AbortError')
      return applyNotice(id, event, payload, delivery)
    }
    const previous = notices.get(key)
    // A failed predecessor must replay first, or the grant could be recorded
    // as handled against the old deleted relationship.
    const work = (previous || Promise.resolve()).then(apply)
    notices.set(key, work)
    try { return await work } finally { if (notices.get(key) === work) notices.delete(key) }
  }
  async function applyNotice (id, event, payload, delivery) {
    const value = payload.openid || payload.user_id
    const at = payload.timestamp || payload._rawTimestamp
    const durable = Boolean(delivery)
    if (event === 'FRIEND_ADD') {
      const ctx = context(id)
      const state = await observe(id, value, {}, { friend: true, at, notice: true, durable, delivery })
      if (!state?.relation_applied) return state
      const checkpoint = delivery?.friendNoticeEvent
      const isCurrentRelation = () => {
        if (!current(id, ctx) || delivery?.isCurrent?.() === false) return false
        const latest = scopedUserInfo(store.peekUser(id, state.user_openid), scopeOf(ctx))
        return latest?.friend === true && latest.relation_event_at === state.relation_event_at && latest.relation_event_friend === true &&
          latest.relation_gateway_event?.stream === checkpoint?.stream && latest.relation_gateway_event?.seq === checkpoint?.seq
      }
      const refreshAddedFriend = () => schedule(id, value, { permission: true, force: true, isCurrent: isCurrentRelation })
      if (!delivery?.runFriendNoticeBusiness && state.relation_changed) refreshAddedFriend()
      return { ...state, isCurrentRelation, refreshAddedFriend }
    } else if (event === 'FRIEND_DEL') return observe(id, value, {}, { friend: false, at, notice: true, durable, delivery })
    else if (event === 'C2C_MSG_RECEIVE' || event === 'C2C_MSG_REJECT') return observe(id, value, {}, { allowProactive: event === 'C2C_MSG_RECEIVE', at, durable: true, delivery })
  }
  function relationCommitted (id, scope, openid, user) {
    const key = keyOf(id, openid, { accountScope: scope })
    const refresh = pending.get(key), send = sending.get(key), guard = guards.get(key)
    if (refresh) refresh.invalidated = true
    if (send) { send.relation++; send.permission++ }
    if (guard) guard.user = user
  }
  const friendDelay = id => Math.max(0, (slots.get(String(context(id)?.appid))?.next || 0) - now())
  function restoreFriendDelay (id, until) {
    if (!Number.isFinite(until) || until <= now()) return
    const app = String(context(id)?.appid), slot = slots.get(app) || { next: 0, epoch: 0 }
    if (until > slot.next) { slot.next = until; slot.epoch++; slots.set(app, slot) }
  }
  // Only a committed, explicit HTTP denial can repair the roster after a
  // crash. A failed read or a pending profile write is not such evidence.
  async function friendDenial (id, openid) {
    const ctx = context(id), guard = {}
    const state = await get(id, openid, ctx, guard)
    if (guard.failed || store.hasPendingUserInfo?.(id, openid)) throw Error('好友资料尚未核实')
    if (current(id, ctx) && state?.friend === false && state.relation_at > 0 &&
        state.checked_at === state.relation_at && noFriendError(state.error)) return state
  }
  return { peek, get, observe, refresh, refreshFriend, friendDelay, restoreFriendDelay, friendDenial, schedule, notice, assertCanSend, relationCommitted }
}

export function installUserInfoSendGuard (client, selfId, service, getAdapter) {
  const privateTarget = /^(?:https?:\/\/[^/]+)?\/v2\/users\/([a-f0-9]{32})\/messages(?:\?.*)?$/i
  if (getAdapter) {
    client.interceptors.request.use(config => {
      if (config.method?.toLowerCase() !== 'post') return config
      // Read the final request in the adapter, after Token refresh and the SDK's
      // request transforms. Keep the check and transport call in one turn.
      const adapter = config.adapter
      config.adapter = request => {
        const send = () => {
          request.signal?.throwIfAborted()
          return getAdapter(adapter, request)(request)
        }
        const openid = privateTarget.exec(String(request.url))?.[1]
        return openid ? service.assertCanSend(selfId, openid, request.data, { strict: request._qqbotStrictPrivateSend === true, send }) : send()
      }
      return config
    })
    return
  }
  const post = client.post.bind(client)
  client.post = async (url, payload, ...args) => {
    const match = privateTarget.exec(String(url))
    if (match) await service.assertCanSend(selfId, match[1], payload, { strict: args[0]?._qqbotStrictPrivateSend === true })
    return post(url, payload, ...args)
  }
}
