import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachErrorContext, privateErrorContext } from './errorLog.js'
import { confirmedQQBotData } from './officialAck.js'
import { addMemberCheckpoint, hasMemberCheckpoint, saveMemberCheckpoints } from './groupMemberWindows.js'
import { getQQBotAccountScope } from './messageIdentity.js'
import { canMigrateGroups, failedMigration, migrateGroupCache } from './legacyGroups.js'
import { hasExistingLevel } from './levelDirectory.js'
import { mergeGroupStateEvent, resolveGroupStateIdentity, updateProvisionalState } from './groupStateMerge.js'
import { outboundHistoryReceipt } from './historyRaw.js'
import { projectContactMap } from './contactMaps.js'
import { apiBackoff, apiCode, apiMeaning, dayEnd, finalApiCode, groupAbsent, serverError } from './apiErrorPolicy.js'

const pluginPath = join(dirname(fileURLToPath(import.meta.url)), '..')
const LEVEL_DATA_DIR = join(pluginPath, 'db', 'groupInfo')
const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotGroupInfo')
const JSON_FILE = join(JSON_DATA_DIR, 'groups.json')
const TTL = 10 * 60 * 1000
const RETRIES = 2

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value))
const keyOf = (selfId, groupOpenid) => `${String(selfId)}:${String(groupOpenid)}`
const accountScope = selfId => getQQBotAccountScope(selfId, globalThis.Bot?.[selfId])
const refreshKey = (key, scope) => `${key}:${encodeURIComponent(scope)}`
const pendingRefresh = (row, scope) => scope ? row.pending_refreshes?.[scope] : row.pending_refresh
function pendingPatch (row, scope, value) {
  if (!scope) return { pending_refresh: value }
  const pending = { ...row.pending_refreshes }
  if (value) pending[scope] = value
  else delete pending[scope]
  return { pending_refreshes: pending }
}

const manualProfiles = new Set(['manual_info', 'manual_single_info', 'manual_all'])

function manualReceipt (type, result) {
  const field = result?.[type]
  if (!field) return null
  if (type === 'info') return field.error ? null : {
    group_name_received: field.group_name_received === true,
    group_member_num_received: field.group_member_num_received === true
  }
  if ((field.error && field.error.message !== '不是管理员') || !field.member_role_received) return null
  return { member_role_received: true }
}

function queueRefreshPatch (row, scope, type, job, manual) {
  const previous = pendingRefresh(row, scope)
  if (type === 'info' && previous?.jobs?.info?.reason === 'member_replay') job.reason = 'member_replay'
  return pendingPatch(row, scope, {
    ...previous,
    ...(manual && { sync: { ...previous?.sync, [manual.reason]: manual } }),
    reason: job.reason,
    options: {
      info: previous?.options?.info === true || type === 'info',
      botState: previous?.options?.botState === true || type === 'bot_state'
    },
    jobs: { ...previous?.jobs, [type]: job },
    created_at: previous?.created_at || now()
  })
}
const now = () => new Date().toISOString()
const memberCountInRange = count => Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, count))

function knownCount (value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null
  const count = Number(value)
  return Number.isSafeInteger(count) && count >= 0 ? count : null
}

function hasCountBaseline (info) {
  const count = knownCount(info?.group_member_num)
  return count !== null && (info.group_member_num_known === true || (info.group_member_num_known === undefined && count > 0))
}

// Gateway timestamps can be second-resolution. Only earlier seconds are
// unambiguously covered by a count requested during a reconnect.
function coveredReplay (event, sample) {
  return event?.replay === true && event.at > 0 && event.at < sample?.start
}

function needsReplayRecheck (row, scope, times) {
  if (!times.size || !hasCountBaseline(scopedValue(row, scope, 'info'))) return false
  const sample = row?.member_count_as_of?.[scope]
  return !sample || [...times].some(at => !at || (at >= sample.start && at < sample.end))
}

function errorInfo (err) {
  const data = err?.response?.data || {}
  const message = String(data.message || data.msg || err?.message || err || '')
  const wrappedCode = Number(/code\((\d+)\)/i.exec(message)?.[1] || 0)
  const code = Number(data.code) || Number(err?.code) || 0
  const detail = Number(data.err_code) || Number(err?.err_code)
  return {
    status: Number(err?.response?.status || 0),
    code: code || wrappedCode,
    err_code: Number.isSafeInteger(detail) && detail > 0 ? detail : 0,
    message,
    trace_id: String(data.trace_id || err?.response?.headers?.['x-tps-trace-id'] || ''),
    at: now()
  }
}

function rateLimited (err) {
  const info = errorInfo(err)
  return info.status === 429 || [100017, 40034100, 40023001, 40011003].includes(info.err_code || info.code) ||
    (!info.code && !info.err_code && /频率|频控|rate.?limit/i.test(info.message))
}

function groupPayload (response, groupOpenid) {
  const data = response?.data
  if (!confirmedQQBotData(response)) {
    const error = new Error(data?.message || data?.msg || '官方群资料查询失败')
    throw attachErrorContext(error, response?.config, response?.data == null ? { status: response?.status, data } : response)
  }
  if (data.group_openid !== undefined && data.group_openid !== groupOpenid) throw new Error('官方群资料所属群不一致')
  return data
}

function normalizeInfo (value = {}) {
  const name = [value.group_name, value.name].find(name => typeof name === 'string' && name.trim())
  const ids = ['owner_openid', 'owner_union_openid', 'union_group_openid']
  const info = {
    ...Object.fromEntries(ids.filter(key => typeof value[key] === 'string' && value[key].trim()).map(key => [key, value[key]])),
    ...(name && { group_name: name }),
    ...(typeof value.group_finger_memo === 'string' && { group_finger_memo: value.group_finger_memo }),
    ...(typeof value.group_class_text === 'string' && { group_class_text: value.group_class_text }),
    ...(Array.isArray(value.group_tags) && { group_tags: value.group_tags.map(String) })
  }
  // Explicit empty tags and memo clear those fields. Protocol metadata and
  // rejected fields alone cannot establish a successful group lookup.
  if (!Object.keys(info).length && knownCount(value.group_member_num) === null) return null
  return { ...info, group_name_received: Boolean(name) }
}

function validBotState (data) {
  return (data.member_role === undefined || ['owner', 'admin', 'member'].includes(data.member_role)) &&
    (typeof data.allow_proactive_msg === 'boolean' || (data.allow_proactive_msg === undefined && Boolean(data.member_role)))
}

function groupQuerySummary (endpoint, data) {
  const show = value => String(value || '未知').replace(/[\r\n]/g, ' ').slice(0, 100)
  if (endpoint === 'info') return `${show(data.group_name)} 成员：${knownCount(data.group_member_num) ?? '未知'} 群主：${show(data.owner_openid)} 分类：${show(data.group_class_text)}`
  const toggle = value => value === true ? '开启' : value === false ? '关闭' : '未知'
  const role = { admin: '管理员', owner: '群主', member: '普通成员' }[data.member_role] || '未知'
  const range = { all: '全部消息', only_mention: '仅@机器人', mention_and_context: '@机器人及上下文' }[data.recv_msg_setting] || '未知'
  const names = { remove_member: '移除群成员', recall_others_message: '撤回他人消息', at_all_members: '@全体成员' }
  const items = Array.isArray(data.admin_permissions) && data.admin_permissions.map(item =>
    `${names[item?.permission] || show(item?.permission)}：${toggle(item?.group_authorized)}`).join('，')
  return `角色：${role} 主动消息：${toggle(data.allow_proactive_msg)} 接收范围：${range} 管理员配置：${items || '未提供'}`
}

function validPermissionSnapshot (permissions) {
  return Array.isArray(permissions) && permissions.every(item =>
    typeof item?.permission === 'string' && item.permission.trim() && typeof item.group_authorized === 'boolean') &&
    new Set(permissions.map(item => item.permission)).size === permissions.length
}

// A partial bot_state read can update the role or another capability without
// confirming removal. Never derive the grant time from the row's fetched_at.
function recordRemovalPermission (state, previous, at, invalid = false) {
  const granted = Array.isArray(state.admin_permissions) &&
    state.admin_permissions.some(item => item?.permission === 'remove_member' && item.group_authorized === true)
  if (state.member_role === 'member') {
    delete state.remove_member_confirmed_at
    // A contradictory grant must not reappear on a later role-only promotion.
    if (granted) state.remove_member_unverified = true
    else delete state.remove_member_unverified
    return
  }
  if (invalid || (at == null && previous?.remove_member_unverified)) state.remove_member_unverified = true
  else delete state.remove_member_unverified
  const time = invalid || at == null ? previous?.remove_member_confirmed_at : at
  if (granted && time) state.remove_member_confirmed_at = time
  else delete state.remove_member_confirmed_at
}

function permissionSnapshot (data = {}) {
  const permissions = data.admin_permissions
  const received = {
    member_role: ['member', 'admin', 'owner'].includes(data.member_role),
    member_openid: typeof data.member_openid === 'string' && /^[a-f\d]{32}$/i.test(data.member_openid),
    allow_proactive_msg: typeof data.allow_proactive_msg === 'boolean',
    recv_msg_setting: ['all', 'only_mention', 'mention_and_context'].includes(data.recv_msg_setting),
    admin_permissions: validPermissionSnapshot(permissions)
  }
  const snapshot = {}
  for (const [field, valid] of Object.entries(received)) if (valid) snapshot[field] = clone(data[field])
  return { received, snapshot }
}

function normalizeState (value = {}, previous = {}) {
  const known = typeof value.allow_proactive_msg === 'boolean'
  const previouslyKnown = previous.allow_proactive_msg_known === true && typeof previous.allow_proactive_msg === 'boolean'
  const permissions = value.admin_permissions
  return {
    member_openid: String(value.member_openid || previous.member_openid || ''),
    joined_at: value.joined_at || previous.joined_at || '',
    allow_proactive_msg: known ? value.allow_proactive_msg : previouslyKnown && previous.allow_proactive_msg,
    allow_proactive_msg_known: known || previouslyKnown,
    ...(previous.proactive_limit?.expires_at > Date.now() && { proactive_limit: previous.proactive_limit }),
    ...(!known && previous.proactive_unavailable && { proactive_unavailable: true }),
    recv_msg_setting: String(value.recv_msg_setting ?? previous.recv_msg_setting ?? ''),
    member_role: value.member_role ?? previous.member_role ?? '',
    admin_permissions: validPermissionSnapshot(permissions) ? clone(permissions)
      : value.member_role === 'member' ? [] : previous.admin_permissions
  }
}

function sameRobotEvent (left, right) {
  return Boolean(left && right && left.scope === right.scope && left.stream === right.stream && left.seq === right.seq)
}

function membershipFor (row, scope) {
  if (!row) return null
  if (scope && row.robot_memberships?.[scope]) return row.robot_memberships[scope]
  const savedScope = row.robot_membership_scope || row.robot_membership_event?.scope
  if (scope && scope !== savedScope) return null
  return { present: row.robot_present, event: row.robot_membership_event }
}

function scopedValue (row, scope, field) {
  if (!scope) return row?.[field]
  const savedScope = field === 'info' ? row?.info_scope : row?.bot_state?.account_scope
  return row?.account_cache?.[scope]?.[field] ?? (savedScope === scope ? row[field] : undefined)
}

function scopedPatch (row, scope, patch) {
  if (!scope) return patch
  const cache = { ...row.account_cache }
  // Older rows may already identify one environment without the per-scope map.
  for (const [field, savedScope] of [['info', row.info_scope], ['bot_state', row.bot_state?.account_scope]]) {
    if (savedScope && row[field] && !cache[savedScope]?.[field]) cache[savedScope] = { ...cache[savedScope], [field]: row[field] }
  }
  cache[scope] = { ...cache[scope], ...patch }
  return { ...patch, ...(patch.info && { info_scope: scope }), account_cache: cache }
}

class GroupInfoStore {
  constructor () {
    this._db = null
    this._ready = false
    this._data = new Map()
    this._queues = new Map()
    this._requestTimes = new Map()
    this._pending = new Map()
    this._refreshWaiters = new WeakMap()
    this._manualSync = new Map()
    this._refreshing = new Map()
    this._infoRequests = new Map()
    this._stateRequests = new Map()
    this._stateOrder = 0
    this._presence = new Map()
    this._presenceAt = new Map()
    this._lastRefresh = new Map()
    this._counters = new Map()
    this._updateQueues = new Map()
    this._jsonWriteQueue = Promise.resolve()
    this._legacyGroups = {}
    this._unverifiedJsonWrite = null
    this._unverifiedLevelWrites = new Map()
    this._robotEpoch = new Map()
    this._inviteWrites = new Map()
    this._memberCounts = new Map()
  }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init () {
    if (this._maintenanceClosing || this._sealed) throw Error('群资料存储已关闭')
    if (this._ready) return this
    try {
      // An existing fallback can hold member commits already acknowledged by
      // the gateway. Opening Level again does not make those commits obsolete.
      const data = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('群资料 JSON 格式无效')
      this._legacyGroups = data.__legacyGroups || {}
      delete data.__legacyGroups
      this._data = new Map(Object.entries(data))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      const levelMarker = join(LEVEL_DATA_DIR, 'CURRENT')
      const existingLevel = fs.existsSync(levelMarker)
      try {
        const { default: Level } = await import('./level.js')
        fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
        this._db = new Level(LEVEL_DATA_DIR)
        await this._db.open({ cleanup: false })
        const groups = new Map()
        for await (const [key, value] of this._db.db.iterator({ gte: 'group:', lt: 'group:\uffff' })) groups.set(String(key).slice(6), value)
        this._data = groups
      } catch (err) {
        try { await this._db?.close() } catch {}
        this._db = null
        if (existingLevel || fs.existsSync(levelMarker) || ['QQBOT_LEVEL_INCOMPLETE', 'EACCES', 'EPERM', 'EIO'].includes(err.code)) throw err
        fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
        globalThis.logger?.warn?.('[QQBot-Plugin] 群资料缓存使用JSON存储:', err.message)
      }
    }
    this._ready = true
    return this
  }

  needsLegacySupplement (scope, saved = this._legacyGroups[scope]) {
    if (!this._ready || this._db || saved?.levelSupplement === 1) return false
    try {
      if (!canMigrateGroups(JSON.parse(scope)[0], scope)) return false
    } catch { return false }
    // An incomplete or inaccessible source needs an explicit diagnostic in
    // the migration worker, even if the JSON migration already completed.
    try { return hasExistingLevel(LEVEL_DATA_DIR) } catch { return true }
  }

