import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotJoinRequest')
const pluginPath = join(dirname(fileURLToPath(import.meta.url)), '..')
const LEVEL_DATA_DIR = join(pluginPath, 'db', 'joinRequest')
const JSON_VERSION = 1
const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 500
// The largest remaining request is not a safe allocator after a clear.
const ORDER_KEY = 'meta:next-order'
const JSON_IMPORTED = 'meta:json-imported'
const CLEAR_KEY = 'meta:join-clear-v1'
const CLEAR_PAGE = 126
const yieldClear = () => new Promise(resolve => setTimeout(resolve, 0))

function joinImportConflict () {
  return Object.assign(new Error('加群申请存储含有互相冲突的记录或无效的本地序号，请核对原始数据后再启用审批'), { code: 'QQBOT_JOIN_IMPORT_CONFLICT' })
}

function nowIso () { return new Date().toISOString() }

function exists (path) {
  try { fs.accessSync(path); return true } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

function logError (...args) {
  if (globalThis.logger?.error) globalThis.logger.error(...args)
  else console.error(...args)
}

export function isQQBotJoinRequestId (id) {
  return (typeof id === 'string' && /^[^\s\u0000-\u001f\u007f]+$/u.test(id)) || (Number.isSafeInteger(id) && id > 0)
}

export function joinIdentityConflict (item, group, requestId) {
  if ([item?.group_openid, item?.groupOpenid].some(value => value !== undefined && value !== group)) return '所属群不一致'
  if (requestId !== undefined && [item?.join_request_id, item?.joinRequestId, item?.flag].some(value =>
    value !== undefined && (!isQQBotJoinRequestId(value) || String(value) !== String(requestId)))) return '申请 ID 冲突'
}

function applicantKey (value) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value) ? value.toUpperCase() : ''
}

function rawApplicantAliases (item) {
  return [item?.applicant_openid, item?.member_openid, item?.user_openid, item?.author?.member_openid, item?.author?.user_openid, item?.openid]
}

function joinApplicantAliases (item) {
  return rawApplicantAliases(item).map(applicantKey).filter(Boolean)
}

export function getQQBotJoinApplicant (item) {
  return joinApplicantAliases(item)[0] || ''
}

export function hasConflictingQQBotJoinApplicants (item) {
  return new Set(joinApplicantAliases(item)).size > 1
}

// Gateway events and list responses use different names for the same fields.
// Keep both spellings available without changing the official objects.
export function getQQBotJoinFields (...sources) {
  const values = sources.filter(Boolean)
  const pick = read => {
    for (const row of values) {
      const value = read(row)
      if (value != null && value !== '') return value
    }
  }
  const username = String(pick(row => row.username || row.nickname || row.member_nick || row.author?.username || row.author?.nickname) ?? '')
  const source = pick(row => row.apply_source || row.source || row.join_source) ?? ''
  const verify = pick(row => row.verify_info ?? row.verification_info ?? row.comment ?? row.message ?? row.answer) ?? ''
  const risk = pick(row => row.risk_tips ?? row.risk ?? row.risk_info ?? row.risk_warning ?? row.warning) ?? ''
  const auto = pick(row => autoApproval(row.auto_approved))
  const strategy = pick(row => autoApproval(row.auto_approved)?.strategy_id)
  // A list, passive event and normalized record may carry different aliases.
  // Keep positive evidence until the store starts a different application.
  const bot = values.some(row => row.bot === true || row.bot_account === true)
  return {
    username, nickname: username, union_openid: pick(row => row.union_openid) ?? '',
    apply_at: pick(row => row.apply_at) ?? '', apply_source: source, source,
    invited_by: pick(row => row.invited_by) ?? '', bot_account: bot,
    verify_info: verify, verification_info: verify, risk_tips: risk, risk,
    auto_approved: auto && strategy != null ? { ...auto, strategy_id: strategy } : auto
  }
}

export function formatQQBotJoinSource (source) {
  return source === 'invited' ? '受邀入群' : source === 'self_apply' ? '主动申请' : String(source || '未知')
}

export function formatQQBotJoinStatus (item) {
  if (item.auto_approved) return `已通过（自动审批，策略ID ${item.auto_approved.strategy_id ?? '未提供'}）`
  const labels = { pending: '待处理', approved: '已通过', declined: '已拒绝', unprocessable: '无法处理', invalidated: '已失效', expired: '已过期' }
  return labels[item.status] || item.status || '待处理'
}

function autoApproval (value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
}

function clearJoinUnread (item) {
  item.unread = false
  if (item.is_has_new_join_request) item.is_has_new_join_request = false
  if (item.raw?.is_has_new_join_request) item.raw = { ...item.raw, is_has_new_join_request: false }
}

function applyAutoApproval (item) {
  if (!item.auto_approved) {
    delete item.auto_approved
    if (item.status === 'invalidated' || item.unread === false) clearJoinUnread(item)
    return
  }
  item.status = item.resolution = 'approved'
  clearJoinUnread(item)
  delete item.approval_inflight
}

function canNotify (item) {
  return item?.status === 'pending' || (item?.status === 'approved' && Boolean(item.auto_approved))
}