  async migrateLegacy (selfId, scope, runtime) {
    if (!this._ready || !canMigrateGroups(selfId, scope)) return failedMigration()
    try {
      return await migrateGroupCache(this, String(selfId), scope, JSON_FILE, runtime, LEVEL_DATA_DIR)
    } catch (error) { return failedMigration(error) }
  }

  // Reserve the same queues as _update before awaiting any previous writer.
  // LevelDB only needs the keys in this batch. JSON publishes one whole file.
  async _withLegacyWrite (keys, run) {
    const level = this._db
    const previous = level ? keys.map(key => this._updateQueues.get(key)) : [this._jsonWriteQueue]
    const write = Promise.allSettled(previous).then(async () => {
      if (!this._ready || this._db !== level) throw Error('群资料存储已变更')
      if (level) {
        for (const key of keys) if (this._unverifiedLevelWrites.has(key)) await this._reconcileLevelWrite(key)
      } else await this._reconcileJsonWrite()
      return run()
    })
    if (level) for (const key of keys) this._updateQueues.set(key, write)
    else this._jsonWriteQueue = write
    try { return await write } finally {
      if (level) for (const key of keys) if (this._updateQueues.get(key) === write) this._updateQueues.delete(key)
    }
  }

  getGroup (selfId, groupOpenid) {
    return clone(this.peekGroup(selfId, groupOpenid))
  }

  peekGroup (selfId, groupOpenid) {
    const key = keyOf(selfId, groupOpenid), scope = accountScope(selfId)
    const saved = this._data.get(key)
    if (!saved) {
      const epoch = this._membershipEpoch(key, scope)
      return epoch?.pending ? this._membershipPatch({}, epoch) : null
    }
    const { account_cache, robot_memberships, robot_join_notices, pending_refreshes, member_count_checkpoint, member_count_as_of, member_event_checkpoint, group_state_events, ...view } = saved
    const membership = membershipFor(saved, scope), info = scopedValue(saved, scope, 'info')
    const row = scope ? { ...view, robot_present: membership?.present, robot_membership_scope: membership && scope,
      robot_membership_event: membership?.event, robot_join_notice: robot_join_notices?.[scope] || (saved.robot_join_notice?.scope === scope ? saved.robot_join_notice : undefined),
      info, info_scope: info ? scope : undefined,
      bot_state: scopedValue(saved, scope, 'bot_state'), pending_refresh: pendingRefresh(saved, scope) } : view
    const epoch = this._membershipEpoch(key, scope)
    if (epoch?.pending) return { ...row, ...this._membershipPatch(row || {}, epoch) }
    const local = this._memberCounts.get(JSON.stringify([key, scope]))
    if (local && hasCountBaseline(row.info)) return { ...row, info: { ...row.info, group_member_num: local.count, group_member_num_known: true } }
    if (row?.robot_present === false || (row.info && !hasCountBaseline(row.info))) {
      return { ...row, info: { ...row.info, group_member_num: null, group_member_num_known: false } }
    }
    return row || null
  }
  getInfo (selfId, groupOpenid) { return this.getGroup(selfId, groupOpenid)?.info || null }
  getBotState (selfId, groupOpenid, scope) { return clone(this.peekBotState(selfId, groupOpenid, scope)) }
  peekInfo (selfId, groupOpenid) { return this.peekGroup(selfId, groupOpenid)?.info || null }
  _membershipEpoch (key, scope) {
    return this._robotEpoch.get(key)?.get(scope)
  }

  membershipEpoch (selfId, groupOpenid, scope = accountScope(selfId)) { return this._membershipEpoch(keyOf(selfId, groupOpenid), scope) }
  isRobotPresent (selfId, groupOpenid, scope = accountScope(selfId)) {
    const key = keyOf(selfId, groupOpenid)
    return this._currentMembership(key, this._membershipEpoch(key, scope), scope)
  }
  memberCacheAvailable (selfId, groupOpenid, scope) {
    const key = keyOf(selfId, groupOpenid), epoch = this._membershipEpoch(key, scope)
    return !epoch?.pending && this._currentMembership(key, epoch, scope)
  }
  isKnownGroup (selfId, groupOpenid, scope, observed = false) {
    if (!scope) return false
    const key = keyOf(selfId, groupOpenid), row = this._data.get(key)
    const epoch = this._membershipEpoch(key, scope), membership = membershipFor(row, scope)
    if (epoch) return epoch.present === true && !epoch.pending
    if (membership?.present !== undefined) return membership.present === true
    return observed || Boolean(scopedValue(row, scope, 'info')?.fetched_at || scopedValue(row, scope, 'bot_state')?.fetched_at)
  }

  knownGroups (selfId, scope) {
    const store = this
    function * groups () {
      for (const row of store._data.values()) {
        if (row.self_id === String(selfId) && store.isKnownGroup(selfId, row.group_openid, scope)) yield row.group_openid
      }
    }
    // A retained group profile must not put a removed contact back on a page.
    return Object.assign(groups(), { isPresent: (group, observed) => this.isKnownGroup(selfId, group, scope, observed) })
  }

  groupRelation (selfId, group, scope, observed = false) {
    const key = keyOf(selfId, group), row = this._data.get(key), saved = membershipFor(row, scope)
    const state = scopedValue(row, scope, 'bot_state'), info = scopedValue(row, scope, 'info')
    const present = saved?.present ?? Boolean(observed || info?.fetched_at || state?.fetched_at)
    const joined = state?.joined_at
    const ms = saved?.event?.at || (/^\d+$/.test(joined) ? Number(joined) * (joined < 1e10 ? 1000 : 1) : Date.parse(joined))
    const time = saved?.relation_time ?? (Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0)
    return { present, time, observed, job: saved?.relation_job, pending: this._membershipEpoch(key, scope)?.pending,
      version: !saved && !present ? null : JSON.stringify([saved?.present, saved?.event, saved?.relation_job, time, present]) }
  }

  async readGroupRelations (selfId, scope, observed) {
    if (!this._ready) throw Error('群资料存储尚未就绪')
    if (this._unverifiedJsonWrite || this._unverifiedLevelWrites.size) {
      await this._withLegacyWrite([...this._unverifiedLevelWrites.keys()], () => {})
    }
    const rows = new Map()
    for (const group of observed) rows.set(group, this.groupRelation(selfId, group, scope, true))
    let visited = 0
    for (const row of this._data.values()) {
      if (++visited % 512 === 0) await new Promise(resolve => setImmediate(resolve))
      const group = row.group_openid
      if (row.self_id !== String(selfId) || observed.has(group) || !/^[a-f\d]{32}$/i.test(group)) continue
      const relation = this.groupRelation(selfId, group, scope)
      if (relation.present || membershipFor(row, scope)) rows.set(group, relation)
    }
    return rows
  }

  applyGroupRelations (selfId, scope, targets, job, check, sync) {
    const keys = targets.map(target => keyOf(selfId, target.id))
    return this._withLegacyWrite(keys, async () => {
      check()
      const changes = new Map(), publish = new Map(), accepted = []
      for (const [i, target] of targets.entries()) {
        const { id, present, time, observed, version } = target
        const key = keys[i], row = this._data.get(key) || {}, prior = membershipFor(row, scope)
        const current = this.groupRelation(selfId, id, scope, observed), epoch = this._membershipEpoch(key, scope)
        if (current.pending || (current.job !== job && current.version !== version)) continue
        accepted.push(target)
        if (current.job === job || (current.present === present && current.time === time)) continue
        const memberships = { ...row.robot_memberships }
        const legacy = row.robot_membership_scope || row.robot_membership_event?.scope
        if (legacy) memberships[legacy] ??= membershipFor(row, legacy)
        // Keep the real gateway watermark, pending accounting, profiles and
        // authorization exactly as stored. A local edit is not a join event.
        memberships[scope] = { ...prior, present, relation_time: time, relation_job: job }
        changes.set(key, { ...row, self_id: String(selfId), group_openid: id, robot_memberships: memberships,
          robot_present: present, robot_membership_scope: scope, robot_membership_event: prior?.event,
          ...(!present && pendingPatch(row, scope, null)) })
        publish.set(key, () => {
          if (this._membershipEpoch(key, scope) === epoch && current.present !== present) {
            this._installMembershipEpoch(selfId, id, { present, scope, pending: false, event: prior?.event })
          }
        })
      }
      await this._commitMembershipBatch(changes, publish)
      let completed = 0
      for (const target of accepted) {
        check()
        const current = this.groupRelation(selfId, target.id, scope, target.observed)
        if (current.pending || current.present !== target.present) continue
        await sync(target)
        completed++
      }
      return targets.length - completed
    })
  }
  peekBotState (selfId, groupOpenid, scope = accountScope(selfId)) {
    const key = keyOf(selfId, groupOpenid), epoch = this._membershipEpoch(key, scope)
    if (epoch?.pending) return this._membershipPatch({}, epoch).bot_state
    return scopedValue(this._data.get(key), scope, 'bot_state') ?? null
  }
  // false = excluded, null = needs verification, object = confirmed grant.
  removalPermission (selfId, groupOpenid, scope) {
    if (!scope || scope !== accountScope(selfId) || !this.memberCacheAvailable(selfId, groupOpenid, scope)) return false
    const row = this._data.get(keyOf(selfId, groupOpenid)), state = scopedValue(row, scope, 'bot_state')
    const events = row?.group_state_events?.[scope]
    if (state?.member_role === 'member') return false
    if (events?.recheck || events?.provisional || state?.remove_member_unverified) return null
    if (!['admin', 'owner'].includes(state?.member_role) || !validPermissionSnapshot(state.admin_permissions)) return null
    const allowed = state.admin_permissions.find(item => item.permission === 'remove_member')?.group_authorized
    if (allowed !== true) return allowed === false ? false : null
    const time = state.remove_member_confirmed_at
    return { confirmedAt: Number.isSafeInteger(time) && time > 0 && Number.isFinite(new Date(time + 8 * 3600000).getTime()) ? time : null }
  }
  isProactiveBlocked (selfId, groupOpenid, scope = accountScope(selfId)) {
    const key = keyOf(selfId, groupOpenid), state = this.peekBotState(selfId, groupOpenid, scope || undefined)
    const epoch = this._membershipEpoch(key, scope)
    return epoch?.pending === true || !this._currentMembership(key, epoch, scope) || state?.proactive_unavailable === true || state?.proactive_limit?.expires_at > Date.now() ||
      (state?.allow_proactive_msg_known !== false && state?.allow_proactive_msg === false)
  }

  getGroupMemberCount (selfId, groupOpenid) {
    const info = this.peekInfo(selfId, groupOpenid)
    return hasCountBaseline(info) ? knownCount(info.group_member_num) : null
  }

  scopeContactMap (selfId, map, sep, sdk) {
    // Keep the framework's persistent Map and legacy rows. Project the live
    // account state on reads, including the framework's aggregate iterators.
    const prefix = `${selfId}${sep}`
    return projectContactMap(map, (key, row) => {
      if (!row || (!sdk && !accountScope(selfId))) return row
      let group = String(key)
      if (!/^[a-f0-9]{32}$/i.test(group) && group.startsWith(prefix)) group = group.slice(prefix.length)
      if (!/^[a-f0-9]{32}$/i.test(group)) return row
      const runtime = globalThis.Bot?.[selfId]
      if (!this.isRobotPresent(selfId, group, map.accountScope)) return undefined
      const current = (!sdk || runtime?.sdk === sdk) && accountScope(selfId) ? this.peekGroup(selfId, group) : null
      const info = current?.info, state = current?.bot_state || null, countKnown = hasCountBaseline(info)
      const { group_name, group_name_received, group_finger_memo, group_class_text, group_tags,
        owner_openid, owner_union_openid, union_group_openid, ...contact } = row
      return { ...contact, ...info, group_openid: group, bot_state: state, member_role: state?.member_role || '', allow_proactive_msg: state?.allow_proactive_msg,
        is_admin: current?.robot_present !== false && ['admin', 'owner'].includes(state?.member_role),
        group_member_num: countKnown ? knownCount(info.group_member_num) : null, group_member_num_known: countKnown }
    })
  }

  _syncMemberCount (selfId, groupOpenid) {
    const bot = globalThis.Bot?.[selfId], info = this.peekInfo(selfId, groupOpenid)
    const count = knownCount(info?.group_member_num)
    if (count === null && info?.group_member_num_known !== false) return
    const keys = [groupOpenid, ...(bot?.adapter?.sep ? [`${selfId}${bot.adapter.sep}${groupOpenid}`] : [])]
    for (const key of new Set(keys)) {
      const row = bot?.gl?.get?.(key)
      if (row && row.group_member_num !== count) {
        try { void Promise.resolve(bot.gl.set(key, { ...row, group_member_num: count })).catch(() => {}) } catch {}
      }
    }
  }

  _invalidateMemberCount (key, scope) {
    const countKey = JSON.stringify([key, scope]), local = this._memberCounts.get(countKey)
    if (local) local.basis.invalid = true
    this._memberCounts.delete(countKey)
  }

  applyMemberDelta (selfId, groupOpenid, delta, checkpoint) {
    if (delta !== 1 && delta !== -1) return null
    const key = keyOf(selfId, groupOpenid), scope = accountScope(selfId), epoch = this._membershipEpoch(key, scope)
    if (epoch?.pending || !this._currentMembership(key, epoch)) return null
    if (checkpoint && (checkpoint.scope !== scope || hasMemberCheckpoint(this._data.get(key)?.member_count_checkpoint, checkpoint))) return null
    const countKey = JSON.stringify([key, scope]), previous = this._memberCounts.get(countKey)
    const info = this.peekInfo(selfId, groupOpenid)
    const known = hasCountBaseline(info)
    if (known && coveredReplay(checkpoint, this._data.get(key)?.member_count_as_of?.[scope])) return null
    if (!previous && !known && !checkpoint) return null
    const basis = previous?.basis || { epoch, scope, saved: 0, events: new Map(), calibrating: 0 }
    const base = known ? knownCount(info.group_member_num) : previous?.count || 0
    const count = known ? memberCountInRange(base + delta) : base + delta
    if (count === base && !checkpoint && !basis.calibrating) return null
    const change = { basis, revision: (previous?.revision || 0) + 1, count, delta }
    if (previous && basis.calibrating) previous.next = change
    if (checkpoint) {
      // A live arrival can be included or omitted by a request already on
      // the wire. Use local arrival time, not the gateway's clock, here.
      const overlap = !checkpoint.replay && [...(this._infoRequests.get(countKey)?.active || [])].some(read => read.inFlight && read.current())
      if (overlap) change.overlapAt = Date.now()
      basis.events.set(change.revision, overlap ? { ...checkpoint, overlapAt: change.overlapAt } : checkpoint)
    }
    this._memberCounts.set(countKey, change)
    this._syncMemberCount(selfId, groupOpenid)
    return change
  }

  hasMemberEvent (selfId, groupOpenid, event) {
    return hasMemberCheckpoint(this._data.get(keyOf(selfId, groupOpenid))?.member_event_checkpoint, event)
  }

  saveMemberCount (selfId, groupOpenid, change, checkpoints) {
    const durable = Boolean(checkpoints?.size)
    if (!change && !durable) return Promise.resolve(null)
    const key = keyOf(selfId, groupOpenid)
    const { basis, revision } = change || {}
    const scope = basis?.scope ?? checkpoints.values().next().value.scope
    const epoch = basis ? basis.epoch : this._membershipEpoch(key, scope)
    // Calibration can already have saved the count, even across a restart.
    // The window still owns the check for events overlapping that snapshot.
    const times = new Set()
    for (const entry of checkpoints?.values() || []) {
      if (entry.scope === scope) for (const at of entry.replayTimes || []) times.add(at)
    }
    for (const [version, event] of basis?.events || []) {
      if (version <= revision && (event.replay || event.overlapAt != null)) times.add(event.overlapAt ?? (event.at || 0))
    }
    const recheck = { reason: 'member_replay' }
    let inheritedSample
    let applied = false
    return this._update(selfId, groupOpenid, current => {
      const sample = current.member_count_as_of?.[scope]
      if (times.size && sample?.overlapAt != null && pendingRefresh(current, scope)?.jobs?.info?.reason === 'member_replay') {
        // After restart the replayed frame only supplies its wire time.
        // Restore the local overlap until a later sample replaces it.
        times.add(sample.overlapAt)
      }
      const info = scopedValue(current, basis?.scope, 'info')
      applied = Boolean(basis && !basis.invalid && basis.saved < revision && this._currentMembership(key, basis.epoch, basis.scope) && hasCountBaseline(info))
      if (!applied && !durable) return null
      // 只读可能发生在落盘途中。先把复核和回执一起提交，再决定何时发请求。
      const reading = times.size && this._infoRequests.get(JSON.stringify([key, scope]))?.active.size
      const deferred = !basis?.invalid && this._currentMembership(key, epoch, scope) &&
        (reading || needsReplayRecheck(current, scope, times))
      if (deferred && pendingRefresh(current, scope)?.jobs?.info?.reason === 'member_replay') {
        inheritedSample = current.member_count_as_of?.[scope] || null
      }
      return {
        ...(deferred && queueRefreshPatch(current, scope, 'info', recheck)),
        ...(applied ? scopedPatch(current, basis.scope, { info: { ...info, group_member_num: change.count, group_member_num_known: true } }) : {}),
        ...(durable ? { member_event_checkpoint: saveMemberCheckpoints(current.member_event_checkpoint, checkpoints) } : {})
      }
    }, () => {
      if (applied) basis.saved = revision
      for (const version of basis?.events.keys() || []) if (version <= revision) basis.events.delete(version)
      const countKey = JSON.stringify([key, scope])
      if (basis && !basis.calibrating && this._memberCounts.get(countKey) === change) this._memberCounts.delete(countKey)
      if (times.size && !basis?.invalid) {
        void this._recheckMemberReplay(selfId, groupOpenid, scope, epoch, times, recheck, inheritedSample)
          .catch(error => globalThis.logger?.warn?.('[QQBot-Plugin] 补发群人数复核失败', error.message))
      }
    }, durable)
  }

  async _recheckMemberReplay (selfId, groupOpenid, scope, epoch, times, recheck, inheritedSample) {
    const key = keyOf(selfId, groupOpenid), lane = `${refreshKey(key, scope)}:info`
    // Independent reads bypass the shared lane. Wait for all relevant reads
    // already in flight before comparing replay times with the saved sample.
    const older = this._pending.get(lane) || this._refreshing.get(lane)
    const active = this._infoRequests.get(JSON.stringify([key, scope]))?.active
    const reads = [older, ...(active || [])].filter(read => read?.current())
    if (reads.length) await Promise.allSettled(reads.map(read => read.promise))
    if (scope !== accountScope(selfId) || !this._currentMembership(key, epoch, scope)) return
    const row = this._data.get(key)
    if (!needsReplayRecheck(row, scope, times)) {
      // 本窗口可能不与旧样本重叠，但它接替的前一窗口仍需新人数。
      if (inheritedSample !== undefined && (row?.member_count_as_of?.[scope] || null) === inheritedSample) {
        globalThis.Bot?.makeLog?.('info', `前一窗口尚未取得新群人数，保留复核待办 ${groupOpenid}`, selfId)
        return
      }
      // 等待期间更新的快照可能已经覆盖本窗口。只清理本次写入的待办。
      if (pendingRefresh(row, scope)?.jobs?.info === recheck) await this._finishRefresh(selfId, groupOpenid, scope, 'info', recheck)
      return
    }
    if (globalThis.Bot?.[selfId]?.readOnlyMode) {
      if (pendingRefresh(row, scope)?.options.info) globalThis.Bot.makeLog?.('info', `群人数复核已保留，解除只读后继续 ${groupOpenid}`, selfId)
      return
    }
    globalThis.Bot?.makeLog?.('info', `成员变动与人数快照时间重叠，合并复核群人数 ${groupOpenid}`, selfId)
    await this.scheduleRefresh(selfId, groupOpenid, 'member_replay', { info: true, botState: false, force: true })
  }

  async _save (key, value, durable = false) {
    if (this._db) return this._db.db.put(`group:${key}`, value, durable ? { sync: true } : undefined)
    return this._saveJson(new Map([[key, value]]), durable)
  }

  async _saveJson (changes, durable) {
    if (this._sealed) throw Error('群资料存储已关闭')
    const tmp = `${JSON_FILE}.${process.pid}.${Date.now()}.tmp`
    const text = JSON.stringify({ ...Object.fromEntries(this._data), ...Object.fromEntries(changes),
      ...(Object.keys(this._legacyGroups).length && { __legacyGroups: this._legacyGroups }) })
    try {
      await fs.promises.writeFile(tmp, text, { encoding: 'utf8', flush: durable })
      if (this._sealed) throw Error('群资料存储已关闭')
      try { await fs.promises.rename(tmp, JSON_FILE) } catch (error) {
        const [key, value] = changes.entries().next().value
        this._unverifiedJsonWrite = { key, value, changes }
        if (!await this._reconcileJsonWrite()) throw error
      }
    } catch (error) {
      await fs.promises.unlink?.(tmp).catch(() => {})
      throw error
    }
  }

  async _reconcileJsonWrite () {
    const pending = this._unverifiedJsonWrite
    if (!pending) return
    let saved
    try { saved = await fs.promises.readFile(JSON_FILE, 'utf8') } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    let data
    if (saved !== undefined) {
      data = JSON.parse(saved)
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('群资料 JSON 格式无效')
    }
    this._unverifiedJsonWrite = null
    const changes = pending.changes || new Map([[pending.key, pending.value]])
    for (const [key, value] of changes) if (JSON.stringify(data?.[key]) !== JSON.stringify(value)) return false
    for (const [key, value] of changes) this._data.set(key, value)
    pending.afterSave?.()
    return true
  }

  async _reconcileLevelWrite (key) {
    const pending = this._unverifiedLevelWrites.get(key)
    if (!pending) return
    const saved = await this._db.db.get(`group:${key}`).catch(error => {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    })
    this._unverifiedLevelWrites.delete(key)
    if (saved == null) this._data.delete(key)
    else if (JSON.stringify(saved) === JSON.stringify(pending.value)) {
      // Keep the original row (including in-process refresh job identities).
      this._data.set(key, pending.value)
      pending.afterSave?.()
      return true
    } else if (JSON.stringify(saved) !== JSON.stringify(this._data.get(key))) this._data.set(key, saved)
    return false
  }

  async _update (selfId, groupOpenid, patch, afterSave, durable = false) {
    if (this._sealed) throw Error('群资料存储已关闭')
    const key = keyOf(selfId, groupOpenid)
    const previous = (this._db ? this._updateQueues.get(key) : this._jsonWriteQueue) || Promise.resolve()
    const update = previous.catch(() => {}).then(async () => {
      if (this._db) await this._reconcileLevelWrite(key)
      else await this._reconcileJsonWrite()
      const current = this._data.get(key) || {}
      const result = typeof patch === 'function' ? patch(current) : patch
      const resolvedPatch = result?.then ? await result : result
      if (resolvedPatch === null) return clone(current)
      const value = { ...current, self_id: String(selfId), group_openid: String(groupOpenid), ...resolvedPatch }
      try { await this._save(key, value, durable) } catch (error) {
        if (this._db) {
          this._unverifiedLevelWrites.set(key, { value, afterSave })
          if (await this._reconcileLevelWrite(key)) return clone(value)
        } else if (this._unverifiedJsonWrite?.value === value) this._unverifiedJsonWrite.afterSave = afterSave
        throw error
      }
      this._data.set(key, value)
      afterSave?.()
      return clone(value)
    })
    if (!this._db) this._jsonWriteQueue = update
    this._updateQueues.set(key, update)
    update.finally(() => {
      if (this._updateQueues.get(key) === update) this._updateQueues.delete(key)
    }).catch(() => {})
    return update
  }

  recordGroup (selfId, groupOpenid) {
    if (!selfId || !groupOpenid || String(groupOpenid).startsWith('qg_')) return Promise.resolve(null)
    const key = keyOf(selfId, groupOpenid)
    const old = this._data.get(key)
    if (old) return Promise.resolve(clone(old))
    return this._update(selfId, groupOpenid, row => row.self_id ? null : { created_at: now(), last_seen_at: now() })
  }

  ensureGroup (selfId, groupOpenid) {
    if (!selfId || !groupOpenid || String(groupOpenid).startsWith('qg_')) return Promise.resolve(false)
    const key = keyOf(selfId, groupOpenid)
    if (this._data.has(key)) return Promise.resolve(false)
    return this._update(selfId, groupOpenid, { created_at: now(), last_seen_at: now() }).then(() => true)
  }

  async _request (selfId, groupOpenid, kind, request, options = {}) {
    const scope = options.scope ?? accountScope(selfId)
    const fast = kind === 'info' || kind === 'announces' || (kind === 'bot_state' && scope.startsWith('['))
    // Both environments and all logins for one AppID share each endpoint's budget.
    const appid = fast && scope.startsWith('[') ? JSON.parse(scope)[1] : null
    const key = JSON.stringify(appid ? [appid, kind] : [selfId, scope, kind])
    const limit = fast && kind !== 'announces' ? 4 : 1
    const queue = this._queues.get(key) || { tasks: new Set(), waiting: [[], [], []], running: 0, turns: 0, order: 0 }
    this._queues.set(key, queue)
    // Pace starts, not completions. Select priority after waiting so a foreground
    // operation can overtake a long batch. Every eighth slot admits the oldest.
    const pump = async () => {
      if (queue.pumping) return
      queue.pumping = true
      try {
        while (queue.running < limit && queue.waiting.some(list => list.length)) {
          if (this._requestTimes.has(key)) {
            const delay = this._requestTimes.get(key) + (fast ? 50 : 2000) - Date.now()
            if (delay > 0) await sleep(delay)
          }
          const lanes = queue.waiting.filter(list => list.length)
          const lane = ++queue.turns % 8 ? lanes.at(-1) : lanes.reduce((a, b) => a[0].order < b[0].order ? a : b)
          const item = lane.shift()
          try { item.check?.() } catch (error) { item.reject(error); continue }
          this._requestTimes.set(key, Date.now())
          queue.running++
          item.resolve()
        }
      } finally { queue.pumping = false }
    }
    const run = Promise.resolve().then(async () => {
      const retries = Number.isInteger(options.retries) ? Math.max(0, options.retries) : RETRIES
      for (let attempt = 0; attempt <= retries; attempt++) {
        options.check?.()
        await new Promise((resolve, reject) => {
          const priority = [0, 1, 2].includes(options.priority) ? options.priority : 2
          queue.waiting[priority].push({ resolve, reject, check: options.check, order: ++queue.order })
          void pump()
        })
        let delay
        try {
          options.check?.()
          return await request()
        } catch (err) {
          if (err?.code === 'QQBOT_GROUP_CHANGED' || err?.name === 'AbortError' || err?.code === 'ERR_CANCELED') throw err
          if (attempt >= retries || groupAbsent(finalApiCode(privateErrorContext(err).response, { group: groupOpenid }))) throw err
          delay = rateLimited(err) ? 60000 : serverError(apiCode(errorInfo(err))) ? apiBackoff(attempt) : 2000
          globalThis.Bot?.makeLog?.('info', `[群接口重试] ${kind} ${groupOpenid} 等待 ${delay} 毫秒后重试（${attempt + 1}/${retries}）`, selfId)
        } finally {
          queue.running--
          void pump()
        }
        await sleep(delay)
      }
    })
    const tracked = run.finally(() => {
      queue.tasks.delete(tracked)
      if (!queue.tasks.size) this._queues.delete(key)
    })
    queue.tasks.add(tracked)
    return tracked
  }