function clone (value) {
  if (value == null) return value
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function jsonObject (value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  try { return JSON.parse(JSON.stringify(value)) }
  catch { return {} }
}

function mergeJsonObjects (...values) {
  const result = {}
  for (const value of values) {
    for (const [key, next] of Object.entries(jsonObject(value))) {
      const previous = result[key]
      result[key] = previous && typeof previous === 'object' && !Array.isArray(previous) && next && typeof next === 'object' && !Array.isArray(next)
        ? mergeJsonObjects(previous, next)
        : next
    }
  }
  return result
}

function toIso (value, fallback = '') {
  if (value == null || value === '') return fallback
  const numeric = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : NaN
  const date = Number.isFinite(numeric)
    ? new Date(numeric < 10000000000 ? numeric * 1000 : numeric)
    : new Date(value)
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString()
}

export function getQQBotJoinApplicationTime (...sources) {
  for (const source of sources) {
    for (const value of [source?.application_time, source?.apply_at, source?.request_time, source?.timestamp, source?.time]) {
      if (typeof value !== 'string' && typeof value !== 'number') continue
      const text = String(value).trim()
      if (/^\d+$/.test(text)) {
        if (!Number.isSafeInteger(Number(text)) || Number(text) <= 0) continue
      } else {
        // Date.parse normalizes impossible dates (e.g. Feb 31) into March.
        const date = /^(\d{4}-\d{2}-\d{2})(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/.exec(text)
        if (!date || toIso(date[1]).slice(0, 10) !== date[1]) continue
      }
      const time = toIso(text)
      if (Date.parse(time) > 0) return time
    }
  }
  return ''
}

function applicantDigest (item, applicant) {
  return createHash('sha256').update(JSON.stringify([item.self_id, item.group_openid, item.join_request_id, applicant])).digest('hex')
}

function matchesClearedApplicant (item, source, applicant) {
  if (!item.applicant_digest) return true
  if (!applicant) return false
  // Older checkpoints hashed the spelling supplied by QQ. Try that spelling
  // as well as both common cases without retaining a plaintext identifier.
  const candidates = new Set([applicant, applicant.toLowerCase(), ...rawApplicantAliases(source), ...rawApplicantAliases(source.official_payload)])
  for (const value of candidates) {
    if (applicantKey(value) === applicant && applicantDigest(item, value) === item.applicant_digest) return true
  }
  return false
}

function applicationBoundaries (item) {
  // Only a relisting of the same cleared application inherits its date.
  const previous = item.previous_gateway_event
  const checkpoint = item.gateway_event || (previous?.list_boundary ? previous : undefined)
  const at = Math.max(checkpoint?.at || 0, Date.parse(item.application_time) || 0, item.cleared_application_at || 0)
  const replayAt = Math.max(at, item.application_replay_at || 0, item.gateway_event?.replay_at || 0, previous?.at || 0, previous?.replay_at || 0)
  return { at, replayAt }
}

function previousCheckpoint (item) {
  const { at, replayAt } = applicationBoundaries(item)
  return { ...(item.gateway_event || item.previous_gateway_event), at, ...(replayAt > at && { replay_at: replayAt }) }
}

function joinUpdate (source, existing, event, officialList) {
  const previous = existing?.gateway_event || existing?.previous_gateway_event
  const sameStream = event && previous && previous.scope === event.scope && previous.stream === event.stream
  if (sameStream && event.seq <= (previous.through ?? previous.seq)) return 'ignore'
  if ((event || source.request_source === 'event') && [source, source.official_payload, source.official_event?.d].some(item =>
    joinIdentityConflict(item, source.group_openid, source.join_request_id))) {
    return existing && !existing.approval_hidden ? 'conflict' : 'ignore'
  }
  if (!existing) return
  // A later frame may still predate an official list refresh. Candidate
  // backlogs also deliver the same event as live traffic on a new stream.
  const applicationTime = getQQBotJoinApplicationTime(source.official_event?.d || source, source.official_payload)
  const at = Date.parse(applicationTime) || event?.at || 0
  // An earlier applicant's frame fences old replays, but cannot date the
  // replacement. Its first dated frame may simply complete an undated list row.
  const { at: boundary, replayAt } = applicationBoundaries(existing)
  if (officialList) {
    if (at && at < replayAt) throw Object.assign(new Error('官方列表中的申请时间早于现有记录，请重新核对'), { code: 'QQBOT_JOIN_LIST_CHANGED' })
    return boundary && at > boundary ? 'renew' : undefined
  }
  if (!event && source.request_source !== 'event') return boundary && at > boundary ? 'renew' : undefined
  if (at && at < replayAt) return 'ignore'
  // A timestamp on only the incoming frame cannot order two Sessions.
  if (boundary && at > boundary) return 'renew'
  const applicant = getQQBotJoinApplicant(source)
  // A list can see this application before its first gateway frame. The
  // previous stream fences old sequences, but has no receipt for this order.
  const matches = !existing.approval_hidden && applicant && applicant === getQQBotJoinApplicant(existing) && existing.applicant_normalized !== false
  const auto = autoApproval((source.official_event?.d || source.official_payload || source).auto_approved)
  // A repeat can supply a decision that was missing in the first frame. Retain
  // the first event, its business receipt and any completed notification.
  const newDecision = matches && auto && (!existing.auto_approved || (existing.auto_approved.strategy_id == null && auto.strategy_id != null))
  const decision = newDecision && [source, source.official_payload, source.official_event?.d].every(item =>
    joinApplicantAliases(item).every(value => value === applicant)) ? { auto } : undefined
  if (!event) {
    if (matches && existing.passive_received) return decision || 'ignore'
    return
  }
  const firstFrame = matches && existing.request_source === 'active' && canNotify(existing) &&
    !existing.gateway_event && !previous?.list_boundary && !existing.passive_received && !existing.official_event
  // Fill a missing date without replacing the original receipt. For pending
  // gateway requests only an ordered frame can establish this first date.
  const canDate = !firstFrame && (['approved', 'declined', 'unprocessable'].includes(existing.status) || (existing.status === 'pending' && sameStream))
  // A list refresh may already have supplied the date without dating the
  // gateway receipt. Only the original stream can corroborate that date.
  const corroboratesList = sameStream && canNotify(existing) && existing.gateway_event &&
    !previous.at && !previous.dated_seq && at === boundary && applicationTime === existing.application_time
  if ((!boundary || corroboratesList) && applicationTime && event.scope === (approvalScopeOf(existing) || previous?.scope) &&
      [source, source.official_payload, source.official_event?.d].every(item => joinApplicantAliases(item).every(value => value === applicant))) {
    if (matches && canDate) return { applicationTime, ...decision }
    // A clear retains the applicant until an outstanding approval settles, then only its digest.
    const matchesClear = existing.checkpoint_only
      ? existing.applicant_digest && matchesClearedApplicant(existing, source, applicant)
      : existing.approval_hidden && existing.approval_inflight && applicant && applicant === getQQBotJoinApplicant(existing)
    if (matchesClear && sameStream && event.stream && event.scope &&
        Number.isSafeInteger(event.seq) && event.seq > (previous.through ?? previous.seq) &&
        (!source.official_event || source.official_event.s === event.seq)) {
      const payload = source.official_event?.d || source.official_payload || source
      if (getQQBotJoinApplicant(payload) === applicant && getQQBotJoinApplicationTime(payload) === applicationTime) return { applicationTime }
    }
  }
  // A relisting suppresses repeat delivery, but a conflict still blocks approval of that application.
  if (!firstFrame && sameStream && !existing.gateway_event && !previous.list_boundary) return 'ignore'
  if ([source, source.official_payload, source.official_event?.d].some(hasConflictingQQBotJoinApplicants)) {
    return existing.approval_hidden ? 'ignore' : 'conflict'
  }
  if (sameStream && previous.list_boundary) {
    // A relisting only fences the same applicant. Require a fresh list before
    // acting on this order if an independent gateway frame names another user.
    if (!existing.approval_hidden && applicant && applicant !== getQQBotJoinApplicant(existing)) return 'conflict'
    return 'ignore'
  }
  if (firstFrame) return
  if (decision && (sameStream || (at && at === boundary))) return decision
  const sameApplicant = existing.checkpoint_only
    ? matchesClearedApplicant(existing, source, applicant)
    : applicant === getQQBotJoinApplicant(existing)
  if (!at && !boundary && sameStream) return sameApplicant ? 'ignore' : undefined
  if (!at || !sameStream) {
    if (existing.approval_hidden) return 'ignore'
    if (!sameApplicant) return 'conflict'
    if (previous || !at) return 'ignore'
  } else if (sameApplicant) return 'ignore'
}

function clearedJoinCheckpoint (item) {
  const { self_id, group_openid, join_request_id, store_order, approval_scope } = item
  const previous = item.gateway_event || item.previous_gateway_event
  const checkpoint = previousCheckpoint(item)
  const applicant = getQQBotJoinApplicant(item)
  if (!previous && !((checkpoint.at || checkpoint.replay_at) && approvalScopeOf(item))) return
  return { self_id, group_openid, join_request_id, store_order, ...(approval_scope && { approval_scope }),
    ...(item.approval_verified_scope && { approval_verified_scope: item.approval_verified_scope }),
    ...(previous && applicant && { applicant_digest: applicantDigest(item, applicant) }),
    ...(!previous && checkpoint.replay_at && { application_replay_at: checkpoint.replay_at }),
    ...(previous ? { gateway_event: { ...checkpoint, ...(!item.gateway_event && { list_boundary: true }) } } : { cleared_application_at: checkpoint.at }),
    approval_hidden: true, checkpoint_only: true }
}

function clearedJoinRecord (item) {
  if (!item.approval_inflight) return clearedJoinCheckpoint(item) || null
  const { self_id, group_openid, join_request_id, store_order, status, applicant_openid, application_time, application_replay_at,
    approval_inflight, gateway_event, previous_gateway_event, approval_scope, approval_verified_scope } = item
  return { self_id, group_openid, join_request_id, store_order, status, applicant_openid, application_time,
    ...(gateway_event && { gateway_event }), ...(previous_gateway_event && { previous_gateway_event }), ...(approval_scope && { approval_scope }),
    ...(application_replay_at && { application_replay_at }), ...(approval_verified_scope && { approval_verified_scope }),
    approval_inflight: { store_order, ...approval_inflight }, approval_hidden: true, unread: false }
}

// The mutation queue pins the source map until the temporary file is renamed.
// Stream its overlay instead of cloning the map and stringifying it all at once.
async function * clearJson (records, changes, nextOrder) {
  let chunk = `{"version":${JSON_VERSION},"next_order":${nextOrder},"records":[`, separator = '', scanned = 0
  for (const [key, item] of records) {
    if (++scanned % 512 === 0) await yieldClear()
    const next = changes.has(key) ? changes.get(key) : item
    if (!next) continue
    chunk += separator + JSON.stringify(next)
    separator = ','
    if (chunk.length >= 65536) { yield chunk; chunk = '' }
  }
  yield chunk + ']}'
}

function sameApprovalIdentity (previous, next) {
  return previous && previous.store_order === next.store_order && previous.status === next.status &&
    (previous.bot_account === true) === (next.bot_account === true) &&
    (previous.applicant_normalized === false) === (next.applicant_normalized === false) &&
    getQQBotJoinApplicant(previous) === getQQBotJoinApplicant(next)
}

function approvalScopeOf (item) { return item.approval_scope || item.gateway_event?.scope || item.approval_verified_scope }

function legacyRequestId (item) {
  // Never put an official request flag into an archive callback. Some old
  // imports reused a local number across groups.
  return item.order_ambiguous ? `${item.store_order}-${applicantDigest(item, '').slice(0, 24)}` : String(item.store_order)
}

function legacyRequestInfo (item) {
  const { group_openid, application_time, created_at, resolved_at, status, source } = item
  return { id: legacyRequestId(item), group_openid, application_time, created_at, resolved_at, status, source,
    applicant_openid: getQQBotJoinApplicant(item) }
}

// Session sequences, receipt times and replay boundaries cannot order different
// application IDs. Only use the application's own validated QQ date.
function orderedApplication (item) {
  if (!item || item.approval_inflight || item.applicant_normalized === false ||
      (item.status !== 'approved' && item.status !== 'pending')) return
  const aliases = joinApplicantAliases(item), applicant = aliases[0]
  if (!applicant || aliases.some(value => value !== applicant)) return
  const at = Date.parse(getQQBotJoinApplicationTime({ application_time: item.application_time }))
  if (!Number.isFinite(at)) return
  return { item, at, identity: JSON.stringify([item.self_id, item.group_openid, approvalScopeOf(item), applicant]) }
}

function earlierApplication (a, b) {
  return (a.at - b.at || a.item.store_order - b.item.store_order) < 0
}

function notificationNeedsReceipt (record) {
  const event = record?.gateway_event, claim = record?.notification_claim
  if (!event?.tracks_notice) return false
  if (event.notice_after_business) return true
  // Old writers could persist a waiting claim before starting request.group.add.
  return event.notice_ready !== true && claim?.waiting === true && claim.scope === event.scope &&
    claim.stream === event.stream && claim.seq === event.seq
}

class JoinRequestStore {
  constructor () {
    this.type = 'level'
    this._records = new Map()
    this._legacyRequests = new Map()
    this._applications = new Map()
    this._db = null
    this._ready = false
    this._initPromise = null
    this._saveTimer = null
    this._writeQueue = Promise.resolve()
    this._mutationQueue = Promise.resolve()
    this._writeSeq = 0
    this._nextOrder = 1
    this._legacyAssignedOrders = new Set()
    this._unreadBySelf = new Map()
    this._unreadByGroup = new Map()
    this._unreadByScope = new Map()
    this._waitingNotices = new Set()
    this._officialLists = new Map()
    this._approvalLookups = new Map()
    this._changingRequests = new Set()
    this._unverifiedMutation = null
    this._clearing = new Map()
  }

  _jsonPath () { return join(JSON_DATA_DIR, 'join_requests.json') }

  _recordKey (selfId, groupOpenid, requestId) {
    return JSON.stringify([String(selfId), String(groupOpenid), String(requestId)])
  }

  _levelKey (record) {
    const { self_id, group_openid, join_request_id, approval_scope } = record
    return `request:${[self_id, group_openid, join_request_id, ...(approval_scope ? [approval_scope] : [])].map(encodeURIComponent).join(':')}`
  }

  _keyOf ({ self_id, group_openid, join_request_id, approval_scope }) {
    return approval_scope ? JSON.stringify([self_id, group_openid, join_request_id, approval_scope]) : this._recordKey(self_id, group_openid, join_request_id)
  }

  _assertReady () {
    if (!this._ready) throw new Error('加群申请存储不可用，请检查启动日志')
  }

  get available () { return this._ready }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init (type = 'level') {
    if (this._maintenanceClosing || this._sealed) throw Error('加群申请存储已关闭')
    if (this._ready && this.type === type) return this
    if (this._initPromise) return this._initPromise
    if (this._ready) await this.close()

    this._initPromise = (async () => {
      this.type = type === 'json' ? 'json' : 'level'
      this._records = new Map()
      this._legacyRequests.clear()
      this._applications.clear()
      this._nextOrder = 1
      this._legacyAssignedOrders.clear()
      this._unreadBySelf.clear()
      this._unreadByGroup.clear()
      this._unreadByScope.clear()
      this._waitingNotices.clear()
      this._unverifiedMutation = null
      this._retryRelease = null

      const levelMarker = join(LEVEL_DATA_DIR, 'CURRENT')
      const existingLevel = exists(levelMarker)
      if (!existingLevel && exists(LEVEL_DATA_DIR) && fs.readdirSync(LEVEL_DATA_DIR).some(name => /^(?:MANIFEST-|\d+\.(?:sst|ldb|log)$)/.test(name))) {
        throw new Error('加群申请库缺少 CURRENT，已保留旧申请与审批序号')
      }
      const existingJson = exists(this._jsonPath())
      if (this.type === 'level') {
        let opened = false
        try {
          const { default: Level } = await import('./level.js')
          fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
          this._db = new Level(LEVEL_DATA_DIR)
          await this._db.open({ cleanup: false })
          opened = true
          await this._recoverClear()
          const aliases = [], missingOrder = []
          const load = (key, value) => {
            const item = this._loadRecord(value)
            if (item && key !== this._levelKey(item)) aliases.push({ key, item })
          }
          for await (const [key, value] of this._db.db.iterator({ gte: 'request:', lt: 'request;' })) {
            if (!String(key).startsWith('request:')) continue
            if (value?.store_order === undefined) missingOrder.push([key, value])
            else load(key, value)
          }
          const readMeta = key => this._db.db.get(key).catch(error => {
            if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
          })
          const nextOrder = await readMeta(ORDER_KEY)
          this._loadNextOrder(nextOrder)
          for (const [key, value] of missingOrder) load(key, value)
          if (existingJson && !await readMeta(JSON_IMPORTED)) {
            // Both stores may have issued the same local sequence. Do not guess
            // which applicant an existing approval button was generated for.
            if (this._records.size || nextOrder !== undefined) throw new Error('加群申请的 JSON 与 LevelDB 均有历史，需要核对后才能启用审批')
            this._loadJson()
            await this._persist([...this._records.values()], [], {
              durable: true, nextOrder: this._nextOrder, importedJson: true
            })
          }
          const repairs = this._repairLoadedRecords()
          if (aliases.length || this._legacyAssignedOrders.size || repairs.length) {
            // Remove physical aliases together with their canonical writes. A
            // later clear or claim must not leave another copy behind on disk.
            const canonical = new Map(aliases.map(({ item }) => [this._levelKey(item), item]))
            for (const item of repairs) canonical.set(this._levelKey(item), item)
            for (const key of this._legacyAssignedOrders) {
              const item = this._records.get(key)
              canonical.set(this._levelKey(item), item)
            }
            const ops = aliases.map(({ key }) => ({ type: 'del', key }))
            for (const [key, value] of canonical) ops.push({ type: 'put', key, value })
            ops.push({ type: 'put', key: ORDER_KEY, value: this._nextOrder })
            await this._db.db.batch(ops, { sync: true })
          }
        } catch (err) {
          await this._closeLevel()
          if (opened || existingLevel || exists(levelMarker) || ['QQBOT_LEVEL_INCOMPLETE', 'EACCES', 'EPERM', 'EIO'].includes(err.code)) throw err
          logError('[QQBot-Plugin] joinRequestStore LevelDB init failed, fallback to json:', err.message)
          this.type = 'json'
        }
      }

      if (this.type === 'json') {
        if (existingLevel) throw new Error('已有加群申请 LevelDB，不能切换到另一套本地序号')
        fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
        this._loadJson()
        if (this._repairLoadedRecords().length || this._legacyAssignedOrders.size) await this._queueJsonWrite(this._records.values(), true)
      }

      this._ready = true
      return this
    })()

    try { return await this._initPromise }
    finally { this._legacyAssignedOrders.clear(); this._initPromise = null }
  }

  _loadRecord (value) {
    if (!value?.self_id || !value?.group_openid || !isQQBotJoinRequestId(value?.join_request_id)) throw joinImportConflict()
    const item = jsonObject(value)
    item.self_id = String(item.self_id)
    item.group_openid = String(item.group_openid)
    item.join_request_id = String(item.join_request_id)
    if (!item.approval_hidden) {
      Object.assign(item, getQQBotJoinFields(item, item.official_payload, item.official_event?.d, item.raw))
      item.raw ??= clone(item.official_event?.d || item.official_payload || {})
      // Earlier writers put the official outcome in the rejection reason.
      if (item.reason && (item.status === 'unprocessable' || (item.status === 'approved' && item.reason === '官方已通过该申请'))) {
        item.official_message ||= item.reason
        item.reason = ''
      }
      applyAutoApproval(item)
    }
    // Older stores substituted the local insert time when QQ gave no date.
    if (item.application_time && item.application_time === item.created_at && !item.gateway_event?.dated_seq &&
        !getQQBotJoinApplicationTime(item.official_payload, item.official_event?.d)) item.application_time = ''
    if (item.request_source === 'event' && item.official_event?.d && !getQQBotJoinApplicant(item.official_event.d)) item.applicant_normalized = false
    if (item.request_source === 'event' && [item, item.official_payload, item.official_event?.d].some(source =>
      joinIdentityConflict(source, item.group_openid, item.join_request_id))) item.applicant_normalized = false
    if (item.request_source === 'active' && !item.passive_received && !item.official_event && item.gateway_event) {
      delete item.gateway_event.tracks_business
      delete item.gateway_event.tracks_notice
      delete item.notification_claim
    }
    if (item.applicant_check_version !== 1 && item.request_source === 'event' && item.applicant_normalized === true &&
        hasConflictingQQBotJoinApplicants(item.official_payload)) item.applicant_normalized = false
    if (item.applicant_normalized !== true && (item.passive_received === true || item.request_source === 'event')) {
      const cached = getQQBotJoinApplicant(item)
      const candidates = new Set([...joinApplicantAliases(item.official_payload), cached].filter(Boolean))
      if (candidates.size > 1) item.applicant_normalized = false
      else if (!cached && candidates.size === 1) item.applicant_openid = candidates.values().next().value
    }
    const key = this._keyOf(item)
    const previous = this._records.get(key)
    const missingOrder = item.store_order === undefined
    const sequence = missingOrder ? previous?.store_order ?? this._nextOrder : item.store_order
    item.store_order = typeof sequence === 'string' && /^\d+$/.test(sequence) ? Number(sequence) : sequence
    if (!Number.isSafeInteger(item.store_order) || item.store_order < 1 || item.store_order >= Number.MAX_SAFE_INTEGER) throw joinImportConflict()
    if (previous) {
      if (missingOrder === this._legacyAssignedOrders.has(key) && isDeepStrictEqual(previous, item)) return previous
      throw joinImportConflict()
    }
    if (missingOrder) this._legacyAssignedOrders.add(key)
    this._nextOrder = Math.max(this._nextOrder, item.store_order + 1)
    this._replaceRecord(key, item)
    return item
  }

  _repairLoadedRecords () {
    const repairs = this._markAmbiguousOrders()
    // Older writers could leave a late application pending. Wait for the full
    // snapshot before comparing rows, independent of their physical order.
    const changed = new Map()
    this._invalidateOlderApplications(changed, true)
    for (const [key, item] of changed) {
      this._replaceRecord(key, item)
      repairs.push(item)
    }
    return repairs
  }

  // Retire both sides durably before either can be cleared or replaced. Old
  // buttons only carry the number, so a surviving row is still ambiguous.
  _markAmbiguousOrders () {
    const first = new Map(), changed = []
    for (const item of this._records.values()) {
      const key = JSON.stringify([item.self_id, item.store_order])
      if (!first.has(key)) { first.set(key, item); continue }
      for (const row of [first.get(key), item]) if (!row.order_ambiguous) {
        row.order_ambiguous = true
        changed.push(row)
      }
    }
    return changed
  }

  _loadNextOrder (value) {
    if (value === undefined) return
    if (!Number.isSafeInteger(value) || value < 1) throw joinImportConflict()
    this._nextOrder = Math.max(this._nextOrder, value)
  }

  _unreadKey (selfId, groupOpenid = '') { return `${String(selfId)}:${String(groupOpenid)}` }

  _incrementUnread (item) {
    this._unreadBySelf.set(item.self_id, (this._unreadBySelf.get(item.self_id) || 0) + 1)
    const key = this._unreadKey(item.self_id, item.group_openid)
    this._unreadByGroup.set(key, (this._unreadByGroup.get(key) || 0) + 1)
    this._changeScopedUnread(item, 1)
  }

  _decrementUnread (item) {
    if (item?.unread !== true) return
    const selfCount = Math.max(0, (this._unreadBySelf.get(item.self_id) || 1) - 1)
    if (selfCount) this._unreadBySelf.set(item.self_id, selfCount)
    else this._unreadBySelf.delete(item.self_id)
    const key = this._unreadKey(item.self_id, item.group_openid)
    const groupCount = Math.max(0, (this._unreadByGroup.get(key) || 1) - 1)
    if (groupCount) this._unreadByGroup.set(key, groupCount)
    else this._unreadByGroup.delete(key)
    this._changeScopedUnread(item, -1)
  }

  _changeScopedUnread (item, delta) {
    const scope = approvalScopeOf(item)
    if (!scope) return
    for (const group of ['', item.group_openid]) {
      const key = JSON.stringify([item.self_id, scope, group])
      const count = (this._unreadByScope.get(key) || 0) + delta
      if (count > 0) this._unreadByScope.set(key, count)
      else this._unreadByScope.delete(key)
    }
  }

  _loadJson () {
    const file = this._jsonPath()
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
      const records = Array.isArray(parsed) ? parsed : parsed?.records
      if (!Array.isArray(records)) throw new Error('加群申请 JSON 结构无效')
      this._loadNextOrder(parsed?.next_order)
      for (const item of records) if (item?.store_order !== undefined) this._loadRecord(item)
      for (const item of records) if (item?.store_order === undefined) this._loadRecord(item)
    } catch (err) {
      if (err.code === 'ENOENT') return
      throw err
    }
  }

  async _closeLevel () {
    if (!this._db) return
    if (this._maintenanceClosing) await this._db.close()
    else {
      try { this._db.job?.cancel() } catch {}
      try { await this._db.db.close() } catch {}
    }
    this._db = null
  }

  _enqueueMutation (task) {
    const result = this._mutationQueue.catch(() => {}).then(async () => {
      if (this._sealed) throw Error('加群申请存储已关闭')
      await this._reconcileMutation()
      return task()
    })
    this._mutationQueue = result
    return result
  }

  async _reconcileMutation () {
    if (this._unverifiedMutation?.clear) await this._recoverClear()
    if (this._retryRelease) {
      const { puts, deletes } = this._retryRelease
      await this._persist(puts, deletes, { durable: true })
      for (const item of puts) this._replaceRecord(this._keyOf(item), item)
      for (const item of deletes) this._replaceRecord(this._keyOf(item), null)
      for (const item of [...puts, ...deletes]) this._invalidateOfficialList(item.self_id, item.group_openid)
      this._retryRelease = null
      this._unverifiedMutation = null
    }
    if (!this._unverifiedMutation) return
    const { records, nextOrder, unsentClaim } = this._unverifiedMutation
    const entries = [...records]
    const saved = await Promise.all(entries.map(([, record]) => this._readPersisted(this._levelKey(record))))
    const order = nextOrder === undefined ? undefined : await this._readPersisted(ORDER_KEY)
    if (order !== undefined) this._loadNextOrder(order)
    // These claims failed before their caller could dispatch. If the claim
    // landed, durably release it before exposing the reconciled record.
    const submitted = entries[0]?.[1]
    if (unsentClaim && (isDeepStrictEqual(saved[0], submitted) || isDeepStrictEqual(saved[0], JSON.parse(JSON.stringify(submitted))))) {
      const { field, previous } = unsentClaim
      const repaired = { ...saved[0] }
      if (previous === undefined) delete repaired[field]
      else repaired[field] = previous
      await this._db.db.batch([{ type: 'put', key: this._levelKey(repaired), value: repaired }], { sync: true })
      saved[0] = repaired
    }
    for (const [index, [key, record]] of entries.entries()) {
      const item = saved[index]
      this._replaceRecord(key, item)
      this._invalidateApprovalLookups(record)
      this._invalidateOfficialList(record.self_id, record.group_openid)
    }
    this._unverifiedMutation = null
  }

  _readPersisted (key) {
    return this._db.db.get(key).catch(error => {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    })
  }

  _scheduleSave () {
    if (this._maintenanceClosing || this._sealed) return
    if (this.type === 'level' && this._db) return
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._queueJsonWrite()
    }, 500)
  }

  _queueJsonWrite (records = this._records.values(), required = false, nextOrder = this._nextOrder, beforeCommit, changes) {
    const payload = changes ? clearJson(this._records, changes, nextOrder) : JSON.stringify({
      version: JSON_VERSION,
      next_order: nextOrder,
      records: [...records]
    }, null, 2)
    const file = this._jsonPath()
    this._writeQueue = this._writeQueue.catch(() => {}).then(async () => {
      if (this._sealed) throw Error('加群申请存储已关闭')
      const tmp = `${file}.${process.pid}.${Date.now()}.${++this._writeSeq}.tmp`
      const lock = `${file}.lock`
      let lockHandle = null
      try {
        lockHandle = await this._acquireFileLock(lock)
        await fs.promises.writeFile(tmp, payload, { encoding: 'utf8', flush: required })
        if (this._sealed) throw Error('加群申请存储已关闭')
        beforeCommit?.()
        await fs.promises.rename(tmp, file)
      } catch (err) {
        try { await fs.promises.unlink(tmp) } catch {}
        if (required) throw err
        logError('[QQBot-Plugin] joinRequestStore JSON save error:', err)
      } finally {
        if (lockHandle) {
          try { await lockHandle.close() } catch {}
          try { await fs.promises.unlink(lock) } catch {}
        }
      }
    })
    return this._writeQueue
  }

  async _acquireFileLock (file, retries = 50) {
    for (let i = 0; i < retries; i++) {
      try { return await fs.promises.open(file, 'wx') }
      catch (err) {
        if (err.code !== 'EEXIST' || i === retries - 1) throw err
        try {
          const stat = await fs.promises.stat(file)
          if (Date.now() - stat.mtimeMs > 30000) {
            await fs.promises.unlink(file)
            continue
          }
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  }

  async _persistRelease (puts, deletes = []) {
    try { await this._persist(puts, deletes, { durable: true }) } catch (error) {
      // The caller can prove that the claim did not send anything. Reapply
      // this exact release before admitting any later mutation.
      this._retryRelease = { puts, deletes }
      throw error
    }
  }

  async _persist (puts = [], deletes = [], { durable = false, nextOrder, importedJson = false, unsentClaim, beforeCommit } = {}) {
    if (this.type === 'level' && this._db) {
      const operations = [
        ...puts.map(item => ({ type: 'put', key: this._levelKey(item), value: item })),
        ...deletes.map(item => ({ type: 'del', key: this._levelKey(item) }))
      ]
      if (nextOrder !== undefined) operations.push({ type: 'put', key: ORDER_KEY, value: nextOrder })
      if (importedJson) operations.push({ type: 'put', key: JSON_IMPORTED, value: true })
      if (operations.length) {
        const db = this._db.db
        beforeCommit?.()
        await db.batch(operations, durable ? { sync: true } : undefined).catch(async error => {
          // The atomic batch may be visible even if its acknowledgement was lost.
          const saved = await Promise.all(operations.map(op => this._readPersisted(op.key))).catch(cause => {
            this._unverifiedMutation = { records: new Map([...puts, ...deletes].map(item =>
              [this._keyOf(item), item])), nextOrder, unsentClaim }
            throw cause
          })
          for (const [i, op] of operations.entries()) {
            if (!isDeepStrictEqual(saved[i], op.value) && !isDeepStrictEqual(saved[i], op.value && JSON.parse(JSON.stringify(op.value)))) throw error
          }
        })
      }
    } else if (durable) {
      const next = new Map(this._records)
      for (const item of puts) next.set(this._keyOf(item), item)
      for (const item of deletes) next.delete(this._keyOf(item))
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      try { await this._queueJsonWrite(next.values(), true, nextOrder, beforeCommit) } catch (err) {
        this._scheduleSave()
        throw err
      }
    } else {
      this._scheduleSave()
    }
  }

  _replaceRecord (key, item) {
    const previous = this._records.get(key)
    if (previous && !approvalScopeOf(previous)) this._legacyRequests.delete(previous.self_id)
    if (item && !approvalScopeOf(item)) this._legacyRequests.delete(item.self_id)
    this._decrementUnread(previous)
    const old = orderedApplication(previous)
    if (old) {
      const group = this._applications.get(old.identity)
      group[previous.status].delete(key)
      if (!group.pending.size && !group.approved.size) this._applications.delete(old.identity)
    }
    if (!item) {
      this._records.delete(key)
      this._waitingNotices.delete(key)
      return
    }
    const next = orderedApplication(item)
    if (next) {
      const group = this._applications.get(next.identity) || { pending: new Map(), approved: new Map() }
      group[item.status].set(key, next)
      this._applications.set(next.identity, group)
    }
    this._records.set(key, item)
    if (canNotify(item) && (item.notification_claim?.waiting === true || item.gateway_event?.notice_after_business)) this._waitingNotices.add(key)
    else this._waitingNotices.delete(key)
    if (item.unread === true) this._incrementUnread(item)
  }

  _identity (record = {}) {
    return {
      selfId: String(record.self_id ?? record.selfId ?? ''),
      groupOpenid: String(record.group_openid ?? record.groupOpenid ?? ''),
      requestId: String(record.join_request_id ?? record.joinRequestId ?? record.flag ?? '')
    }
  }

  async record (record = {}, groupOrRecord = {}, maybeRecord = {}) {
    let source
    if (record && typeof record === 'object') source = record
    else if (groupOrRecord && typeof groupOrRecord === 'object') source = { ...jsonObject(groupOrRecord), self_id: record }
    else source = { ...jsonObject(maybeRecord), self_id: record, group_openid: groupOrRecord }
    const options = record && typeof record === 'object' ? groupOrRecord : {}
    const [item] = await this.recordMany([source], undefined, options?.gatewayEvent, options)
    return item
  }

  watchApprovalFlag (selfId, flag) {
    const key = JSON.stringify([String(selfId), String(flag)])
    const readers = this._approvalLookups.get(key) || new Set()
    const lookup = {
      changed: false,
      check () {
        if (lookup.changed) throw Object.assign(new Error('核对期间同 ID 的加群申请已变更，请重新审批'), { code: 'QQBOT_JOIN_APPROVAL_STALE' })
      },
      close: () => { if (readers.delete(lookup) && !readers.size) this._approvalLookups.delete(key) }
    }
    readers.add(lookup)
    this._approvalLookups.set(key, readers)
    return lookup
  }

  _invalidateApprovalLookups (item, except) {
    const key = JSON.stringify([item.self_id, item.join_request_id])
    for (const lookup of this._approvalLookups.get(key) || []) if (lookup !== except) lookup.changed = true
  }

  beginOfficialList (selfId, groupOpenid, approvalLookup) {
    this._assertReady()
    const key = this._unreadKey(selfId, groupOpenid)
    const lane = this._officialLists.get(key) || { version: 0, readers: 0 }
    this._officialLists.set(key, lane)
    lane.readers++
    return { key, lane, version: lane.version, approvalLookup, close: () => { if (--lane.readers === 0) this._officialLists.delete(key) } }
  }

  _invalidateOfficialList (selfId, groupOpenid) {
    const lane = this._officialLists.get(this._unreadKey(selfId, groupOpenid))
    if (lane) lane.version++
  }

  async recordMany (records, officialList, gatewayEvent, { approvalScope = '', queueNotice = false, deferNotice = gatewayEvent?.tracks_business } = {}) {
    this._assertReady()
    const sources = records.map(jsonObject)
    return this._enqueueMutation(async () => {
      if (gatewayEvent?.isCurrent?.() === false) throw new DOMException('加群申请所属 Session 已失效', 'AbortError')
      officialList?.check?.()
      if (officialList && officialList.lane.version !== officialList.version) {
        throw Object.assign(new Error('查询期间加群申请已变更，请重新获取官方申请列表'), { code: 'QQBOT_JOIN_LIST_CHANGED' })
      }
      if (!sources.length) return []
      const changed = new Map()
      let nextOrder = this._nextOrder
      const keys = sources.map(source => {
        const { selfId, groupOpenid, requestId } = this._identity(source)
        if (!selfId || !groupOpenid || !requestId) throw new TypeError('self_id, group_openid and join_request_id are required')
        const identity = { self_id: selfId, group_openid: groupOpenid, join_request_id: requestId, approval_scope: approvalScope }
        let key = this._keyOf(identity)
        const legacyKey = this._recordKey(selfId, groupOpenid, requestId)
        const legacy = this._records.get(legacyKey)
        // Keep an old checkpoint at its existing key so a replay preserves
        // its notification and approval receipts. Unscoped rows stay legacy.
        const legacyScope = legacy?.gateway_event?.scope || legacy?.approval_verified_scope
        if (approvalScope && !(changed.has(key) || this._records.has(key)) &&
            (legacyScope === approvalScope || (officialList && legacy && !legacyScope && getQQBotJoinApplicant(source) === getQQBotJoinApplicant(legacy)))) key = legacyKey
        const existing = changed.get(key) || this._records.get(key)
        const update = joinUpdate(source, existing, gatewayEvent, officialList)
        if (update === 'ignore' || update === 'conflict' || update?.applicationTime || update?.auto) {
          if (!existing) return null
          const field = existing.gateway_event ? 'gateway_event' : 'previous_gateway_event'
          const previous = existing[field]
          let next = existing
          // The notice and business receipts still belong to the original seq.
          if (gatewayEvent && previous && previous.scope === gatewayEvent.scope && previous.stream === gatewayEvent.stream &&
              gatewayEvent.seq > (previous.through ?? previous.seq)) {
            next = { ...next, [field]: { ...previous, through: gatewayEvent.seq } }
          }
          if (update?.applicationTime) {
            const { scope, stream, seq } = gatewayEvent
            const at = Date.parse(update.applicationTime)
            if (!existing.checkpoint_only) next = { ...next, application_time: update.applicationTime }
            if (next.gateway_event) {
              // Only an ordered, matching gateway frame can attest a missing
              // original date. Keep the receipt and official objects intact.
              const payload = source.official_event?.d || source.official_payload
              const ordered = canNotify(existing) && previous.scope === scope && previous.stream === stream &&
                Number.isSafeInteger(seq) && seq > previous.seq && (!source.official_event || source.official_event.s === seq) &&
                getQQBotJoinApplicationTime(payload) === update.applicationTime &&
                getQQBotJoinApplicant(payload) === getQQBotJoinApplicant(existing)
              next.gateway_event = { ...next.gateway_event, at, ...(ordered && { dated_seq: seq }) }
            } else next.previous_gateway_event = { scope, stream, seq: previous?.scope === scope && previous.stream === stream ? previous.seq : seq,
              through: seq, at, list_boundary: true }
          }
          if (update?.auto) {
            next = { ...next, auto_approved: update.auto, updated_at: nowIso(),
              official_payload: { ...next.official_payload, auto_approved: update.auto } }
            applyAutoApproval(next)
          }
          if (update === 'conflict' && existing.applicant_normalized !== false) next = { ...next, applicant_normalized: false }
          if (next !== existing) changed.set(key, next)
          return null
        }
        const incomingApplicant = getQQBotJoinApplicant(source)
        const previousApplicant = getQQBotJoinApplicant(existing)
        const applicantChanged = Boolean(existing && incomingApplicant !== previousApplicant)
        // Existing buttons and list snapshots must never address a replacement.
        const renewed = update === 'renew'
        const replaceOrder = !existing || existing.approval_hidden || applicantChanged || renewed
        if (replaceOrder && nextOrder >= Number.MAX_SAFE_INTEGER) throw joinImportConflict()
        const order = replaceOrder ? nextOrder++ : existing.store_order
        // A later official application is independent of the old decision and
        // any outstanding POST. Its old receipt can only settle the old order.
        const item = this._mergeRecord(source, { selfId, groupOpenid, requestId, incomingApplicant, applicantChanged }, renewed ? undefined : existing, order)
        // A list-only replacement may have no gateway checkpoint. Retain the
        // highest known date for this ID without dating the new applicant.
        const replayAt = existing && applicationBoundaries(existing).replayAt
        if (replayAt > (Date.parse(item.application_time) || 0)) item.application_replay_at = replayAt
        else delete item.application_replay_at
        delete item.cleared_application_at
        if (approvalScope && key !== legacyKey) item.approval_scope = approvalScope
        else delete item.approval_scope
        if (officialList && approvalScope && key === legacyKey) item.approval_verified_scope = approvalScope
        else if (existing?.approval_verified_scope) item.approval_verified_scope = existing.approval_verified_scope
        else delete item.approval_verified_scope
        if (gatewayEvent) {
          const { scope, stream, seq, at, tracks_business, tracks_notice } = gatewayEvent
          item.gateway_event = { scope, stream, seq, at, ...(tracks_business && { tracks_business }), ...(tracks_notice && { tracks_notice }) }
          if (tracks_notice && !tracks_business && !deferNotice) item.gateway_event.notice_ready = true
          const claim = item.notification_claim
          if (queueNotice && tracks_notice && canNotify(item) && (claim?.scope !== scope || claim.stream !== stream || claim.seq !== seq)) {
            if (deferNotice) item.gateway_event.notice_after_business = true
            else item.notification_claim = { scope, stream, seq, waiting: true }
          }
        } else if (!replaceOrder && existing?.gateway_event) item.gateway_event = existing.gateway_event
        else {
          delete item.gateway_event
          const previous = existing?.gateway_event || existing?.previous_gateway_event
          if (previous) {
            item.previous_gateway_event = previousCheckpoint(existing)
            // Relisting a cleared application must not enable a second delivery.
            const sameClearedApplicant = existing.checkpoint_only
              ? matchesClearedApplicant(existing, source, incomingApplicant)
              : !applicantChanged
            if (existing.approval_hidden && !renewed && sameClearedApplicant) item.previous_gateway_event.list_boundary = true
            else if (replaceOrder) delete item.previous_gateway_event.list_boundary
          }
        }
        changed.set(key, item)
        return key
      })
      if (!changed.size) return keys.map(() => null)
      this._invalidateOlderApplications(changed)
      const replacing = []
      const affected = new Map()
      for (const [key, item] of changed) {
        const previous = this._records.get(key)
        const sameIdentity = sameApprovalIdentity(previous, item)
        if (!sameIdentity || (gatewayEvent && item.gateway_event?.scope === gatewayEvent.scope && item.gateway_event?.stream === gatewayEvent.stream &&
            item.gateway_event?.seq === gatewayEvent.seq && !isDeepStrictEqual(previous?.gateway_event, item.gateway_event))) replacing.push(key)
        if (!sameIdentity || previous.application_time !== item.application_time || !isDeepStrictEqual(previous.official_payload, item.official_payload)) {
          this._invalidateApprovalLookups(item, officialList?.approvalLookup)
          affected.set(this._unreadKey(item.self_id, item.group_openid), item)
        }
      }
      for (const key of replacing) this._changingRequests.add(key)
      try {
        await this._persist([...changed.values()], [], { durable: true, nextOrder: nextOrder === this._nextOrder ? undefined : nextOrder })
      } catch (error) {
        // If a failed write cannot be read back, do not issue any assigned order again.
        this._nextOrder = nextOrder
        throw error
      } finally { for (const key of replacing) this._changingRequests.delete(key) }
      this._nextOrder = nextOrder
      for (const [key, item] of changed) this._replaceRecord(key, item)
      for (const { self_id, group_openid } of affected.values()) this._invalidateOfficialList(self_id, group_openid)
      if (officialList) officialList.version = officialList.lane.version
      return keys.map(key => key === null ? null : clone(changed.get(key)))
    })
  }

  _mergeRecord (source, { selfId, groupOpenid, requestId, incomingApplicant: applicantOpenid, applicantChanged }, existing, order) {
    const currentTime = nowIso()
    const previous = applicantChanged || existing?.checkpoint_only ? null : existing
    const official = source.official_payload ?? source.officialPayload ?? source.official_event?.d ?? source
    const conflicting = hasConflictingQQBotJoinApplicants(official) || hasConflictingQQBotJoinApplicants(source)
    const applicationTime = getQQBotJoinApplicationTime(source.official_event?.d || source, official, { application_time: previous?.application_time })
    const item = {
      ...previous,
      ...source,
      // Preserve the unmodified official event/API object separately from local status fields.
      official_payload: mergeJsonObjects(previous?.official_payload, official),
      raw: source.request_source !== 'event' && previous?.passive_received ? previous.raw : source.raw ?? clone(official),
      self_id: selfId,
      group_openid: groupOpenid,
      join_request_id: requestId,
      applicant_openid: applicantOpenid,
      applicant_check_version: 1,
      applicant_normalized: conflicting || (!applicantOpenid && source.request_source === 'event') ? false : applicantOpenid && (existing?.applicant_normalized !== false || source.request_source === 'active')
        ? true : existing?.applicant_normalized,
      member_openid: applicantOpenid,
      user_openid: applicantOpenid,
      ...getQQBotJoinFields(official, source, source.raw, previous),
      application_time: applicationTime,
      passive_received: previous?.passive_received === true || source.passive_received === true,
      status: previous?.status && previous.status !== 'pending' ? previous.status : String(source.status || 'pending'),
      unread: previous ? previous.unread === true : true,
      seen_at: previous?.seen_at || '',
      created_at: previous?.created_at || currentTime,
      updated_at: currentTime,
      store_order: order
    }
    // Local approval state is never taken from the official payload.
    if (previous?.previous_gateway_event) item.previous_gateway_event = previous.previous_gateway_event
    else delete item.previous_gateway_event
    const officialEvent = source.request_source === 'event' ? source.official_event : undefined
    if (officialEvent || previous?.official_event) item.official_event = officialEvent || previous.official_event
    else delete item.official_event
    if (existing?.approval_inflight) item.approval_inflight = applicantChanged
      ? { store_order: existing.store_order, ...existing.approval_inflight, applicant_replaced: true }
      : existing.approval_inflight
    else delete item.approval_inflight
    if (previous?.notification_claim) item.notification_claim = previous.notification_claim
    else delete item.notification_claim
    for (const field of ['reason', 'official_message', 'block']) {
      if (previous?.[field] !== undefined) item[field] = previous[field]
      else delete item[field]
    }
    if (applicantChanged) {
      for (const field of ['resolution', 'resolved_at', 'invalidated_by']) delete item[field]
    }
    delete item.approval_hidden
    delete item.checkpoint_only
    if (existing?.order_ambiguous && existing.store_order === order) item.order_ambiguous = true
    else delete item.order_ambiguous
    applyAutoApproval(item)
    return item
  }

  get (selfId, groupOpenid, requestId, approvalScope = '') {
    this._assertReady()
    if (selfId && typeof selfId === 'object') {
      const identity = this._identity(selfId)
      selfId = identity.selfId
      groupOpenid = identity.groupOpenid
      requestId = identity.requestId
    }
    if (!selfId || !groupOpenid || !requestId) return null
    const legacy = this._records.get(this._recordKey(selfId, groupOpenid, requestId))
    const item = approvalScope ? this._records.get(this._keyOf({ self_id: selfId, group_openid: groupOpenid, join_request_id: requestId, approval_scope: approvalScope })) ||
      ((legacy?.gateway_event?.scope || legacy?.approval_verified_scope) === approvalScope ? legacy : undefined) : legacy
    return item && !item.approval_hidden ? clone(item) : null
  }

  isCurrentRequest (record, { notification = false } = {}) {
    const key = this._keyOf(record)
    const item = this._records.get(key)
    const checkpoint = record.gateway_event, latest = item?.gateway_event
    const clearing = [...(this._clearing.get(String(record.self_id)) || [])].some(({ scope, snapshot }) =>
      (!scope || approvalScopeOf(item || record) === scope) && (!snapshot || snapshot.get(key) === record.store_order))
    return Boolean(this._ready && !clearing && !this._changingRequests.has(key) && !this._unverifiedMutation?.records.has(key) &&
      (notification ? canNotify(item) && item.status === record.status : item?.status === 'pending') &&
      !item.approval_hidden && item.applicant_normalized !== false && item.store_order === record.store_order &&
      (item.bot_account === true) === (record.bot_account === true) &&
      Boolean(getQQBotJoinApplicant(item)) && getQQBotJoinApplicant(item) === getQQBotJoinApplicant(record) &&
      (!checkpoint || (latest && latest.scope === checkpoint.scope && latest.stream === checkpoint.stream && latest.seq === checkpoint.seq)))
  }

  claimNotification (record, isCurrent) {
    return this._enqueueMutation(async () => {
      if (!isCurrent()) return false
      const key = this._keyOf(record)
      const current = this._records.get(key)
      if (notificationNeedsReceipt(current)) return false
      const { scope, stream, seq } = record.gateway_event
      const claim = current.notification_claim
      const matching = claim?.scope === scope && claim.stream === stream && claim.seq === seq
      if (matching && (claim.waiting !== true || claim.owners?.length)) return false
      const next = { ...current, notification_claim: { scope, stream, seq } }
      const waiting = matching ? claim : { scope, stream, seq, waiting: true }
      await this._persist([next], [], { durable: true, unsentClaim: { field: 'notification_claim', previous: waiting } })
      this._replaceRecord(key, next)
      return true
    })
  }

  parkNotification (record, isCurrent, claimed, route) {
    return this._enqueueMutation(async () => {
      if (!isCurrent()) return false
      const key = this._keyOf(record)
      const current = this._records.get(key)
      if (notificationNeedsReceipt(current)) return false
      const { scope, stream, seq } = record.gateway_event
      const claim = current.notification_claim
      if (claim?.scope === scope && claim.stream === stream && claim.seq === seq) {
        if (claim.waiting === true) {
          if (claim.route === route) return true
          if (claim.owners?.length) return false
        } else if (!claimed) return false
      }
      const next = { ...current, notification_claim: { scope, stream, seq, waiting: true, ...(route && { route }) } }
      if (claimed) await this._persistRelease([next])
      else await this._persist([next], [], { durable: true })
      this._replaceRecord(key, next)
      return true
    })
  }

  updateNotificationOwners (record, check, { owner, route, release = false, retry = false, finish = false } = {}) {
    return this._enqueueMutation(async () => {
      if (!check() || !this.isCurrentRequest(record, { notification: true })) return false
      const key = this._keyOf(record)
      const current = this._records.get(key), claim = current.notification_claim
      if (notificationNeedsReceipt(current)) return false
      const { scope, stream, seq } = record.gateway_event
      if (!claim?.waiting || claim.scope !== scope || claim.stream !== stream || claim.seq !== seq || (route && claim.route !== route)) return false
      // A claim fences one recipient before dispatch; other recipients can
      // still be recovered after a restart until the route is complete.
      const owners = claim.owners || []
      const ownerRetries = { ...claim.owner_retries }
      const previous = ownerRetries[owner]
      if (!release && !finish && previous && (previous.failures >= 4 || previous.next_at > Date.now())) return false
      if (finish && !owners.length && !Object.values(ownerRetries).some(value => value.failures >= 4)) return false
      if (!finish && (release ? !owners.includes(owner) : owners.includes(owner))) return false
      if (release && retry) {
        const failures = (previous?.failures || 0) + 1
        ownerRetries[owner] = { failures, next_at: failures < 4 ? Date.now() + 30000 * 2 ** (failures - 1) : 0 }
      } else if (!release && previous) {
        // Retain the counter across a dispatched attempt until its outcome is known.
        ownerRetries[owner] = { ...previous, next_at: 0 }
      }
      const notificationClaim = finish ? { scope, stream, seq } : {
        ...claim, owners: release ? owners.filter(value => value !== owner) : [...owners, owner], owner_retries: ownerRetries
      }
      const next = { ...current, notification_claim: notificationClaim }
      const unsentClaim = !release && !finish ? { field: 'notification_claim', previous: claim } : undefined
      if (release) await this._persistRelease([next])
      else await this._persist([next], [], { durable: true, unsentClaim })
      this._replaceRecord(key, next)
      return true
    })
  }

  waitingNotifications (selfId, scope) {
    return [...this._waitingNotices].map(key => this._records.get(key)).filter(record => {
      const event = record.gateway_event, claim = record.notification_claim
      return record.self_id === selfId && event?.tracks_notice && !notificationNeedsReceipt(record) && event.scope === scope && claim?.waiting === true &&
        claim.scope === scope && claim.stream === event.stream && claim.seq === event.seq && this.isCurrentRequest(record, { notification: true })
    }).map(clone)
  }

  async recoverCompletedNotifications (selfId, scope, completed, current) {
    const recovered = []
    for (const key of [...this._waitingNotices]) {
      const record = this._records.get(key), event = record?.gateway_event
      if (!notificationNeedsReceipt(record) || record.self_id !== selfId || event.scope !== scope || !this.isCurrentRequest(record, { notification: true })) continue
      if (!current()) break
      const published = await this.verifyNotificationBusiness(record, completed, current)
      if (published) recovered.push(published)
    }
    return recovered
  }

  async verifyNotificationBusiness (record, completed, current) {
    if (!notificationNeedsReceipt(record) || !current() || !this.isCurrentRequest(record, { notification: true })) return
    if (await completed(record.gateway_event) === true && current()) return this.finishNotificationBusiness(record, true)
  }

  reconcilePendingWrite () {
    if (this._unverifiedMutation || this._retryRelease) return this._enqueueMutation(() => {})
  }

  releaseUnsentNotification (record) {
    return this._enqueueMutation(async () => {
      const key = this._keyOf(record)
      const current = this._records.get(key)
      const { scope, stream, seq } = record.gateway_event
      const claim = current?.notification_claim, latest = current?.gateway_event
      if (current?.store_order !== record.store_order || !claim || claim.waiting ||
          [claim, latest].some(event => event?.scope !== scope || event.stream !== stream || event.seq !== seq)) return
      const next = { ...current }
      next.notification_claim = { scope, stream, seq, waiting: true }
      await this._persistRelease([next])
      this._replaceRecord(key, next)
    })
  }

  enableNotificationReplay (record, isCurrent) {
    return this._enqueueMutation(async () => {
      if (!isCurrent()) return null
      const key = this._keyOf(record)
      const current = this._records.get(key)
      if (current.gateway_event.tracks_notice === true) return clone(current)
      const next = { ...current, gateway_event: { ...current.gateway_event, tracks_notice: true, notice_after_business: true } }
      await this._persist([next], [], { durable: true })
      this._replaceRecord(key, next)
      return clone(next)
    })
  }

  // The gateway can replay a completed business receipt after a crash. Publish
  // the waiting claim only for that exact event, once, before direct delivery.
  finishNotificationBusiness (record, verified = false) {
    return this._enqueueMutation(async () => {
      const key = this._keyOf(record), current = this._records.get(key)
      if (!notificationNeedsReceipt(current) || (!current.gateway_event.notice_after_business && !verified) || !this.isCurrentRequest(record, { notification: true })) return
      const { scope, stream, seq } = record.gateway_event
      const event = current.gateway_event
      if (event.scope !== scope || event.stream !== stream || event.seq !== seq) return
      const next = { ...current, gateway_event: { ...event, notice_ready: true },
        notification_claim: event.notice_after_business ? { scope, stream, seq, waiting: true } : current.notification_claim }
      delete next.gateway_event.notice_after_business
      await this._persist([next], [], { durable: true })
      this._replaceRecord(key, next)
      return clone(next)
    })
  }

  _listArgs (selfId, options) {
    if (selfId && typeof selfId === 'object') {
      options = selfId
      selfId = options.self_id ?? options.selfId ?? ''
    }
    return { selfId: String(selfId || ''), options: options && typeof options === 'object' ? options : {} }
  }

  _sortRecords (a, b) {
    return Number(b.store_order || 0) - Number(a.store_order || 0) || String(b.join_request_id).localeCompare(String(a.join_request_id))
  }

  _legacyRequestRows (selfId) {
    this._assertReady()
    selfId = String(selfId)
    // Sort references once per account. Do not clone event payloads or mark
    // requests seen when paging through the archive.
    let rows = this._legacyRequests.get(selfId)
    if (!rows) {
      rows = []
      for (const item of this._records.values()) {
        if (item.self_id === selfId && !item.approval_hidden && !approvalScopeOf(item)) rows.push(item)
      }
      rows.sort((a, b) => this._sortRecords(a, b))
      this._legacyRequests.set(selfId, rows)
    }
    return rows
  }

  listLegacyRequests (selfId, page, size) {
    const rows = this._legacyRequestRows(selfId), start = (page - 1) * size
    return { total: rows.length, list: rows.slice(start, start + size).map(legacyRequestInfo) }
  }

  getLegacyRequest (selfId, id) {
    const sequence = Number(id.split('-')[0]), rows = this._legacyRequestRows(selfId)
    // Descending order, with a short run of ties on ambiguous imports.
    let lo = 0, hi = rows.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (rows[mid].store_order > sequence) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; rows[i]?.store_order === sequence; i++) {
      if (legacyRequestId(rows[i]) === id) return legacyRequestInfo(rows[i])
    }
    return null
  }

  _encodeCursor (item) {
    return Buffer.from(JSON.stringify({ order: item.store_order, key: this._keyOf(item) })).toString('base64url')
  }

  _decodeCursor (cursor) {
    if (!cursor) return null
    try {
      const value = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf-8'))
      return Number.isFinite(Number(value.order)) && typeof value.key === 'string' ? value : null
    } catch { return null }
  }

  list (selfId = '', options = {}, groupOptions = {}) {
    this._assertReady()
    if (typeof options === 'string') options = { ...jsonObject(groupOptions), group_openid: options }
    const args = this._listArgs(selfId, options)
    const filter = args.options
    const groupOpenid = String(filter.group_openid ?? filter.groupOpenid ?? '')
    const applicantOpenid = String(filter.applicant_openid ?? filter.user_openid ?? filter.member_openid ?? '')
    const filterApplicant = applicantKey(applicantOpenid)
    const statuses = filter.status == null ? null : new Set((Array.isArray(filter.status) ? filter.status : [filter.status]).map(String))
    const unread = typeof filter.unread === 'boolean' ? filter.unread : null
    const markListedSeen = filter.mark_seen !== false && filter.markSeen !== false
    const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Number(filter.limit) || DEFAULT_PAGE_SIZE))
    const requestedPage = Math.max(1, Number(filter.page) || 1)
    const cursorValue = String(filter.cursor || '')
    const anchor = filter.menuAnchor
    const cursor = anchor && /^\d+$/.test(anchor) ? { order: Number(anchor) } : this._decodeCursor(anchor || cursorValue)
    const records = [...this._records.values()]
      .filter(item => !item.approval_hidden && (!args.selfId || item.self_id === args.selfId))
      .filter(item => !groupOpenid || item.group_openid === groupOpenid)
      .filter(item => !filter.scope || approvalScopeOf(item) === filter.scope)
      .filter(item => !applicantOpenid || (filterApplicant && getQQBotJoinApplicant(item) === filterApplicant))
      .filter(item => !statuses || statuses.has(String(item.status)))
      .filter(item => unread == null || item.unread === unread)
      .filter(item => !filter.passive_only || item.passive_received === true || item.request_source !== 'active')
      .sort((a, b) => this._sortRecords(a, b))
    const total = records.length
    const pageCount = Math.max(1, Math.ceil(total / limit))
    const currentPage = Math.min(requestedPage, pageCount)
    let start = cursor ? 0 : (currentPage - 1) * limit
    let end = total
    if (cursor) {
      // Approval removes a row from the pending filter. Seek relative to the
      // displayed boundary even when that boundary itself was just approved.
      const exact = records.findIndex(item => item.store_order === Number(cursor.order) && (!cursor.key || this._keyOf(item) === cursor.key))
      const boundary = exact >= 0 ? exact : records.findIndex(item => item.store_order < Number(cursor.order))
      start = boundary < 0 ? total : boundary
      if (anchor && filter.menuPrevious) {
        end = start
        start = Math.max(0, end - limit)
      } else if (exact >= 0) start++
    }
    const page = records.slice(start, Math.min(start + limit, end))
    if (markListedSeen) void this.markListedSeen(page).catch(err => logError('[QQBot-Plugin] joinRequestStore list seen save error:', err.message))
    const hasMore = start + page.length < total
    const nextCursor = hasMore && page.length ? this._encodeCursor(page[page.length - 1]) : null
    const menuKey = item => item.order_ambiguous ? this._encodeCursor(item) : String(item.store_order)
    return {
      ...(filter.menuNavigation && page.length && { menu: {
        first: start + 1, last: start + page.length,
        previous: start > 0 ? menuKey(page[0]) : null,
        next: hasMore ? menuKey(page.at(-1)) : null
      } }),
      list: page.map(item => clone(markListedSeen ? { ...item, unread: false } : item)),
      total,
      count: page.length,
      limit,
      page: cursor ? Math.floor(start / limit) + 1 : currentPage,
      pageCount,
      cursor: cursorValue || null,
      next_cursor: nextCursor,
      nextCursor,
      has_more: hasMore,
      hasMore
    }
  }

  markListedSeen (records, checkCurrent) {
    const listed = records.filter(item => item.unread === true).map(item => ({ ...item }))
    if (!listed.length) return Promise.resolve(0)
    return this._enqueueMutation(() => this._markRecordsSeen(listed, checkCurrent))
  }

  async _markRecordsSeen (records, checkCurrent) {
    const time = nowIso(), changed = new Map()
    for (const record of records) {
      const key = this._keyOf(record)
      const item = this._records.get(key)
      if (item?.unread !== true || item.store_order !== record.store_order || getQQBotJoinApplicant(item) !== getQQBotJoinApplicant(record)) continue
      const seen = { ...item, seen_at: time, updated_at: time }
      clearJoinUnread(seen)
      changed.set(key, seen)
    }
    if (changed.size) await this._persist([...changed.values()], [], { durable: true, beforeCommit: checkCurrent })
    for (const [key, item] of changed) this._replaceRecord(key, item)
    return changed.size
  }

  async markSeen (selfId, groupOpenid = '', requestId = '') {
    this._assertReady()
    if (selfId && typeof selfId === 'object') {
      const input = selfId
      groupOpenid = input.group_openid ?? input.groupOpenid ?? ''
      requestId = input.join_request_id ?? input.joinRequestId ?? input.request_id ?? ''
      selfId = input.self_id ?? input.selfId ?? ''
    }
    selfId = String(selfId || '')
    groupOpenid = String(groupOpenid || '')
    requestId = String(requestId || '')
    if (!selfId) return 0
    return this._enqueueMutation(() => this._markRecordsSeen([...this._records.values()].filter(item =>
      item.self_id === selfId && (!groupOpenid || item.group_openid === groupOpenid) && (!requestId || item.join_request_id === requestId))))
  }

  hasUnread (selfId, groupOpenid = '', scope = '') {
    if (!this._ready) return false
    if (selfId && typeof selfId === 'object') {
      scope = selfId.scope ?? scope
      groupOpenid = selfId.group_openid ?? selfId.groupOpenid ?? groupOpenid
      selfId = selfId.self_id ?? selfId.selfId ?? ''
    }
    selfId = String(selfId || '')
    groupOpenid = String(groupOpenid || '')
    if (!selfId) return false
    if (scope) return (this._unreadByScope.get(JSON.stringify([selfId, scope, groupOpenid])) || 0) > 0
    return groupOpenid
      ? (this._unreadByGroup.get(this._unreadKey(selfId, groupOpenid)) || 0) > 0
      : (this._unreadBySelf.get(selfId) || 0) > 0
  }

  planClear (selfId, scope) {
    this._assertReady()
    const snapshot = new Map(), id = String(selfId)
    for (const [key, item] of this._records) {
      if (item.self_id === id && !item.approval_hidden && approvalScopeOf(item) === scope) snapshot.set(key, item.store_order)
    }
    return snapshot
  }

  async previewClear (selfId, scope, checkCurrent) {
    this._assertReady()
    const snapshot = new Map(), id = String(selfId), records = this._records, boundary = this._nextOrder
    let visited = 0
    for (const [key, item] of records) {
      if (++visited % 512 === 0) { await yieldClear(); checkCurrent?.() }
      if (item.self_id === id && item.store_order < boundary && !item.approval_hidden && approvalScopeOf(item) === scope) snapshot.set(key, item.store_order)
    }
    this._assertReady()
    if (records !== this._records) throw Error('加群申请已变更，请重新预览')
    checkCurrent?.()
    return snapshot
  }

  async _publishClear (changes) {
    if (changes.size >= 4096) {
      // The mutation queue owns this write. Readers may still observe the old
      // table while we build all the replacement indexes in bounded steps.
      const next = new JoinRequestStore(), flags = new Set(), groups = new Set()
      let visited = 0
      for (const [key, item] of this._records) {
        if (++visited % 512 === 0) await yieldClear()
        if (!changes.has(key)) next._replaceRecord(key, item)
        else {
          flags.add(JSON.stringify([item.self_id, item.join_request_id]))
          groups.add(this._unreadKey(item.self_id, item.group_openid))
          const replacement = changes.get(key)
          if (replacement) next._replaceRecord(key, replacement)
        }
      }
      // Readers may have registered *during* the rebuild. Invalidate those
      // matching the cleared records immediately before swapping the maps.
      for (const [flag, lookups] of this._approvalLookups) if (flags.has(flag)) for (const lookup of lookups) lookup.changed = true
      for (const [group, lane] of this._officialLists) if (groups.has(group)) lane.version++
      for (const name of ['_records', '_applications', '_waitingNotices', '_unreadBySelf', '_unreadByGroup', '_unreadByScope', '_legacyRequests']) this[name] = next[name]
      return
    }
    // Publish synchronously so readers see the old or the new indexes as a unit.
    const groups = new Set()
    for (const [key, next] of changes) {
      const item = this._records.get(key)
      if (this._approvalLookups.size) this._invalidateApprovalLookups(item)
      if (this._officialLists.size && !groups.has(item.group_openid)) {
        groups.add(item.group_openid)
        this._invalidateOfficialList(item.self_id, item.group_openid)
      }
      this._replaceRecord(key, next)
    }
  }

  // The commit marker is the only authorization to apply staged pages. Each
  // page and its cursor advance share a batch. Restart finishes this before
  // loading requests, and a failed live recovery fences all later mutations.
  async _recoverClear (state) {
    const db = this._db.db
    if (state === undefined) state = await this._readPersisted(CLEAR_KEY)
    if (state !== undefined) {
      if (!Number.isSafeInteger(state?.pages) || state.pages < 0 || typeof state.committed !== 'boolean') throw joinImportConflict()
      for (let pages = state.pages; pages > 0; pages--) {
        const key = `${CLEAR_KEY}:${pages}`
        const ops = state.committed ? await this._readPersisted(key) : []
        if (state.committed && (!Array.isArray(ops) || !ops.length || ops.length > CLEAR_PAGE || ops.some(op =>
          typeof op?.key !== 'string' || !op.key.startsWith('request:') || (op.type !== 'del' &&
            (op.type !== 'put' || !op.value?.approval_hidden || this._levelKey(op.value) !== op.key))))) throw joinImportConflict()
        const next = { ...state, pages: pages - 1 }
        try {
          await db.batch([...ops, { type: 'del', key }, { type: 'put', key: CLEAR_KEY, value: next }], { sync: true })
        } catch (error) {
          if (!isDeepStrictEqual(await this._readPersisted(CLEAR_KEY), next)) throw error
        }
        if (pages % 4 === 0) await yieldClear()
      }
      // The final marker carries no user data. No page can run twice, even
      // if acknowledgement of this last cleanup is lost.
      if (state.committed && this._unverifiedMutation?.clear) await this._publishClear(this._unverifiedMutation.records)
      if (this._unverifiedMutation?.clear) this._unverifiedMutation.records = new Map()
      try { await db.batch([{ type: 'del', key: CLEAR_KEY }], { sync: true }) } catch (error) {
        if (await this._readPersisted(CLEAR_KEY) !== undefined) throw error
      }
    }
    this._unverifiedMutation = null
    return state?.committed === true
  }

  async _stageClear (changes, checkCurrent) {
    const db = this._db.db
    let pages = 0, page = []
    const stage = async () => {
      checkCurrent?.()
      pages++
      await db.batch([{ type: 'put', key: `${CLEAR_KEY}:${pages}`, value: page },
        { type: 'put', key: CLEAR_KEY, value: { pages, committed: false } }], { sync: true })
      page = []
      if (pages % 4 === 0) await yieldClear()
    }
    this._unverifiedMutation = { clear: true, records: changes }
    try {
      for (const [key, value] of changes) {
        const physical = this._levelKey(this._records.get(key))
        page.push(value ? { type: 'put', key: physical, value } : { type: 'del', key: physical })
        if (page.length === CLEAR_PAGE) await stage()
      }
      if (page.length) await stage()
      checkCurrent?.()
      await db.batch([{ type: 'put', key: CLEAR_KEY, value: { pages, committed: true } },
        { type: 'put', key: ORDER_KEY, value: this._nextOrder }], { sync: true })
    } catch (error) {
      if (!await this._recoverClear()) throw error
      return
    }
    await this._recoverClear({ pages, committed: true })
  }

  async clear (selfId = '', { scope, snapshot, checkCurrent } = {}) {
    this._assertReady()
    selfId = String(selfId || '')
    if (!selfId) return 0
    checkCurrent?.()
    const clears = this._clearing.get(selfId) || new Set()
    const operation = { scope, snapshot }
    clears.add(operation)
    this._clearing.set(selfId, clears)
    return this._enqueueMutation(async () => {
      checkCurrent?.()
      const changes = new Map()
      let scanned = 0
      for (const key of (snapshot || this._records).keys()) {
        if (++scanned % 256 === 0) { await yieldClear(); checkCurrent?.() }
        const item = this._records.get(key)
        if (item?.self_id !== selfId || item.approval_hidden || (scope && approvalScopeOf(item) !== scope) ||
            (snapshot && snapshot.get(key) !== item.store_order)) continue
        changes.set(key, clearedJoinRecord(item))
      }
      if (!changes.size) return 0
      if (this.type === 'level' && this._db && changes.size > CLEAR_PAGE) {
        await this._stageClear(changes, checkCurrent)
      } else if (this.type === 'json' && this._records.size > CLEAR_PAGE) {
        clearTimeout(this._saveTimer)
        this._saveTimer = null
        try { await this._queueJsonWrite(undefined, true, this._nextOrder, checkCurrent, changes) } catch (error) {
          this._scheduleSave()
          throw error
        }
        await this._publishClear(changes)
      } else {
        const hidden = [], removed = []
        for (const [key, next] of changes) next ? hidden.push(next) : removed.push(this._records.get(key))
        await this._persist(hidden, removed, { durable: true, nextOrder: this._nextOrder, beforeCommit: checkCurrent })
        await this._publishClear(changes)
      }
      return changes.size
    }).finally(() => {
      clears.delete(operation)
      if (!clears.size) this._clearing.delete(selfId)
    })
  }

  _resolutionStatus (value) {
    if (value === true || value === 1) return 'approved'
    if (value === false || value === 0) return 'declined'
    const normalized = String(value || '').toLowerCase()
    if (['approve', 'approved', 'yes', 'true', '1'].includes(normalized)) return 'approved'
    if (['decline', 'declined', 'reject', 'rejected', 'no', 'false', '0'].includes(normalized)) return 'declined'
    return normalized || 'resolved'
  }

  claimApproval (record, op, checkCurrent) {
    return this._enqueueMutation(async () => {
      checkCurrent?.()
      const key = this._keyOf(record)
      const current = this._records.get(key)
      if (!current || current.approval_hidden) throw new Error('申请记录已变更，请重新查看')
      if (current.approval_inflight && current.store_order === record.store_order && getQQBotJoinApplicant(current) === getQQBotJoinApplicant(record)) throw new Error('上次审批结果未在本地确认，请到 QQ 核对，避免重复审批')
      if (!getQQBotJoinApplicant(current)) throw new Error('申请记录缺少有效申请人 OpenID，请重新获取官方申请列表')
      if (current.applicant_normalized === false) throw new Error('旧申请记录的申请人信息冲突，请重新获取官方申请列表')
      if (getQQBotJoinApplicant(current) !== getQQBotJoinApplicant(record)) throw new Error('申请人已变更，请重新查看')
      if (current.store_order !== record.store_order) throw new Error('申请记录已变更，请重新查看')
      if (current.approval_scope) {
        const legacy = this._records.get(this._recordKey(record.self_id, record.group_openid, record.join_request_id))
        if (legacy?.approval_inflight) {
          // A list confirms the application, not the destination of a previous POST.
          const dispatchScope = legacy.approval_inflight.dispatch_scope ?? (!legacy.approval_verified_scope && legacy.gateway_event?.scope)
          if (!dispatchScope || dispatchScope === current.approval_scope) throw new Error('旧审批的账号环境或结果未确认，请到 QQ 核对，避免重复审批')
        }
      }
      if (current.status !== 'pending') throw new Error(`该申请已处理，当前状态: ${formatQQBotJoinStatus(current)}`)
      const next = { ...current, approval_inflight: { op, at: nowIso(), store_order: current.store_order, applicant_openid: getQQBotJoinApplicant(record), dispatch_scope: approvalScopeOf(current) || '' } }
      await this._persist([next], [], { durable: true, unsentClaim: { field: 'approval_inflight' }, beforeCommit: checkCurrent })
      this._replaceRecord(key, next)
      this._invalidateOfficialList(record.self_id, record.group_openid)
    })
  }

  checkApprovalDispatch (record, op) {
    const item = this._records.get(this._keyOf(record))
    const claim = item?.approval_inflight
    if (!this.isCurrentRequest(record) || !claim || claim.op !== op || claim.store_order !== record.store_order || claim.applicant_replaced ||
        applicantKey(claim.applicant_openid) !== getQQBotJoinApplicant(record)) {
      throw Object.assign(new Error('申请记录已变更，请重新查看'), { code: 'QQBOT_JOIN_APPROVAL_STALE' })
    }
  }

  releaseApproval (record) {
    return this._enqueueMutation(async () => {
      const key = this._keyOf(record)
      const current = this._records.get(key)
      if (!current?.approval_inflight || (current.approval_inflight.store_order ?? current.store_order) !== record.store_order) return
      if (current.approval_hidden) {
        const next = clearedJoinCheckpoint(current)
        if (next) {
          await this._persistRelease([next])
          this._replaceRecord(key, next)
        } else {
          await this._persistRelease([], [current])
          this._replaceRecord(key, null)
        }
        this._invalidateOfficialList(record.self_id, record.group_openid)
        return
      }
      const next = { ...current }
      delete next.approval_inflight
      // An approval for another application may have landed while this
      // unsent claim excluded the row from the application index.
      const changed = new Map([[key, next]])
      this._invalidateOlderApplications(changed)
      await this._persistRelease([...changed.values()])
      for (const [changedKey, item] of changed) this._replaceRecord(changedKey, item)
      this._invalidateOfficialList(record.self_id, record.group_openid)
    })
  }

  // Overlay the whole batch before comparing dates. A renewed application or
  // a replacement applicant must not inherit the old order's approval.
  _invalidateOlderApplications (changed, loading = false) {
    const batches = new Map()
    for (const [key, item] of changed) {
      const entry = orderedApplication(item)
      if (!entry) continue
      let batch = batches.get(entry.identity)
      if (!batch) {
        batch = { pending: new Map() }
        batches.set(entry.identity, batch)
      }
      if (item.status === 'pending') batch.pending.set(key, entry)
      else if (!batch.latest || earlierApplication(batch.latest, entry)) batch.latest = entry
    }
    // Visit each affected applicant once. A late pending row alone need not
    // revisit other pending rows, even when they share the same applicant.
    for (const identity of loading ? this._applications.keys() : batches.keys()) {
      const batch = batches.get(identity)
      const group = this._applications.get(identity)
      const reviewPending = (loading || batch?.latest) && group?.pending.size
      if (!reviewPending && !batch?.pending.size) continue
      let latest = batch?.latest
      for (const [key, entry] of group?.approved || []) {
        if (!changed.has(key) && (!latest || earlierApplication(latest, entry))) latest = entry
      }
      if (!latest) continue
      const time = latest.item.resolved_at || latest.item.updated_at || nowIso()
      const invalidate = (entry, key) => {
        if (!earlierApplication(entry, latest)) return
        const { item } = entry
        const next = { ...item, status: 'invalidated', resolution: 'invalidated', invalidated_by: latest.item.join_request_id,
          resolved_at: time, seen_at: item.seen_at || time, updated_at: time }
        clearJoinUnread(next)
        changed.set(key, next)
      }
      batch?.pending.forEach(invalidate)
      if (reviewPending) {
        for (const [key, entry] of group.pending) if (!changed.has(key)) invalidate(entry, key)
      }
    }
  }

  async resolve (selfId, groupOpenid, requestId, resolution = 'resolved', details = {}) {
    this._assertReady()
    if (selfId && typeof selfId === 'object') {
      const input = selfId
      const identity = this._identity(input)
      selfId = identity.selfId
      groupOpenid = identity.groupOpenid
      requestId = identity.requestId
      resolution = input.status ?? input.resolution ?? input.approve ?? resolution
      details = input.details ?? input
    }
    selfId = String(selfId || '')
    groupOpenid = String(groupOpenid || '')
    requestId = String(requestId || '')
    if (!selfId || !groupOpenid || !requestId) return null

    return this._enqueueMutation(async () => {
      const key = this._keyOf({ self_id: selfId, group_openid: groupOpenid, join_request_id: requestId, approval_scope: details?.approval_scope })
      const current = this._records.get(key)
      if (!current || current.auto_approved || (details?.store_order !== undefined && (current.approval_inflight?.store_order ?? current.store_order) !== details.store_order)) return null
      const applicant = getQQBotJoinApplicant(current)
      if (details?.applicant_openid && (!applicant || current.approval_inflight?.applicant_replaced ||
          applicantKey(current.approval_inflight?.applicant_openid) !== applicant || applicantKey(details.applicant_openid) !== applicant)) return null
      const item = { ...current }
      const status = this._resolutionStatus(resolution)
      const time = nowIso()
      const safeDetails = jsonObject(typeof resolution === 'object' ? resolution : details)
      const resolvedStatus = typeof resolution === 'object'
        ? this._resolutionStatus(resolution.status ?? resolution.resolution ?? resolution.approve)
        : status
      item.status = resolvedStatus
      item.resolution = resolvedStatus
      item.resolved_at = toIso(safeDetails.resolved_at, time)
      if (!item.approval_hidden) {
        item.reason = resolvedStatus === 'declined' ? safeDetails.reason ?? '' : ''
        item.official_message = safeDetails.official_message ?? ''
      }
      item.block = resolvedStatus === 'declined' && (safeDetails.block === true || safeDetails.block === 1 || ['1', 'yes', 'true'].includes(String(safeDetails.block || '').toLowerCase()))
      delete item.approval_inflight
      clearJoinUnread(item)
      item.seen_at = item.seen_at || time
      item.updated_at = time
      const changed = new Map([[key, item]])

      this._invalidateOlderApplications(changed)

      // The applicant was needed to reconcile the in-flight result and
      // invalidate earlier requests. Once settled, honour the original clear.
      const removed = []
      if (item.approval_hidden) {
        const checkpoint = clearedJoinCheckpoint(item)
        if (checkpoint) changed.set(key, checkpoint)
        else { changed.delete(key); removed.push(item) }
      }
      await this._persist([...changed.values()], removed, { durable: true })
      if (removed.length) this._replaceRecord(key, null)
      for (const [changedKey, next] of changed) this._replaceRecord(changedKey, next)
      this._invalidateOfficialList(selfId, groupOpenid)
      return clone(item)
    })
  }

  findByFlag (selfId, flag, groupOpenid = '', { unique = false, scope } = {}) {
    this._assertReady()
    if (selfId && typeof selfId === 'object') {
      const input = selfId
      selfId = input.self_id ?? input.selfId ?? ''
      flag = input.flag ?? input.join_request_id ?? input.joinRequestId ?? ''
      groupOpenid = input.group_openid ?? input.groupOpenid ?? ''
    }
    selfId = String(selfId || '')
    flag = String(flag || '')
    groupOpenid = String(groupOpenid || '')
    if (!selfId || !flag) return null
    const matches = this._recordsByFlag(selfId, flag, groupOpenid).filter(item => !scope || approvalScopeOf(item) === scope)
    if (unique && matches.length > 1) throw new Error('申请 ID 对应多个群，请用本地序号或群审批入口')
    return clone(matches.sort((a, b) => this._sortRecords(a, b))[0] || null)
  }

  approvalGroupsForFlag (selfId, flag, scope) {
    this._assertReady()
    return this._recordsByFlag(String(selfId), String(flag)).filter(item => {
      const source = approvalScopeOf(item)
      return !scope || !source || source === scope
    }).map(record => record.group_openid)
  }

  _recordsByFlag (selfId, flag, groupOpenid = '') {
    return [...this._records.values()]
      .filter(record => !record.approval_hidden && record.self_id === selfId && record.join_request_id === flag && (!groupOpenid || record.group_openid === groupOpenid))
  }

  findBySequence (selfId, sequence, { scope, group_openid: group } = {}) {
    this._assertReady()
    selfId = String(selfId || '')
    const record = selfId ? this._findSequence(sequence, selfId) : null
    return record && (!scope || approvalScopeOf(record) === scope) && (!group || record.group_openid === group) ? record : null
  }

  findAnyBySequence (sequence) {
    this._assertReady()
    return this._findSequence(sequence)
  }

  _findSequence (sequence, selfId) {
    sequence = Number(sequence)
    if (!Number.isSafeInteger(sequence) || sequence <= 0) return null
    let match
    for (const record of this._records.values()) {
      if ((selfId && record.self_id !== selfId) || record.store_order !== sequence) continue
      // A cleared duplicate may still have old buttons carrying the same order.
      if (match || record.order_ambiguous) throw Object.assign(new Error('本地加群申请序号重复，请使用官方申请 ID'), { code: 'QQBOT_JOIN_ORDER_AMBIGUOUS' })
      match = record
    }
    return match && !match.approval_hidden ? clone(match) : null
  }

  findAnyByFlag (flag) {
    this._assertReady()
    flag = String(flag || '')
    if (!flag) return null
    const item = [...this._records.values()]
      .filter(record => !record.approval_hidden && record.join_request_id === flag)
      .sort((a, b) => this._sortRecords(a, b))[0]
    return clone(item || null)
  }

  async expire (options = {}, before) {
    this._assertReady()
    if (typeof options === 'string') options = { self_id: options, before }
    else if (typeof options === 'number' || options instanceof Date) options = { before: options }
    else if (!options || typeof options !== 'object') options = {}
    const selfId = String(options.self_id ?? options.selfId ?? '')
    const groupOpenid = String(options.group_openid ?? options.groupOpenid ?? '')
    const requestId = String(options.join_request_id ?? options.joinRequestId ?? options.request_id ?? '')
    const cutoff = options.maxAgeMs != null
      ? Date.now() - Math.max(0, Number(options.maxAgeMs) || 0)
      : (toIso(options.before, nowIso()) ? Date.parse(toIso(options.before, nowIso())) : Date.now())

    return this._enqueueMutation(async () => {
      const changed = new Map()
      const time = nowIso()
      for (const [key, item] of this._records) {
        if (item.approval_hidden || item.approval_inflight || item.status !== 'pending' || (selfId && item.self_id !== selfId) || (groupOpenid && item.group_openid !== groupOpenid) || (requestId && item.join_request_id !== requestId)) continue
        const itemTime = Date.parse(item.application_time || item.created_at || '')
        if (!Number.isFinite(itemTime) || itemTime > cutoff) continue
        changed.set(key, { ...item, status: 'expired', resolution: 'expired', resolved_at: time,
          unread: false, seen_at: item.seen_at || time, updated_at: time })
      }
      if (changed.size) await this._persist([...changed.values()], [], { durable: true })
      for (const [key, item] of changed) {
        this._replaceRecord(key, item)
        this._invalidateOfficialList(item.self_id, item.group_openid)
      }
      return changed.size
    })
  }

  async flush () {
    if (this._initPromise) await this._initPromise
    if (!this._ready) return
    await this._enqueueMutation(async () => {
      if (this.type !== 'json') return
      if (this._saveTimer) {
        clearTimeout(this._saveTimer)
        this._saveTimer = null
        await this._queueJsonWrite(this._records.values(), true)
      }
      await this._writeQueue
    })
  }

  async close () {
    await this.flush()
    if (!this._ready) return
    if (this.type === 'json') {
      await this._queueJsonWrite(this._records.values(), !!this._maintenanceClosing)
      await this._writeQueue.catch(() => {})
    }
    await this._closeLevel()
    this._ready = false
  }
}

const joinRequestStore = new JoinRequestStore()

export { JoinRequestStore }
export default joinRequestStore