  async requestEndpoint (selfId, groupOpenid, kind, request, options) {
    const { current, scope } = this._refreshContext(selfId, groupOpenid, options?.isCurrent)
    const order = this.captureGroupSend()
    let response
    try {
      response = await this._request(selfId, groupOpenid, kind, request, options)
      return response
    } catch (error) {
      response = privateErrorContext(error).response
      throw error
    } finally {
      // A missing resource on a member/approval endpoint may be the user or
      // application. Only group-wide reads can establish loss from that code.
      const groupRead = ['announces', 'join_request_list', 'restrict_chat_setting'].includes(kind) && !options?.memberOperation
      const code = response?.data && finalApiCode(response, { group: groupOpenid, matchesTarget: item =>
        item.member_openid == null && item.user_openid == null && item.openid == null && item.join_request_id == null })
      if (scope && (!options?.scope || options.scope === scope) && groupAbsent(code) &&
          (groupRead || ![11255, 40011028].includes(code))) {
        const valid = () => current() && !(this._presence.get(refreshKey(keyOf(selfId, groupOpenid), scope)) > order)
        // Preserve the original API refusal for callers even if persistence
        // fails. setRobotMembership retains the failed transition for retry.
        await this._applyGroupLoss(selfId, groupOpenid, response, valid).catch(error => {
          globalThis.Bot?.makeLog?.('warn', `[群关系复核] ${groupOpenid} 离群保存失败（${code}）${error?.code || ''}`, selfId)
        })
      }
    }
  }

  _runRefresh (key, current, task) {
    const active = this._refreshing.get(key)
    if (active?.current()) return active.promise
    const running = Promise.resolve().then(task)
    const entry = { current, promise: running }
    this._refreshing.set(key, entry)
    running.finally(() => {
      if (this._refreshing.get(key) === entry) this._refreshing.delete(key)
    }).catch(() => {})
    return running
  }

  _currentMembership (key, epoch, scope = accountScope(key.split(':', 1)[0])) {
    if (this._membershipEpoch(key, scope) !== epoch) return false
    if (epoch) return epoch.present !== false
    return membershipFor(this._data.get(key), scope)?.present !== false
  }

  _refreshContext (selfId, groupOpenid, isCurrent = () => true) {
    const key = keyOf(selfId, groupOpenid)
    const bot = globalThis.Bot?.[selfId], sdk = bot?.sdk, generation = bot?.connectionGeneration
    const signal = sdk?._sessionLifecycle?.signal
    const scope = getQQBotAccountScope(selfId, bot), epoch = this._membershipEpoch(key, scope)
    const revision = bot?.readOnlyRevision
    const sameOwner = () => this._currentMembership(key, epoch, scope) && globalThis.Bot?.[selfId] === bot &&
      bot?.sdk === sdk && bot?.connectionGeneration === generation && getQQBotAccountScope(selfId, bot) === scope &&
      sdk?._sessionLifecycle?.signal === signal && !signal?.aborted && !bot?.disabledRuntime
    const interrupted = () => bot?.readOnlyMode || bot?.readOnlyRevision !== revision
    const current = () => sameOwner() && !interrupted() && isCurrent()
    const check = () => {
      if (!current()) throw Object.assign(new Error('机器人或群成员状态已变更，请重新查询'), { code: 'QQBOT_GROUP_CHANGED' })
    }
    const requestGroup = async (endpoint, request, label = endpoint === 'info' ? '查询群资料' : '查询群机器人状态') => {
      check()
      const owner = outboundHistoryReceipt.getStore()
      const checkAccount = () => { check(); owner?.checkAccount?.() }
      let response
      try {
        response = await outboundHistoryReceipt.run({ ...owner, checkAccount }, () => request ? request() : sdk.request.get(`/v2/groups/${groupOpenid}/${endpoint}`))
        return response
      } catch (error) {
        response = privateErrorContext(error).response
        throw error
      } finally {
        const data = response?.data
        const ok = confirmedQQBotData(response) && (data.group_openid === undefined || data.group_openid === groupOpenid) &&
          (endpoint !== 'info' || normalizeInfo(data) !== null) &&
          (endpoint !== 'bot_state' || (validBotState(data) && (!label.startsWith('主动') || typeof data.allow_proactive_msg === 'boolean')))
        const status = Number(response?.status) || '未收到响应'
        const code = [data?.err_code, data?.code].map(Number).find(value => Number.isSafeInteger(value) && value > 0)
        const detail = ok ? groupQuerySummary(endpoint, data) : code ? `错误码 ${code}` : ''
        globalThis.Bot?.makeLog?.('info', `[${label}] ${groupOpenid} ${ok ? '成功' : '失败'} HTTP ${status} (${endpoint}) ${detail}`, selfId)
      }
    }
    // Freeze the event versions before entering either refresh queue. A
    // response can still fill fields untouched by concurrent gateway events.
    const events = () => this._data.get(key)?.group_state_events?.[scope]
    let baseline = events()
    const acceptWrite = () => { baseline = events() }
    const changed = (field, resolved = false) => {
      const latest = events()
      if (latest?.[field] !== baseline?.[field]) {
        // Identifying the bot promotes an existing target-specific stamp.
        // It is still the event that preceded this request.
        if (baseline?.provisional && !latest?.provisional && latest?.[field]?.stream) {
          // Role notices share one target-specific clock for both fields.
          if (field === 'member_role' || field === 'admin_permissions') {
            return !Object.keys(baseline.provisional.roles || {}).some(key => baseline[key] === latest[field])
          }
          return !Object.values(baseline).some(stamp => stamp.field === field && sameRobotEvent(stamp, latest[field]))
        }
        return true
      }
      if (resolved || !latest?.provisional || latest.provisional === baseline?.provisional) return false
      // Without an identity in the response every provisional target is still
      // possible. Preserve new event fields until the bot is identified.
      return Object.entries(latest).some(([key, stamp]) => stamp.field === field && stamp !== baseline?.[key])
    }
    return { current, check, requestGroup, scope, changed, acceptWrite, readOnlyInterrupted: () => sameOwner() && interrupted(),
      canReport: () => sameOwner() && !bot?.readOnlyMode && isCurrent() }
  }

  _unsavedRefresh (selfId, groupOpenid, type, err) {
    // Direct callers still receive a diagnostic on their own copy. Never
    // persist a local write failure as an error returned by the QQ endpoint.
    const row = this.getGroup(selfId, groupOpenid) || { self_id: String(selfId), group_openid: groupOpenid }
    row[type] = { ...row[type], error: { ...errorInfo(err), source: 'storage' } }
    return row
  }

  async _refreshInfo (selfId, groupOpenid, request, { current, check, requestGroup, scope, priority }) {
    const key = keyOf(selfId, groupOpenid)
    const countKey = JSON.stringify([key, scope])
    // Independent callers can overlap the shared request. Order responses
    // before touching the member window, including its unsaved checkpoints.
    const requests = this._infoRequests.get(countKey) || { active: new Set() }
    this._infoRequests.set(countKey, requests)
    const version = this._stateRead(selfId, groupOpenid, scope)
    const relevant = () => current() && !version.newer('group_member_num')
    const finished = Promise.withResolvers()
    const read = { current: relevant, promise: finished.promise }
    requests.active.add(read)
    let calibrated, saving = false
    try {
      check()
      let requestedAt
      const result = await this._request(selfId, groupOpenid, 'info', () => {
        version.start()
        requestedAt = Date.now()
        read.inFlight = true
        return requestGroup('info', request)
      }, { scope, check, priority })
      read.inFlight = false
      if (!current()) return null
      const payload = groupPayload(result, groupOpenid)
      const info = normalizeInfo(payload)
      if (!info) throw new Error('官方群资料为空，未确认查询结果')
      // Field versions decide what to write. The caller still needs a receipt
      // for the fields in this response, even if a newer read wrote them first.
      const nameReceived = info.group_name_received
      const receivedCount = knownCount(payload.group_member_num)
      const memberCount = relevant() ? receivedCount : null
      // A valid response confirms presence immediately. Only a saved field
      // can supersede another request's value in the write queue.
      version.acceptPresence()
      const sample = { start: Math.floor(requestedAt / 1000) * 1000, end: Math.floor(Date.now() / 1000) * 1000 + 1000 }
      const covered = new Map()
      if (memberCount !== null) {
        // Freeze at the response boundary, before waiting for disk. Covered
        // events certify only the count, not the other member writes.
        calibrated = this._memberCounts.get(countKey)
        if (!calibrated) {
          const epoch = this._membershipEpoch(key, scope)
          const previous = this.peekInfo(selfId, groupOpenid)
          const basis = { epoch, scope, saved: 0, events: new Map(), calibrating: 0 }
          calibrated = { basis, revision: 0, count: hasCountBaseline(previous) ? knownCount(previous.group_member_num) : 0 }
          this._memberCounts.set(countKey, calibrated)
        }
        calibrated.basis.calibrating++
        for (const event of calibrated.basis.events.values()) {
          addMemberCheckpoint(covered, event)
          if (event.overlapAt >= sample.start && event.overlapAt < sample.end) sample.overlapAt = event.overlapAt
        }
      }
      let appliedCount = false, applied = false
      saving = true
      const write = this._update(selfId, groupOpenid, row => {
        if (!current()) return null
        // A count-only sample cannot supersede a name, and vice versa. Test
        // again inside the write queue in case a newer sample arrived there.
        const previous = scopedValue(row, scope, 'info')
        const owner = info.owner_openid
        for (const field of Object.keys(info)) if (version.newer(field)) delete info[field]
        // A late response may fill the union ID for the same saved owner.
        if (info.owner_union_openid && version.newer('owner_openid') && (!owner || owner.toUpperCase() !== previous?.owner_openid?.toUpperCase())) {
          delete info.owner_union_openid
        }
        appliedCount = memberCount !== null && !version.newer('group_member_num')
        if (!appliedCount && !Object.keys(info).length) return null
        applied = true
        if (info.owner_openid && info.owner_openid.toUpperCase() !== previous?.owner_openid?.toUpperCase() && !info.owner_union_openid && !version.newer('owner_union_openid')) {
          info.owner_union_openid = undefined
        }
        return { ...scopedPatch(row, scope, { info: { group_name: '', ...previous, ...info, group_openid: groupOpenid,
          group_member_num: appliedCount ? memberCount : previous?.group_member_num ?? 0,
          group_member_num_known: appliedCount || hasCountBaseline(previous),
          ...(!version.newer('info') && { fetched_at: now(), error: null }) } }), last_seen_at: now(),
          ...(appliedCount && { member_count_as_of: { ...row.member_count_as_of, [scope]: sample } }),
          // A crash may precede the window commit. A covered event will no
          // longer enter applyMemberDelta, so persist the obligation here too.
          ...(appliedCount && sample.overlapAt != null && queueRefreshPatch(row, scope, 'info', { reason: 'member_replay' })),
          ...(appliedCount && covered.size && { member_count_checkpoint: saveMemberCheckpoints(row.member_count_checkpoint, covered) }) }
      }, () => {
        version.commitInfo(info, appliedCount)
        if (!appliedCount) return
        const { basis, revision } = calibrated
        if (basis.invalid || !this._currentMembership(key, basis.epoch, scope)) return
        basis.saved = Math.max(basis.saved, revision)
        // Reapply arrivals after the response in order. A leave clamped at
        // zero on the old baseline can still decrement the official count.
        calibrated.count = memberCount
        for (let change = calibrated; change.next; change = change.next) {
          const replay = coveredReplay(basis.events.get(change.next.revision), sample)
          change.next.count = replay ? change.count : memberCountInRange(change.count + change.next.delta)
        }
      }, Boolean(covered.size))
      requests.latestWrite = write
      await write
      saving = false
      // 只等待本次落盘期间同群已入队的资料写入。独立查询失败时仍可使用本次已提交的字段。
      const queued = requests.latestWrite
      if (queued !== write) await Promise.allSettled([queued])
      if (!current()) return null
      if (applied) this._syncMemberCount(selfId, groupOpenid)
      // A robot join need not be followed by a message. Seed the public key
      // so the scoped Map can project profile and bot state as they arrive.
      const bot = globalThis.Bot?.[selfId], contacts = bot?.gl
      const contactId = `${selfId}${bot?.adapter?.sep || ':'}${groupOpenid}`
      if (applied && scope && contacts && (!contacts.accountScope || contacts.accountScope === scope) &&
          this.peekGroup(selfId, groupOpenid)?.robot_present === true && !contacts.has(contactId)) {
        try {
          await contacts.set(contactId, { ...this.peekInfo(selfId, groupOpenid), group_id: contactId, group_openid: groupOpenid })
        } catch (error) { globalThis.logger?.warn?.('[QQBot-Plugin] 更新群联系人失败', error.message) }
        if (!current()) return null
      }
      const resultRow = this.getGroup(selfId, groupOpenid)
      if (!resultRow?.info) return null
      resultRow.info.group_name_received = nameReceived
      resultRow.info.group_member_num_received = receivedCount !== null
      return resultRow
    } catch (err) {
      const valid = () => current() && !version.newer('info')
      if (!valid()) return null
      if (saving) return this._unsavedRefresh(selfId, groupOpenid, 'info', err)
      const response = privateErrorContext(err).response
      if (version.newer('presence') && groupAbsent(finalApiCode(response, { group: groupOpenid }))) return null
      if (await this._applyGroupLoss(selfId, groupOpenid, response, valid)) return this.getGroup(selfId, groupOpenid)
      const error = errorInfo(err)
      await this._update(selfId, groupOpenid, row => valid() ? scopedPatch(row, scope, { info: { ...scopedValue(row, scope, 'info'), error } }) : null)
      return valid() ? this.getGroup(selfId, groupOpenid) : null
    } finally {
      version.finish()
      requests.active.delete(read)
      if (!requests.active.size) this._infoRequests.delete(countKey)
      finished.resolve()
      if (calibrated) {
        const { basis } = calibrated
        const pending = this._memberCounts.get(countKey)
        const uncertain = this._unverifiedLevelWrites.has(key) || this._unverifiedJsonWrite?.changes?.has(key)
        if (--basis.calibrating === 0 && !uncertain && pending?.basis === basis && pending.revision <= basis.saved) this._memberCounts.delete(countKey)
      }
    }
  }

  refreshInfo (selfId, groupOpenid, request, context = {}) {
    const independent = !context.requestGroup && context.isCurrent
    if (!context.requestGroup) context = this._refreshContext(selfId, groupOpenid, context.isCurrent)
    const task = () => this._refreshInfo(selfId, groupOpenid, request, context)
    // Use the same turn as _runRefresh so the call order is preserved.
    if (independent) return Promise.resolve().then(task)
    return this._runRefresh(`${refreshKey(keyOf(selfId, groupOpenid), context.scope)}:info`, context.current, task)
  }

  // Ordinary refreshes and proactive checks share the same HTTP snapshots.
  // Number each actual dispatch (including a queued retry), independently of
  // event timestamps. Keep the field versions only while requests overlap.
  // A send can outlive all concurrent reads. Keep the last accepted dispatch
  // order per scoped group even after the temporary read queue is released.
  captureGroupSend () { return this._stateOrder }

  _stateRead (selfId, group, scope) {
    const key = refreshKey(keyOf(selfId, group), scope)
    const reads = this._stateRequests.get(key) || { active: 0, latest: 0, fields: {} }
    this._stateRequests.set(key, reads)
    reads.active++
    let order = 0
    const newer = field => (field === 'presence' ? this._presence.get(key) : field ? reads.fields[field] : reads.latest) > order
    const mark = field => {
      if (newer(field)) return
      if (field === 'presence') {
        this._presence.set(key, order)
        this._presenceAt.set(key, Date.now())
      }
      else reads.fields[field] = order
    }
    return {
      start: () => { order = ++this._stateOrder },
      newer,
      acceptPresence: () => mark('presence'),
      commitInfo (info, appliedCount) {
        mark('info')
        for (const field of Object.keys(info)) if (info[field] !== undefined) mark(field)
        if (appliedCount) mark('group_member_num')
      },
      accept (data) {
        if (!validBotState(data)) return
        mark('presence')
        // Even a rejected permission list can report a conflict. Older reads
        // may still fill cached fields, but cannot settle that newer doubt.
        if (data.admin_permissions !== undefined) mark('removal_check')
        reads.latest = Math.max(reads.latest, order)
        for (const field of ['member_openid', 'joined_at', 'member_role', 'allow_proactive_msg', 'recv_msg_setting', 'admin_permissions']) {
          if (newer(field)) continue
          if (field === 'admin_permissions' ? validPermissionSnapshot(data[field]) || data.member_role === 'member' : data[field] != null) {
            reads.fields[field] = order
          }
        }
      },
      finish: () => { if (!--reads.active) this._stateRequests.delete(key) }
    }
  }

  async _refreshBotState (selfId, groupOpenid, request, { current, check, requestGroup, scope, changed, priority, observe }) {
    let read, saving = false
    try {
      check()
      const result = await this._request(selfId, groupOpenid, 'bot_state', () => {
        read ??= this._stateRead(selfId, groupOpenid, scope)
        read.start()
        return requestGroup('bot_state', request)
      }, { scope, check, priority })
      if (!current()) return null
      const data = groupPayload(result, groupOpenid)
      if (!validBotState(data)) throw new Error('bot_state 响应缺少有效身份或主动消息权限')
      read.accept(data)
      saving = true
      await this._update(selfId, groupOpenid, row => current() ? this._botStatePatch(row, scope, data, changed, read) : null)
      saving = false
      if (!current()) return null
      const resultRow = this.getGroup(selfId, groupOpenid)
      // An intervening event may have supplied a newer role. Only the
      // response itself can confirm that this query returned one.
      resultRow.bot_state.member_role_received = data.member_role !== undefined
      observe?.(data, read)
      return resultRow
    } catch (err) {
      if (!current() || read?.newer()) return null
      if (saving) return this._unsavedRefresh(selfId, groupOpenid, 'bot_state', err)
      const response = privateErrorContext(err).response
      if (read?.newer('presence') && groupAbsent(finalApiCode(response, { group: groupOpenid }))) return null
      if (await this._applyGroupLoss(selfId, groupOpenid, response, current)) return this.getGroup(selfId, groupOpenid)
      const error = errorInfo(err)
      await this._update(selfId, groupOpenid, row => current() && !read?.newer() ? this._botStateError(row, scope, error, changed) : null)
      if (!current()) return null
      const resultRow = this.getGroup(selfId, groupOpenid)
      resultRow.bot_state = { ...resultRow.bot_state, member_role_received: false, error }
      return resultRow
    } finally {
      read?.finish()
    }
  }

  _botStateError (row, scope, error, changed) {
    if (changed('member_role') || changed('allow_proactive_msg') || changed('proactive_unavailable') || changed('recv_msg_setting') || changed('provisional') ||
      Object.keys(row.group_state_events?.[scope] || {}).some(key => key.startsWith('permission:') && changed(key))) return null
    const previous = scopedValue(row, scope, 'bot_state')
    return scopedPatch(row, scope, { bot_state: { ...previous, member_role_received: false, account_scope: scope, error } })
  }

  _botStatePatch (row, scope, data, changed, read) {
    if (read?.newer()) {
      data = { ...data }
      for (const field of Object.keys(data)) if (read.newer(field)) delete data[field]
    }
    // A local failure has no gateway sequence. Exclude just the older toggle
    // before merging the snapshot, including its provisional rollback point.
    if (changed('proactive_unavailable')) data = { ...data, allow_proactive_msg: undefined }
    let previous = scopedValue(row, scope, 'bot_state') || {}
    const saved = row.group_state_events?.[scope]
    let clocks = saved
    if (saved?.provisional && typeof data.member_openid === 'string' && data.member_openid.trim()) {
      const resolved = resolveGroupStateIdentity(saved, previous, data.member_openid, changed)
      previous = resolved.state
      clocks = resolved.clocks
      changed = resolved.changed
    }
    const state = normalizeState(data, previous)
    if (clocks?.provisional) clocks = updateProvisionalState(clocks, data, state, previous, changed)
    if (changed('member_role')) {
      state.member_role = previous.member_role
      state.member_openid = previous.member_openid
    }
    if (changed('recv_msg_setting')) state.recv_msg_setting = previous.recv_msg_setting
    if (changed('allow_proactive_msg')) {
      state.allow_proactive_msg = previous.allow_proactive_msg
      state.allow_proactive_msg_known = previous.allow_proactive_msg_known
      if (previous.proactive_unavailable) state.proactive_unavailable = true
      else delete state.proactive_unavailable
    }
    if (changed('admin_permissions') || read?.newer('admin_permissions')) state.admin_permissions = previous.admin_permissions
    else if (previous.admin_permissions && state.admin_permissions !== previous.admin_permissions) {
      const permissions = new Map(state.admin_permissions.map(item => [item.permission, item]))
      for (const item of previous.admin_permissions) {
        if (changed(`permission:${item.permission}`)) permissions.set(item.permission, item)
      }
      state.admin_permissions = [...permissions.values()]
    }
    const receivedPermissions = data.admin_permissions !== undefined && !read?.newer('removal_check') && !changed('admin_permissions') &&
      !changed('permission:remove_member') && !changed('empty_changes') && !read?.newer('admin_permissions')
    recordRemovalPermission(state, previous, receivedPermissions ? Date.now() : null,
      receivedPermissions && !validPermissionSnapshot(data.admin_permissions))
    const error = state.proactive_unavailable ? previous.error : state.member_role === 'member' ? { message: '不是管理员', at: now() } : null
    const received = changed('member_role') || read?.newer('member_role') ? previous.member_role_received : data.member_role !== undefined
    const patch = scopedPatch(row, scope, { bot_state: { ...state, member_role_received: received, account_scope: scope, fetched_at: now(), error } })
    // Retire only the work covered by this response. A newer snapshot request
    // still needs its own HTTP read, even if the earlier one succeeded.
    const permissionsReceived = validPermissionSnapshot(data.admin_permissions) || data.member_role === 'member'
    if (clocks?.recheck && state.member_openid && (!clocks.recheck.snapshot || (permissionsReceived && !changed('recheck')))) {
      clocks = { ...clocks }
      delete clocks.recheck
    }
    if (clocks !== saved) patch.group_state_events = { ...row.group_state_events, [scope]: clocks }
    return patch
  }

  refreshBotState (selfId, groupOpenid, request, context = this._refreshContext(selfId, groupOpenid)) {
    return this._runRefresh(`${refreshKey(keyOf(selfId, groupOpenid), context.scope)}:bot_state`, context.current, () => this._refreshBotState(selfId, groupOpenid, request, context))
  }

  async refreshBotStateSnapshot (selfId, groupOpenid) {
    // The caller needs evidence from a read started for this check. Use the
    // same limiter and merge clocks, without joining an older background read.
    const context = this._refreshContext(selfId, groupOpenid)
    const { scope, current, changed } = context
    let sample
    context.observe = (data, read) => {
      const { received, snapshot } = permissionSnapshot(data)
      const events = this._data.get(keyOf(selfId, groupOpenid))?.group_state_events?.[scope]
      // 本次响应会清理已完成的复核，只有新增或替换的待办才表示还有更新的通知。
      const newerRecheck = events?.recheck && changed('recheck')
      const superseded = Object.keys(snapshot).filter(field => read.newer(field) || changed(field) ||
        (field === 'member_openid' && changed('member_role')) ||
        (field === 'allow_proactive_msg' && changed('proactive_unavailable')) ||
        (field === 'admin_permissions' && (changed('empty_changes') || newerRecheck ||
          Object.keys(events || {}).some(key => key.startsWith('permission:') && changed(key)))))
      sample = { received, snapshot, superseded, fetchedAt: Date.now() }
    }
    const row = await this._refreshBotState(selfId, groupOpenid, undefined, context)
    const state = current() ? row?.bot_state || clone(this.peekBotState(selfId, groupOpenid, scope)) : null
    if (!sample || !state) return { ok: false, ...permissionSnapshot(), state, superseded: [], fetchedAt: null }
    return { ok: true, ...sample, state }
  }

  async _applyGroupLoss (selfId, group, response, current) {
    if (!response?.data) return false
    const code = finalApiCode(response, { group })
    if (!groupAbsent(code) || !current() || !accountScope(selfId) || !this.isRobotPresent(selfId, group)) return false
    const scope = accountScope(selfId)
    const clear = async () => {
      const runtime = globalThis.Bot?.[selfId]
      if (runtime?.gml && accountScope(selfId) === scope) await this.clearUnavailableMembers?.(selfId, runtime, group)
    }
    // No synthetic gateway frame, invitation or DAU. The new epoch immediately
    // invalidates outstanding calls, including a late successful bot_state.
    const saved = await this.setRobotMembership(selfId, group, false, apiMeaning(code), undefined, clear, undefined, undefined, code)
    if (saved) globalThis.Bot?.makeLog?.('info', `[群关系复核] 群 ${group} 已失效（${code}），停止本周期发送`, selfId)
    return Boolean(saved)
  }

  async applySendFailure (selfId, group, response, { isCurrent = () => true, started = Date.now(), request, sendOrder } = {}) {
    response = privateErrorContext(response).response || response
    const code = finalApiCode(response, { group })
    if (!code) {
      const raw = apiCode(response?.data)
      if (groupAbsent(raw) || [40034105, 40034146].includes(raw)) return { ok: false, stale: true }
      return
    }
    const epoch = this.membershipEpoch(selfId, group)
    if (groupAbsent(code) && epoch?.retryLoss && isCurrent()) return { removed: Boolean(await epoch.retryLoss()) }
    const { current, scope } = this._refreshContext(selfId, group, isCurrent)
    if (!scope && current() && groupAbsent(code)) {
      return { removed: await this.markProactiveUnavailable(selfId, group, apiMeaning(code), { epoch, isCurrent: current }) }
    }
    if (!scope || !current()) return
    if (groupAbsent(code)) {
      if (this._presence.get(refreshKey(keyOf(selfId, group), scope)) > sendOrder) {
        globalThis.Bot?.makeLog?.('info', `[群关系复核] 群 ${group} 已有较新的在群记录，忽略迟到的离群回执（${code}）`, selfId)
        return { ok: false, stale: true }
      }
      return { removed: await this._applyGroupLoss(selfId, group, response, current) }
    }
    if (code === 40034105) {
      // A send refusal is not a fresh permission snapshot. Query first, even
      // when the previous successful refresh is still within its cooldown.
      return this.recheckProactiveState(selfId, group, request, { isCurrent: current })
    }
    if (code !== 40034146 || dayEnd(started) <= Date.now()) return
    const limit = { code, observed_at: started, expires_at: dayEnd(started) }
    await this._update(selfId, group, row => {
      if (!current() || limit.expires_at <= Date.now()) return null
      const previous = scopedValue(row, scope, 'bot_state')
      return scopedPatch(row, scope, { bot_state: { ...previous, account_scope: scope, proactive_limit: limit } })
    })
    if (current()) globalThis.Bot?.makeLog?.('info', `[群主动发送] 群 ${group} 今日主动消息已达上限（${code}）`, selfId)
    return { limited: true }
  }

  async recheckProactiveState (selfId, groupOpenid, request, { isCurrent = () => true } = {}) {
    const { current, check, requestGroup, scope, changed, acceptWrite } = this._refreshContext(selfId, groupOpenid, isCurrent)
    const read = this._stateRead(selfId, groupOpenid, scope)
    const valid = () => current() && !changed('allow_proactive_msg') && !changed('proactive_unavailable')
    try {
      if (!valid()) return { ok: false, stale: true }
      const response = await this._request(selfId, groupOpenid, 'bot_state', () => {
        read.start()
        return requestGroup('bot_state', request, '主动消息复核群机器人状态')
      }, { retries: 0, scope, check })
      if (!valid()) return { ok: false, stale: true }
      const data = groupPayload(response, groupOpenid)
      if (!validBotState(data)) throw new Error('bot_state 响应缺少有效身份或主动消息权限')
      // Our own write may replace provisional stamps. Advance this request's
      // baseline at commit, inside the write queue, never past another update.
      read.accept(data)
      const cached = await this._update(selfId, groupOpenid, row => valid() ? this._botStatePatch(row, scope, data, changed, read) : null, acceptWrite)
      if (!valid() || read.newer('allow_proactive_msg')) return { ok: false, stale: true }
      // A role confirms membership, but cannot authorize a retry using an old toggle.
      if (typeof data.allow_proactive_msg !== 'boolean') {
        return { ok: false, confirmedRejection: false, error: errorInfo(new Error('bot_state 响应缺少主动消息权限')) }
      }
      return { ok: true, state: cached.bot_state }
    } catch (err) {
      const error = errorInfo(err)
      // The stored diagnostic omits pending flags, including nested ones.
      const { response } = privateErrorContext(err)
      // Keep legacy 11255 + 40011028, including nested pending-state checks.
      const code = finalApiCode(response, { group: groupOpenid })
      const confirmedRejection = response?.status != null && !!code
      const disabled = confirmedRejection && code === 40034105
      const stale = () => !valid() || read.newer(disabled ? 'allow_proactive_msg' : groupAbsent(code) ? 'presence' : undefined)
      if (stale()) return { ok: false, stale: true }
      if (disabled) read.accept({ allow_proactive_msg: false })
      if (confirmedRejection && groupAbsent(code) && await this._applyGroupLoss(selfId, groupOpenid, response, valid)) {
        return { ok: false, error, confirmedRejection, removed: true }
      }
      await this._update(selfId, groupOpenid, row => {
        if (stale()) return null
        if (disabled) {
          const previous = scopedValue(row, scope, 'bot_state')
          const state = { ...previous, account_scope: scope, error, allow_proactive_msg: false, allow_proactive_msg_known: true }
          const patch = scopedPatch(row, scope, { bot_state: state })
          const saved = row.group_state_events?.[scope]
          const clocks = saved?.provisional ? updateProvisionalState(saved, { allow_proactive_msg: false }, state, previous || {}) : saved
          patch.group_state_events = { ...row.group_state_events, [scope]: { ...clocks, proactive_unavailable: { at: now() } } }
          return patch
        }
        return this._botStateError(row, scope, error, changed)
      }, () => { if (disabled) acceptWrite() })
      return stale() ? { ok: false, stale: true } : { ok: false, error, confirmedRejection, ...(disabled && { disabled: true }) }
    } finally {
      read.finish()
    }
  }

  async applyGroupStateEvent (selfId, groupOpenid, eventName, payload, { scope, stream, seq, at, isCurrent = () => true, replay, replayBusiness = false } = {}) {
    if (!scope || !stream || !Number.isSafeInteger(seq) || seq < 0 || !payload || !groupOpenid ||
      (payload.group_openid && payload.group_openid !== groupOpenid)) return false
    const key = keyOf(selfId, groupOpenid), epoch = this._membershipEpoch(key, scope)
    const active = () => isCurrent() && accountScope(selfId) === scope && this._currentMembership(key, epoch, scope)
    if (!active()) return false
    const event = { scope, stream, seq, at: at || Number(payload.timestamp) * 1000, replay, replayBusiness: replayBusiness === true }
    if (!Number.isFinite(event.at) || event.at <= 0) return false
    let result
    await this._update(selfId, groupOpenid, row => {
      if (!active() || epoch?.pending) return null
      const membership = membershipFor(row, scope)
      const previous = scopedValue(row, scope, 'bot_state'), saved = row.group_state_events?.[scope]
      result = mergeGroupStateEvent(eventName, payload, event, membership?.event, previous, saved)
      if (!result || result.dispatchOnly) return null
      if (result.state && !result.clocks.provisional) {
        const key = 'permission:remove_member', delta = result.clocks[key]
        if (eventName === 'GROUP_BOT_PERMISSION_CHANGE' && delta !== saved?.[key]) {
          const changes = payload.changes.filter(item => item?.permission === 'remove_member')
          recordRemovalPermission(result.state, previous, event.at, changes.length !== 1)
        } else if (eventName === 'GROUP_MEMBER_ROLE_CHANGE') {
          // The role snapshot may have arrived behind a newer per-item delta.
          const kept = delta && (delta.stream === event.stream ? event.seq <= delta.seq :
            event.at < delta.at || (event.at === delta.at && (event.replay || delta.earlier?.includes(event.stream))))
          recordRemovalPermission(result.state, previous, kept ? null : event.at,
            !kept && !validPermissionSnapshot(payload.admin_permissions))
        }
      }
      // A current gateway notice also supersedes earlier HTTP absence claims.
      this._presence.set(refreshKey(key, scope), ++this._stateOrder)
      this._presenceAt.set(refreshKey(key, scope), Date.now())
      // Persist the obligation with the event receipt. The normal scheduler
      // may be waiting for a previous request, or lose its session entirely.
      if (result.recheck) {
        const snapshot = eventName === 'GROUP_MEMBER_ROLE_CHANGE' || eventName === 'GROUP_BOT_PERMISSION_CHANGE'
        if (snapshot || !result.clocks.recheck) result.clocks.recheck = { reason: eventName, snapshot }
      }
      return {
        group_state_events: { ...row.group_state_events, [scope]: result.clocks },
        ...(result.state && scopedPatch(row, scope, { bot_state: result.state }))
      }
    }, undefined, true)
    if (!result || !active()) return false
    if (result.recheck) {
      // A query started before this notice cannot fill its missing snapshot.
      // Wait for that request to retire before coalescing the new refreshes.
      const lane = `${refreshKey(key, scope)}:bot_state`
      const older = this._pending.get(lane) || this._refreshing.get(lane)
      const refresh = () => active() && this._data.get(key)?.group_state_events?.[scope]?.recheck && this.scheduleRefresh(selfId, groupOpenid, eventName,
        { info: false, botState: true, force: true, isCurrent: active })
      if (older?.current()) void older.promise.then(refresh, refresh)
      else void refresh()
    }
    return true
  }

  async markProactiveUnavailable (selfId, groupOpenid, reason, { epoch = this.membershipEpoch(selfId, groupOpenid), isCurrent = () => true } = {}) {
    const key = keyOf(selfId, groupOpenid), scope = accountScope(selfId)
    const active = () => isCurrent() && scope === accountScope(selfId) && this._currentMembership(key, epoch, scope)
    let applied = false
    await this._update(selfId, groupOpenid, current => {
      if (!active()) return null
      applied = true
      const previous = scopedValue(current, scope, 'bot_state')
      const state = {
        ...previous, account_scope: scope,
        allow_proactive_msg: false,
        allow_proactive_msg_known: false,
        proactive_unavailable: true,
        error: { ...previous?.error, message: String(reason || '机器人非群成员'), at: now() }
      }
      const patch = scopedPatch(current, scope, { bot_state: state })
      const saved = current.group_state_events?.[scope]
      const clocks = saved?.provisional ? updateProvisionalState(saved, { allow_proactive_msg: false }, state, previous || {}) : { ...saved }
      // Keep the gateway receipt intact. A fresh object also distinguishes
      // repeated local failures in the same millisecond.
      clocks.proactive_unavailable = { at: state.error.at }
      patch.group_state_events = { ...current.group_state_events, [scope]: clocks }
      return patch
    })
    return applied && active()
  }

  _membershipPatch (row, { present, reason, scope }) {
    const limit = scopedValue(row, scope, 'bot_state')?.proactive_limit
    return {
      robot_present: present,
      robot_membership_scope: scope,
      info: { ...scopedValue(row, scope, 'info'), group_member_num: null, group_member_num_known: false },
      bot_state: {
        ...normalizeState(),
        ...(limit?.expires_at > Date.now() && { proactive_limit: limit }),
        account_scope: scope,
        proactive_unavailable: !present,
        error: present ? null : { message: reason, at: now() }
      },
      ...(!present && !scope && { pending_refresh: null })
    }
  }

  getPriorInvite (selfId, groupOpenid, event) {
    if (!event?.scope) return
    const saved = membershipFor(this._data.get(keyOf(selfId, groupOpenid)), event.scope)
    if (sameRobotEvent(saved?.event, event)) return saved.priorInvite
  }

  async flushRobotInvites (selfId, group, scope, store, through) {
    const key = keyOf(selfId, group), lane = refreshKey(key, scope)
    const write = (this._inviteWrites.get(lane) || Promise.resolve()).catch(() => {}).then(async () => {
      const membership = membershipFor(this._data.get(key), scope)
      const pending = membership?.pendingInvites || []
      const end = through ? pending.findIndex(item => sameRobotEvent(item.event, through)) + 1 : pending.length
      if (!end) return false
      for (const { event, operator, present, dismiss, timestamp, priorInvite } of pending.slice(0, end)) {
        if (event.scope !== scope || scope !== accountScope(selfId)) throw new Error('群邀请所属账号环境已变化')
        if (priorInvite?.event.scope === scope) await store.recordGroupAdd(selfId, priorInvite.operator, group, priorInvite.event.at, priorInvite.event, scope)
        if (present) await store.recordGroupAdd(selfId, operator, group, timestamp, event, scope)
        else if (dismiss) await store.recordGroupDismiss(selfId, group, timestamp, event, scope)
        else await store.recordGroupDel(selfId, operator, group, timestamp, event, scope)
        // Retire only the committed head. Membership can advance during I/O.
        await this._update(selfId, group, row => {
          const saved = membershipFor(row, scope)
          if (!sameRobotEvent(saved?.pendingInvites?.[0]?.event, event)) return null
          const next = { ...saved, pendingInvites: saved.pendingInvites.slice(1) }
          if (!next.pendingInvites.length) delete next.pendingInvites
          return { robot_memberships: { ...row.robot_memberships, [scope]: next } }
        }, undefined, true)
      }
      if (!through || end > 1) globalThis.Bot?.makeLog?.('info', `已补记群邀请变动 ${group}，共${end}条`, selfId)
      return true
    })
    this._inviteWrites.set(lane, write)
    try { return await write } finally { if (this._inviteWrites.get(lane) === write) this._inviteWrites.delete(lane) }
  }

  _installMembershipEpoch (selfId, groupOpenid, epoch) {
    const key = keyOf(selfId, groupOpenid), { scope } = epoch
    if (!this._robotEpoch.has(key)) this._robotEpoch.set(key, new Map())
    this._robotEpoch.get(key).set(scope, epoch)
    this._invalidateMemberCount(key, scope)
    this._syncMemberCount(selfId, groupOpenid)
    const baseKey = refreshKey(key, scope)
    for (const kind of ['info', 'bot_state']) {
      this._pending.delete(`${baseKey}:${kind}`)
      this._refreshing.delete(`${baseKey}:${kind}`)
      this._lastRefresh.delete(`${baseKey}:${kind}`)
    }
  }

  async _commitMembershipBatch (changes, publish) {
    if (!changes.size) return
    const applied = () => { for (const commit of publish.values()) commit() }
    try {
      if (this._db) await this._db.db.batch(Array.from(changes, ([key, value]) => ({ type: 'put', key: `group:${key}`, value })), { sync: true })
      else await this._saveJson(changes, true)
    } catch (error) {
      if (this._db) for (const [key, value] of changes) this._unverifiedLevelWrites.set(key, { value, afterSave: publish.get(key) })
      else if (this._unverifiedJsonWrite?.changes === changes) this._unverifiedJsonWrite.afterSave = applied
      throw error
    }
    for (const [key, value] of changes) this._data.set(key, value)
    applied()
  }

  // A legacy failure is a local observation, never a new gateway event or API
  // response. Commit one batch before publishing epochs or clearing members.
  async releaseAnnouncementLosses (selfId, scope, targets, job, current, profile) {
    const keys = targets.map(t => keyOf(selfId, t.openid))
    const check = () => {
      if (!scope || scope !== accountScope(selfId) || !current()) throw Error('本地解除任务已暂停')
    }
    check()
    const profiles = await Promise.all(targets.map((t, i) => {
      const epoch = this._membershipEpoch(keys[i], scope)
      return !epoch?.pending && this._currentMembership(keys[i], epoch, scope) ? profile(t.openid) : null
    }))
    return this._withLegacyWrite(keys, async () => {
      check()
      const changes = new Map(), publish = new Map(), cleanup = []
      const outcomes = targets.map((target, i) => {
        const { openid, version, startedAt, code } = target
        const key = keys[i], row = this._data.get(key) || {}, prior = membershipFor(row, scope)
        const epoch = this._membershipEpoch(key, scope), event = epoch?.event || prior?.event
        if (epoch?.pending || version !== JSON.stringify([event?.stream, event?.seq, event?.at])) return 'skipped'
        if (!this._currentMembership(key, epoch, scope)) {
          // A crash can follow the group commit but precede the job checkpoint.
          if (prior?.announcementLoss?.job !== job) return 'skipped'
          cleanup.push(i)
          return 'removed'
        }
        const observed = profiles[i], info = scopedValue(row, scope, 'info'), state = scopedValue(row, scope, 'bot_state')
        if (![40011026, 40011028].includes(code) || !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
            !this.isKnownGroup(selfId, openid, scope, observed?.account_scopes?.includes(scope))) return 'uncertain'
        const clocks = Object.values(row.group_state_events?.[scope] || {})
        const dates = [info?.fetched_at, state?.fetched_at, observed?.last_seen_at, observed?.latest, observed?.lastMessage]
        const newer = at => {
          if (!at) return false
          const time = /^\d+$/.test(at) ? Number(at) * (Number(at) < 1e10 ? 1000 : 1) : Date.parse(at)
          return !Number.isFinite(time) || time >= startedAt
        }
        if (this._presenceAt.get(refreshKey(key, scope)) >= startedAt || event?.at >= startedAt ||
            clocks.some(c => c?.at >= startedAt) || dates.some(newer)) return 'retained'
        const next = { present: false, scope, event, pending: false, reason: `旧版群公告失败记录（${code}）` }
        const { info: oldInfo, bot_state, ...patch } = this._membershipPatch(row, next)
        const memberships = { ...row.robot_memberships }
        const previousScope = row.robot_membership_scope || row.robot_membership_event?.scope
        if (previousScope) memberships[previousScope] ??= membershipFor(row, previousScope)
        memberships[scope] = { present: false, event, announcementLoss: { code, startedAt, job },
          ...(prior?.pendingInvites?.length && { pendingInvites: prior.pendingInvites }) }
        const events = { ...row.group_state_events }
        delete events[scope]
        changes.set(key, { ...row, self_id: String(selfId), group_openid: openid, ...patch, ...pendingPatch(row, scope, null),
          ...scopedPatch(row, scope, { info: oldInfo, bot_state }), robot_memberships: memberships,
          robot_membership_event: event, group_state_events: events })
        publish.set(key, () => {
          if (this._membershipEpoch(key, scope) === epoch) this._installMembershipEpoch(selfId, openid, next)
        })
        cleanup.push(i)
        return 'removed'
      })
      await this._commitMembershipBatch(changes, publish)
      for (const i of cleanup) {
        check()
        const group = targets[i].openid
        const runtime = globalThis.Bot[selfId]
        if (this.isRobotPresent(selfId, group, scope)) outcomes[i] = 'skipped'
        else if (runtime.gml) await this.clearUnavailableMembers?.(selfId, runtime, group)
      }
      return outcomes
    })
  }

  setRobotMembership (selfId, groupOpenid, present, reason = '', event, clearMembers, inviter, accounting, lossCode) {
    if (!selfId || !/^[a-f0-9]{32}$/i.test(String(groupOpenid || ''))) return Promise.resolve(null)
    const key = keyOf(selfId, groupOpenid)
    const scope = event?.scope || accountScope(selfId)
    const saved = membershipFor(this._data.get(key), scope)?.event
    const previous = this._membershipEpoch(key, scope)
    const latest = previous?.event || saved
    const precedes = previous => event && previous?.scope === event.scope && (previous.stream === event.stream
      ? event.seq < previous.seq
      : event.at && previous.at && (event.at < previous.at || (event.replay && event.at === previous.at)))
    if (precedes(latest)) return Promise.resolve(false)
    if (sameRobotEvent(saved, event) && !this._unverifiedLevelWrites.has(key) && !this._unverifiedJsonWrite?.changes?.has(key)) return Promise.resolve(null)
    const checkpoint = event && { scope: event.scope, stream: event.stream, seq: event.seq, at: event.at }
    const epoch = { present, event: checkpoint, scope, pending: true, reason: reason || '机器人已离开群聊' }
    if (present && checkpoint && inviter) epoch.invite = { operator: inviter, event: checkpoint }
    if (!present && checkpoint) {
      if (previous?.present) epoch.priorInvite = previous.invite
      else if (sameRobotEvent(previous?.event, checkpoint)) epoch.priorInvite = previous.priorInvite
    }
    this._installMembershipEpoch(selfId, groupOpenid, epoch)
    const save = () => this._update(selfId, groupOpenid, current => {
      // 有序号的变动按入队顺序记账。尚未开始清理就离群时也需保留邀请记录。
      if (!checkpoint && (!epoch.pending || this._membershipEpoch(key, scope) !== epoch)) return null
      const stored = membershipFor(current, scope)?.event
      if (precedes(stored)) {
        this._robotEpoch.get(key).delete(scope)
        return null
      }
      if (sameRobotEvent(stored, event)) {
        epoch.pending = false
        return null
      }
      const { info, bot_state, ...patch } = this._membershipPatch(current, epoch)
      const memberships = { ...current.robot_memberships }
      const legacyScope = current.robot_membership_scope || current.robot_membership_event?.scope
      if (legacyScope) memberships[legacyScope] ??= membershipFor(current, legacyScope)
      // Membership and invitation accounting commit separately. Only accepted
      // transitions enter the queue; a stale replay cannot append to it.
      const prior = memberships[scope]
      if (!present && checkpoint && !previous && prior?.present && sameRobotEvent(prior.event, prior.invite?.event)) {
        epoch.priorInvite = prior.invite
      }
      const pendingInvites = [...(prior?.pendingInvites || [])]
      if (checkpoint && accounting) {
        const priorInvite = epoch.priorInvite
        pendingInvites.push({ present, event: checkpoint, operator: inviter, ...accounting,
          ...(priorInvite && !pendingInvites.some(item => sameRobotEvent(item.event, priorInvite.event)) && { priorInvite }) })
      }
      if (scope) memberships[scope] = { present, event: checkpoint, ...(pendingInvites.length && { pendingInvites }), ...(epoch.invite && { invite: epoch.invite }),
        ...(epoch.priorInvite && { priorInvite: epoch.priorInvite }) }
      // A fresh join can be the first evidence that the previous stay ended.
      const next = { ...patch, ...pendingPatch(current, scope, null), ...scopedPatch(current, scope, { info, bot_state }), robot_memberships: memberships, robot_membership_event: checkpoint }
      if (lossCode) {
        // Preserve the last real event watermark against replay after restart.
        memberships[scope].event = next.robot_membership_event = stored
        bot_state.error.err_code = lossCode
      }
      // A join invalidates the previous cycle's business receipts. Keep the
      // prior streams only for the ambiguous second shared with the new join.
      const clocks = current.group_state_events?.[scope]
      if (clocks && checkpoint) {
        const retired = new Set(stored && stored.at === checkpoint.at ? [...(clocks.retired || []), stored.stream] : [])
        for (const stamp of Object.values(clocks)) {
          if (!stamp.stream || stamp.at !== checkpoint.at) continue
          retired.add(stamp.stream)
          for (const stream of stamp.earlier || []) retired.add(stream)
        }
        retired.delete(checkpoint.stream)
        next.group_state_events = { ...current.group_state_events, [scope]: { retired: [...retired] } }
      } else if (clocks) {
        next.group_state_events = { ...current.group_state_events }
        delete next.group_state_events[scope]
      }
      return clearMembers ? clearMembers().then(() => checkpoint || this._membershipEpoch(key, scope) === epoch ? next : null) : next
    }, () => {
      epoch.pending = false
      delete epoch.retryLoss
    }, Boolean(checkpoint || lossCode)).then(value => this._membershipEpoch(key, scope) === epoch ? value : false)
    if (!lossCode) return save()
    // There is no gateway event to replay for HTTP losses. Retry only this
    // epoch's local write, rebuilding its patch against the latest saved row.
    let writing
    epoch.retryLoss = () => {
      if (!epoch.pending || this._membershipEpoch(key, scope) !== epoch) return Promise.resolve(false)
      writing ??= save().catch(error => {
        globalThis.Bot?.makeLog?.('info', `[群关系复核] 群 ${groupOpenid} 离群状态暂未保存，保留待办：${error.message}`, selfId)
        throw error
      }).finally(() => { writing = undefined })
      return writing
    }
    return epoch.retryLoss()
  }

  async claimRobotJoinNotice (selfId, groupOpenid, event, isCurrent) {
    // A prepared notice has never been handed to the sender. A cold replay
    // can take it over even if the disk went offline throughout release.
    // Legacy receipts have no flag and remain final.
    const { scope, stream, seq } = event
    const prepared = { scope, stream, seq, pending: true }
    const eligible = current => {
      const membership = membershipFor(current, scope)
      return isCurrent() && membership?.present && sameRobotEvent(membership.event, event)
    }
    let reserved = false
    await this._update(selfId, groupOpenid, current => {
      const prior = current.robot_join_notices?.[scope] || current.robot_join_notice
      if (!eligible(current) || (sameRobotEvent(prior, event) && prior.pending !== true)) return null
      reserved = true
      const notices = { ...current.robot_join_notices }
      if (current.robot_join_notice?.scope) notices[current.robot_join_notice.scope] ??= current.robot_join_notice
      return { robot_join_notice: prepared, robot_join_notices: { ...notices, [scope]: prepared } }
    }, undefined, true)
    if (!reserved) return false
    const receipt = { scope, stream, seq }
    let claimed = false
    if (isCurrent()) await this._update(selfId, groupOpenid, current => {
      if (current.robot_join_notices?.[scope] !== prepared || !eligible(current)) return null
      claimed = true
      return { robot_join_notice: receipt, robot_join_notices: { ...current.robot_join_notices, [scope]: receipt } }
    }, undefined, true)
    if (claimed && isCurrent()) return true
    // The caller has not received the claim, so neither send could have started.
    await this.releaseRobotJoinNotice(selfId, groupOpenid, event, claimed ? receipt : prepared)
    return false
  }

  async releaseRobotJoinNotice (selfId, groupOpenid, event, releasing) {
    const release = () => this._update(selfId, groupOpenid, current => {
      const notices = { ...current.robot_join_notices }
      const notice = notices[event.scope] || current.robot_join_notice
      if (!sameRobotEvent(notice, event) || (releasing && notice !== releasing)) return null
      releasing = notice
      delete notices[event.scope]
      return {
        robot_join_notices: notices,
        ...(sameRobotEvent(current.robot_join_notice, event) && { robot_join_notice: null })
      }
    }, undefined, true)
    // Neither send started. Retry the durable release once for cold replay,
    // but still report the interrupted dispatch so the gateway replays it.
    try { await release() } catch (error) {
      if (!releasing?.pending) await release()
      throw error
    }
  }

  async refreshGroup (selfId, groupOpenid, options = {}) {
    const context = this._refreshContext(selfId, groupOpenid, options.isCurrent)
    const info = options.info !== false && this.refreshInfo(selfId, groupOpenid, options.infoRequest, context)
    const state = options.botState !== false && this.refreshBotState(selfId, groupOpenid, options.botStateRequest, context)
    return this._refreshResult(selfId, groupOpenid, context.current, info, state)
  }

  async _refreshResult (selfId, groupOpenid, current, info, state, entries) {
    // The batch owns both endpoint slots until both writes have settled.
    let results = await Promise.allSettled([info, state])
    // A read-only interruption may settle one endpoint before recovery can
    // attach its replacement. Do not keep a finished batch waiting for READY.
    if (entries?.some(entry => entry?.recovery)) {
      results = await Promise.allSettled(entries.map(entry => entry?.recovery || entry?.promise))
    }
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
    const [profile, robot] = results.map(result => result.value)
    // An expired shared request cannot certify a previous cached row.
    if (!current() || (info && !profile) || (state && !robot)) return null
    const row = this.getGroup(selfId, groupOpenid) || (profile || robot ? { self_id: String(selfId), group_openid: groupOpenid } : null)
    // Project the latest values, but certify each endpoint with its own
    // receipt. An unrelated refresh may have finished while its sibling ran.
    if (profile) row.info = { ...row.info, error: profile.info.error, group_name_received: profile.info.group_name_received,
      group_member_num_received: profile.info.group_member_num_received }
    if (robot) row.bot_state = { ...row.bot_state, error: robot.bot_state.error, member_role_received: robot.bot_state.member_role_received }
    return row
  }

  forceRefresh (selfId, groupOpenid, options = {}) {
    return this.scheduleRefresh(selfId, groupOpenid, 'force_refresh', { ...options, force: true, info: options.info !== false, botState: options.botState !== false })
  }

  _finishRefresh (selfId, groupOpenid, scope, type, job, result, keep = false) {
    return this._update(selfId, groupOpenid, row => {
      const previous = pendingRefresh(row, scope)
      if (previous?.jobs?.[type] !== job) return null
      const jobs = { ...previous.jobs }
      const options = { ...previous.options }
      if (!keep) {
        delete jobs[type]
        options[type === 'info' ? 'info' : 'botState'] = false
      }
      // Retire the HTTP job and save its own evidence together. A cached
      // name, role or count cannot certify a sibling after a restart.
      const sync = { ...previous.sync }
      for (const [reason, plan] of Object.entries(sync)) {
        if (plan[type] !== null) continue
        const receipt = manualReceipt(type, result)
        if (!receipt || (type === 'info' && !receipt.group_name_received && !(reason === 'manual_all' && receipt.group_member_num_received))) {
          delete sync[reason]
        } else sync[reason] = { ...plan, [type]: receipt }
      }
      return pendingPatch(row, scope, options.info || options.botState || Object.keys(sync).length ? { ...previous, options, jobs, sync } : null)
    }, undefined, Boolean(pendingRefresh(this._data.get(keyOf(selfId, groupOpenid)) || {}, scope)?.sync))
  }

  async commitRefreshSync (selfId, group, scope, reason, { recordGroup, contacts }, check, token) {
    const pending = row => pendingRefresh(row, scope)
    const live = () => pending(this._data.get(keyOf(selfId, group)) || {})?.sync?.[reason]
    const plan = live()
    if (!plan || plan.token !== token || plan.info === null || plan.bot_state === null) return false
    const advance = recorded => this._update(selfId, group, row => {
      const previous = pending(row), entry = previous?.sync?.[reason]
      if (entry?.token !== token) return null
      const sync = { ...previous.sync }
      if (recorded) sync[reason] = { ...entry, recorded: true }
      else delete sync[reason]
      return pendingPatch(row, scope, previous.options.info || previous.options.botState || Object.keys(sync).length ? { ...previous, sync } : null)
    }, undefined, true)
    const run = async () => {
      check()
      const entry = live()
      if (entry?.token !== token) return
      const current = () => {
        check()
        if (live()?.token !== token || scope !== accountScope(selfId) || !this.isRobotPresent(selfId, group, scope)) throw Error('群资料刷新已失效')
      }
      current()
      const cached = this.getGroup(selfId, group)
      if (entry.info) {
        if (!cached.info) throw Error('群资料已失效')
        Object.assign(cached.info, entry.info, { error: null })
        if (!entry.recorded) {
          await recordGroup(selfId, group, { ...cached.info, account_scope: scope }, current)
          if (reason !== 'manual_single_info') await advance(true)
          current()
        }
      }
      if (reason !== 'manual_single_info') {
        const runtime = globalThis.Bot[selfId], gl = contacts || runtime.gl
        if (!gl?.set || (gl.accountScope && gl.accountScope !== scope)) throw Error('群联系人尚未就绪')
        const key = `${selfId}${runtime.adapter?.sep || ':'}${group}`
        const old = gl.get?.(key) || {}
        if (entry.bot_state) {
          if (!cached.bot_state) throw Error('群身份已失效')
          Object.assign(cached.bot_state, entry.bot_state, { error: cached.bot_state.member_role === 'member' ? { message: '不是管理员' } : null })
        }
        await gl.set(key, { ...old, ...cached.info, group_id: key, group_openid: group, bot_state: cached.bot_state || old.bot_state || null })
        current()
      }
      await advance(false)
      return true
    }
    // READY, read-only recovery and the original command can all finish on
    // the same turn. Share one commit, including a failed attempt.
    let writing = this._manualSync.get(token)
    if (!writing) {
      writing = Promise.resolve().then(run)
      this._manualSync.set(token, writing)
      writing.finally(() => this._manualSync.delete(token)).catch(() => {})
    }
    return writing
  }

  scheduleRefresh (selfId, groupOpenid, reason = '', options = {}) {
    if (this._maintenanceClosing || this._sealed) return Promise.resolve(null)
    if (!selfId || !groupOpenid) return Promise.resolve(null)
    const context = this._refreshContext(selfId, groupOpenid, options.isCurrent)
    context.priority = /^(manual_(info|single_info|bot_state|all)|full_groups|message|missing_member_openid)$/.test(reason) ? 0
      : /^(GROUP_|group_add|member_replay|resume|receive_setting)/.test(reason) ? 1 : 2
    const { current, scope } = context
    const baseKey = refreshKey(keyOf(selfId, groupOpenid), scope)
    if (!current()) return Promise.resolve(null)
    const nowMs = Date.now()
    const manual = options.sync && manualProfiles.has(reason) && {
      reason, token: `${baseKey}:${Date.now()}:${Math.random()}`,
      info: null, bot_state: reason === 'manual_all' ? null : false
    }
    const registrations = []
    const register = (row, type, job) => {
      const previous = pendingRefresh(row, scope)?.sync?.[reason]
      const plan = manual && (options.recovering && previous ? previous : manual)
      if (plan) options.sync.token = plan.token
      return queueRefreshPatch(row, scope, type, job, previous?.token === plan?.token ? null : plan)
    }
    const schedule = (type, enabled, refresh) => {
      if (!enabled) return null
      const key = `${baseKey}:${type}`
      const pending = this._pending.get(key)
      if (pending?.current()) {
        if (manual) registrations.push(this._update(selfId, groupOpenid, row => {
          if (pendingRefresh(row, scope)?.jobs?.[type] !== pending.job) return null
          return register(row, type, pending.job)
        }, undefined, true))
        return pending
      }
      const last = this._lastRefresh.get(key)
      if (!options.force && last?.current() && nowMs - last.at < TTL) return null
      const job = { reason }
      // A manual command can join an automatic refresh at either the save
      // or HTTP stage. Keep its original reason (especially member_replay)
      // and hand the same endpoint's recovery receipt to every waiter.
      const ownerCurrent = options.isOwnerCurrent || (/^(manual_|full_groups$|group_add$)/.test(reason) ? null : options.isCurrent)
      const interrupted = () => context.readOnlyInterrupted() && ownerCurrent?.() !== false
      const entry = { selfId, current, scope, groupOpenid, type, job, interrupted }
      // Keep a link for the sibling's remaining lifetime without retaining a
      // command or connection indefinitely in a persisted pending row.
      this._refreshWaiters.set(job, new WeakRef(entry))
      let priorSample, failed = false, result
      const task = this._update(selfId, groupOpenid, row => {
        if (!current() && !interrupted()) return null
        priorSample = row.member_count_as_of?.[scope]
        return register(row, type, job)
      }, undefined, Boolean(manual))
        .then(async () => {
          if (!current()) return null
          // A forced refresh supersedes any earlier cooldown. The pending
          // entry already coalesces concurrent callers while the result saves.
          this._lastRefresh.delete(key)
          result = await refresh()
          const error = result?.[type]?.error
          if (error?.source === 'storage') throw new Error(`群资料保存失败 (${type})：${error.message}`)
          if (result && current()) this._lastRefresh.set(key, { current, at: nowMs })
          return result
        })
        .catch(err => {
          failed = true
          globalThis.logger?.warn?.('群资料刷新失败:', reason, err.message)
          throw err
        })
        .finally(async () => {
          if (this._pending.get(key)?.promise === task) this._pending.delete(key)
          if (interrupted()) {
            if (pendingRefresh(this._data.get(keyOf(selfId, groupOpenid)) || {}, scope)?.jobs?.[type] === job) {
              globalThis.Bot?.makeLog?.('info', `只读中断群资料刷新，保留待办 ${groupOpenid} (${type})`, selfId)
              if (entry.resumeAfterSave) entry.recovery = entry.resumeAfterSave()
            }
            return
          }
          if (failed || (!current() && options.isCurrent?.() !== false)) return
          // A successful name-only response still carries the cached count.
          // Only a newly committed sample certifies the member refresh.
          const saved = this._data.get(keyOf(selfId, groupOpenid))
          if (type === 'info' && job.reason === 'member_replay' && saved?.member_count_as_of?.[scope] === priorSample) {
            if (pendingRefresh(saved || {}, scope)?.jobs?.info === job) globalThis.Bot?.makeLog?.('info', `未取得有效群人数，保留复核待办 ${groupOpenid}`, selfId)
            if (pendingRefresh(saved || {}, scope)?.sync) await this._finishRefresh(selfId, groupOpenid, scope, type, job, result, true)
            return
          }
          await this._finishRefresh(selfId, groupOpenid, scope, type, job, result)
        })
        .then(result => entry.recovery || result)
      entry.promise = task
      this._pending.set(key, entry)
      return entry
    }
    const info = schedule('info', options.info !== false, () => this.refreshInfo(selfId, groupOpenid, options.infoRequest, context))
    const state = schedule('bot_state', options.botState !== false, () => this.refreshBotState(selfId, groupOpenid, options.botStateRequest, context))
    if (!info && !state) return Promise.resolve(this.getGroup(selfId, groupOpenid))
    const canReport = () => (info?.recovery || state?.recovery) ? context.canReport() : current()
    const result = this._refreshResult(selfId, groupOpenid, canReport, info?.promise, state?.promise, [info, state])
    const combined = registrations.length ? Promise.allSettled([result, ...registrations]).then(results => {
      const failed = results.find(item => item.status === 'rejected')
      if (failed) throw failed.reason
      return results[0].value
    }) : result
    return combined.catch(error => {
      if (options.failOnError) throw error
      return !options.force && current() ? this.getGroup(selfId, groupOpenid) : null
    })
  }

  async resumePending (selfId, refreshTargets, fullGroupTargets, invites, sync) {
    const { scope, current } = this._refreshContext(selfId, '')
    const jobs = []
    for (const [key, epochs] of this._robotEpoch) {
      const epoch = epochs.get(scope)
      if (current() && key.startsWith(`${selfId}:`) && epoch?.retryLoss) jobs.push(epoch.retryLoss())
    }
    // Share each target lookup within this recovery, but do not let a failed
    // or slow enumeration hold up unrelated endpoints or member rechecks.
    const targets = new Map()
    const lookup = (label, load) => {
      if (!targets.has(label)) targets.set(label, Promise.resolve().then(load).then(rows => new Set(rows)).catch(error => {
        globalThis.Bot?.makeLog?.('info', `恢复群资料刷新时读取${label}失败，保留相关待办：${error.message}`, selfId)
        return new Set()
      }))
      return targets.get(label)
    }
    // Both HTTP callbacks can see the completed pair in the same recovery.
    // Share even a fast failure until the next recovery attempt.
    const publications = new Map()
    const publish = async group => {
      if (!sync || !current()) return
      const pending = pendingRefresh(this._data.get(keyOf(selfId, group)) || {}, scope)
      for (const [reason, plan] of Object.entries(pending?.sync || {})) {
        if (plan.info === null || plan.bot_state === null) continue
        if (reason !== 'manual_single_info' && refreshTargets &&
          !(await lookup('手动刷新目标', async () => (await refreshTargets(scope)).map(item => item.openid))).has(group)) continue
        if (!publications.has(plan.token)) {
          publications.set(plan.token, this.commitRefreshSync(selfId, group, scope, reason, sync, () => {
            if (!current()) throw Error('群资料恢复所属账号环境已失效')
          }, plan.token))
        }
        await publications.get(plan.token)
      }
    }
    const resume = async (group, type, job, reason = job?.reason) => {
      if (!current()) return
      const writer = this._pending.get(`${refreshKey(keyOf(selfId, group), scope)}:${type}`)
      if (writer?.resumeAfterSave && writer.job !== job) return
      if (reason === 'full_groups') {
        if (!(await lookup('全量记录', () => fullGroupTargets?.(scope))).has(group)) return
      } else if (refreshTargets && /^manual_/.test(reason) && !(type === 'info' && job?.reason === 'manual_single_info')) {
        // Only batch commands derive their targets from the saved group list.
        if (!(await lookup('手动刷新目标', async () => (await refreshTargets(scope)).map(item => item.openid))).has(group)) return
      }
      // Recheck the exact endpoint after enumeration: its sibling may have
      // finished, the group may have rejoined or a newer job may own it.
      const live = pendingRefresh(this._data.get(keyOf(selfId, group)) || {}, scope)
      const info = type === 'info'
      if (!current() || !live || live.jobs?.[type] !== job || live.options?.[info ? 'info' : 'botState'] === false) return
      // R87 retired an endpoint without keeping its receipt. Recheck the
      // missing half once if only one legacy manual_all job survived.
      const legacy = sync && !live.sync && manualProfiles.has(reason)
      const missing = info ? 'bot_state' : 'info'
      const both = Boolean(reason === 'manual_all' && !live.jobs?.[missing] && (legacy || live.sync?.manual_all?.[missing] === null))
      const result = await this.scheduleRefresh(selfId, group, reason || 'resume', {
        info: info || both, botState: !info || both, force: true, recovering: true, sync: legacy ? {} : null
      })
      await publish(group)
      return result
    }
    // Recovery can run before the initial _save publishes its row. Hand the
    // missed endpoint back to its writer without awaiting a blocked write.
    for (const entry of this._pending.values()) {
      if (String(entry.selfId) !== String(selfId) || entry.scope !== scope || !entry.interrupted()) continue
      const { groupOpenid, type, job } = entry
      const pending = pendingRefresh(this._data.get(keyOf(selfId, groupOpenid)) || {}, scope)
      if (pending?.jobs?.[type] !== job) entry.resumeAfterSave = () => resume(groupOpenid, type, job)
    }
    for (const item of this._data.values()) {
      if (item.self_id !== String(selfId)) continue
      if (invites && membershipFor(item, scope)?.pendingInvites?.length) {
        jobs.push(this.flushRobotInvites(selfId, item.group_openid, scope, invites()).catch(error => {
          globalThis.Bot?.makeLog?.('info', `群邀请变动暂未补记，保留待办 ${item.group_openid}：${error.message}`, selfId)
        }))
      }
      const pending = pendingRefresh(item, scope)
      const recheck = item.group_state_events?.[scope]?.recheck
      if (recheck) {
        // The notice already committed a recheck, even if the scheduler's
        // own pending row is still being written. One read satisfies both.
        const writer = this._refreshWaiters.get(pending?.jobs?.bot_state)?.deref() || this._pending.get(`${refreshKey(keyOf(selfId, item.group_openid), scope)}:bot_state`)
        const recovery = this.scheduleRefresh(selfId, item.group_openid, recheck.reason, { info: false, botState: true, force: true })
          .then(async result => { await publish(item.group_openid); return result })
        if (writer?.interrupted()) {
          writer.resumeAfterSave = null
          writer.recovery = recovery
        }
        jobs.push(recovery)
      }
      if (!pending) continue
      if (sync && pending.sync) jobs.push(publish(item.group_openid))
      for (const [type, flag] of [['info', 'info'], ['bot_state', 'botState']]) {
        if (pending.options?.[flag] === false || (recheck && type === 'bot_state')) continue
        const job = pending.jobs?.[type]
        const writer = this._refreshWaiters.get(job)?.deref() || this._pending.get(`${refreshKey(keyOf(selfId, item.group_openid), scope)}:${type}`)
        const recovery = resume(item.group_openid, type, job, job?.reason || pending.reason)
        // Link only the exact interrupted job, before target enumeration or
        // the new HTTP request can outlive the original command.
        if (writer?.job === job && writer?.interrupted()) writer.recovery = recovery
        jobs.push(recovery)
      }
    }
    const results = await Promise.allSettled(jobs)
    for (const result of results) if (result.status === 'rejected') {
      globalThis.Bot?.makeLog?.('warn', `群资料恢复未完成，保留待办（${result.reason?.code || result.reason?.name || '未知错误'}）`, selfId)
    }
    return results
  }

  recordTrigger (selfId, groupOpenid, type) {
    if (!selfId || !groupOpenid) return
    const key = refreshKey(keyOf(selfId, groupOpenid), accountScope(selfId))
    if (type === 'at' || type === 'full' || type === 'member') this._presenceAt.set(key, Date.now())
    const counters = this._counters.get(key) || { at: 0, full: 0, member: 0, bot: 0 }
    counters[type] = (Number(counters[type]) || 0) + 1
    this._counters.set(key, counters)
    const limit = type === 'full' ? 200 : type === 'member' ? 20 : type === 'bot' ? 10 : 20
    if (counters[type] !== 1 && counters[type] % limit !== 0) return
    this.scheduleRefresh(selfId, groupOpenid, `${type}:${counters[type]}`, { info: true, botState: type === 'full' })
  }

  async listMemberCountRank (selfId, limit = 0, observed = []) {
    const scope = accountScope(selfId), groups = new Set(observed)
    for (const item of this._data.values()) {
      if (item.self_id === String(selfId) && (!scope || this.isKnownGroup(selfId, item.group_openid, scope))) groups.add(item.group_openid)
    }
    const list = [...groups].map(group_openid => this.peekGroup(selfId, group_openid) || { group_openid })
      .filter(item => item.robot_present !== false)
      .sort((a, b) => (b.info?.group_member_num ?? -1) - (a.info?.group_member_num ?? -1))
    return (Number(limit) > 0 ? list.slice(0, Number(limit)) : list).map(clone)
  }

  async flush () {
    const writes = [...this._updateQueues.values(), this._jsonWriteQueue]
    if (this._maintenanceClosing) await Promise.all(writes)
    else await Promise.allSettled(writes)
    const jobs = []
    for (const epochs of this._robotEpoch.values()) for (const epoch of epochs.values()) if (epoch.retryLoss) jobs.push(epoch.retryLoss())
    const failures = (await Promise.allSettled(jobs)).filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), `${failures.length} 个群的离群状态未保存`)
    if (this._unverifiedJsonWrite) await this._reconcileJsonWrite()
    if (this._db) await Promise.all([...this._unverifiedLevelWrites.keys()].map(key => this._reconcileLevelWrite(key)))
  }

  async close () {
    const pending = this._maintenanceClosing ? [...this._pending.values()] : []
    await Promise.allSettled([...[...this._queues.values()].flatMap(queue => [...queue.tasks]), ...this._updateQueues.values(),
      ...[...this._refreshing.values(), ...pending].map(entry => entry.promise)])
    await this.flush()
    if (this._db) {
      try { await this._db.close() } catch (error) { if (this._maintenanceClosing) throw error }
      this._db = null
    }
    this._data.clear()
    this._legacyGroups = {}
    this._queues.clear()
    this._requestTimes.clear()
    this._pending.clear()
    this._refreshing.clear()
    this._infoRequests.clear()
    this._stateRequests.clear()
    this._presence.clear()
    this._presenceAt.clear()
    this._lastRefresh.clear()
    this._counters.clear()
    this._updateQueues.clear()
    this._robotEpoch.clear()
    this._memberCounts.clear()
    this._ready = false
  }
}

export default new GroupInfoStore()
