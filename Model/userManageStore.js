import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pluginPath } from './common.js'
import { getQQBotChatTarget, getQQBotMessageUserOpenid, isKnownQQBotOpenid, getQQBotCommandOperator, getQQBotCommandConversation } from './messageIdentity.js'
import { historyNickname } from './messageProfile.js'
import { nudgeAction } from './nudge.js'
import { friendData, scopedUserInfo } from './userInfoService.js'
import { captureHistoryRaw, historyAttachmentPreview } from './historyRaw.js'
import { HistorySearch, isHistorySearchCommand } from './historySearch.js'
import { migrateLegacyUsers } from './legacyUsers.js'

const LEVEL_DATA_DIR = join(pluginPath, 'db', 'userManage')
const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotUserManage')
const HISTORY_LIMIT = 500 // only legacy recent-index / quote windows, not retention
const HISTORY_DELETE_BATCH = 32
const HISTORY_SEQ_CACHE = 4096
const HISTORY_CACHE_LIMIT = 20
const RECENT_GROUP_LIMIT = 10000
const RECENT_GROUP_WINDOW_PAGES = 500
const RECENT_GROUP_MAX_PAGES = 5000
const RECENT_GROUP_SNAPSHOT_TTL = 2 * 60 * 1000
const RECENT_GROUP_SNAPSHOT_LIMIT = 8
const DIALOG_PAGE_LIMIT = 256
const GROUP_TIMELINE_PREFIX = 'historyGroupTime:1:'
const GROUP_CHECK_PREFIX = 'historyGroupCheck:1:'
const TIMELINE_MIGRATION_BATCH = 128
const HISTORY_TIME_INDEX_VERSION = 2
const HISTORY_RECEIPT_VERSION = 2
const HISTORY_ALIAS_MARKER = 'meta:historyAliasIndex:2:'
const OUTBOUND_HISTORY_RETRY_LIMIT = 1024
const OUTBOUND_PENDING_PREFIX = 'historyOutboundPending:'
const OUTBOUND_RECEIPT_PREFIX = 'historyOutboundReceipt:'
const LEGACY_OUTBOUND_PREFIX = 'historyLegacyOutbound:2:'
const OUTBOUND_RECEIPT_MIGRATION = 'meta:historyOutboundReceipts:2:'
const RAW_TEXT_LIMIT = 4000
const USER_CACHE_LIMIT = 10000
const GROUP_CACHE_LIMIT = 5000
const INDEX_VERSION = 2
const INDEX_VERSION_KEY = 'meta:recentIndexVersion'

function nowIso () { return new Date().toISOString() }
// Sequence numbers remain global to the dialog. Only a verified owner can
// expose a row through an account-bound command. Undefined is for maintenance.
function historyScope (row) { return row.local_bot ? row.outbound_scope : row.inbound_scope }
// An order-independent checksum lets appends, deletions and late ownership
// repairs update the same header without decoding older rows on every page.
function scopeSequenceHash (seq) {
  return BigInt('0x' + createHash('sha256').update(String(seq)).digest('hex').slice(0, 32))
}
function adjustScopeCount (counts, row, delta) {
  const scope = historyScope(row)
  if (!scope) return
  const key = `scope:${scope}`
  const checksum = `checksum:${scope}`, count = (counts[key] || 0) + delta
  // Old headers without a checksum must be rebuilt from the canonical rows.
  if (count <= 0) delete counts[checksum]
  else if (!counts[key] || (typeof counts[checksum] === 'string' && /^\d{1,39}$/.test(counts[checksum]))) {
    counts[checksum] = String((counts[key] ? BigInt(counts[checksum]) : 0n) ^ scopeSequenceHash(row.seq))
  } else delete counts[checksum]
  if (count > 0) counts[key] = count
  else delete counts[key]
}
function inHistoryScope (row, scope) { return scope === undefined || Boolean(scope && historyScope(row) === scope) }
// Store runs of consecutive dialog sequences, not just a high-water mark:
// a replay can establish ownership of a previously invisible row in a gap.
function inDeletionPreview (ranges, seq) {
  if (!ranges) return true
  let lo = 0, hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ranges[mid][1] < seq) lo = mid + 1
    else hi = mid
  }
  return lo < ranges.length && ranges[lo][0] <= seq
}

function historyDeletionBytes (row) {
  return row.search_bytes || Buffer.byteLength(row.raw_message || '') * 6 + 64 * 1024
}

// Keep one fingerprint per bounded batch, never the message bodies. The
// legacy array importer supplies an empty preview when the field is absent.
function historyBatchDigest (rows) {
  const hash = createHash('sha256')
  for (const row of rows) hash.update(JSON.stringify({ raw_message: '', ...row }))
  return hash.digest('base64')
}

function * previewSequences (ranges) {
  for (let i = ranges.length - 1; i >= 0; i--) {
    for (let seq = ranges[i][1]; seq >= ranges[i][0]; seq--) yield seq
  }
}

function deletedSearchRows () {
  const dialogs = new Map()
  return {
    record (key, rows) {
      const runs = dialogs.get(key) || []
      for (const row of rows) {
        const seq = Number(row.seq), last = runs.at(-1)
        if (last && last[0] === seq + 1) last[0] = seq
        else runs.push([seq, seq])
      }
      dialogs.set(key, runs)
    },
    async prune (search, selfId, checkCurrent) {
      if (!dialogs.size || !search) return
      for (const runs of dialogs.values()) runs.reverse()
      await search.pruneDeleted(selfId, (key, seq) => dialogs.has(key) && inDeletionPreview(dialogs.get(key), seq), checkCurrent)
    }
  }
}
function scopeSequencePrefix (key, scope) { return `historyScopeSeq:${JSON.stringify([key, scope])}:` }
function scopeSequenceOp (key, row, type = 'put') {
  const scope = historyScope(row)
  return scope ? [{ type, key: scopeSequencePrefix(key, scope) + String(row.seq).padStart(12, '0'), ...(type === 'put' && { value: true }) }] : []
}
function pathPresent (path) {
  try { return Boolean(fs.statSync(path, { throwIfNoEntry: false })) } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}
function speechPartition (selfId, group, scope) {
  return `group:${createHash('sha256').update(JSON.stringify([String(selfId), group, scope])).digest('hex')}:`
}
function inboundStatisticPut (key, sink, row) {
  const partition = sink === 'speech' ? speechPartition(row.selfId, row.group, row.accountScope) : ''
  return { type: 'put', key: `inboundStat:${sink}:${partition}${key}`, value: { ...row, deliveryKey: key } }
}
function historyImportConflict () {
  return Object.assign(new Error('旧聊天记录与已写入的记录冲突，已停止导入，保留双方数据'), { code: 'QQBOT_HISTORY_IMPORT_CONFLICT' })
}

function outboundPendingConflict () {
  return Object.assign(historyImportConflict(), { preservesPending: true })
}

function invalidHistoryImport (message) {
  return Object.assign(new Error(`${message}，已停止导入并保留原记录`), { code: 'QQBOT_HISTORY_IMPORT_INVALID' })
}

// Sequence keys use a fixed 12-digit numeric field for chronological traversal.
const MAX_HISTORY_SEQ = 999_999_999_999

function historySequence (value) {
  const number = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : NaN
  return Number.isSafeInteger(number) && number >= 0 && number <= MAX_HISTORY_SEQ ? number : undefined
}

function historyHighWater (value) {
  if (value === undefined) return 0
  const seq = historySequence(value?.__originalValue ?? value)
  if (seq === undefined) throw invalidHistoryImport('历史序号高水位无效')
  return seq
}

function inboundHistoryReceiptSeq (record) {
  const seq = historySequence(record?.seq ?? record)
  if (!seq) throw historyImportConflict()
  return seq
}

function checkInboundHistoryReceipts (left, right) {
  if (left !== undefined && right !== undefined &&
      (inboundHistoryReceiptSeq(left) !== inboundHistoryReceiptSeq(right) || left?.allowedBusiness !== right?.allowedBusiness)) throw historyImportConflict()
}

function isHistoryRaw (value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function historyRawDigest (raw) {
  return createHash('sha256').update(JSON.stringify(raw)).digest('hex')
}

function missingHistoryRaw () {
  return Object.assign(new Error('聊天记录引用的 raw 数据缺失或无效'), { code: 'QQBOT_HISTORY_RAW_MISSING' })
}

function isHistoryDataError (error) {
  return error?.name === 'SyntaxError' || ['LEVEL_DECODE_ERROR', 'QQBOT_HISTORY_IMPORT_CONFLICT', 'QQBOT_HISTORY_IMPORT_INVALID', 'QQBOT_HISTORY_RAW_MISSING', 'QQBOT_HISTORY_SEQ_RANGE'].includes(error?.code)
}

function outboundHistoryKey (history, msg, stored = false) {
  const supplied = Number(msg.seq)
  if (msg.local_bot !== true || msg.durableInbound || (!stored && Number.isSafeInteger(supplied) && supplied > 0) ||
      typeof msg.message_id !== 'string' || !msg.message_id.trim()) return ''
  // Unscoped legacy rows and pending writes keep their old namespace. An old
  // receipt or tombstone cannot prove ownership of a new scoped delivery.
  const identity = msg.outbound_scope ? [msg.outbound_scope, history, msg.message_id] : [history, msg.message_id]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

function validateLegacyHistoryRow (row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !historySequence(row.seq)) {
    throw invalidHistoryImport('旧聊天记录缺少有效序号')
  }
  if (row.raw != null && !isHistoryRaw(row.raw)) throw invalidHistoryImport('旧聊天记录包含无法识别的内嵌 raw 记录')
}

function unconfirmedManagementWrite (cause, readError, message) {
  return Object.assign(new Error(message || readError?.message || cause.message, { cause }), {
    code: 'QQBOT_MANAGEMENT_UNCONFIRMED', readError
  })
}

function sameHistoryValue (left, right) {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameHistoryValue(left[key], right[key]))
}

function safeText (value = '', max = 200) {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '')
  return max > 0 ? text.slice(0, max) : text
}

// The SDK may omit a literal tag or rewrite it as a segment. Keep the
// single-line caption separately so raw_message still describes the SDK event.
function literalHistoryPreview (raw) {
  const content = (raw?.d || raw)?.content
  if (typeof content === 'string' && content.includes('<')) return safeText(content.replace(/[\t-\r]+/g, ' '), RAW_TEXT_LIMIT)
}

function historyNudge (item, raw) {
  const type = raw?.d?.message_type
  return !item.local_bot && (type === 104 || type === '104') && nudgeAction(raw.t, raw.d)
}

function isHistoryDeleteCommand (text) {
  // The framework's slash setting at receipt time may differ from today's.
  // Only preserve the ID links here; dispatch still checks the live setting.
  return typeof text === 'string' && /^\s*(?:#|[＃井/]\s*)q+bot删除(?:群|私聊)最近发言\s/i.test(text)
}
function scopedUser (user, scope) {
  if (!user || scope === undefined) return user
  const profile = user.profile_scopes?.[scope], groups = user.group_scopes?.[scope]
  return scope && (profile || groups) ? { self_id: user.self_id, openid: user.openid, ...profile, groups: groups || {} } : null
}

function scopedGroup (group, scope) {
  if (!group || scope === undefined) return group
  const observed = group.account_scopes?.includes(scope), profile = group.profile_scopes?.[scope]
  if (!scope || (!observed && !profile)) return null
  // Older rows only identify the accounts that observed the group. Their
  // shared name, remark and number have no recorded source account.
  return { self_id: group.self_id, openid: group.openid, account_scopes: observed ? [scope] : [], ...profile }
}

function matchesUser (user, keyword) {
  const groups = Object.entries(user.groups || {}).flatMap(([id, member]) => [id, member?.nickname, member?.member_nickname])
  return [user.openid, user.nickname, user.official_nickname, ...groups].some(field => String(field || '').toLowerCase().includes(keyword))
}
const userIdentity = id => typeof id === 'string' && /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id

function foldFriend (row, previous, scope) {
  const { info, profile } = row.openid === row.openid.toUpperCase() ? friendData(row, previous, scope) : friendData(previous, row, scope)
  if (typeof info.friend !== 'boolean' && !profile) return previous
  return { user_info: info, profile_scopes: { [scope]: profile } }
}

function friendRelation (info = {}) {
  const added = info.relation_event_friend === true && info.relation_event_timed !== false ? info.relation_event_at : 0
  const time = info.relation_time ?? (Number.isFinite(added) && added > 0 ? Math.floor(added / 1000) : 0)
  return { present: info.friend, time, job: info.relation_job,
    notice: [info.relation_gateway_event, info.relation_event_at, info.relation_event_friend],
    version: JSON.stringify([info.friend, time, info.relation_job, info.relation_at, info.relation_gateway_event,
      info.relation_event_at, info.relation_event_friend, info.private_message_events]) }
}

function noteFriendAlias (counter, id, name) {
  if (name === id) return
  if (!counter.aliases.has(id)) counter.aliases.set(id, new Set())
  counter.aliases.get(id).add(name)
}

function compareSpeech (at, event, priorAt, prior) {
  if (Math.floor(at / 1000) === Math.floor(priorAt / 1000) && event?.stream && event.stream === prior?.stream && Number.isSafeInteger(event.seq) && Number.isSafeInteger(prior.seq)) return event.seq - prior.seq
  return (at || 0) - (priorAt || 0)
}

// A card inherited by a later speech still belongs to the original observation.
function cardEvidence (row) {
  return row?.card_evidence || { at: row?.event_at || 0, event: row?.member_message_event }
}

function nameEvidence (row) {
  return row?.nickname_evidence || { at: row?.event_at || 0, event: row?.member_message_event }
}

function inMembership (marker, at, event) {
  const prior = marker?.member_event || marker?.kick_after
  if (prior?.stream && prior.stream === event?.stream && Number.isSafeInteger(prior.seq) && Number.isSafeInteger(event.seq)) return event.seq > prior.seq
  const since = marker?.event_at ?? (Date.parse(marker?.updated_at) || 0)
  return marker?.left ? at > since : at >= since
}

function memberInPeriod (row, boundary) {
  if (!row || !boundary) return row
  if (!inMembership(boundary, row.event_at, row.member_message_event)) return undefined
  const card = cardEvidence(row)
  return row.member_nickname && !inMembership(boundary, card.at, card.event)
    ? { ...row, member_nickname: '', card_evidence: undefined } : row
}

function mergeUserViews (openid, views, periods) {
  const rows = views.filter(Boolean)
  if (!rows.length) return null
  if (rows.length === 1) return rows[0].openid === openid ? rows[0] : { ...rows[0], openid }
  const merged = { self_id: rows[0].self_id, openid, groups: {} }
  for (const row of rows) {
    if (row.first_seen_at && (!merged.first_seen_at || row.first_seen_at < merged.first_seen_at)) merged.first_seen_at = row.first_seen_at
    if (row.last_seen_at && (!merged.last_seen_at || row.last_seen_at > merged.last_seen_at)) merged.last_seen_at = row.last_seen_at
    if ((row.nickname || row.official_nickname) && (!merged.nickname || compareSpeech(row.nickname_at, row.nickname_event, merged.nickname_at, merged.nickname_event) > 0)) {
      merged.nickname = row.nickname || row.official_nickname
      merged.official_nickname = row.official_nickname
      merged.nickname_at = row.nickname_at
      merged.nickname_event = row.nickname_event
    }
    if (row.avatar && (!merged.avatar || compareSpeech(row.avatar_at, row.avatar_event, merged.avatar_at, merged.avatar_event) > 0)) {
      merged.avatar = row.avatar
      merged.avatar_at = row.avatar_at
      merged.avatar_event = row.avatar_event
    }
  }
  // Merge each group's fields from newest to oldest. A newer speech can
  // supply a nickname without saying anything about the member card.
  const cards = rows.flatMap(row => Object.entries(row.groups || {}))
  cards.sort(([, a], [, b]) => compareSpeech(b?.event_at, b?.member_message_event, a?.event_at, a?.member_message_event))
  for (const [id, stored] of cards) {
    // Filter each spelling before an old stay's clock can win the merge.
    const period = periods?.get(id)
    const card = memberInPeriod(stored, period?.member_event || stored?.group_openid || stored?.card_evidence ? period : undefined)
    if (!card) continue
    const current = merged.groups[id]
    if (!current) merged.groups[id] = { ...card }
    else {
      const next = cardEvidence(card), prior = cardEvidence(current)
      if (card.member_nickname && (!current.member_nickname || compareSpeech(next.at, next.event, prior.at, prior.event) > 0)) {
        current.member_nickname = card.member_nickname
        current.card_evidence = next
      }
      const name = nameEvidence(card), previous = nameEvidence(current)
      if (card.nickname && (!current.nickname || compareSpeech(name.at, name.event, previous.at, previous.event) > 0)) {
        current.nickname = card.nickname
        current.nickname_evidence = name
      }
    }
  }
  return merged
}
function pageSlice (list = [], page = 1, size = 10) {
  size = Math.min(100, Math.max(1, Number.isFinite(Number(size)) ? Math.floor(Number(size)) : 10))
  const total = list.length
  const pageCount = Math.max(1, Math.ceil(total / size))
  const current = Math.min(Math.max(1, Number(page) || 1), pageCount)
  return { list: list.slice((current - 1) * size, current * size), page: current, pageCount, total }
}

// Apply after merging aliases or official-only groups. Keep just the sorted
// prefix needed for this page, independent of the physical iteration order.
function openidPage (page, size, defaultSize) {
  const requested = Math.max(1, Math.floor(Number(page)) || 1)
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(size)) || defaultSize))
  const limit = requested * pageSize, rows = []
  const byOpenid = (a, b) => a.openid < b.openid ? -1 : a.openid > b.openid ? 1 : 0
  let total = 0
  return {
    add (row) {
      total++
      rows.push(row)
      if (rows.length >= 2 * limit) {
        rows.sort(byOpenid)
        rows.length = limit
      }
    },
    result () {
      return { ...pageSlice(rows.sort(byOpenid), requested, pageSize), total, pageCount: Math.max(1, Math.ceil(total / pageSize)) }
    }
  }
}

class UserManageStore {
  constructor () {
    this.type = 'level'
    this._db = null
    this._ready = false
    this._data = this._empty()
    this._saveTimer = null
    this._historyCache = new Map()
    this._recentGroupIndexes = new Map()
    this._recentUserIndexes = new Map()
    this._recentGroupIndexBySeq = new Map()
    this._recentUserIndexBySeq = new Map()
    this._unverifiedRecentIndexes = new Set()
    this._jsonHistories = {}
    this._jsonHistoryRaw = {}
    this._historyKeys = new Set()
    this._userAliases = new Map()
    this._friendCounts = new Map()
    this._historyViewStarts = new Map()
    this._historyWriteQueues = new Map()
    this._historyAliasWrites = new Map()
    this.pendingHistoryAppends = new Map()
    this._outboundHistoryRetries = new Map()
    this._outboundHistoryRetryDelay = 1000
    this._outboundHistorySpilled = false
    this._historyCommitQueues = new Map()
    this._inboundBusinessStarts = new Set()
    this._historyHeads = new Map()
    this._historyPageChecks = new WeakMap()
    this._entityCaches = { user: new Map(), group: new Map() }
    this._entityReads = new Map()
    this._entityWriteQueues = new Map()
    this._unverifiedBlacklist = new Map()
    this._unverifiedCancellations = new Map()
    this._unverifiedFullBindings = new Map()
    this._dirtyEntityWrites = new Map()
    this._dirtyEntityInFlight = null
    this._dirtyEntityWaiters = []
    this._dirtyEntityFlushTimer = null
    this._dirtyEntityFlushPromise = null
    this._dirtyEntityFailures = 0
    this._jsonWriteQueue = Promise.resolve()
    this._writeSeq = 0
    this._recentSnapshots = new Map()
    this._dialogPages = new Map()
    this._dialogPageRequests = new Map()
    this._recentDeletionRevision = new Map()
    this._timelineMigrations = new Map()
    this._timelineReady = new Set()
    this._timelineStopping = false
    this._legacyIndexMigrationPending = false
    this._legacyIndexMigrationPromises = new Map()
    this._legacyIndexReady = new Set()
  }

  _empty () {
    return {
      users: {},
      groups: {},
      blacklistUsers: {},
      blacklistGroups: {},
      cancellations: {},
      pendingCancels: {},
      fullBindings: {},
      fullGroupEvents: {},
      historySeqs: {},
      historyAudits: {}
    }
  }

  _jsonPath () { return join(JSON_DATA_DIR, 'userManage.json') }
  _key (selfId, id) { return `${selfId}:${id}` }
  _historyKey (selfId, targetOpenid, type = 'group') { return type === 'user' ? `user:${selfId}:${targetOpenid}` : `${selfId}:${targetOpenid}` }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init (beforeBackground) {
    if (this._maintenanceClosing || this._sealed) throw Error('用户管理存储已关闭')
    if (this._ready) return
    this.type = 'level'
    this._data = this._empty()
    this._historyCache.clear()
    this._recentGroupIndexes.clear()
    this._recentUserIndexes.clear()
    this._recentGroupIndexBySeq.clear()
    this._recentUserIndexBySeq.clear()
    this._unverifiedRecentIndexes.clear()
    this._recentSnapshots.clear()
    this._dialogPages.clear()
    this._dialogPageRequests.clear()
    this._recentDeletionRevision.clear()
    this._timelineMigrations.clear()
    this._timelineReady.clear()
    this._timelineStopping = false
    this._legacyIndexMigrationPending = false
    this._legacyIndexMigrationPromises.clear()
    this._legacyIndexReady.clear()
    this._jsonHistories = {}
    this._jsonHistoryRaw = {}
    this._historyKeys.clear()
    this._userAliases.clear()
    this._friendCounts.clear()
    this._historyViewStarts.clear()
    this._historyWriteQueues.clear()
    this._historyAliasWrites.clear()
    this._historyCommitQueues.clear()
    this._inboundBusinessStarts.clear()
    this._historyHeads.clear()
    this._entityCaches.user.clear()
    this._entityCaches.group.clear()
    this._entityReads.clear()
    this._entityWriteQueues.clear()
    this._unverifiedBlacklist.clear()
    this._unverifiedCancellations.clear()
    this._unverifiedFullBindings.clear()
    this._dirtyEntityWrites.clear()
    this._dirtyEntityInFlight = null
    this._dirtyEntityWaiters = []
    if (this._dirtyEntityFlushTimer) clearTimeout(this._dirtyEntityFlushTimer)
    this._dirtyEntityFlushTimer = null
    this._dirtyEntityFlushPromise = null
    this._dirtyEntityFailures = 0
    const fallback = join(JSON_DATA_DIR, 'rows.sqlite')
    const marker = join(JSON_DATA_DIR, 'rows-imported.json')
    const existingFallback = pathPresent(marker) || pathPresent(fallback)
    const existingLevel = !existingFallback && pathPresent(join(LEVEL_DATA_DIR, 'CURRENT'))
    if (!existingFallback && !existingLevel && pathPresent(LEVEL_DATA_DIR) && fs.readdirSync(LEVEL_DATA_DIR).some(name => /^(?:MANIFEST-|\d+\.(?:ldb|sst|log)$)/.test(name))) {
      throw new Error('历史 LevelDB 的 CURRENT 缺失，但仍有旧数据库文件，已停止打开原库')
    }
    const openRows = async () => {
      const { openHistoryFallbackDb } = await import('./historyFallbackDb.js')
      this._db = openHistoryFallbackDb(fallback, { marker, imported: 'meta:jsonRowsImported', done: 1 })
      await this._importJsonHistory()
      this._db.confirmImport()
    }
    const useRows = existingFallback || (!existingLevel && pathPresent(this._jsonPath()))
    try {
      // A working LevelDB installation on the upgraded host is not evidence
      // that it contains the history from the old JSON backend.
      if (useRows) {
        await openRows()
      } else {
        const { default: Level } = await import('./level.js')
        fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
        // A single shared history database holds four posting ranges while
        // compacting. Keep this cache local to that store, never per bot.
        this._db = new Level(LEVEL_DATA_DIR, { cacheSize: 32 * 1024 * 1024, writeBufferSize: 16 * 1024 * 1024,
          skipCleanupPrefixes: ['hc:', 'hd:', 'historyReceipt:', 'historyOutboundReceipt:', OUTBOUND_PENDING_PREFIX, 'inboundBusiness:', 'inboundStat:', 'historySearch:', 'historySearchDoc:', 'historyItem:', 'historyRaw:', 'historyTime:', 'historyScopeSeq:', 'historyGroupTime:', 'historyGroupCheck:', 'historyAlias:', 'historyReceivedGroup:'] })
        await this._db.open({ cleanup: false })
        if (!await this._historyGet('meta:jsonRowsImported')) {
          const db = this._diskHistory()
          if (await this._historyGet('meta:jsonRowsImporting')) await this._importJsonHistory()
          else if (pathPresent(this._jsonPath())) {
            let hasData = false
            for await (const key of db.keys()) {
              if (!key.startsWith('meta:')) { hasData = true; break }
            }
            if (!hasData) await this._importJsonHistory()
            else logger.warn('[QQBot-Plugin] 检测到旧用户管理 JSON 与已有数据的 LevelDB 并存，未自动合并，原文件保留。')
          }
        }
      }
      await this._loadHistoryMetadata()
    } catch (err) {
      if (this._db) { try { await this._db.close() } catch {}; this._db = null }
      if (useRows || existingLevel || pathPresent(join(LEVEL_DATA_DIR, 'CURRENT')) || ['EACCES', 'EPERM'].includes(err.code) || /lock|already open|corrupt/i.test(err.message)) throw err
      fs.mkdirSync(JSON_DATA_DIR, { recursive: true, mode: 0o700 })
      try {
        await openRows()
        await this._loadHistoryMetadata()
      } catch (error) { await this._db?.close(); this._db = null; throw error }
      logger.warn('[QQBot-Plugin] 用户管理改用磁盘 JSON 行存储:', err.message)
    }
    this.historySearch = new HistorySearch(this)
    try {
      await this.historySearch.compact.open()
      await beforeBackground?.(this)
    } catch (error) {
      await this._db.close()
      this._db = null
      throw error
    }
    this._ready = true
    this.startHistorySearch()
    this._scheduleOutboundHistoryRetry()
    this.inboundStatistics?.start()
  }

  async migrateLegacy (selfId, scope, runtime) {
    // The startup hook runs before backfill and pending outbound recovery.
    // Also serialize explicit maintenance runs after the store has opened.
    const run = async () => {
      if (!this._diskHistory()) throw new Error('用户管理数据库尚未打开')
      const search = this.historySearch ||= new HistorySearch(this)
      const pause = search.task && !search.stopped
      if (pause) search.stopped = true
      try {
        // Pause at the next backfill boundary, without waiting for an entire
        // archive or triggering outbound recovery ahead of this migration.
        if (pause) await search.task
        await Promise.all(this._timelineMigrations.values())
        if (!runtime) {
          await Promise.allSettled(this._entityWriteQueues.values())
          await this._dirtyEntityFlushPromise
          if (this._dirtyEntityWrites.size) await this._flushDirtyEntityWrites()
        }
        return await migrateLegacyUsers(this, String(selfId), scope, userIdentity, runtime)
      } finally {
        if (pause && !this._timelineStopping && !search.shutdown) {
          search.stopped = false
          this.startHistorySearch()
        }
      }
    }
    const task = (this._legacyUsersTask || Promise.resolve()).then(run, run)
    this._legacyUsersTask = task
    try { return await task } finally {
      if (this._legacyUsersTask === task) this._legacyUsersTask = null
    }
  }

  async _legacyHistoryHeadOp (key, ops) {
    const head = await this._historyHead(key)
    if (!head.scopeCounts) return
    const scopeCounts = { ...head.scopeCounts }
    for (const op of ops) if (op.key.startsWith('historyItem:')) adjustScopeCount(scopeCounts, op.value, 1)
    ops.push({ type: 'put', key: `historyHead:${key}`, value: { ...head, scopeCounts } })
  }

  async _legacyHistoryOps (key, itemKey, row, scope, serial) {
    const split = key.lastIndexOf(':'), id = key.slice(0, split), target = key.slice(split + 1)
    const { raw } = await this._loadHistoryRawItem(key, row)
    const item = { ...row, [row.local_bot ? 'outbound_scope' : 'inbound_scope']: scope }
    const ops = []
    if (row.local_bot) {
      const outbound = outboundHistoryKey(key, item, true)
      if (outbound) {
        const receipt = await this._historyGet(OUTBOUND_RECEIPT_PREFIX + outbound)
        if (receipt !== undefined && receipt !== Number(row.seq)) return null
        ops.push({ type: 'del', key: OUTBOUND_RECEIPT_MIGRATION + key })
      }
    } else {
      // Only an actual gateway frame can satisfy a durable replay. A legacy
      // SDK snapshot remains a snapshot, even if the message ID is known.
      const receipt = this._inboundReceipt(key, raw, item.message_id, false, scope)
      if (receipt) {
        const saved = await this._historyGet(receipt)
        if (saved !== undefined && inboundHistoryReceiptSeq(saved) !== Number(row.seq)) return null
        if (saved === undefined) {
          const old = await this._historyGet(this._inboundReceipt(key, raw, item.message_id))
          if (old !== undefined && (inboundHistoryReceiptSeq(old) !== Number(row.seq) || (old.scope && old.scope !== scope))) return null
          ops.push({ type: 'put', key: receipt, value: old ?? Number(row.seq) })
        }
      } else if (item.message_id) {
        // The old SDK stripped the gateway event type. A retained receipt
        // (including one for an audited deletion) still rules out a copy.
        const types = key.startsWith('user:') ? ['C2C_MESSAGE_CREATE'] : ['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE']
        for (const t of types) {
          const name = this._inboundReceipt(key, { t, d: { id: item.message_id } }, '', false, scope)
          if (await this._historyGet(name) !== undefined) return null
        }
      }
      if (!key.startsWith('user:')) ops.push({ type: 'del', key: this._receivedGroupKey(id, target, row) },
        { type: 'put', key: this._receivedGroupKey(id, target, item), value: true })
    }
    if (raw != null) {
      if (item.raw != null) ops.push({ type: 'put', key: this._historyRawKey(key, row.seq), value: raw })
      delete item.raw
      item.has_raw = true
    }
    ops.push({ type: 'put', key: itemKey, value: item },
      { type: 'put', key: this._historyTimeKey(key, item), value: item.seq },
      ...scopeSequenceOp(key, item), ...this._timelineOps(id, target, item), ...this._boundaryIndexOps(key, item, 'put'))
    for (const op of await this.historySearch.adoptOps(key, itemKey, item, raw, serial)) ops.push(op)
    return ops
  }

  async _loadHistoryMetadata () {
    this._friendCounts.clear()
    const db = this._db.db
    // An empty Level store can already have completed migrations before the
    // JSON rows arrive. Repair previously completed imports once as well.
    const repaired = 'meta:jsonRowsIndexes:1'
    if (await this._historyGet('meta:jsonRowsImported') && !await this._historyGet(repaired)) {
      let ops = []
      for (const prefix of ['meta:historySearch:', 'meta:groupTimeline:', 'meta:historyAliasIndex:', 'meta:historyOutboundReceipts:', 'meta:recentIndexMigrated:']) {
        for await (const key of db.keys({ gte: prefix, lt: prefix + '\uffff' })) {
          ops.push({ type: 'del', key })
          if (ops.length >= 128) { await db.batch(ops, { sync: true }); ops = [] }
        }
      }
      await db.batch([...ops, { type: 'del', key: INDEX_VERSION_KEY }, { type: 'put', key: repaired, value: 1 }], { sync: true })
    }
    this._data = this._empty()
    this._recentGroupIndexes.clear()
    this._recentUserIndexes.clear()
    this._recentGroupIndexBySeq.clear()
    this._recentUserIndexBySeq.clear()
    for await (const [key, value] of db.iterator({ gte: 'recentGroup:', lt: 'recentGroup:\uffff' })) this._addRecentGroupIndex(value, String(key))
    for await (const [key, value] of db.iterator({ gte: 'recentUser:', lt: 'recentUser:\uffff' })) this._addRecentUserIndex(value, String(key))
    for (const prefix of ['blackUser:', 'blackGroup:', 'cancel:', 'pendingCancel:', 'fullBinding:', 'fullGroupEvent:']) {
      for await (const [key, value] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) this._setByKey(String(key), value)
    }
    const indexVersion = Number(await this._db.get(INDEX_VERSION_KEY)) || 0
    this._legacyIndexMigrationPending = indexVersion < INDEX_VERSION
    for await (const _ of db.iterator({ gte: OUTBOUND_PENDING_PREFIX, lt: `${OUTBOUND_PENDING_PREFIX}\uffff`, limit: 1, valueEncoding: 'utf8' })) this._outboundHistorySpilled = true
  }

  async _importJsonHistory () {
    const db = this._db.db, marker = 'meta:jsonRowsImported'
    if (await this._historyGet(marker)) return
    const { readLegacyHistoryJson } = await import('./legacyHistoryJson.js')
    const inProgress = 'meta:jsonRowsImporting'
    const restarting = await this._historyGet(inProgress)
    if (!restarting || restarting === 'no-source' && pathPresent(this._jsonPath())) {
      await db.batch([{ type: 'put', key: inProgress, value: pathPresent(this._jsonPath()) ? 'source-present' : 'no-source' }], { sync: true })
    }
    const required = await this._historyGet(inProgress) === 'source-present'
    // Import precedes live sequence allocation. Report input bytes separately
    // from the later ownership migration and raw-reference verification.
    const started = Date.now()
    let size = 0, last = started, imported = 0, checked = 0
    const info = message => {
      if (!required) return
      last = Date.now()
      try { globalThis.Bot?.makeLog?.('info', `[旧历史 JSON 初始化] ${message}`, 'QQBot-Plugin') } catch {}
    }
    if (required) {
      try { size = fs.statSync(this._jsonPath()).size } catch {}
      info('开始导入并核对旧聊天记录，完成后开放写入')
    }
    const onRead = bytes => {
      const now = Date.now()
      if (!size || !bytes || now - last < 10000) return
      const speed = bytes * 1000 / (now - started)
      info(`读取 ${Math.min(99.9, 100 * bytes / size).toFixed(1)}%，已提交 ${imported} 条，${(speed / 1048576).toFixed(2)} MiB/秒，读取预计剩余 ${Math.ceil(Math.max(0, size - bytes) / speed)} 秒`)
    }
    const verifyProgress = () => {
      if (++checked % 128 === 0 && Date.now() - last >= 10000) info(`已核对 ${checked} 条记录`)
    }
    // Old partial imports have no source fingerprint. Verify both directions
    // on retry, using disk markers so large histories stay streaming.
    const proofPrefix = 'meta:jsonRowsSeen:', revisionKey = 'meta:jsonRowsVerification'
    const revision = restarting && required ? Number(await this._historyGet(revisionKey) || 0) + 1 : 0
    if (revision) await db.batch([{ type: 'put', key: revisionKey, value: revision }], { sync: true })
    const putRows = async entries => {
      // A previous build could accept live writes after an interrupted import
      // with a missing source. Stop on those collisions; never overwrite them.
      const current = db.getMany ? await db.getMany(entries.map(({ key }) => key)) : await Promise.all(entries.map(({ key }) => this._historyGet(key)))
      for (const [index, old] of current.entries()) {
        if (old !== undefined && !sameHistoryValue(old, entries[index].value)) throw historyImportConflict()
      }
      const marks = revision ? entries.map(({ key }) => ({ type: 'put', key: proofPrefix + key, value: revision })) : []
      await db.batch([...entries, ...marks], { sync: true })
      imported += entries.length
    }
    const batch = new Map()
    const put = async (key, value) => {
      const previous = batch.get(key)
      if (previous && !sameHistoryValue(previous.value, value)) throw historyImportConflict()
      batch.set(key, { type: 'put', key, value })
      if (batch.size >= 16) { await putRows([...batch.values()]); batch.clear(); await new Promise(resolve => setImmediate(resolve)) }
    }
    const tables = { users: 'user', groups: 'group', blacklistUsers: 'blackUser', blacklistGroups: 'blackGroup', cancellations: 'cancel', pendingCancels: 'pendingCancel', fullBindings: 'fullBinding', fullGroupEvents: 'fullGroupEvent' }
    let hasRawRecords = false
    try {
      const objectTables = [...Object.keys(tables), 'historyAudits', 'historySeqs']
      for await (const { table, key, row } of readLegacyHistoryJson(this._jsonPath(), { objectTables, onRead })) {
        if (table === 'historySeqs') {
          historyHighWater(row)
          await put(`historySeq:${key}`, row)
        } else if (Object.hasOwn(tables, table)) await put(`${tables[table]}:${key}`, row)
        else if (table === 'historyAudits' && key.startsWith('historyAudit:')) await put(key, row)
        else if (table === 'histories') {
          validateLegacyHistoryRow(row)
          hasRawRecords ||= row.has_raw === true || row.raw != null || Boolean(row.inbound_receipt || row.outbound_receipt)
          await put(this._historyItemKey(key, row.seq), row)
        }
        else if (table === 'historyRaw') {
          const seq = /^historyRaw:.+:([1-9]\d*)$/.exec(key)?.[1]
          if (!historySequence(seq) || !isHistoryRaw(row)) {
            throw invalidHistoryImport('旧聊天记录包含无法识别的 raw 记录')
          }
          await put(key, row)
        }
      }
    } catch (error) { if (error.code !== 'ENOENT' || required) throw error }
    if (batch.size) await putRows([...batch.values()])
    info(`读取完成，已提交 ${imported} 条，开始核对历史及原件`)
    if (revision) {
      let marks = []
      const verify = async () => {
        const values = db.getMany ? await db.getMany(marks) : await Promise.all(marks.map(key => this._historyGet(key)))
        if (values.some(value => value !== revision)) throw historyImportConflict()
        marks = []
      }
      for await (const key of db.keys({})) {
        verifyProgress()
        if (!key.startsWith('meta:')) marks.push(proofPrefix + key)
        if (marks.length >= 128) await verify()
      }
      if (marks.length) await verify()
    }
    for await (const key of db.keys({ gte: 'historyRaw:', lt: 'historyRaw:\uffff' })) {
      const split = key.lastIndexOf(':')
      const dialog = key.slice('historyRaw:'.length, split)
      const row = await this._historyGet(this._historyItemKey(dialog, Number(key.slice(split + 1))))
      if (!row) throw invalidHistoryImport('旧 raw 缺少对应的历史行')
      await this._validateLegacyRawReference(dialog, row)
      verifyProgress()
    }
    if (hasRawRecords) {
      const prefix = 'historyItem:'
      let scanned = 0
      for await (const [key, row] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
        verifyProgress()
        if (row.has_raw === true || row.raw != null || row.inbound_receipt || row.outbound_receipt) {
          const dialog = key.slice(prefix.length, key.lastIndexOf(':'))
          await this._validateLegacyRawReference(dialog, row)
        }
        if (++scanned % 96 === 0) await new Promise(resolve => setImmediate(resolve))
      }
    }
    if (revision) {
      let deletes = []
      for await (const key of db.keys({ gte: proofPrefix, lt: proofPrefix + '\uffff' })) {
        deletes.push({ type: 'del', key })
        if (deletes.length >= 128) { await db.batch(deletes); deletes = [] }
      }
      if (deletes.length) await db.batch(deletes)
    }
    await db.batch([{ type: 'put', key: marker, value: 1 }, { type: 'del', key: inProgress }, { type: 'del', key: revisionKey }], { sync: true })
    info(`导入完成，耗时 ${Date.now() - started}ms`)
  }

  startHistorySearch () {
    if (this._maintenanceClosing || this._sealed) return
    const task = this.historySearch?.start()
    if (!task) return
    // Repeated searches during a long pause must not accumulate callbacks.
    if (this._observedSearch !== task) {
      this._observedSearch = task
      this._observedSearchResult = task.catch(error => logger.error('[QQBot-Plugin] 发言搜索索引构建失败:', error.message))
    }
    return this._observedSearchResult
  }

  _setByKey (key, value) {
    key = String(key)
    if (key.startsWith('user:')) this._data.users[key.slice(5)] = value
    else if (key.startsWith('group:')) this._data.groups[key.slice(6)] = value
    else if (key.startsWith('blackUser:')) this._data.blacklistUsers[key.slice(10)] = value
    else if (key.startsWith('blackGroup:')) this._data.blacklistGroups[key.slice(11)] = value
    else if (key.startsWith('cancel:')) this._data.cancellations[key.slice(7)] = value
    else if (key.startsWith('pendingCancel:')) this._data.pendingCancels[key.slice(14)] = value
    else if (key.startsWith('fullBinding:')) this._data.fullBindings[key.slice(12)] = value
    else if (key.startsWith('fullGroupEvent:')) this._data.fullGroupEvents[key.slice(15)] = value
    else if (key.startsWith('historySeq:')) this._data.historySeqs[key.slice(11)] = Number(value) || 0
  }

  _cacheEntity (type, key, value) {
    if (type === 'user' && value) {
      this._noteUserKey(value.self_id, value.openid, 'profile')
      // JSON publishes updates here, without the disk batch commit hook.
      const members = this.type !== 'level' && this._userAliases.get(`profile:${value.self_id}`)?.members
      if (members) this._indexMemberGroups(members, value)
    }
    const cache = this._entityCaches[type]
    const read = this._entityReads.get(`${type}:${key}`)
    if (read) read.latest = value
    cache.delete(key)
    cache.set(key, value)
    const limit = type === 'user' ? USER_CACHE_LIMIT : GROUP_CACHE_LIMIT
    while (cache.size > limit) cache.delete(cache.keys().next().value)
    return value
  }

  async _getEntity (type, key) {
    const cache = this._entityCaches[type]
    if (cache.has(key)) return this._cacheEntity(type, key, cache.get(key))
    const dbKey = `${type}:${key}`
    const dirty = this._dirtyEntityWrites.get(dbKey) || this._dirtyEntityInFlight?.get(dbKey)
    if (dirty && !dirty.firstGroup) return this._cacheEntity(type, key, dirty.value)
    if (this.type !== 'level' || !this._db) return this._data[type === 'user' ? 'users' : 'groups'][key] || null
    const read = this._entityReads.get(dbKey) || { pending: 0, latest: null }
    this._entityReads.set(dbKey, read)
    read.pending++
    try {
      const value = await this._historyGet(dbKey)
      if (this._entityReads.get(dbKey) !== read) return this._entityCaches[type].get(key) || null
      return read.latest || (value ? this._cacheEntity(type, key, value) : null)
    } finally {
      if (--read.pending === 0 && this._entityReads.get(dbKey) === read) this._entityReads.delete(dbKey)
    }
  }

  async _pageLevelPrefix (prefix, page = 1, size = 10, filter = null, project) {
    const requested = Math.max(1, Number(page) || 1)
    const pageSize = Math.max(1, Number(size) || 10)
    const start = (requested - 1) * pageSize
    const list = []
    let total = 0
    for await (const [, row] of this._db.db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
      const value = project ? project(row) : row
      if (!value || (filter && !filter(value))) continue
      if (total >= start && list.length < pageSize) list.push(value)
      total++
    }
    const pageCount = Math.max(1, Math.ceil(total / pageSize))
    if (requested > pageCount && total) return this._pageLevelPrefix(prefix, pageCount, pageSize, filter, project)
    return { list, page: Math.min(requested, pageCount), pageCount, total }
  }

  _historyTimeMs (value, fallback = Date.now()) {
    const numeric = typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value || '')) ? Number(value) : 0
    const parsed = numeric > 0 ? (numeric < 100000000000 ? numeric * 1000 : numeric) : Date.parse(value || '') || 0
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }

  _historyItemKey (historyKey, seq) {
    return `historyItem:${historyKey}:${String(Number(seq) || 0).padStart(12, '0')}`
  }

  _historyItemRange (historyKey) {
    const prefix = `historyItem:${historyKey}:`
    return { prefix, gte: prefix, lt: `${prefix}\uffff` }
  }

  _checkHistoryItemKey (key, itemKey, row) {
    if (!historySequence(row?.seq) || this._historyItemKey(key, row.seq) !== itemKey) throw historyImportConflict()
  }

  _recentIndexKey (item) {
    return `recentGroup:${item.self_id}:${String(item.time_ms).padStart(13, '0')}:${item.group_openid}:${String(item.seq).padStart(12, '0')}`
  }

  _recentUserIndexKey (item) {
    return `recentUser:${item.self_id}:${String(item.time_ms).padStart(13, '0')}:${item.user_openid}:${String(item.seq).padStart(12, '0')}`
  }

  async _writeRecentMigrationBatch (type, items = []) {
    if (!items.length || this.type !== 'level' || !this._db) return
    const keyFor = type === 'group' ? item => this._recentIndexKey(item) : item => this._recentUserIndexKey(item)
    for (let index = 0; index < items.length; index += 500) {
      const batch = items.slice(index, index + 500).map(item => ({ type: 'put', key: keyFor(item), value: { ...item, key: keyFor(item) } }))
      await this._db.db.batch(batch)
    }
  }

  _legacyIndexMigrationKey (type, selfId) {
    return `meta:recentIndexMigrated:${type}:${String(selfId)}`
  }

  async _ensureLegacyRecentIndex (selfId = '', type = 'group') {
    if (!selfId || !this._legacyIndexMigrationPending || this.type !== 'level' || !this._db) return
    const id = String(selfId)
    const migrationKey = `${type}:${id}`
    if (this._legacyIndexReady.has(migrationKey)) return
    const pending = this._legacyIndexMigrationPromises.get(migrationKey)
    if (pending) return pending
    const migration = (async () => {
      if (await this._db.get(this._legacyIndexMigrationKey(type, id))) { this._legacyIndexReady.add(migrationKey); return }
      const staging = new Map()
      const historyPrefix = type === 'group' ? `history:${id}:` : `history:user:${id}:`
      for await (const [key, value] of this._db.db.iterator({ gte: historyPrefix, lt: `${historyPrefix}\uffff` })) {
        const historyKey = String(key).slice(8)
        if (type === 'group') this._collectLegacyRecent(staging, historyKey, value)
        else this._collectLegacyUserRecent(staging, historyKey, value)
      }
      const itemPrefix = type === 'group' ? `historyItem:${id}:` : `historyItem:user:${id}:`
      let visited = 0
      for await (const [key, value] of this._db.db.iterator({ gte: itemPrefix, lt: `${itemPrefix}\uffff` })) {
        if (++visited % 256 === 0) await new Promise(resolve => setImmediate(resolve))
        const itemKey = String(key).slice(12)
        const split = itemKey.lastIndexOf(':')
        if (split <= 0) continue
        const historyKey = itemKey.slice(0, split)
        if (type === 'group') this._collectLegacyRecentItem(staging, historyKey, value)
        else this._collectLegacyUserRecentItem(staging, historyKey, value)
      }
      await this._withHistoryCommit(migrationKey, async () => {
        const target = type === 'group' ? this._recentGroupIndexes : this._recentUserIndexes
        const unique = new Map([...(staging.get(id) || []), ...(target.get(id) || [])].map(item => [type === 'group' ? `${item.group_openid}:${item.seq}` : `${item.user_openid}:${item.seq}`, item]))
        const recent = [...unique.values()]
          .sort((a, b) => a.time_ms - b.time_ms || a.seq - b.seq)
          .slice(-RECENT_GROUP_LIMIT)
          .map(item => ({ ...item, key: type === 'group' ? this._recentIndexKey(item) : this._recentUserIndexKey(item) }))
        await this._writeRecentMigrationBatch(type, recent)
        await this._db.set(this._legacyIndexMigrationKey(type, id), 1, 0)
        target.set(id, recent)
        if (type === 'group') this._recentGroupIndexBySeq.set(id, new Map())
        else this._recentUserIndexBySeq.set(id, new Map())
        for (const item of recent) this._addRecentIndexLookup(type, item)
        this._legacyIndexReady.add(migrationKey)
      })
    })()
    this._legacyIndexMigrationPromises.set(migrationKey, migration)
    try {
      await migration
    } finally {
      this._legacyIndexMigrationPromises.delete(migrationKey)
    }
  }

  _collectLegacyRecent (target, historyKey, list, direct = false) {
    if (historyKey.startsWith('user:') || !Array.isArray(list)) return
    const split = historyKey.indexOf(':')
    if (split <= 0) return
    const selfId = historyKey.slice(0, split)
    const groupOpenid = historyKey.slice(split + 1)
    const items = list.slice(-HISTORY_LIMIT).map(item => ({
      self_id: selfId,
      group_openid: groupOpenid,
      seq: Number(item?.seq) || 0,
      time_ms: this._historyTimeMs(item?.time),
      inbound_scope: item?.inbound_scope
    })).filter(item => item.seq)
    if (direct) {
      for (const item of items) this._addRecentGroupIndex(item)
      return
    }
    const current = [...(target.get(selfId) || []), ...items]
      .sort((a, b) => a.time_ms - b.time_ms || a.seq - b.seq)
      .slice(-RECENT_GROUP_LIMIT)
    target.set(selfId, current)
  }

  _collectLegacyRecentItem (target, historyKey, item) {
    const split = historyKey.indexOf(':')
    if (split <= 0 || !item?.seq) return
    const selfId = historyKey.slice(0, split)
    const list = target.get(selfId) || []
    this._insertRecentGroupIndex(list, {
      self_id: selfId,
      group_openid: historyKey.slice(split + 1),
      seq: Number(item.seq) || 0,
      time_ms: this._historyTimeMs(item.time),
      inbound_scope: item.inbound_scope
    })
    target.set(selfId, list)
  }

  _collectLegacyUserRecent (target, historyKey, list, direct = false) {
    if (!historyKey.startsWith('user:') || !Array.isArray(list)) return
    const parts = historyKey.split(':')
    const selfId = parts[1] || ''
    const userOpenid = parts.slice(2).join(':')
    if (!selfId || !userOpenid) return
    const items = list.slice(-HISTORY_LIMIT).map(item => ({
      self_id: selfId,
      user_openid: userOpenid,
      seq: Number(item?.seq) || 0,
      time_ms: this._historyTimeMs(item?.time)
    })).filter(item => item.seq)
    if (direct) {
      for (const item of items) this._addRecentUserIndex(item)
      return
    }
    const current = [...(target.get(selfId) || []), ...items]
      .sort((a, b) => a.time_ms - b.time_ms || a.seq - b.seq)
      .slice(-RECENT_GROUP_LIMIT)
    target.set(selfId, current)
  }

  _collectLegacyUserRecentItem (target, historyKey, item) {
    if (!historyKey.startsWith('user:') || !item?.seq) return
    const parts = historyKey.split(':')
    const selfId = parts[1] || ''
    const userOpenid = parts.slice(2).join(':')
    if (!selfId || !userOpenid) return
    const list = target.get(selfId) || []
    this._insertRecentGroupIndex(list, {
      self_id: selfId,
      user_openid: userOpenid,
      seq: Number(item.seq) || 0,
      time_ms: this._historyTimeMs(item.time)
    })
    target.set(selfId, list)
  }

  _insertRecentGroupIndex (list, item) {
    const last = list.at(-1)
    if (!last || last.time_ms < item.time_ms || (last.time_ms === item.time_ms && last.seq <= item.seq)) {
      list.push(item)
    } else {
      let low = 0
      let high = list.length
      while (low < high) {
        const mid = (low + high) >> 1
        const current = list[mid]
        if (current.time_ms < item.time_ms || (current.time_ms === item.time_ms && current.seq <= item.seq)) low = mid + 1
        else high = mid
      }
      list.splice(low, 0, item)
    }
    return list.length > RECENT_GROUP_LIMIT ? list.shift() : null
  }

  _recentIndexLookup (store, selfId) {
    const target = store === 'group' ? this._recentGroupIndexBySeq : this._recentUserIndexBySeq
    let lookup = target.get(String(selfId))
    if (!lookup) {
      lookup = new Map()
      target.set(String(selfId), lookup)
    }
    return lookup
  }

  _addRecentIndexLookup (store, item) {
    const target = this._recentIndexLookup(store, item.self_id)
    const targetId = store === 'group' ? item.group_openid : item.user_openid
    target.set(`${targetId}:${Number(item.seq) || 0}`, item)
  }

  _deleteRecentIndexLookup (store, item) {
    const target = this._recentIndexLookup(store, item.self_id)
    const targetId = store === 'group' ? item.group_openid : item.user_openid
    target.delete(`${targetId}:${Number(item.seq) || 0}`)
  }

  async _reloadRecentIndex (type, id) {
    const lane = `${type}:${id}`, db = this._diskHistory()
    if (!this._unverifiedRecentIndexes.has(lane)) return
    const prefix = `${type === 'group' ? 'recentGroup' : 'recentUser'}:${id}:`
    const entries = []
    for await (const entry of db.iterator({ gte: prefix, lt: `${prefix}\uffff`, reverse: true, limit: RECENT_GROUP_LIMIT })) entries.push(entry)
    const group = type === 'group'
    const indexes = group ? this._recentGroupIndexes : this._recentUserIndexes
    const lookup = group ? this._recentGroupIndexBySeq : this._recentUserIndexBySeq
    indexes.delete(id)
    lookup.delete(id)
    for (const [key, row] of entries.reverse()) {
      if (group) this._addRecentGroupIndex(row, key)
      else this._addRecentUserIndex(row, key)
    }
    this._unverifiedRecentIndexes.delete(lane)
  }

  _addRecentGroupIndex (item, key = '') {
    if (!item?.self_id || !item?.group_openid || !item?.seq) return
    const normalized = {
      self_id: String(item.self_id),
      group_openid: String(item.group_openid),
      seq: Number(item.seq) || 0,
      time_ms: this._historyTimeMs(item.time_ms || item.time),
      received: typeof item.received === 'boolean' ? item.received : undefined,
      inbound_scope: item.inbound_scope,
      key: key || item.key || ''
    }
    const list = this._recentGroupIndexes.get(normalized.self_id) || []
    const removed = this._insertRecentGroupIndex(list, normalized)
    this._addRecentIndexLookup('group', normalized)
    if (removed) this._deleteRecentIndexLookup('group', removed)
    this._recentGroupIndexes.set(normalized.self_id, list)
  }

  _addRecentUserIndex (item, key = '') {
    if (!item?.self_id || !item?.user_openid || !item?.seq) return
    const normalized = {
      self_id: String(item.self_id),
      user_openid: String(item.user_openid),
      seq: Number(item.seq) || 0,
      time_ms: this._historyTimeMs(item.time_ms || item.time),
      key: key || item.key || ''
    }
    const list = this._recentUserIndexes.get(normalized.self_id) || []
    const removed = this._insertRecentGroupIndex(list, normalized)
    this._addRecentIndexLookup('user', normalized)
    if (removed) this._deleteRecentIndexLookup('user', removed)
    this._recentUserIndexes.set(normalized.self_id, list)
  }

  _setHistoryCache (key, list) {
    this._historyCache.delete(key)
    this._historyCache.set(key, list)
    if (this.type === 'level') {
      while (this._historyCache.size > HISTORY_CACHE_LIMIT) this._historyCache.delete(this._historyCache.keys().next().value)
    }
    return list
  }

  _getCachedHistory (key) {
    const list = this._historyCache.get(key)
    if (!list) return []
    this._setHistoryCache(key, list)
    return list
  }

  async _loadHistory (key, scope) {
    if (this.type === 'level' && this._db) return this._readHistoryRows(key, { limit: HISTORY_LIMIT, reverse: true, through: MAX_HISTORY_SEQ, scope }).then(rows => rows.reverse())
    const rows = this._historyCache.has(key) ? this._getCachedHistory(key) : await this._queueHistoryWrite(key, () => this._loadHistoryForWrite(key))
    return scope === undefined ? rows : rows.filter(row => inHistoryScope(row, scope)).slice(-HISTORY_LIMIT)
  }

  async _loadHistoryForWrite (key) {
    if (this._historyCache.has(key)) return this._getCachedHistory(key)
    let list = []
    if (this.type === 'level' && this._db) {
      await this._migrateHistoryArray(key)
      const range = this._historyItemRange(key)
      for await (const [, item] of this._db.db.iterator({ gte: range.gte, lt: range.lt, reverse: true, limit: HISTORY_LIMIT })) list.push(item)
      list.reverse()
    } else list = this._jsonHistories[key] || []
    return this._setHistoryCache(key, Array.isArray(list) ? list : [])
  }

  _diskHistory () { return this.type === 'level' && this._db?.db }

  async _historyGet (key) {
    try { return await this._db.db.get(key) } catch (err) {
      if (err.notFound || err.code === 'LEVEL_NOT_FOUND') return undefined
      throw err
    }
  }

  async _validateLegacyRawReference (key, row) {
    const raw = await this._historyGet(this._historyRawKey(key, row.seq))
    try { this._historyItemWithRaw(key, row, raw) } catch (error) {
      if (error.code === 'QQBOT_HISTORY_RAW_MISSING') throw invalidHistoryImport('旧聊天记录引用的 raw 数据缺失或无效')
      throw error
    }
  }

  async _migrateHistoryArray (key, { allowPartial = false, onSkipped, page } = {}) {
    const old = await this._historyGet(`history:${key}`)
    if (page) page.more = false
    if (old === undefined || (Array.isArray(old) && !old.length)) return
    if (!Array.isArray(old)) throw invalidHistoryImport('旧聊天记录不是数组')
    let incomplete = false
    const damagedRows = new Set(), conflictingSequences = new Set(), bySeq = new Map()
    for (let i = page?.checked || 0; i < old.length; i++) {
      const row = old[i]
      try {
        validateLegacyHistoryRow(row)
        if (allowPartial || row.has_raw === true || row.raw != null || row.inbound_receipt || row.outbound_receipt || row.raw_sha256) await this._validateLegacyRawReference(key, row)
      } catch (error) {
        if (!allowPartial || !isHistoryDataError(error)) throw error
        incomplete = true
        damagedRows.add(row)
      }
      if (allowPartial && row?.seq && historySequence(row.seq)) {
        const seq = Number(row.seq)
        const previous = bySeq.get(seq)
        if (previous && (!sameHistoryValue(previous, row) || damagedRows.has(previous) || damagedRows.has(row))) {
          incomplete = true
          conflictingSequences.add(seq)
        }
        if (!previous) bySeq.set(seq, row)
      }
      if (page) {
        page.checked = i + 1
        if (page.checked % 32 === 0) { page.more = true; return }
      } else if ((i + 1) % 96 === 0) await new Promise(resolve => setImmediate(resolve))
    }
    // Entries already migrated by a concurrent/startup reader are not overwritten.
    const db = this._diskHistory()
    const head = await this._historyGet(`historyHead:${key}`)
    const saved = await this._historyGet(`historySeq:${key}`)
    let seq = Math.max(historyHighWater(head?.seq), historyHighWater(saved), await this._lastStoredHistorySeq(key))
    let ops = []
    const staged = new Map()
    const write = this.historySearch?.beginWrite()
    try {
      const start = page?.offset || 0
      for (let i = start; i < old.length; i++) {
        // Live operations can finish importing the unchanged array between pages.
        if (page && i - start >= 16) {
          if (ops.length) await db.batch(ops)
          page.offset = i
          page.more = true
          return
        }
        const row = old[i]
        if (damagedRows.has(row) || conflictingSequences.has(Number(row.seq))) { onSkipped?.(row); continue }
        seq = Math.max(seq, Number(row.seq))
        const itemKey = this._historyItemKey(key, row.seq)
        const item = { raw_message: '', ...row }
        const existing = staged.has(itemKey) ? staged.get(itemKey) : await this._historyGet(itemKey)
        if (existing !== undefined) {
          if (!sameHistoryValue(existing, item) && !sameHistoryValue(existing, row)) {
            if (!allowPartial) throw historyImportConflict()
            onSkipped?.(row)
            incomplete = true
          }
          continue
        }
        // Modern scoped heads and their high water survive a deletion. A
        // leftover array cannot fill those holes, even during background
        // search/timeline backfill. Old unindexed placeholder heads can
        // still be rebuilt by the original array importer.
        if ((head?.timeIndex || head?.scopeCounts) && Number(row.seq) <= head.seq) {
          if (!allowPartial) throw historyImportConflict()
          onSkipped?.(row)
          incomplete = true
          continue
        }
        staged.set(itemKey, item)
        ops.push({ type: 'put', key: itemKey, value: item })
        ops.push({ type: 'put', key: this._historyTimeKey(key, item), value: item.seq })
        const split = key.lastIndexOf(':')
        ops.push(...this._timelineOps(key.slice(0, split), key.slice(split + 1), item), ...scopeSequenceOp(key, item))
        if (!key.startsWith('user:') && !item.local_bot) ops.push({ type: 'put', key: this._receivedGroupKey(key.slice(0, split), key.slice(split + 1), item), value: true })
        ops.push(...this._boundaryIndexOps(key, item, 'put'))
        if (write) {
          const { raw } = await this._loadHistoryRawItem(key, row)
          for (const op of this.historySearch.putOps(key, itemKey, item, raw, write.id)) ops.push(op)
        }
        if (ops.length >= 32) { await db.batch(ops); ops = []; staged.clear() }
      }
      if (incomplete) {
        // Keep the source intact for strict reads, export and repair. The
        // verified rows can already be found through their canonical keys.
        if (ops.length) await db.batch(ops)
        throw invalidHistoryImport('部分旧聊天记录未通过校验')
      }
      const migrated = { seq, count: null }
      await db.batch([...ops, { type: 'put', key: `historySeq:${key}`, value: seq },
        { type: 'put', key: `historyHead:${key}`, value: migrated }, { type: 'del', key: `history:${key}` }])
      return this._cacheHistoryHead(key, migrated)
    } finally { write?.done() }
  }

  _cacheHistoryHead (key, head) {
    // A committed append atomically adds its owner key and updates the
    // checksum. Carry even an in-flight check of the immutable prefix forward.
    // Eviction, deletion, re-adoption and failed batches break this chain.
    const prior = this._historyHeads.get(key)
    if (prior && prior !== head && head.seq === prior.seq + 1 && head.count === prior.count + 1) {
      const checks = this._historyPageChecks.get(prior)
      if (checks) this._historyPageChecks.set(head, checks)
    }
    this._historyHeads.delete(key)
    this._historyHeads.set(key, head)
    if (this._historyHeads.size > HISTORY_SEQ_CACHE) this._historyHeads.delete(this._historyHeads.keys().next().value)
    return head
  }

  async _lastStoredHistorySeq (key) {
    const db = this._diskHistory(), bounds = { ...this._historyItemRange(key), reverse: true, limit: 1 }
    const seqOf = entry => historyHighWater(entry.slice(entry.lastIndexOf(':') + 1))
    if (db.keys) {
      for await (const entry of db.keys(bounds)) return seqOf(entry)
    } else for await (const [entry] of db.iterator(bounds)) return seqOf(entry)
    return 0
  }

  async _historyHead (key) {
    if (this._historyHeads.has(key)) return this._cacheHistoryHead(key, this._historyHeads.get(key))
    // Repair legacy rows before handing the sequence to a live append.
    const migrated = await this._migrateHistoryArray(key)
    if (migrated) return migrated
    const state = await this._historyGet(`historyHead:${key}`)
    const value = await this._historyGet(`historySeq:${key}`)
    const storedSeq = await this._lastStoredHistorySeq(key)
    const seq = Math.max(storedSeq, historyHighWater(state?.seq), historyHighWater(value))
    const validCount = Number.isSafeInteger(state?.count) && state.count >= 0 && Boolean(state.count) === Boolean(storedSeq)
    const count = validCount && state.seq === seq ? state.count : storedSeq ? null : 0
    const timeIndex = !storedSeq || (validCount && state.seq === seq && state.timeIndex === HISTORY_TIME_INDEX_VERSION)
      ? HISTORY_TIME_INDEX_VERSION : undefined
    const scopeCounts = !storedSeq ? {} : timeIndex && state?.scopeCounts
    return this._cacheHistoryHead(key, { seq, count, timeIndex, scopeCounts })
  }

  _historyTimeKey (key, row) { return `historyTime:${key}:${String(Math.floor(row.sort_time ?? this._historyTimeMs(row.time, 0))).padStart(13, '0')}:${String(row.seq).padStart(12, '0')}` }

  async _historyLayout (key, { verifyTimeIndex = false, checkTimeEntries = false, page } = {}) {
    const head = await this._historyHead(key)
    if (!checkTimeEntries && head.count !== null && (!verifyTimeIndex || head.timeIndex === HISTORY_TIME_INDEX_VERSION)) return head
    const db = this._diskHistory(), { gte, lt } = this._historyItemRange(key)
    let count = page?.count || 0, seq = head.seq, ops = []
    const scopeCounts = page?.scopeCounts || {}
    const flush = async (metadata = []) => {
      if (ops.length && checkTimeEntries && head.timeIndex === HISTORY_TIME_INDEX_VERSION) {
        const keys = ops.map(op => op.key)
        const values = db.getMany ? await db.getMany(keys) : await Promise.all(keys.map(key => this._historyGet(key)))
        ops = ops.filter((op, index) => op.value !== values[index])
      }
      ops.push(...metadata)
      if (ops.length) await db.batch(ops)
      ops = []
    }
    const bounds = page?.after ? { gt: page.after, lt } : { gte, lt }
    for await (const [itemKey, row] of db.iterator(bounds)) {
      this._checkHistoryItemKey(key, itemKey, row)
      page?.visit(row)
      ops.push({ type: 'put', key: this._historyTimeKey(key, row), value: row.seq })
      ops.push(...scopeSequenceOp(key, row))
      adjustScopeCount(scopeCounts, row, 1)
      count++; seq = Math.max(seq, Number(row.seq) || 0)
      if (ops.length >= 96) {
        await flush()
        if (page) {
          Object.assign(page, { after: itemKey, count, scopeCounts })
          return
        }
        await new Promise(resolve => setImmediate(resolve))
      }
    }
    if (head.seq === seq && head.count === count && head.timeIndex === HISTORY_TIME_INDEX_VERSION && sameHistoryValue(head.scopeCounts, scopeCounts)) {
      await flush()
      return head
    }
    const ready = { seq, count, timeIndex: HISTORY_TIME_INDEX_VERSION, scopeCounts }
    await flush([{ type: 'put', key: `historyHead:${key}`, value: ready }, { type: 'put', key: `historySeq:${key}`, value: seq }])
    return this._cacheHistoryHead(key, ready)
  }

  _readHistoryRows (key, options) {
    return this._queueHistoryWrite(key, async () => {
      await this._historyHead(key)
      if (options.scope !== undefined) {
        // Cursor reads must not skip a missing index entry and substitute an
        // older message. Verify just the bounded result against the index.
        const rows = []
        for await (const row of this._reverseHistoryRows(key, options.through, options.scope, options.limit)) {
          rows.push(options.withRaw ? await this._loadHistoryRawItem(key, row) : row)
        }
        const db = this._diskHistory(), ops = rows.flatMap(row => scopeSequenceOp(key, row))
        if (ops.length) {
          const found = db.getMany ? await db.getMany(ops.map(op => op.key)) : await Promise.all(ops.map(op => this._historyGet(op.key)))
          const missing = ops.filter((op, i) => found[i] !== op.value)
          if (missing.length) await db.batch(missing)
        }
        return rows
      }
      return this._readStoredHistoryRows(key, options)
    })
  }

  async * _scopedSequences (key, scope, { reverse = false, limit, through, cursor } = {}) {
    if (!scope) return
    const db = this._diskHistory(), gte = scopeSequencePrefix(key, scope)
    const lt = through == null ? `${gte}\uffff` : `${gte}${String(through).padStart(12, '0')}\u0000`
    const range = { gte, lt, reverse, ...(limit != null && { limit }) }
    for await (const entry of cursor || db.keys?.(range) || db.iterator(range)) {
      const name = Array.isArray(entry) ? entry[0] : entry
      const suffix = name.slice(gte.length)
      yield { name, seq: /^\d{12}$/.test(suffix) ? Number(suffix) : 0 }
    }
  }

  async _repairScopeIndex (key, scope) {
    const repaired = await this._historyLayout(key, { checkTimeEntries: true })
    // Layout fills gaps. Prune only secondary keys with no matching owner.
    const db = this._diskHistory()
    let ops = []
    for await (const { name, seq } of this._scopedSequences(key, scope)) {
      const itemKey = this._historyItemKey(key, seq)
      const row = seq ? await this._historyGet(itemKey) : undefined
      if (row !== undefined) this._checkHistoryItemKey(key, itemKey, row)
      if (!row || !inHistoryScope(row, scope)) ops.push({ type: 'del', key: name })
      if (ops.length >= 96) { await db.batch(ops); ops = [] }
    }
    if (ops.length) await db.batch(ops)
    return repaired.scopeCounts[`scope:${scope}`] || 0
  }

  // Open the key snapshot alongside the page under the write queue. Return
  // its promise to the reader without making subsequent writes wait for it.
  _checkHistoryPageIndex (key, scope, head) {
    let checks = this._historyPageChecks.get(head)
    if (!checks) this._historyPageChecks.set(head, checks = new Map())
    const prior = checks.get(scope)
    const count = head.scopeCounts?.[`scope:${scope}`] ?? 0
    const checksum = head.scopeCounts?.[`checksum:${scope}`]
    if (prior && prior.until > Date.now() && (prior.seq !== head.seq || (prior.count === count && prior.checksum === checksum))) {
      prior.seq = head.seq
      prior.count = count
      prior.checksum = checksum
      return prior
    }
    const db = this._diskHistory(), gte = scopeSequencePrefix(key, scope), range = { gte, lt: `${gte}\uffff` }
    const cursor = db.keys?.(range) || db.iterator(range)
    // Retain at most 1024 sequence positions per validated scope, never
    // message bodies. Ascending ranks survive subsequent tail appends.
    const stride = Math.max(32, Math.ceil(head.count / 1024))
    const check = { seq: head.seq, count, checksum, until: Infinity, stride, positions: [] }
    checks.set(scope, check)
    check.ready = (async () => {
      let found = 0, hash = 0n
      await new Promise(resolve => setImmediate(resolve))
      for await (const { seq } of this._scopedSequences(key, scope, { cursor })) {
        if (!seq || seq > head.seq) { found = -1; break }
        hash ^= scopeSequenceHash(seq)
        if (++found % stride === 0 && check.positions.length < 1024) check.positions.push(seq)
        if (found % 256 === 0) await new Promise(resolve => setImmediate(resolve))
      }
      if (head.scopeCounts && found === count && count <= head.count && (count ? String(hash) === checksum : checksum == null)) {
        check.until = Date.now() + RECENT_GROUP_SNAPSHOT_TTL
        return true
      }
      // Repair against live rows, never by replaying stale snapshot keys.
      await this._queueHistoryWrite(key, () => this._repairScopeIndex(key, scope))
      return false
    })().finally(() => {
      if (check.until === Infinity && checks.get(scope) === check) checks.delete(scope)
    })
    // Another physical cursor may fail before the reader awaits this check.
    check.ready.catch(() => {})
    return check
  }

  async _scopedHistoryCount (key, scope, through) {
    if (!scope) return 0
    const head = await this._historyLayout(key, { verifyTimeIndex: true })
    let count = 0, bounded = 0, checksum = 0n
    for await (const { seq } of this._scopedSequences(key, scope)) {
      if (!seq) { count = -1; break }
      checksum ^= scopeSequenceHash(seq)
      count++
      if (through == null || seq <= through) bounded++
    }
    if (head.scopeCounts && count === (head.scopeCounts[`scope:${scope}`] || 0) &&
        (!count || head.scopeCounts[`checksum:${scope}`] === String(checksum))) return bounded
    const repaired = await this._repairScopeIndex(key, scope)
    if (through == null) return repaired
    bounded = 0
    for await (const _ of this._scopedSequences(key, scope, { through })) bounded++
    return bounded
  }

  async _readStoredHistoryRows (key, { limit, reverse = false, through, skip = 0, withRaw = false, scope } = {}) {
    const db = this._diskHistory(), { gte, lt } = this._historyItemRange(key)
    const bounds = { lt: through == null ? lt : `${this._historyItemKey(key, through)}\u0000` }
    const rows = []
    if (scope !== undefined) {
      for await (const { seq } of this._scopedSequences(key, scope, { reverse, limit: skip + limit, through })) {
        if (skip) { skip--; continue }
        const itemKey = this._historyItemKey(key, seq), row = await this._historyGet(itemKey)
        if (row === undefined) return null
        this._checkHistoryItemKey(key, itemKey, row)
        if (!inHistoryScope(row, scope)) return null
        rows.push(withRaw ? await this._loadHistoryRawItem(key, row) : row)
      }
      return rows
    }
    // Deep numeric pages skip keys without decoding preceding message bodies.
    if (skip && typeof db.keys === 'function') {
      let edge
      for await (const value of db.keys({ gte, ...bounds, reverse, limit: skip })) edge = value
      if (edge) { if (reverse) bounds.lt = edge; else bounds.gt = edge }
    }
    for await (const [itemKey, row] of db.iterator({ gte, ...bounds, reverse, limit: skip && !db.keys ? skip + limit : limit })) {
      if (skip && !db.keys) { skip--; continue }
      this._checkHistoryItemKey(key, itemKey, row)
      rows.push(withRaw ? await this._loadHistoryRawItem(key, row) : row)
    }
    return rows
  }

  _scheduleDirtyEntityFlush () {
    if (this._sealed) return
    if (this._dirtyEntityFlushTimer || this._dirtyEntityFlushPromise) return
    const delay = this._dirtyEntityFailures ? Math.min(30000, 250 * 2 ** Math.min(this._dirtyEntityFailures - 1, 7)) : 0
    this._dirtyEntityFlushTimer = setTimeout(() => {
      this._dirtyEntityFlushTimer = null
      this._flushDirtyEntityWrites().catch(err => logger.error('[QQBot-Plugin] userManageStore batch save error:', err.message))
    }, delay)
    if (delay && !this._dirtyEntityWaiters.length) this._dirtyEntityFlushTimer.unref?.()
  }

  async _flushDirtyEntityWrites () {
    if (this._dirtyEntityFlushPromise) return this._dirtyEntityFlushPromise
    if (!this._dirtyEntityWrites.size) return
    const entries = [...this._dirtyEntityWrites.values()]
    const waiters = this._dirtyEntityWaiters.splice(0)
    this._dirtyEntityInFlight = this._dirtyEntityWrites
    this._dirtyEntityWrites = new Map()
    this._dirtyEntityFlushPromise = (async () => {
      if (this.type === 'level' && this._db) {
        await this._db.db.batch(entries.map(item => ({ type: 'put', key: item.key, value: item.value })),
          entries.some(item => item.durable) ? { sync: true } : undefined)
      } else {
        this._scheduleSave()
      }
    })().then(() => {
      this._dirtyEntityFailures = 0
      // A background retry has no caller left to publish the committed group.
      for (const { key, value, retryUpdates } of entries) {
        if (key.startsWith('user:')) this._noteFriendWrite(value)
        if (this._dirtyEntityWrites.has(key)) continue
        if (key.startsWith('group:')) this._cacheEntity('group', key.slice(6), value)
        else if (key.startsWith('user:')) this._noteUserKey(value.self_id, value.openid, 'profile')
        for (const publish of retryUpdates?.values() || []) publish(value)
      }
      for (const waiter of waiters) waiter.resolve()
    }).catch(err => {
      this._dirtyEntityFailures++
      for (const item of entries) {
        if (item.key.startsWith('user:')) this._noteFriendWrite(item.value, true)
        if (!this._dirtyEntityWrites.has(item.key)) this._dirtyEntityWrites.set(item.key, item)
      }
      for (const waiter of waiters) waiter.reject(err)
      throw err
    }).finally(() => {
      this._dirtyEntityInFlight = null
      this._dirtyEntityFlushPromise = null
      if (this._dirtyEntityWrites.size) this._scheduleDirtyEntityFlush()
    })
    return this._dirtyEntityFlushPromise
  }

  _markDirtyEntity (prefix, key, value, durable = false) {
    if (this._sealed) return Promise.reject(Error('用户管理存储已关闭'))
    if (this.type === 'level' && this._db) {
      const dbKey = `${prefix}:${key}`
      const previous = this._dirtyEntityWrites.get(dbKey) || this._dirtyEntityInFlight?.get(dbKey)
      this._dirtyEntityWrites.set(dbKey, { key: dbKey, value, durable: durable || previous?.durable, firstGroup: previous?.firstGroup,
        retryUpdates: previous?.retryUpdates })
      const saved = new Promise((resolve, reject) => this._dirtyEntityWaiters.push({ resolve, reject }))
      this._scheduleDirtyEntityFlush()
      this._dirtyEntityFlushTimer?.ref?.()
      return saved
    } else {
      this._scheduleSave()
      return Promise.resolve()
    }
  }

  async flush () {
    if (this._historyViewStarts.size) await Promise.allSettled(this._historyViewStarts.values())
    const writes = [...this._entityWriteQueues.values(), ...this._historyWriteQueues.values()]
    if (this._maintenanceClosing) await Promise.all([...writes, ...this._historyCommitQueues.values()])
    else await Promise.allSettled(writes)
    await this._outboundHistoryRetryTask
    const recovery = await this._flushOutboundHistoryRetries({ recoverSaved: true })
    while (this._dirtyEntityFlushTimer || this._dirtyEntityWrites.size || this._dirtyEntityFlushPromise) {
      if (this._dirtyEntityFlushTimer) {
        clearTimeout(this._dirtyEntityFlushTimer)
        this._dirtyEntityFlushTimer = null
      }
      await this._flushDirtyEntityWrites()
      if (this._dirtyEntityFlushPromise) await this._dirtyEntityFlushPromise
    }
    await this._flushJson()
    const unsaved = [...this._outboundHistoryRetries.values()].filter(entry => !entry.saved).length
    if (unsaved) throw Object.assign(new Error(`${unsaved} 条已送达消息的待补记回执尚未落盘`), { code: 'QQBOT_HISTORY_OUTBOUND_UNSAVED' })
    if (recovery?.deferred || recovery?.readError) {
      throw Object.assign(new Error(`待补记出站回执尚未全部处理（${recovery.deferred} 条暂不可写，${recovery.blocked} 条需修复历史数据${recovery.readError ? '，回执读取未完成' : ''}）`, { cause: recovery.readError }), { code: 'QQBOT_HISTORY_OUTBOUND_DEFERRED' })
    }
    if (recovery?.blocked) throw Object.assign(new Error(`${recovery.blocked} 条已送达消息的补记回执已保存，需修复历史数据后补记`), { code: 'QQBOT_HISTORY_OUTBOUND_BLOCKED' })
  }

  async close () {
    this._timelineStopping = true
    if (this._maintenanceClosing) await this._legacyUsersTask
    await this.deletionJobs?.stop()
    await Promise.allSettled(this._timelineMigrations.values())
    const searchWasStopped = this.historySearch?.stopped
    if (this.historySearch) {
      if (this._maintenanceClosing) this.historySearch.shutdown = true
      this.historySearch.stopped = true
      await this.historySearch.task?.catch(() => {})
      await this.historySearch.compact?.task?.catch(() => {})
      await this.historySearch.compact?.countTask?.catch(() => {})
    }
    await Promise.allSettled([...this._entityWriteQueues.values(), ...this._historyWriteQueues.values()])
    await Promise.allSettled([...this._legacyIndexMigrationPromises.values()])
    try { await this.flush() } catch (error) {
      if (this._maintenanceClosing) throw error
      this._timelineStopping = false
      if (this.historySearch && !searchWasStopped) {
        this.historySearch.stopped = false
        if (this._ready) this.startHistorySearch()
      }
      this._scheduleOutboundHistoryRetry()
      throw error
    }
    if (this._outboundHistoryRetryTimer) clearTimeout(this._outboundHistoryRetryTimer)
    this._outboundHistoryRetryTimer = undefined
    await this.inboundStatistics?.stop()
    if (this._db) {
      try { await this._db.close() } catch (error) { if (this._maintenanceClosing) throw error }
      this._db = null
    }
    this._legacyIndexMigrationPromises.clear()
    this._legacyIndexMigrationPending = false
    this._friendCounts.clear()
    this._ready = false
  }

  _scheduleSave () {
    if (this._sealed) return
    if (this.type === 'level' && this._db) return
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => { void this._flushJson().catch(error => logger.error('[QQBot-Plugin] userManageStore JSON save error:', error.message)) }, 1000)
  }

  async _flushJson (changes = [], checkCurrent) {
    if (this._saveTimer || changes.length) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      this._jsonWriteQueue = this._jsonWriteQueue.catch(() => {}).then(async () => {
        if (this._sealed) throw Error('用户管理存储已关闭')
        const file = this._jsonPath()
        const tmp = `${file}.${process.pid}.${Date.now()}.${++this._writeSeq}.tmp`
        try {
          const data = { ...this._data, histories: this._jsonHistories, historyRaw: this._jsonHistoryRaw }
          for (const change of changes) {
            const { field, key, item, remove } = change
            data[field] = { ...data[field] }
            if (remove) for (const key of remove) delete data[field][key]
            else if (item) data[field][key] = item
            else delete data[field][key]
          }
          const snapshot = JSON.stringify(data, null, 2)
          await fs.promises.writeFile(tmp, snapshot, { encoding: 'utf-8', flush: changes.length > 0 })
          if (this._sealed) throw Error('用户管理存储已关闭')
          checkCurrent?.()
          await fs.promises.rename(tmp, file)
          for (const { field } of changes) this._data[field] = data[field]
        } catch (err) {
          try { await fs.promises.unlink(tmp) } catch {}
          if (changes.length) { this._scheduleSave(); throw err }
          if (this._maintenanceClosing) throw err
          logger.error('[QQBot-Plugin] userManageStore JSON save error:', err.message)
        }
      })
    }
    await this._jsonWriteQueue
  }

  async _save (prefix, key, value, replaceOnObservation = false) {
    const dbKey = `${prefix}:${key}`
    if ((prefix === 'user' || prefix === 'group') && (this._dirtyEntityWrites.has(dbKey) || this._dirtyEntityInFlight?.has(dbKey))) {
      return this._markDirtyEntity(prefix, key, value)
    }
    if (this.type === 'level' && this._db) {
      try { await this._db.set(dbKey, value, 0) } catch (error) {
        if (prefix === 'user') this._noteFriendWrite(value, true)
        // The first observation may be the only one. Retry it even without
        // another event, but never replace a newer full-group observation.
        if (prefix === 'user' || prefix === 'group' || (prefix === 'fullGroupEvent' && this._data.fullGroupEvents[key] === value)) {
          this._dirtyEntityWrites.set(dbKey, { key: dbKey, value, firstGroup: prefix === 'group', replaceOnObservation })
          if (prefix !== 'user') this._dirtyEntityFailures ||= 1
          this._scheduleDirtyEntityFlush()
        }
        throw error
      }
    } else this._scheduleSave()
    if (prefix === 'user') {
      this._noteUserKey(value.self_id, value.openid, 'profile')
      this._noteFriendWrite(value)
    }
  }

  _queueEntityWrite (type, key, write) {
    const queueKey = `${type}:${key}`
    const previous = this._entityWriteQueues.get(queueKey) || Promise.resolve()
    const pending = previous.catch(() => {}).then(write)
    this._entityWriteQueues.set(queueKey, pending)
    pending.finally(() => {
      if (this._entityWriteQueues.get(queueKey) === pending) this._entityWriteQueues.delete(queueKey)
    }).catch(() => {})
    return pending
  }

  // Reserve the entire set synchronously so live writes cannot slip between
  // the fresh read and the atomic journal batch. Never wait on a pause here.
  _queueLegacyEntities (keys, work) {
    const previous = keys.map(key => this._entityWriteQueues.get(key)).filter(Boolean)
    const pending = Promise.allSettled(previous).then(async () => {
      if (keys.some(key => this._dirtyEntityInFlight?.has(key))) await this._dirtyEntityFlushPromise
      if (keys.some(key => this._dirtyEntityWrites.has(key))) {
        await this._dirtyEntityFlushPromise
        await this._flushDirtyEntityWrites()
      }
      return work()
    })
    for (const key of keys) this._entityWriteQueues.set(key, pending)
    return pending.finally(() => {
      for (const key of keys) if (this._entityWriteQueues.get(key) === pending) this._entityWriteQueues.delete(key)
    })
  }

  recordUser (selfId = '', userOpenid = '', info = {}) {
    if (!selfId || !isKnownQQBotOpenid(userOpenid) || String(userOpenid).startsWith('qg_')) return null
    const key = this._key(selfId, userOpenid)
    return this._queueEntityWrite('user', key, () => this._recordUser(selfId, userOpenid, info, key))
  }

  async _recordUser (selfId, userOpenid, info, key) {
    const old = await this._getEntity('user', key) || {}
    const scope = info.account_scope
    const prior = scope ? old.profile_scopes?.[scope] || {} : old
    const profile = { ...(scope && prior), first_seen_at: prior.first_seen_at || nowIso(), last_seen_at: nowIso() }
    const name = info.official_nickname || (!prior.official_nickname && info.nickname)
    const at = Number.isFinite(info.event_at) ? Math.min(info.event_at, Date.now()) : 0
    if (scope && !prior.nickname_at && (old.user_info || old.user_info_scopes)) {
      const legacyAt = scopedUserInfo(old, scope)?.profile_at
      if (legacyAt && (prior.nickname || prior.official_nickname)) profile.nickname_at = legacyAt
    }
    if (name && compareSpeech(at, info.member_message_event, profile.nickname_at || prior.nickname_at, prior.nickname_event) >= 0) {
      profile.nickname = safeText(name)
      profile.nickname_event = info.member_message_event || undefined
      if (info.official_nickname) profile.official_nickname = profile.nickname
      if (at) profile.nickname_at = at
    }
    const item = {
      ...old,
      self_id: selfId,
      openid: userOpenid,
      ...(scope ? { profile_scopes: { ...old.profile_scopes, [scope]: profile } } : profile),
      groups: { ...(old.groups || {}) },
      first_seen_at: old.first_seen_at || nowIso(),
      last_seen_at: nowIso()
    }
    if (info.group_openid) {
      const groups = scope ? { ...old.group_scopes?.[scope] } : item.groups
      const boundary = info.member_boundary, event = info.member_message_event || undefined
      if (!boundary || inMembership(boundary, at, event)) {
        const previous = memberInPeriod(groups[info.group_openid], boundary)
        const prior = cardEvidence(previous), priorName = nameEvidence(previous)
        const current = !previous || compareSpeech(at, event, previous.event_at, previous.member_message_event) >= 0
        const card = safeText(info.member_nickname), nickname = safeText(info.nickname)
        const replace = card && (!previous?.member_nickname || compareSpeech(at, event, prior.at, prior.event) >= 0)
        const rename = nickname && (!previous?.nickname || compareSpeech(at, event, priorName.at, priorName.event) >= 0)
        groups[info.group_openid] = { ...(current ? { group_openid: info.group_openid,
          last_seen_at: nowIso(), event_at: at || undefined, member_message_event: event } : previous),
          nickname: rename ? nickname : previous?.nickname || '',
          nickname_evidence: rename ? { at, event } : previous?.nickname ? priorName : undefined,
          member_nickname: replace ? card : previous?.member_nickname || '',
          card_evidence: replace ? { at, event } : previous?.member_nickname ? prior : undefined }
      }
      if (scope) item.group_scopes = { ...old.group_scopes, [scope]: groups }
    }
    this._cacheEntity('user', key, item)
    if (this.type !== 'level') this._data.users[key] = item
    if (Object.keys(old).length) await this._markDirtyEntity('user', key, item)
    else await this._save('user', key, item)
    return item
  }

  hasPendingUserInfo (selfId, openid) {
    const key = `user:${this._key(selfId, openid)}`
    return this._dirtyEntityWrites.has(key) || this._dirtyEntityInFlight?.has(key)
  }

  // Profile reads are not user activity: do not touch first/last_seen_at,
  // group membership, message indexes, or the recall store's lastActive.
  updateUserInfo (selfId = '', userOpenid = '', change, { durable = false, includeLowercase = false, onRetry } = {}) {
    if (!selfId || !/^[a-f0-9]{32}$/i.test(userOpenid)) return Promise.resolve(null)
    const key = this._key(selfId, userOpenid)
    return this._queueEntityWrite('user', key, async () => {
      const old = await this._getEntity('user', key) || { self_id: selfId, openid: userOpenid, groups: {} }
      const legacy = includeLowercase && userOpenid !== userOpenid.toLowerCase()
        ? await this._getEntity('user', this._key(selfId, userOpenid.toLowerCase())) : null
      const patch = change(old, legacy)
      if (!patch) return old
      const item = { ...old, ...patch }
      this._cacheEntity('user', key, item)
      if (this.type !== 'level') this._data.users[key] = item
      const scope = item.user_info?.scope
      // A newer profile update owns notification for its scope. Ordinary
      // user writes can merge into a retry without losing that notification.
      this._dirtyEntityWrites.get(`user:${key}`)?.retryUpdates?.delete(scope)
      try {
        if (durable && this._diskHistory()) await this._markDirtyEntity('user', key, item, true)
        else await this._save('user', key, item)
      } catch (error) {
        const retry = this._dirtyEntityWrites.get(`user:${key}`)
        if (retry?.value === item && onRetry && !durable) (retry.retryUpdates ??= new Map()).set(scope, onRetry)
        throw error
      }
      return item
    })
  }

  recordGroup (selfId = '', groupOpenid = '', info = {}, checkCurrent) {
    if (!selfId || !groupOpenid || String(groupOpenid).startsWith('qg')) return null
    const key = this._key(selfId, groupOpenid)
    return this._queueEntityWrite('group', key, () => this._recordGroup(selfId, groupOpenid, info, key, undefined, checkCurrent))
  }

  async _recordGroup (selfId, groupOpenid, info, key, patch, checkCurrent) {
    const dbKey = `group:${key}`
    const pending = this._dirtyEntityWrites.get(dbKey) || this._dirtyEntityInFlight?.get(dbKey)
    // A fresh unscoped profile supersedes a failed initial observation.
    // Keep scoped changes and explicit remarks across subsequent events.
    const replace = pending?.replaceOnObservation && !info.account_scope && !patch
    const old = (!replace && pending?.value) || await this._getEntity('group', key) || {}
    checkCurrent?.()
    const item = { ...old, self_id: selfId, openid: groupOpenid, first_seen_at: old.first_seen_at || nowIso(), last_seen_at: nowIso() }
    const scope = info.account_scope
    const profile = scope ? { ...old.profile_scopes?.[scope], last_seen_at: item.last_seen_at } : item
    if (scope) {
      profile.first_seen_at ||= profile.last_seen_at
      item.profile_scopes = { ...old.profile_scopes, [scope]: profile }
      if (!patch && !old.account_scopes?.includes(scope)) item.account_scopes = [...(Array.isArray(old.account_scopes) ? old.account_scopes : []), scope]
    }
    if (info.group_name || info.name) profile.name = safeText(info.group_name || info.name, 120)
    for (const field of ['group_finger_memo', 'group_class_text']) if (typeof info[field] === 'string') profile[field] = safeText(info[field], 500)
    if (Array.isArray(info.group_tags)) profile.group_tags = info.group_tags.map(item => safeText(item, 80))
    if (info.group_member_num_known !== false && Number.isSafeInteger(info.group_member_num) && info.group_member_num >= 0) profile.group_member_num = info.group_member_num
    Object.assign(profile, patch)
    if (this.type !== 'level') this._data.groups[key] = item
    try {
      if (Object.keys(old).length) await this._markDirtyEntity('group', key, item)
      else await this._save('group', key, item, !scope && !patch)
    } catch (error) {
      if (patch && this._dirtyEntityWrites.has(dbKey)) throw unconfirmedManagementWrite(error)
      throw error
    }
    this._cacheEntity('group', key, item)
    return item
  }

  _pendingPrivateHistory (owner) {
    const pending = []
    for (const [key, tail] of this._historyWriteQueues) {
      if (key.startsWith('user:') && key.toUpperCase() === owner) pending.push(tail)
    }
    return pending
  }

  _queueHistoryWrite (key, write, reserved = false, acrossAliases = false) {
    const owner = key.startsWith('user:') && key.toUpperCase()
    if (!reserved && owner) {
      const start = this._historyViewStarts.get(owner)
      if (start) return start.then(() => this._queueHistoryWrite(key, write, true, acrossAliases))
    }
    // Only receipt adoption can touch a sibling dialog. Pin those operations
    // across all spellings, leaving physical snapshot queues independent.
    const exclusive = owner && acrossAliases
    const barrier = owner && this._historyAliasWrites.get(owner)
    const previous = this._historyWriteQueues.get(key)
    const ready = exclusive ? Promise.allSettled(this._pendingPrivateHistory(owner))
      : barrier ? Promise.allSettled([previous, barrier]) : previous?.catch(() => {}) || Promise.resolve()
    const pending = ready.then(write)
    if (exclusive) this._historyAliasWrites.set(owner, pending)
    this._historyWriteQueues.set(key, pending)
    pending.finally(() => {
      if (exclusive && this._historyAliasWrites.get(owner) === pending) this._historyAliasWrites.delete(owner)
      if (this._historyWriteQueues.get(key) === pending) this._historyWriteQueues.delete(key)
    }).catch(() => {})
    return pending
  }

  recordHistory (selfId = '', targetOpenid = '', msg = {}) {
    const key = this._historyKey(selfId, targetOpenid, msg.type || 'group')
    const botId = String(selfId)
    const outbound = outboundHistoryKey(key, msg)
    const queued = globalThis[Symbol.for('trss.performance.v1')]?.begin(`qqbot.${selfId}.history.wait-dialogue`)
    this.pendingHistoryAppends.set(botId, (this.pendingHistoryAppends.get(botId) || 0) + 1)
    return this._queueHistoryWrite(key, async () => {
      queued?.()
      const entry = this._outboundHistoryRetries.get(outbound)
      if (entry?.msg.raw != null && msg.raw != null && !sameHistoryValue(entry.msg.raw, msg.raw)) throw outboundPendingConflict()
      const upgrade = entry && entry.msg.raw == null && msg.raw != null
      const candidate = upgrade ? { ...entry, msg: { ...entry.msg, raw: msg.raw }, saved: false } : entry
      const write = () => this._recordHistory(selfId, targetOpenid, candidate?.msg || msg, outbound, { pendingSaved: candidate?.saved || candidate?.saveAttempted })
      try {
        const seq = await write().catch(error => {
          if (outbound && !isHistoryDataError(error)) return write()
          throw error
        })
        if (outbound) this._outboundHistoryRetries.delete(outbound)
        return seq
      } catch (error) {
        if (!outbound) throw error
        if (error.preservesPending) throw error
        const pending = candidate || { history: key, selfId, targetOpenid, msg }
        if (!entry && this._outboundHistoryRetries.size >= OUTBOUND_HISTORY_RETRY_LIMIT) {
          try {
            await this._saveOutboundHistoryRetry(outbound, pending)
            this._outboundHistorySpilled = true
          } catch (cause) {
            // With both writes unavailable, keep the only copy of the receipt.
            this._outboundHistoryRetries.set(outbound, pending)
            throw new Error('已送达消息的历史补记队列已满，且待补记回执未能落盘', { cause })
          } finally { this._scheduleOutboundHistoryRetry() }
        } else {
          this._outboundHistoryRetries.set(outbound, pending)
          await this._saveOutboundHistoryRetry(outbound, pending).catch(() => {})
          this._scheduleOutboundHistoryRetry()
        }
        throw error
      }
    }, false, msg.durableInbound && msg.type === 'user').finally(() => {
      const pending = this.pendingHistoryAppends.get(botId) - 1
      if (pending) this.pendingHistoryAppends.set(botId, pending)
      else this.pendingHistoryAppends.delete(botId)
    })
  }

  async _saveOutboundHistoryRetry (id, entry) {
    const db = this._diskHistory()
    if (entry.saved) return
    if (!db) throw new Error('聊天历史数据库不可用')
    // Any failure after dispatch may still have persisted the pending receipt.
    entry.saveAttempted = true
    const { selfId, targetOpenid, msg } = entry
    const key = OUTBOUND_PENDING_PREFIX + id
    let value = JSON.parse(JSON.stringify({ selfId, targetOpenid, msg }))
    const existing = await this._historyGet(key)
    if (existing !== undefined && !sameHistoryValue(existing, value)) {
      if (existing?.msg?.raw != null || value.msg.raw == null || existing?.selfId !== selfId || existing?.targetOpenid !== targetOpenid ||
          !existing.msg || outboundHistoryKey(entry.history, existing.msg) !== id || this._historyKey(selfId, targetOpenid, existing.msg.type) !== entry.history) throw outboundPendingConflict()
      value = { ...existing, msg: { ...existing.msg, raw: value.msg.raw } }
    }
    if (!sameHistoryValue(existing, value)) {
      await db.batch([{ type: 'put', key, value }], { sync: true }).catch(async error => {
        if (!sameHistoryValue(await this._historyGet(key), value)) throw error
      })
    }
    entry.saved = true
  }

  _scheduleOutboundHistoryRetry () {
    if (this._maintenanceClosing || this._sealed) return
    if (this._timelineStopping || this._outboundHistoryRetryTimer || this._outboundHistoryRetryTask ||
        (!this._outboundHistoryRetries.size && !this._outboundHistorySpilled)) return
    this._outboundHistoryRetryTimer = setTimeout(() => {
      this._outboundHistoryRetryTimer = undefined
      void this._flushOutboundHistoryRetries()
    }, this._outboundHistoryRetryDelay)
    this._outboundHistoryRetryTimer.unref?.()
  }

  _flushOutboundHistoryRetries ({ recoverSaved = false } = {}) {
    if (this._outboundHistoryRetryTask) return this._outboundHistoryRetryTask
    if (!this._outboundHistoryRetries.size && !this._outboundHistorySpilled && !recoverSaved) return
    if (this._outboundHistoryRetryTimer) clearTimeout(this._outboundHistoryRetryTimer)
    this._outboundHistoryRetryTimer = undefined
    this._outboundHistoryRetryTask = (async () => {
      for (const [id, entry] of [...this._outboundHistoryRetries]) {
        await this._queueHistoryWrite(entry.history, async () => {
          if (this._outboundHistoryRetries.get(id) !== entry) return
          try { await this._recordHistory(entry.selfId, entry.targetOpenid, entry.msg, id, { pendingSaved: entry.saved || entry.saveAttempted }) } catch (error) {
            await this._saveOutboundHistoryRetry(id, entry).catch(() => {})
            if (!isHistoryDataError(error) || !entry.saved) return
            globalThis.logger?.error?.('[QQBot-Plugin] 出站历史补记失败:', error.message)
            // Preserve a saved receipt for recovery after its data conflict is repaired.
          }
          this._outboundHistoryRetries.delete(id)
        })
      }
      if (this._outboundHistorySpilled || recoverSaved) return this._recoverOutboundHistory()
    })().finally(() => {
      this._outboundHistoryRetryTask = undefined
      this._outboundHistoryRetryDelay = this._outboundHistoryRetries.size || this._outboundHistorySpilled
        ? Math.min(this._outboundHistoryRetryDelay * 2, 30000) : 1000
      this._scheduleOutboundHistoryRetry()
    })
    return this._outboundHistoryRetryTask
  }

  async _recoverOutboundHistory () {
    const db = this._diskHistory()
    if (!db) return
    let blocked = 0, deferred = 0, readError
    this._outboundHistorySpilled = false
    try {
      for await (const [key, value] of db.iterator({ gte: OUTBOUND_PENDING_PREFIX, lt: `${OUTBOUND_PENDING_PREFIX}\uffff`, valueEncoding: 'utf8' })) {
        let entry = value
        if (typeof value === 'string') { try { entry = JSON.parse(value) } catch { entry = null } }
        const history = this._historyKey(entry?.selfId, entry?.targetOpenid, entry?.msg?.type)
        const id = entry?.selfId && isKnownQQBotOpenid(entry.targetOpenid) && entry.msg && outboundHistoryKey(history, entry.msg)
        if (!id || key !== OUTBOUND_PENDING_PREFIX + id) {
          blocked++
          globalThis.logger?.error?.('[QQBot-Plugin] 待补记的出站回执无效，保留原记录。')
          continue
        }
        await this._queueHistoryWrite(history, async () => {
          if (this._outboundHistoryRetries.has(id)) { deferred++; return }
          try { await this._recordHistory(entry.selfId, entry.targetOpenid, entry.msg, id, { pendingSaved: true, recovering: true }) } catch (error) {
            if (!isHistoryDataError(error)) { this._outboundHistorySpilled = true; deferred++ }
            else {
              blocked++
              globalThis.logger?.error?.('[QQBot-Plugin] 出站历史补记失败:', error.message)
            }
          }
        })
      }
    } catch (error) {
      this._outboundHistorySpilled = true
      readError = error
      globalThis.logger?.error?.('[QQBot-Plugin] 读取待补记出站回执失败:', error.message)
    }
    return { blocked, deferred, readError }
  }

  async _withHistoryCommit (lane, work) {
    const pending = (this._historyCommitQueues.get(lane) || Promise.resolve()).catch(() => {}).then(work)
    this._historyCommitQueues.set(lane, pending)
    try { return await pending } finally {
      if (this._historyCommitQueues.get(lane) === pending) this._historyCommitQueues.delete(lane)
    }
  }

  async _commitHistory ({ selfId, targetOpenid, type, key, rows, removed, lastSeq, count, item, raw, audit, receipt, allowedBusiness, historyOnly, protectedOrder, durableInbound, outboundReceipt, outboundPending, checkCurrent }) {
    const id = String(selfId)
    const indexes = type === 'group' ? this._recentGroupIndexes : this._recentUserIndexes
    const recent = item ? {
      self_id: id, seq: item.seq, time_ms: this._historyTimeMs(item.time),
      ...(type === 'group' ? { group_openid: String(targetOpenid), received: !item.local_bot, inbound_scope: item.inbound_scope } : { user_openid: String(targetOpenid) })
    } : null
    if (recent) recent.key = type === 'group' ? this._recentIndexKey(recent) : this._recentUserIndexKey(recent)
    const db = this.type === 'level' ? this._db?.db : null
    const { timeIndex, scopeCounts } = this._historyHeads.get(key) || {}
    const head = { seq: lastSeq, count, ...(timeIndex && { timeIndex }) }
    if (scopeCounts) {
      head.scopeCounts = { ...scopeCounts }
      for (const old of removed) adjustScopeCount(head.scopeCounts, old, -1)
      if (item) adjustScopeCount(head.scopeCounts, item, 1)
    }
    const ops = db ? [{ type: 'put', key: `historySeq:${key}`, value: lastSeq }, ...removed.flatMap(old => this._historyDeleteOps(key, old))] : []
    if (db) {
      ops.push({ type: 'put', key: `historyHead:${key}`, value: head })
      if (audit) ops.push({ type: 'put', key: this._auditKey(audit), value: audit })
      const timeline = type === 'group' ? id : `user:${id}`
      for (const old of removed) {
        ops.push(...this._timelineOps(timeline, targetOpenid, old, 'del'), ...scopeSequenceOp(key, old, 'del'))
        if (type === 'group' && !old.local_bot) ops.push({ type: 'del', key: this._receivedGroupKey(id, targetOpenid, old) })
        ops.push(...this._boundaryIndexOps(key, old, 'del'))
      }
      const outboundDeletes = new Map()
      const commandBoundaries = new Map()
      const originals = removed.length > 1 && db.getMany && this.deletionJobs
        ? await db.getMany(removed.map(old => this._historyRawKey(key, old.seq))) : null
      for (const [position, old] of removed.entries()) {
        const { raw: frame } = originals ? this._historyItemWithRaw(key, old, originals[position]) : await this._loadHistoryRawItem(key, old)
        if (old.local_bot) {
          const auditId = frame?.audit_event?.d?.audit_id
          if (auditId && old.outbound_scope) await this.compactDeletedChatAudit?.({ self_id: id, account_scope: old.outbound_scope,
            kind: 'chat-message', target_id: targetOpenid, event_id: auditId, part_id: type }, old.message_id, old.seq, frame)
          const outbound = outboundHistoryKey(key, old, true)
          if (outbound) {
            if (!outboundDeletes.has(outbound)) outboundDeletes.set(outbound, [])
            outboundDeletes.get(outbound).push({ old, frame })
          }
          continue
        }
        const canonical = this._inboundReceipt(key, frame, old.message_id, false, old.inbound_scope)
        // Keep a bidirectional link through the command ID, never the body or raw.
        // A later copy may know only one of the removed command's aliases.
        if (old.inbound_scope && !old.nudge_action && (old.delete_command || isHistoryDeleteCommand(old.raw_message) || isHistoryDeleteCommand(frame?.d?.content))) {
          const ids = [...new Set([old.message_id, ...(old.aliases || [])].filter(Boolean).map(String))]
          const time = old.sort_time ?? this._historyTimeMs(old.time, 0)
          for (const alias of ids) {
            const boundaryKey = this._removedCommandBoundaryKey(key, old.inbound_scope, alias)
            const prior = commandBoundaries.get(boundaryKey) ?? await this._historyGet(boundaryKey)
            const links = alias === ids[0] ? ids.slice(1) : [ids[0]]
            // A legacy sequence has no timestamp. Preserve that distinction
            // while retaining the links to every subsequent command copy.
            const earliestTime = prior === undefined ? time : prior.sort_time && Math.min(prior.sort_time, time)
            commandBoundaries.set(boundaryKey, {
              seq: prior === undefined ? Number(old.seq) : Math.min(inboundHistoryReceiptSeq(prior), old.seq),
              ...(earliestTime > 0 && { sort_time: earliestTime }),
              aliases: [...new Set([...(prior?.aliases || []), ...links])]
            })
          }
        }
        // Without the original identity, removing a legacy inbound row would
        // let a replay with a different outer frame ID recreate the message.
        if (!canonical && old.inbound_receipt) throw missingHistoryRaw()
        if (!canonical) continue
        const saved = await this._historyGet(canonical)
        if (old.inbound_receipt === HISTORY_RECEIPT_VERSION && saved === undefined) throw historyImportConflict()
        if (saved !== undefined && inboundHistoryReceiptSeq(saved) !== Number(old.seq)) throw historyImportConflict()
        const legacy = old.inbound_scope ? canonical : this._inboundReceipt(key, frame, old.message_id, true)
        const prior = legacy === canonical ? saved : await this._historyGet(legacy)
        if (prior !== undefined && inboundHistoryReceiptSeq(prior) !== Number(old.seq)) throw historyImportConflict()
        checkInboundHistoryReceipts(saved, prior)
        if (saved === undefined) ops.push({ type: 'put', key: canonical, value: prior ?? old.seq })
      }
      for (const [key, value] of commandBoundaries) ops.push({ type: 'put', key, value })
      if (outboundDeletes.size) ops.push(...await this._outboundHistoryDeleteOps(key, outboundDeletes))
    } else {
      for (const old of removed) await this._loadHistoryRawItem(key, old)
    }
    const itemKey = item && this._historyItemKey(key, item.seq)
    if (db && item) {
      if (outboundReceipt) ops.push({ type: 'put', key: outboundReceipt, value: item.seq })
      if (outboundPending) ops.push({ type: 'del', key: outboundPending })
      if (receipt) ops.push({ type: 'put', key: receipt, value: allowedBusiness ? { seq: item.seq, allowedBusiness } : item.seq })
      if (historyOnly) ops.push({ type: 'put', key: historyOnly, value: protectedOrder || true })
      ops.push({ type: 'put', key: itemKey, value: item })
      ops.push({ type: 'put', key: this._historyTimeKey(key, item), value: item.seq })
      ops.push(...this._timelineOps(type === 'group' ? id : `user:${id}`, targetOpenid, item), ...scopeSequenceOp(key, item))
      if (type === 'group' && !item.local_bot) ops.push({ type: 'put', key: this._receivedGroupKey(id, targetOpenid, item), value: true })
      ops.push(...this._boundaryIndexOps(key, item, 'put'))
      if (this._historyHeads.get(key)?.count === 0) ops.push({ type: 'put', key: HISTORY_ALIAS_MARKER + key, value: true })
      if (raw) ops.push({ type: 'put', key: this._historyRawKey(key, item.seq), value: raw })
      const imported = !outboundReceipt && outboundHistoryKey(key, item, true)
      if (imported) ops.push({ type: 'del', key: OUTBOUND_RECEIPT_MIGRATION + key })
    }
    if (db && this.historySearch && removed.length) {
      // Keep the exact committed sequences with the audit. A crash must never
      // leave an untracked orphan posting or cause a second logical deletion.
      const review = audit && this.deletionJobs?.marker(audit, key, removed)
      if (review) ops.push(review)
      for (const op of await this.historySearch.deleteOps(key, [...new Set(removed.map(old => this._historyItemKey(key, old.seq)))], { deferDamaged: Boolean(review) })) ops.push(op)
    }
    // Conversations have independent write queues, but the recent-index cap is shared per Bot and type.
    const lane = `${type}:${id}`
    const metrics = globalThis[Symbol.for('trss.performance.v1')]
    const queued = metrics?.begin(`qqbot.${id}.history.wait-commit-lane`)
    await this._withHistoryCommit(lane, async () => {
      queued?.()
      await this._reloadRecentIndex(type, id)
      checkCurrent?.()
      const list = indexes.get(id) || []
      const lookup = this._recentIndexLookup(type, id)
      const dropped = new Set(removed.map(old => lookup.get(`${targetOpenid}:${Number(old.seq)}`)).filter(Boolean))
      if (recent && list.length - dropped.size >= RECENT_GROUP_LIMIT) {
        const oldest = list.find(entry => !dropped.has(entry))
        if (oldest.time_ms > recent.time_ms || (oldest.time_ms === recent.time_ms && oldest.seq > recent.seq)) dropped.add(recent)
        else dropped.add(oldest)
      }
      if (db) {
        for (const old of dropped) if (old !== recent && old.key) ops.push({ type: 'del', key: old.key })
        if (recent && !dropped.has(recent)) ops.push({ type: 'put', key: recent.key, value: recent })
        const write = this.historySearch && item && this.historySearch.beginWrite()
        try {
          if (write) {
            const indexing = metrics?.begin(`qqbot.${id}.history.search-index`)
            try { for (const op of this.historySearch.putOps(key, itemKey, item, raw, write.id)) ops.push(op) } finally { indexing?.() }
          }
          const batch = metrics?.begin(`qqbot.${id}.history.db-batch`, ops.length)
          try {
            // The Session cursor is in a different database. Its synchronous
            // put can follow this batch as soon as the handler has completed.
            await db.batch(ops, durableInbound || outboundReceipt || audit ? { sync: true } : undefined)
            if (this._legacyHistoryScan?.key === key) this._legacyHistoryScan.change(item, removed)
          } catch (error) {
            this._historyHeads.delete(key)
            if (this._legacyHistoryScan?.key === key) {
              const saved = item && await this._historyGet(itemKey).catch(() => item)
              this._legacyHistoryScan?.change(saved, removed)
            }
            // A committed first write may have introduced a mixed-case key.
            // Rediscover it before a retry under another spelling.
            if (durableInbound && type === 'user') this._userAliases.delete(`history:${id}`)
            this._unverifiedRecentIndexes.add(lane)
            if (removed.length) this._invalidateRecentSnapshots(id, targetOpenid, type, removed)
            // The receipt or audit progress was committed in the same batch as the history changes.
            if (outboundReceipt) {
              if (await this._historyGet(outboundReceipt).catch(() => undefined) !== item.seq) throw error
            } else if (audit) {
              const saved = await this._historyGet(this._auditKey(audit)).catch(cause => {
                throw Object.assign(new Error('无法核实本批历史删除是否已提交', { cause }), { code: 'QQBOT_HISTORY_DELETE_UNCONFIRMED' })
              })
              if (!sameHistoryValue(saved, audit)) throw error
            } else throw error
            this._unverifiedRecentIndexes.delete(lane)
          } finally { batch?.() }
        } finally { write?.done() }
      } else {
        for (const old of removed) delete this._jsonHistoryRaw[this._historyRawKey(key, old.seq)]
        if (raw) this._jsonHistoryRaw[this._historyRawKey(key, item.seq)] = raw
        if (item) this.historySearch?.noteJson(item)
        this._jsonHistories[key] = rows
        if (audit) this._data.historyAudits[this._auditKey(audit)] = { ...audit }
      }
      const next = list
      for (const old of dropped) if (old !== recent) {
        if (next[0] === old) next.shift()
        else { const at = next.indexOf(old); if (at >= 0) next.splice(at, 1) }
      }
      for (const old of dropped) if (old !== recent) this._deleteRecentIndexLookup(type, old)
      if (recent && !dropped.has(recent)) {
        this._insertRecentGroupIndex(next, recent)
        this._addRecentIndexLookup(type, recent)
      }
      indexes.set(id, next)
      if (db) this._cacheHistoryHead(key, head)
      else {
        this._data.historySeqs[key] = lastSeq
        this._historyKeys.add(key)
        this._setHistoryCache(key, rows)
      }
      if (item && type === 'user') this._noteUserKey(selfId, targetOpenid, 'history')
      if (removed.length) this._invalidateRecentSnapshots(id, targetOpenid, type, removed)
      if (!db) this._scheduleSave()
    })
  }

  async _outboundHistoryDeleteOps (key, removed) {
    await this._indexLegacyOutboundReceipts(key)
    const ops = []
    for (const [id, rows] of removed) {
      const receiptKey = OUTBOUND_RECEIPT_PREFIX + id, legacyKey = LEGACY_OUTBOUND_PREFIX + id
      const saved = await this._historyGet(receiptKey), legacy = await this._historyGet(legacyKey)
      const deleted = new Set(rows.map(({ old }) => Number(old.seq)))
      const seq = historySequence(saved?.deleted ? saved.seq : saved)
      if (saved !== undefined && !seq) throw historyImportConflict()
      const remaining = (legacy?.sequences || []).filter(seq => !deleted.has(seq))
      if (seq && !saved.deleted && !deleted.has(seq) && !remaining.includes(seq)) {
        const itemKey = this._historyItemKey(key, seq)
        const row = await this._historyGet(itemKey)
        if (!row || outboundHistoryKey(key, row, true) !== id) throw historyImportConflict()
        this._checkHistoryItemKey(key, itemKey, row)
        remaining.push(seq)
      }
      const ambiguous = legacy?.conflict || saved?.blocked || deleted.size + remaining.length > 1 || (saved?.deleted && !deleted.has(seq))
      if (remaining.length) {
        ops.push({ type: 'put', key: legacyKey, value: { sequences: remaining, conflict: true } })
        if (seq && deleted.has(seq)) ops.push({ type: 'del', key: receiptKey })
        continue
      }
      const pendingKey = OUTBOUND_PENDING_PREFIX + id, pending = await this._historyGet(pendingKey)
      const { old, frame } = rows[0]
      if (!ambiguous && pending !== undefined && (!pending?.msg || this._historyKey(pending.selfId, pending.targetOpenid, pending.msg.type) !== key ||
          outboundHistoryKey(key, pending.msg) !== id ||
          (pending.msg.raw != null && frame != null && !sameHistoryValue(pending.msg.raw, frame) && !(old.outbound_receipt && old.raw_sha256)))) {
        throw historyImportConflict()
      }
      ops.push({ type: 'put', key: receiptKey, value: { seq: seq || Number(old.seq), deleted: true, ...(ambiguous && { blocked: true }) } })
      ops.push({ type: 'del', key: legacyKey })
      if (!ambiguous && pending !== undefined) ops.push({ type: 'del', key: pendingKey })
    }
    return ops
  }

  _inboundReceipt (key, frame, fallbackId, legacy = false, scope = '') {
    const id = legacy ? frame?.id || frame?.d?.id || fallbackId : frame?.d?.id || frame?.id || fallbackId
    if (!frame?.d || !id || !['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'].includes(frame.t)) return ''
    return `historyReceipt:${createHash('sha256').update(JSON.stringify(scope ? [scope, key, frame.t, id] : [key, frame.t, id])).digest('hex')}`
  }

  _inboundBusinessKey (scope, frame, target, originalCase = false) {
    const id = frame.t === 'INTERACTION_CREATE' ? frame.id || frame.d?.id : frame.d?.id || frame.id
    if (!originalCase && frame.t === 'C2C_MESSAGE_CREATE') target = userIdentity(target)
    if (id) return `inboundBusiness:${createHash('sha256').update(JSON.stringify(target ? [scope, frame.t, id, String(target)] : [scope, frame.t, id])).digest('hex')}`
  }

  _matchesInboundBusiness (saved, scope, frame, target) {
    return saved && (saved === this._inboundBusinessKey(scope, frame, target) || saved === this._inboundBusinessKey(scope, frame) ||
      (frame.t === 'C2C_MESSAGE_CREATE' && saved === this._inboundBusinessKey(scope, frame, target, true)))
  }

  _earlierAllowedChat (delivery, skipped) {
    const order = delivery?.receiptPolicy === 0 && delivery.chatOrder
    return Boolean(order?.stream && order.stream === skipped?.stream &&
      Number.isSafeInteger(order.seq) && Number.isSafeInteger(skipped.seq) && order.seq < skipped.seq)
  }

  _acceptsLegacyInbound (record, item, scope, frame, target) {
    const owner = JSON.stringify(scope)
    return (!record?.scope || record.scope === owner) && (!item?.inbound_scope || item.inbound_scope === owner) &&
      (!record?.allowedBusiness || this._matchesInboundBusiness(record.allowedBusiness, scope, frame, target))
  }

  async _knownLegacyInbound (record, item, scope, frame, target) {
    if (record?.scope || item?.inbound_scope || record?.allowedBusiness) return true
    // Only a conversation-specific bit proves ownership. Older private
    // writers hashed the physical spelling, newer ones hash the canonical ID.
    const business = this._inboundBusinessKey(scope, frame, target)
    if (!business) return false
    const known = value => value === true || (typeof value?.stream === 'string' && /^[a-f0-9]{64}$/.test(value.stream) && Number.isSafeInteger(value.seq))
    if (known(await this._historyGet(`${business}:history-only`))) return true
    const original = this._inboundBusinessKey(scope, frame, target, true)
    return original !== business && known(await this._historyGet(`${original}:history-only`))
  }

  async _privateBusinessTargets (scope, frame, target) {
    if (frame.t !== 'C2C_MESSAGE_CREATE' || !/^[a-f\d]{32}$/i.test(target)) return [target]
    const names = await this.listUserOpenidAliases(scope[0], target, 'history')
    return [...new Set([userIdentity(target), target, target.toLowerCase(), ...names])]
  }

  async joinRequestBusinessCompleted ({ scope, stream, seq }) {
    if (!this._ready || !stream || !Number.isSafeInteger(seq)) return false
    const key = this._inboundBusinessKey(JSON.parse(scope), { t: 'GROUP_JOIN_REQUEST', id: `${stream}:${seq}` })
    return await this._historyGet(key) === 'done'
  }

  async _readInboundHistoryReceipt (key, frame, receipt, fallbackId, replay, { scope = '', accepts } = {}) {
    const canonical = await this._historyGet(receipt)
    const legacy = scope ? receipt : this._inboundReceipt(key, frame, fallbackId, true)
    const legacyRecord = legacy !== receipt && (replay || canonical === undefined) ? await this._historyGet(legacy) : undefined
    checkInboundHistoryReceipts(canonical, legacyRecord)
    const record = canonical === undefined ? legacyRecord : canonical
    if (record === undefined) return { canonical, record }
    if (accepts && !accepts(record)) return {}
    const seq = inboundHistoryReceiptSeq(record)
    const itemKey = this._historyItemKey(key, seq)
    const row = await this._historyGet(itemKey)
    const item = row ?? (await this._historyGet(`history:${key}`))?.find?.(entry => Number(entry?.seq) === seq)
    if (item === undefined) {
      // Audited deletion removes both halves in the same batch.
      if (await this._historyGet(this._historyRawKey(key, seq)) !== undefined) throw historyImportConflict()
      return { canonical, record }
    }
    if (accepts && !accepts(record, item)) return {}
    this._checkHistoryItemKey(key, itemKey, item)
    const { raw } = await this._loadHistoryRawItem(key, { ...item, has_raw: true })
    if (scope && item.inbound_scope !== scope) throw historyImportConflict()
    const storedReceipt = this._inboundReceipt(key, raw, item.message_id, false, scope)
    if (!storedReceipt) throw missingHistoryRaw()
    if (storedReceipt !== receipt) throw historyImportConflict()
    const storedLegacy = scope ? receipt : this._inboundReceipt(key, raw, item.message_id, true)
    if (storedLegacy !== receipt && storedLegacy !== legacy) checkInboundHistoryReceipts(record, await this._historyGet(storedLegacy))
    return { canonical, record, item, raw }
  }

  async _readLegacyInboundReceipt (key, frame, oldKey, fallbackId, replay, scope, target, alias) {
    const scopeKey = JSON.stringify(scope)
    const accepts = (record, item) => this._acceptsLegacyInbound(record, item, scope, frame, target)
    const old = await this._readInboundHistoryReceipt(key, frame, oldKey, fallbackId, true, { accepts })
    if (old.record === undefined) return
    const known = await this._knownLegacyInbound(old.record, old.item, scope, frame, target)
    // Only an exact replay can reuse an unowned row. Defer the conflict for
    // a deleted one until all other spellings have been checked for proof.
    if (!known && (alias || !replay || (old.item && !sameHistoryValue(old.raw, frame)))) return
    const record = { ...old.record, seq: inboundHistoryReceiptSeq(old.record), scope: scopeKey }
    return { record, adopted: old, oldKey, known }
  }

  async _lookupInboundHistory (selfId, target, type, frame, msg, scope, names, policyOnly = false) {
    const owner = scope && JSON.stringify(scope), replay = msg.historyReplay !== false
    const candidates = []
    // A scoped receipt on any spelling outranks an unowned row or tombstone.
    // Keep the physical dialog with its receipt through adoption and deletion.
    for (const name of new Set([target, ...names])) {
      const key = this._historyKey(selfId, name, type)
      const receipt = this._inboundReceipt(key, frame, msg.message_id, false, owner)
      const found = await this._readInboundHistoryReceipt(key, frame, receipt, msg.message_id, replay, { scope: owner })
      if (found.record !== undefined) return { key, name, receipt, ...found }
      const oldKey = owner ? this._inboundReceipt(key, frame, msg.message_id) : receipt
      candidates.push({ key, name, receipt, oldKey })
    }
    let unowned
    if (scope) for (const { key, name, receipt, oldKey } of candidates) {
      const found = await this._readLegacyInboundReceipt(key, frame, oldKey, msg.message_id, replay, scope, name, name !== target)
      if (!found) continue
      const hit = { key, name, receipt, ...found }
      if (found.known) return hit
      // Exact raw equality is only a fallback. Another spelling may carry
      // the original decision, including on a legacy envelope-only receipt.
      unowned = hit
    }
    if (policyOnly && !replay) return
    // The business key list includes synthetic upper/lower spellings for old
    // tombstones. Only physical dialogs can also contain an indexed row.
    const liveDialogs = !replay && names.length > 1 && new Set(await this.listUserOpenidAliases(selfId, target, 'history'))
    for (const { key, name, receipt, oldKey } of candidates) {
      const alias = name !== target
      if (key === unowned?.key || (alias && liveDialogs && !liveDialogs.has(name))) continue
      const head = alias && !replay ? undefined : await this._historyHead(key)
      const old = await this._findLegacyInbound(key, oldKey, msg, head, frame, scope, name, !replay, alias)
      if (old) return { key, name, receipt, old, record: old.saved }
    }
    if (unowned && !unowned.adopted.item) throw historyImportConflict()
    return unowned
  }

  async wasInboundBusinessAllowed (scope, frame, target, type, legacyTime) {
    try {
      const key = this._historyKey(scope[0], target, type)
      if (!this._inboundReceipt(key, frame)) return false
      return await this._queueHistoryWrite(key, async () => {
        const names = await this._privateBusinessTargets(scope, frame, target)
        for (const name of names) {
          const business = this._inboundBusinessKey(scope, frame, name, true)
          if (await this._historyGet(business) === 'awaiting-dau' && !await this._historyGet(`${business}:history-only`)) return true
        }
        const msg = { legacyTime, message_id: frame.d?.id || frame.id, historyReplay: legacyTime !== undefined }
        const hit = await this._lookupInboundHistory(scope[0], target, type, frame, msg, scope, names, true)
        return Boolean(this._matchesInboundBusiness(hit?.record?.allowedBusiness, scope, frame, hit?.name))
      }, false, type === 'user')
    } catch (error) {
      throw Object.assign(new Error('接收判定暂时无法读取，等待重放', { cause: error }), { code: 'QQBOT_HISTORY_RETRY' })
    }
  }

  _dispatchKeys (scope, frame, target) {
    if (!target || !['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'].includes(frame.t)) return []
    return [...new Set(frame.dispatchIds ?? [frame.d?.id])].filter(Boolean).map(id => this._inboundBusinessKey(scope, { t: 'group-command', d: { id } }, target))
  }

  async _dispatchRoot (key) {
    // Parent keys always decrease, so corrupt or cyclic links cannot stall replay.
    let parent
    while ((parent = await this._historyGet(`${key}:alias`)) !== undefined) {
      if (typeof parent !== 'string' || !parent.startsWith('inboundBusiness:') || parent >= key) throw new Error('群消息别名索引损坏')
      key = parent
    }
    return key
  }

  linkInboundDispatch (scope, frame, target, rank) {
    const keys = this._dispatchKeys(scope, frame, target)
    if (keys.length < 2) return
    return this._withHistoryCommit(JSON.stringify([frame.poke ? 'group-poke' : 'group-dispatch', scope, target]), async () => {
      const roots = [...new Set(await Promise.all(keys.map(key => this._dispatchRoot(key))))].sort()
      if (roots.length < 2 && !rank) return
      const ops = roots.slice(1).map(key => ({ type: 'put', key: `${key}:alias`, value: roots[0] }))
      if (ops.length) {
        const marks = await Promise.all(roots.map(key => this._historyGet(key)))
        // An alias learned on Resume can change the root between staging and
        // dispatch. Move the first packet's accounting receipt with the link.
        if (frame.poke) {
          const owners = await Promise.all(roots.map(key => this._historyGet(`${key}:poke-dau`)))
          const owner = owners.includes(true) || owners.find(Boolean)
          if (owner && owner !== owners[0]) ops.push({ type: 'put', key: `${roots[0]}:poke-dau`, value: owner })
          for (let i = 1; i < roots.length; i++) {
            if (owners[i]) ops.push({ type: 'del', key: `${roots[i]}:poke-dau` })
          }
        }
        // A proven pre-emit failure does not confer delivery on a new alias.
        // Any other claimed root must continue to fence all linked packets.
        if (marks.some((mark, i) => mark && !this._inboundBusinessStarts.has(roots[i]))) {
          this._inboundBusinessStarts.delete(roots[0])
          ops.push({ type: 'put', key: roots[0], value: true })
        }
      }
      if (rank) {
        const identity = JSON.stringify([scope, target, rank.user, [...new Set(frame.dispatchIds)].sort()])
        ops.push(inboundStatisticPut(`rank-alias:${identity}`, 'chat', rank))
      }
      await this._diskHistory().batch(ops, { sync: true })
      if (rank) this.inboundStatistics?.wake(['chat'])
    }).catch(cause => { throw Object.assign(new Error('群消息别名尚未保存', { cause }), { code: 'QQBOT_HISTORY_RETRY' }) })
  }

  // Reserve in arrival order, before receipt reads or HTTP can reorder updates.
  // The counter also covers acknowledged updates still waiting for YAML storage.
  nextClawRevision (groupKey, committed = 0, ack) {
    const key = `inboundBusiness:clawRevision:${groupKey}`
    return this._withHistoryCommit(key, async () => {
      if (ack) {
        const reserved = await this._historyGet(`${ack}:revision`)
        if (reserved) return reserved
        if (await this._historyGet(ack) !== undefined) return
      }
      const next = Math.max(await this._historyGet(key) ?? 0, committed) + 1
      if (!Number.isSafeInteger(next)) throw new Error('龙虾配置版本无效')
      const ops = [{ type: 'put', key, value: next }]
      if (ack) ops.push({ type: 'put', key: `${ack}:revision`, value: next })
      await this._diskHistory().batch(ops, { sync: true })
      return next
    })
  }

  async runInboundInteraction (scope, frame, delivery, work, acknowledge, update) {
    const d = frame.d || {}, id = d.id || frame.id
    if (!id) throw new Error('交互缺少应答 ID')
    const group = d.group_openid || d.group_id
    const privateClick = !group && !d.guild_id && !d.channel_id && (!d.scene || d.scene === 'c2c') &&
      typeof d.user_openid === 'string' && /^[a-f\d]{32}$/i.test(d.user_openid)
    const ownerFor = target => [...scope, 'interaction', d.scene || '', target, d.guild_id || '', d.channel_id || '']
    const owner = ownerFor(privateClick ? userIdentity(d.user_openid) : group || d.user_openid || '')
    const identity = { t: frame.t, id }
    const key = this._inboundBusinessKey(owner, identity) + ':ack'
    const storage = async action => {
      try { return await action() } catch (cause) {
        delivery.stage = 'interaction-receipt'
        throw Object.assign(new Error('交互应答回执尚未保存，等待重放', { cause }), { code: 'QQBOT_HISTORY_RETRY' })
      }
    }
    if (group && update?.value) {
      update.value.revision = await storage(() => this.nextClawRevision(update.value.key, update.committed, key))
    }
    let legacyStarted = false
    if (delivery.replay) {
      const legacy = await storage(() => this._historyGet(this._inboundBusinessKey(scope, frame)))
      if (legacy === 'done') return
      legacyStarted = legacy === 'started'
    }
    // New clicks share the canonical business lock. Pre-upgrade spelling keys
    // are read-only, including uncertain sends and starts after a cold restart.
    const oldAcks = []
    if (privateClick) {
      const old = await storage(async () => {
        const names = new Set([d.user_openid, d.user_openid.toLowerCase(),
          ...await this.listUserOpenidAliases(scope[0], d.user_openid),
          ...await this.listUserOpenidAliases(scope[0], d.user_openid, 'history')])
        names.delete(userIdentity(d.user_openid))
        const keys = [...names].flatMap(name => {
          const base = this._inboundBusinessKey(ownerFor(name), identity)
          return [base, `${base}:ack`]
        })
        if (!keys.length) return []
        const db = this._diskHistory()
        return db.getMany ? db.getMany(keys) : Promise.all(keys.map(k => this._historyGet(k)))
      })
      const marks = old.filter((_, i) => i % 2 === 0)
      if (marks.includes('done')) return
      legacyStarted ||= marks.includes('started')
      oldAcks.push(...old.filter((value, i) => i % 2 && value !== undefined))
    }
    let declined, override
    const prepare = async () => {
      // runInboundBusiness checks canonical completion under the shared lock
      // before consulting an uncertain start on an older spelling.
      if (legacyStarted) throw new Error('上次交互业务已开始但完成状态未知，拒绝重新执行')
      let state = await storage(() => this._historyGet(key))
      const pendingKey = `${key}:update`
      // Store the hook result in the same synced write as each ACK phase.
      // A legacy two-part receipt already chose the original default policy.
      const save = (phase, pending) => storage(async () => {
        const value = override ? `${phase}:${override.code}:${Number(override.dispatch)}` : phase
        const ops = [{ type: 'put', key, value }]
        if (pending) ops.push({ type: 'put', key: pendingKey, value: pending })
        if (group && phase.endsWith(':confirmed') && Number(d.data?.type) === 2002) ops.push({ type: 'del', key: `${key}:revision` })
        try { await this._diskHistory().batch(ops, { sync: true }) } catch (error) {
          if (await this._historyGet(key) !== value) throw error
        }
        state = phase
      })
      const acks = new Map()
      for (const value of [state, ...oldAcks]) {
        if (value === undefined) continue
        const match = typeof value === 'string' && /^(accept|decline):(ready|sending|confirmed)(?::([0-5]|66|99):([01]))?$/.exec(value)
        if (!match || (match[1] === 'decline' && match[3])) throw new Error('交互应答状态未知')
        const [, kind, status, code, dispatch] = match
        const phase = `${kind}:${status}`
        if (!acks.has(phase)) acks.set(phase, code === undefined ? undefined : { code: Number(code), dispatch: dispatch === '1' })
      }
      const phases = ['decline:confirmed', 'accept:confirmed', 'decline:sending', 'accept:sending', 'decline:ready', 'accept:ready']
      state = phases.find(phase => acks.has(phase))
      override = acks.get(state)
      declined = state?.startsWith('decline:') || !work
      if (!state && !declined) override = await update?.beforeAck?.()
      // A fresh read-only decision can supersede an unsent success, even if the
      // previous Session had already prepared the command. A missing callback
      // cache alone cannot change a persisted external ACK on cold replay.
      if (!state || (declined && state === 'accept:ready' && (!override || delivery.readOnlyDropped))) {
        if (declined) override = undefined
        await save(declined ? 'decline:ready' : 'accept:ready')
      }
      const decision = state.split(':')[0]
      if (!state.endsWith(':confirmed')) {
        if (delivery.confirmedInteractionAck !== key) {
          if (state.endsWith(':sending')) throw new Error('上次交互应答已开始但结果未确认，拒绝重复应答')
          const beforeWire = () => save(`${decision}:sending`)
          const refused = () => save(`${decision}:ready`)
          await acknowledge(declined, beforeWire, refused, override?.code)
          delivery.confirmedInteractionAck = key
          delivery.confirmedInteractionUpdate = !declined && update?.value
        }
        await save(`${decision}:confirmed`, delivery.confirmedInteractionUpdate)
      }
      // Commit the exact acknowledged setting before starting the listener.
      // An interrupted local save can then resume without another PUT.
      if (decision === 'accept' && Number(d.data?.type) === 2002) await storage(async () => {
        const pending = await this._historyGet(pendingKey)
        if (!pending) return
        if (!update) throw new Error('当前无法提交已确认的龙虾配置，等待恢复')
        await update.apply(pending)
        await this._diskHistory().batch([{ type: 'del', key: pendingKey }], { sync: true })
      })
    }
    return this.runInboundBusiness(owner, identity, delivery, () => declined || !work || override?.dispatch === false ? undefined : work(), prepare)
  }

  async runInboundBusiness (scope, frame, delivery, run, beforeStart, attemptCurrent) {
    const target = frame.chatTarget ?? getQQBotChatTarget(frame.t, frame.d)
    let key = this._inboundBusinessKey(scope, frame, target)
    if (!key) return run?.()
    if (!delivery.dispatchAliasesSaved) await this.linkInboundDispatch(scope, frame, target)
    const storage = async action => {
      try { return await action() } catch (error) {
        delivery.stage = 'business-receipt'
        throw Object.assign(new Error('业务回执暂时无法读写，等待重放', { cause: error }), { code: 'QQBOT_HISTORY_RETRY', stage: delivery.stage })
      }
    }
    return this._withHistoryCommit(key, async () => {
      const db = this._diskHistory()
      const skipKey = /^(?:GROUP(?:_AT)?|C2C)_MESSAGE_CREATE$/.test(frame.t) ? `${key}:history-only` : undefined
      const [state, skipped] = await storage(async () => {
        if (!skipKey) return [await this._historyGet(key)]
        // Lock the canonical identity, but continue an older in-progress
        // receipt under its original key so its statistics retain their ID.
        const targets = await this._privateBusinessTargets(scope, frame, target)
        const keys = targets.map(name => this._inboundBusinessKey(scope, frame, name, true))
        const queries = keys.flatMap(k => [k, `${k}:history-only`])
        const values = db?.getMany ? await db.getMany(queries) : await Promise.all(queries.map(k => this._historyGet(k)))
        const states = keys.map((_, i) => values[i * 2])
        const state = ['done', 'started', 'awaiting-dau', 'statistics-ready'].find(value => states.includes(value))
        if (state) key = keys[states.indexOf(state)]
        // A protected duplicate can reach disk before an earlier allowed
        // frame whose history write failed. Only that earlier Session order
        // can supersede this marker. Legacy and read-only bits stay final.
        return [state, keys.some((_, i) => {
          const skip = values[i * 2 + 1]
          return skip && !this._earlierAllowedChat(delivery, skip)
        })]
      })
      if (state === 'done' || (state !== 'started' && skipped)) {
        this._inboundBusinessStarts.delete(key)
        return
      }
      const canStart = this._inboundBusinessStarts.has(key)
      if (state === 'started' && !delivery.businessFinished && !canStart) throw new Error('上次业务已开始但完成状态未知，拒绝重新执行')
      if (!run && !delivery.businessFinished) return
      if (target && state === undefined) {
        // A legacy key alone cannot tell two conversations with the same ID apart.
        const legacy = this._inboundBusinessKey(scope, frame)
        const legacyResult = await storage(async () => {
          const old = await this._historyGet(legacy)
          if (old === undefined) return
          for (const name of await this._privateBusinessTargets(scope, frame, target)) {
            const history = this._historyKey(scope[0], name, frame.t === 'C2C_MESSAGE_CREATE' ? 'user' : 'group')
            const receiptKey = this._inboundReceipt(history, frame)
            const { record } = await this._readInboundHistoryReceipt(history, frame, receiptKey, undefined, false)
            // A legacy history-only bit has no conversation evidence. Only the
            // scoped receipt written by recordHistory can suppress that chat.
            if (record?.allowedBusiness === legacy) return old
          }
        })
        if (legacyResult === 'done') return
        if (legacyResult === 'started') throw new Error('上次业务已开始但完成状态未知，拒绝重新执行')
      }
      const save = (value, extra = []) => storage(() => db.batch([{ type: 'put', key, value }, ...extra], { sync: true }).catch(async error => {
        if (await this._historyGet(key) === value) return
        if (value === 'started') this._inboundBusinessStarts.delete(key)
        throw error
      }))
      let stagedPokeReceipt
      if (!delivery.businessFinished) {
        // A replay can replace delivery.isCurrent. The queue deadline belongs
        // to this attempt and must still fence its late storage continuations.
        const currentStart = () => delivery.isCurrent?.() !== false && attemptCurrent?.() !== false
        const cancelled = () => Object.assign(new Error('业务开始前所属 Session 已失效'), { name: 'AbortError', code: 'QQBOT_HISTORY_RETRY' })
        if (!currentStart()) throw cancelled()
        if (beforeStart) {
          await beforeStart()
          if (!currentStart()) throw cancelled()
        }
        const statistics = skipKey && delivery.prepareStatistics ? delivery.prepareStatistics() : []
        if (state !== 'started' && state !== 'awaiting-dau') {
          // Keep proof in this process until immediately before invoking the handler.
          this._inboundBusinessStarts.add(key)
          const ops = ['statistics-ready', 'awaiting-dau'].includes(state) ? [] : statistics.map(([sink, row]) => inboundStatisticPut(key, sink, row))
          try { await save('started', ops) } finally {
            // Both the start and its statistics may have landed on lost acknowledgement.
            if (statistics.length) this.inboundStatistics?.wake(statistics.map(([sink]) => sink))
          }
        }
        if (!currentStart()) {
          // The next Session may run the handler, even if the worker already
          // finished and removed this delivery's speech row.
          if (state === 'awaiting-dau') await save('awaiting-dau')
          else if (statistics.length || state === 'statistics-ready') await save('statistics-ready')
          else await storage(() => db.batch([{ type: 'del', key }], { sync: true }))
          this._inboundBusinessStarts.delete(key)
          throw cancelled()
        }
        this._inboundBusinessStarts.delete(key)
        // Channel messages have no history-only policy, but their DAU write
        // also precedes framework dispatch and must be resumable.
        if (skipKey || ['MESSAGE_CREATE', 'AT_MESSAGE_CREATE', 'DIRECT_MESSAGE_CREATE'].includes(frame.t)) {
          delivery.statisticsKey = key
          delivery.resumingDau = state === 'awaiting-dau'
          const dispatchKeys = skipKey ? this._dispatchKeys(scope, frame, target) : []
          delivery.sharedDispatch = dispatchKeys.length > 0
          delivery.withRedisDispatch = async (stage, emit, current) => {
            // Once filtering is complete no framework handler has run. Persist
            // this distinction across a slow statistics disk and a cold Resume.
            if (state !== 'awaiting-dau') {
              try { await save('awaiting-dau') } catch (error) {
                // Only this process knows the first start never reached emit.
                // A cold reader must still treat a bare started as uncertain.
                this._inboundBusinessStarts.add(key)
                throw error
              }
            }
            const stageStatistics = async () => {
              try { await storage(stage) } catch (error) {
                delivery.canReplay = () => !delivery.redisDauWrite
                delivery.redisDauWrite?.finally(() => delivery.requestReplay?.()).catch(() => {})
                throw error
              }
            }
            // Ordinary full/@ packets contribute separately to source DAU. A
            // poke is one interaction, even when both envelopes are delivered.
            const countAtClaim = frame.poke && dispatchKeys.length
            if (!countAtClaim) await stageStatistics()
            let framework
            const claim = async () => {
              if (delivery.isCurrent?.() === false || !current()) throw cancelled()
              const root = dispatchKeys.length && await storage(() => this._dispatchRoot(dispatchKeys[0]))
              if (root && !this._inboundBusinessStarts.has(root) && await storage(() => this._historyGet(root))) return
              const marks = root ? [{ type: 'put', key: root, value: true }] : []
              if (countAtClaim) {
                // Persist the exact source, day and gateway identity before
                // crossing stores. A reservation alone never proves a write.
                const receipt = `${root}:poke-dau`
                const owner = await storage(() => this._historyGet(receipt))
                const persist = value => storage(() => db.batch([{ type: 'put', key: receipt, value }], { sync: true }))
                if (owner !== true) {
                  const accounting = owner || { key, row: delivery.preparePokeDau?.() }
                  if (!owner) await persist(accounting)
                  delivery.statisticsKey = accounting.key
                  delivery.resumingDau ||= Boolean(owner)
                  delivery.pokeDauRow = accounting.row
                  if (delivery.isCurrent?.() === false || !current()) throw cancelled()
                  await stageStatistics()
                  await persist(true)
                }
                if (delivery.isCurrent?.() === false || !current()) throw cancelled()
                // Keep proof until emit has returned. A lost start acknowledgement
                // and failed read-back can still leave this process able to retry.
                stagedPokeReceipt = receipt
              }
              try {
                await save('started', marks)
                if (delivery.isCurrent?.() === false || !current()) {
                  await save('awaiting-dau', root ? [{ type: 'del', key: root }] : [])
                  throw cancelled()
                }
              } catch (error) {
                // A committed claim with both acknowledgement and read-back
                // lost still precedes emit. Keep proof for this process only.
                this._inboundBusinessStarts.add(key)
                if (root) this._inboundBusinessStarts.add(root)
                throw error
              }
              this._inboundBusinessStarts.delete(key)
              if (root) this._inboundBusinessStarts.delete(root)
              framework = emit()
              framework?.catch?.(() => {})
            }
            if (dispatchKeys.length) await this._withHistoryCommit(JSON.stringify([frame.poke ? 'group-poke' : 'group-dispatch', scope, target]), claim)
            else await claim()
            return framework
          }
          // Callers that discover statistics inside run can register the row
          // before applying it. The gateway supplies its rows with the start.
          if (skipKey && !delivery.prepareStatistics) delivery.persistStatistic = async (sink, row) => {
            try { await storage(() => db.batch([inboundStatisticPut(key, sink, row)], { sync: true })) }
            finally { this.inboundStatistics?.wake([sink]) }
          }
        }
        await run()
        delivery.businessFinished = true
      }
      await save('done', stagedPokeReceipt ? [{ type: 'del', key: stagedPokeReceipt }] : [])
    })
  }

  async readInboundStatistics (sink, after, limit, group) {
    // The worker pages the entire sink. Joins read a group partition and
    // the separate legacy range whose keys predate group partitions.
    const partition = group === null ? 'inboundBusiness:' : group ? speechPartition(...group) : ''
    const prefix = `inboundStat:${sink}:${partition}`, rows = []
    for await (const [key, value] of this._diskHistory().iterator({ ...(after ? { gt: after } : { gte: prefix }), lt: `${prefix}\uffff`, limit, valueEncoding: 'utf8' })) {
      let row = value
      if (typeof value === 'string') { try { row = JSON.parse(value) } catch { row = null } }
      rows.push([key, row])
    }
    return rows
  }

  finishInboundStatistics (keys) {
    return this._diskHistory().batch(keys.map(key => ({ type: 'del', key })), { sync: true })
  }

  async _findLegacyInbound (key, receipt, msg, head, incoming, scope, target, indexedOnly = false, alias = false) {
    if (head && !head.seq) return
    const db = this._diskHistory()
    const timestamp = msg.legacyTime ?? msg.time
    const scopeKey = scope && JSON.stringify(scope)
    const ids = new Set([msg.message_id, incoming?.d?.id, incoming?.id, ...(Array.isArray(msg.aliases) ? msg.aliases : [])].filter(Boolean).map(String))
    const accepts = async (row, frame, legacy, saved) => {
      if (!scope) return true
      // Looking up the old envelope must not erase a different account's
      // ownership of the d.id receipt, even across private spellings.
      if (receipt !== legacy && !this._acceptsLegacyInbound(await this._historyGet(receipt), row, scope, incoming, target)) return false
      if (!this._acceptsLegacyInbound(saved, row, scope, incoming, target)) return false
      return await this._knownLegacyInbound(saved, row, scope, incoming, target) ||
        (!indexedOnly && !alias && sameHistoryValue(frame, incoming))
    }
    // Old row-based writers indexed the original message time. Look up only
    // replay candidates; live appends never scan older message bodies.
    const sameEvent = async row => {
      if (!row || row.local_bot || (row.inbound_scope && row.inbound_scope !== scopeKey)) return
      const sameId = ids.has(String(row.message_id)) || row.aliases?.some(id => ids.has(String(id)))
      if (row.message_id && !sameId) {
        // A same-time copy on a sibling spelling can also claim this d.id.
        // Require proof of ownership there before blocking another account.
        if (indexedOnly || (alias && !timestamp) || (row.inbound_scope && row.inbound_receipt === HISTORY_RECEIPT_VERSION && !isHistoryRaw(row.raw))) return
        const checkConflict = async frame => {
          if (this._inboundReceipt(key, frame) !== receipt) return
          if (alias) {
            const legacy = this._inboundReceipt(key, frame, row.message_id, true)
            if (!await accepts(row, frame, legacy, await this._historyGet(legacy))) return
          }
          throw historyImportConflict()
        }
        if (row.raw) await checkConflict(row.raw)
        let detached
        try { detached = await this._historyGet(this._historyRawKey(key, row.seq)) } catch (error) {
          // An undecodable copy cannot establish an ID match. Propagate I/O failures.
          if (error?.name === 'SyntaxError' || error?.code === 'LEVEL_DECODE_ERROR') return
          throw error
        }
        return checkConflict(detached)
      }
      const { raw: frame } = await this._loadHistoryRawItem(key, row)
      const canonical = this._inboundReceipt(key, frame, row.message_id)
      if (sameId && row.inbound_receipt && !canonical) throw missingHistoryRaw()
      if (canonical !== receipt) return
      // All scoped keys have already missed. A current row in this scope
      // requires its own receipt regardless of older owners of the same d.id.
      if (scope && row.inbound_scope === scopeKey && row.inbound_receipt === HISTORY_RECEIPT_VERSION) throw historyImportConflict()
      const legacy = this._inboundReceipt(key, frame, row.message_id, true)
      const saved = await this._historyGet(legacy)
      if (indexedOnly && !row.inbound_receipt && saved === undefined) return
      if (!await accepts(row, frame, legacy, saved)) return
      if (saved !== undefined && inboundHistoryReceiptSeq(saved) !== Number(row.seq)) throw historyImportConflict()
      if (row.inbound_receipt === HISTORY_RECEIPT_VERSION && saved === undefined) throw historyImportConflict()
      return { saved, seq: row.seq, row, raw: frame, legacy }
    }
    const id = msg.message_id || incoming?.d?.id || incoming?.id
    const byId = async () => {
      for (const indexedId of new Set([id, incoming?.d?.id].filter(Boolean))) {
        const prefix = `historyAlias:${JSON.stringify([key, String(indexedId)])}:`
        for await (const [alias, owner] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
          if (owner && owner !== scopeKey) continue
          const seq = Number(alias.slice(prefix.length)), itemKey = this._historyItemKey(key, seq)
          const row = await this._historyGet(itemKey)
          if (!row) throw historyImportConflict()
          this._checkHistoryItemKey(key, itemKey, row)
          // Some envelope-only writers did not mark the row. In live traffic
          // require a dialog-specific decision before opening such an old raw,
          // and still verify its physical receipt and sequence in sameEvent.
          if (indexedOnly && !row.inbound_receipt && (!scope || row.inbound_scope ||
              !await this._knownLegacyInbound(undefined, row, scope, incoming, target))) continue
          const match = await sameEvent(row)
          if (match) return match
        }
      }
    }
    const byTime = async () => {
      const time = String(Math.floor(this._historyTimeMs(timestamp))).padStart(13, '0')
      const prefix = `historyTime:${key}:${time}:`
      for await (const [, seq] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
        const itemKey = this._historyItemKey(key, seq)
        const row = await this._historyGet(itemKey)
        if (!row) {
          const raw = await this._historyGet(this._historyRawKey(key, seq))
          if (this._inboundReceipt(key, raw, id) === receipt) throw historyImportConflict()
          continue
        }
        this._checkHistoryItemKey(key, itemKey, row)
        const match = await sameEvent(row)
        if (match) return match
      }
    }
    // Even a partially built index can identify a verifiable original. Try
    // both keys before touching unrelated rows in a legacy dialog.
    const indexed = await byId() || (!indexedOnly && timestamp && await byTime())
    if (indexed) return indexed
    // A replay may have changed both the envelope and time. Build once per
    // dialog, and on live delivery require a dialog-specific history-only bit.
    if (scope && !await this._historyGet(HISTORY_ALIAS_MARKER + key) &&
        ((!indexedOnly && timestamp) || await this._knownLegacyInbound(undefined, undefined, scope, incoming, target))) {
      if (indexedOnly && timestamp) {
        const match = await byTime()
        if (match) return match
      }
      if (!head) await this._historyHead(key)
      await this._ensureHistoryAliasIndex(key)
      const match = await byId()
      if (match) return match
    }
    if (indexedOnly) return
    if (timestamp) {
      if (head.timeIndex === HISTORY_TIME_INDEX_VERSION) return
      await this._historyLayout(key, { verifyTimeIndex: true })
      return byTime()
    }
    let scanned = 0
    for await (const [itemKey, row] of db.iterator({ ...this._historyItemRange(key), reverse: true })) {
      this._checkHistoryItemKey(key, itemKey, row)
      const match = await sameEvent(row)
      if (match) return match
      if (++scanned % 96 === 0) await new Promise(resolve => setImmediate(resolve))
    }
  }

  async _recordHistory (selfId = '', targetOpenid = '', msg = {}, outbound = '', { pendingSaved = false, recovering = false } = {}) {
    if (!selfId || !isKnownQQBotOpenid(targetOpenid) || String(targetOpenid).startsWith('qg')) return false
    const key = this._historyKey(selfId, targetOpenid, msg.type || 'group')
    const db = this._diskHistory()
    const outboundReceipt = outbound && OUTBOUND_RECEIPT_PREFIX + outbound
    const outboundPending = outbound && OUTBOUND_PENDING_PREFIX + outbound
    if (outboundReceipt && db) {
      const pending = await this._historyGet(outboundPending)
      if (pending !== undefined) {
        if (!pending?.msg || this._historyKey(pending.selfId, pending.targetOpenid, pending.msg.type) !== key || outboundHistoryKey(key, pending.msg) !== outbound) throw outboundPendingConflict()
        pendingSaved = true
      }
      const pendingRaw = pending?.msg.raw
      const conflictingInputs = msg.raw != null && pendingRaw != null && !sameHistoryValue(pendingRaw, msg.raw)
      let receipt = await this._historyGet(outboundReceipt)
      const legacyKey = LEGACY_OUTBOUND_PREFIX + outbound
      const legacy = receipt === undefined
      if (legacy) {
        await this._indexLegacyOutboundReceipts(key)
      }
      const indexed = await this._historyGet(legacyKey)
      if (indexed?.conflict) throw historyImportConflict()
      if (legacy) receipt = indexed?.sequences?.[0]
      if (receipt?.blocked) throw historyImportConflict()
      if (receipt !== undefined) {
        const deleted = receipt?.deleted === true
        const seq = historySequence(deleted ? receipt.seq : receipt)
        if (!seq) throw historyImportConflict()
        const itemKey = this._historyItemKey(key, seq)
        const item = await this._historyGet(itemKey)
        if (item !== undefined) {
          if (deleted || item?.local_bot !== true || item.message_id !== msg.message_id || (item.outbound_scope || '') !== (msg.outbound_scope || '')) throw historyImportConflict()
          this._checkHistoryItemKey(key, itemKey, item)
          const { raw } = await this._loadHistoryRawItem(key, item)
          if (msg.type === 'user') this._noteUserKey(selfId, targetOpenid, 'history')
          if (raw == null) {
            if (conflictingInputs) throw outboundPendingConflict()
            const arrivingRaw = pendingRaw ?? msg.raw
            if (arrivingRaw != null) {
              const receiptOps = legacy ? [{ type: 'put', key: outboundReceipt, value: seq }, { type: 'del', key: legacyKey }] : []
              await this._upgradeOutboundHistoryRaw(db, key, itemKey, item, arrivingRaw, outboundPending, receiptOps)
              return seq
            }
          } else {
            // Old builds could enqueue a conflicting duplicate after the
            // original was written. Only a verified original supersedes it.
            const badPending = pendingRaw != null && !sameHistoryValue(raw, pendingRaw)
            if (badPending && !(item.outbound_receipt && item.raw_sha256)) throw outboundPendingConflict()
            if (msg.raw != null && !sameHistoryValue(raw, msg.raw) && !(recovering && badPending)) throw outboundPendingConflict()
          }
        } else if (!deleted && (legacy || pendingSaved || msg.raw != null || await this._historyGet(this._historyRawKey(key, seq)) !== undefined)) {
          // A legacy numeric receipt suppresses duplicates but does not prove deletion.
          // Preserve newly arrived raw in the pending queue if the original row is missing.
          throw historyImportConflict()
        }
        const ops = pendingSaved ? [{ type: 'del', key: outboundPending }] : []
        if (legacy) ops.push({ type: 'put', key: outboundReceipt, value: seq }, { type: 'del', key: legacyKey })
        if (ops.length) await db.batch(ops, { sync: true })
        return seq // Keep the receipt after deletion so retries cannot recreate an intentionally removed row.
      }
      if (conflictingInputs) throw outboundPendingConflict()
      if (pending) msg = { ...pending.msg, raw: pendingRaw ?? msg.raw }
    }
    let receipt, allowedBusiness, historyOnly, protectedOrder, inboundScope = msg.inbound_scope
    if (msg.durableInbound) {
      if (!db) throw new Error('聊天历史数据库不可用')
      const original = msg.raw?._qqbotOriginalEvent
      const frame = original && !original.id && !original.d?.id && msg.raw?._qqbotInboundDelivery?.historyReceiptId
        ? { ...original, id: msg.raw._qqbotInboundDelivery.historyReceiptId } : original
      const scope = msg.historyOnlyScope || msg.inboundBusinessScope
      inboundScope = scope && JSON.stringify(scope)
      receipt = this._inboundReceipt(key, frame, msg.message_id, false, inboundScope)
      const businessKey = scope && frame && this._inboundBusinessKey(scope, frame, targetOpenid)
      if (msg.historyOnlyScope && businessKey) {
        historyOnly = `${businessKey}:history-only`
        const delivery = msg.raw?._qqbotInboundDelivery
        if (delivery?.receiptPolicy === 2 && delivery.protectionDropped) protectedOrder = delivery.chatOrder
      } else allowedBusiness = businessKey
      if (receipt) {
        // Keep the hash and sequence after deletion so an old Resume cannot
        // re-create an intentionally removed record.
        const names = scope && msg.type === 'user' ? await this._privateBusinessTargets(scope, frame, targetOpenid) : []
        const hit = await this._lookupInboundHistory(selfId, targetOpenid, msg.type, frame, msg, scope, names)
        const { record: prior, item: savedItem, adopted, oldKey, old } = hit || {}
        const existing = prior ?? (old && (allowedBusiness ? { seq: old.seq, allowedBusiness } : old.seq))
        if (existing) {
          const { key, name, receipt } = hit
          // A duplicate can itself be rate-limited while the original allowed
          // message is queued for business. It must not silence that original.
          // A previous batch can be visible after an unconfirmed write. Sync
          // the receipt in this DB before a replay can advance the Session DB.
          const receiptWrite = { type: 'put', key: receipt, value: existing }
          const ops = [receiptWrite]
          const original = adopted?.item || old?.row
          const verifiedItem = savedItem || original
          const verifiedRaw = hit.raw || adopted?.raw || old?.raw
          const adopting = inboundScope && original && !original.inbound_scope
          const sameMessage = inboundScope && verifiedItem && !verifiedItem.local_bot &&
            (adopting || verifiedItem.inbound_scope === inboundScope) && verifiedRaw?.t === frame.t &&
            frame.d?.id && verifiedRaw.d?.id === frame.d.id
          // Keep the first raw frame, sequence and physical spelling. New
          // aliases and the deletion boundary must become visible together.
          let aliases
          if (sameMessage && Array.isArray(msg.aliases)) {
            const known = new Set(verifiedItem.aliases || [])
            const size = known.size
            for (const alias of msg.aliases) if (alias && String(alias) !== verifiedItem.message_id) known.add(String(alias))
            if (known.size > size) aliases = [...known]
          }
          let adoptedRow
          if (adopting || aliases) {
            const itemKey = this._historyItemKey(key, verifiedItem.seq)
            let row = await this._historyGet(itemKey)
            if (!row) { await this._migrateHistoryArray(key); row = await this._historyGet(itemKey) }
            if (!row) throw historyImportConflict()
            const scoped = { ...row, inbound_scope: inboundScope, ...(aliases && { aliases }) }
            ops.push({ type: 'put', key: itemKey, value: scoped }, ...this._boundaryIndexOps(key, scoped, 'put'))
            if (adopting) {
              adoptedRow = scoped
              const head = await this._historyHead(key)
              if (head.scopeCounts) {
                const scopeCounts = { ...head.scopeCounts }
                adjustScopeCount(scopeCounts, scoped, 1)
                ops.push({ type: 'put', key: `historyHead:${key}`, value: { ...head, scopeCounts } })
                this._historyHeads.delete(key)
              }
              ops.push(...scopeSequenceOp(key, scoped), ...this._timelineOps(msg.type === 'user' ? `user:${selfId}` : selfId, name, scoped))
              if (msg.type !== 'user' && !row.local_bot) ops.push({ type: 'del', key: this._receivedGroupKey(selfId, targetOpenid, row) },
                { type: 'put', key: this._receivedGroupKey(selfId, targetOpenid, scoped), value: true })
            }
          }
          if (oldKey) ops.push({ type: 'put', key: oldKey, value: existing })
          else if (inboundScope && old?.saved !== undefined) {
            ops.push({ type: 'put', key: old.legacy, value: { ...old.saved, seq: Number(old.seq), scope: inboundScope } })
          }
          if (historyOnly && !this._matchesInboundBusiness(existing.allowedBusiness, scope, frame, name)) {
            if (!await this._historyGet(historyOnly)) ops.push({ type: 'put', key: historyOnly, value: true })
          } else if (allowedBusiness && prior && !prior.allowedBusiness && !adopted && !old && msg.raw._qqbotInboundDelivery?.chatOrder) {
            // Restore the original decision and its receipt together, keeping
            // the first stored raw, deletion boundary and local sequence.
            const skipKey = `${allowedBusiness}:history-only`
            if (this._earlierAllowedChat(msg.raw._qqbotInboundDelivery, await this._historyGet(skipKey))) {
              receiptWrite.value = { ...prior, seq: inboundHistoryReceiptSeq(prior), allowedBusiness }
              ops.push({ type: 'del', key: skipKey })
            }
          }
          // Replay can establish ownership after conversion has already passed
          // this dialog. Publish its postings in the same batch as the owner.
          const search = this.historySearch
          const adoption = adoptedRow && search?.compact?.state(selfId, inboundScope) && search.beginWrite()
          try {
            if (adoption) {
              const itemKey = this._historyItemKey(key, verifiedItem.seq)
              const { raw } = await this._loadHistoryRawItem(key, adoptedRow)
              for (const op of await search.adoptOps(key, itemKey, adoptedRow, raw, adoption.id)) ops.push(op)
            }
            await db.batch(ops, { sync: true })
          } finally {
            adoption?.done()
            if (adopting && this._legacyHistoryScan?.key === key) {
              const saved = await this._historyGet(this._historyItemKey(key, original.seq)).catch(() => ({ ...original, inbound_scope: inboundScope }))
              this._legacyHistoryScan?.change(saved, [original])
            }
          }
          // A lost first-write acknowledgement skipped the in-memory directory update.
          if (msg.type === 'user' && (savedItem || original)) this._noteUserKey(selfId, name, 'history')
          // Pre-delivery Redis receipts used the outer gateway ID. Include
          // rows scoped by this batch, but require a pre-existing allowance.
          const delivery = msg.raw._qqbotInboundDelivery
          if (delivery && sameMessage && this._matchesInboundBusiness(prior?.allowedBusiness, scope, frame, name)) {
            delivery.dauHistoryId = verifiedRaw.id || verifiedRaw.d.id
            // Resume can retain the business outcome without the original
            // statisticsKey. Only offer keys belonging to this verified chat.
            if (!delivery.reconcileDauHistory && (delivery.replay || delivery.businessDone || delivery.businessFinished || delivery.businessFailed)) {
              const keys = (names.length ? names : [targetOpenid]).map(target => this._inboundBusinessKey(scope, frame, target, true))
              delivery.dauHistoryReceipt = { scope: inboundScope, type: frame.t, keys }
            }
          }
          if (name !== targetOpenid && msg.raw._qqbotInboundDelivery) msg.raw._qqbotInboundDelivery.historyTarget = name
          return existing.seq ?? existing
        }
      }
    }
    const list = db ? null : await this._loadHistoryForWrite(key)
    if (outbound && list) {
      const prior = list.find(item => item.local_bot === true && item.message_id === msg.message_id && item.outbound_scope === msg.outbound_scope)
      if (prior) return prior.seq
    }
    const head = db ? await this._historyHead(key) : { seq: list.reduce((max, item) => Math.max(max, historyHighWater(item?.seq)), historyHighWater(this._data.historySeqs[key])), count: list.length }
    const lastSeq = head.seq
    const supplied = Number(msg.seq)
    const seq = Number.isSafeInteger(supplied) && supplied > 0 ? supplied : lastSeq + 1
    if (!historySequence(seq)) throw Object.assign(new Error('历史序号超出可用范围，未写入消息'), { code: 'QQBOT_HISTORY_SEQ_RANGE' })
    const raw = msg.local_bot === true && isHistoryRaw(msg.raw) ? msg.raw : captureHistoryRaw(msg.raw)
    const role = (raw?.d || raw)?.author?.member_role
    const poke = historyNudge(msg, raw)
    const literal = !msg.local_bot && literalHistoryPreview(raw)
    // Some callers only supply the outgoing text once. Keep its original
    // line breaks for export before reducing it to the single-line preview.
    let sentText
    if (msg.local_bot === true) {
      if (typeof msg.sent_text === 'string') sentText = msg.sent_text
      else if (typeof msg.raw_message === 'string' && /[\t-\r]/.test(msg.raw_message)) sentText = msg.raw_message
    }
    const item = {
      seq,
      message_id: msg.message_id || '',
      aliases: Array.isArray(msg.aliases) ? [...new Set(msg.aliases.filter(Boolean).map(String))] : [],
      user_openid: msg.user_openid || '',
      nickname: safeText(msg.nickname || '', 80),
      official_nickname: safeText(msg.official_nickname || '', 80),
      member_nickname: safeText(msg.member_nickname || '', 80),
      bot: msg.bot === true,
      ...(['owner', 'admin', 'member'].includes(role) ? { member_role: role } : {}),
      local_bot: msg.local_bot === true,
      ...(msg.local_bot === true && msg.official_time === true && { official_time: true }),
      ...(msg.local_bot === true && msg.search_reply === true ? { search_reply: true } : {}),
      raw_message: safeText(String(msg.raw_message || sentText || '').replace(/[\t-\r]+/g, ' '), RAW_TEXT_LIMIT),
      ...(poke && { nudge_action: poke, search_command: false }),
      ...(literal && { literal_preview: literal }),
      ...(typeof sentText === 'string' ? { sent_text: sentText, content_fingerprint: safeText(msg.content_fingerprint, 500) } : {}),
      ...(msg.local_bot === true && Array.isArray(msg.template_joins) && msg.template_joins.length && { template_joins: msg.template_joins }),
      ...(msg.file_names?.length ? { file_names: msg.file_names } : {}),
      ...(receipt ? { inbound_receipt: HISTORY_RECEIPT_VERSION } : {}),
      ...(!msg.local_bot && inboundScope && { inbound_scope: inboundScope }),
      ...(msg.local_bot === true && msg.outbound_scope && { outbound_scope: msg.outbound_scope }),
      ...(outbound && raw ? { outbound_receipt: true } : {}),
      // Classify using the full command before truncating its preview.
      ...(!msg.local_bot && !poke && isHistoryDeleteCommand(msg.raw_message) ? { delete_command: true } : {}),
      ...(!poke && (isHistorySearchCommand(msg.raw_message) || isHistorySearchCommand((raw?.d || raw)?.content))
        ? { search_command: msg.slashCommands !== false || isHistorySearchCommand(msg.raw_message, false) || isHistorySearchCommand((raw?.d || raw)?.content, false) } : {}),
      ...(raw ? { has_raw: true, attachment_preview: historyAttachmentPreview(raw) } : {}),
      time: msg.time || nowIso(),
      sort_time: this._historyTimeMs(msg.time),
      search_bytes: 128 * (String((raw?.d || raw)?.content || '').length + String(msg.sent_text || msg.raw_message || '').length + 256)
    }
    // The SDK index sees the message before command and mention normalization.
    // Preserve just the different fingerprint, without altering quote/search text.
    if (!item.local_bot && msg.type !== 'user' && msg.recall_fingerprint &&
        msg.recall_fingerprint !== item.raw_message.replace(/\s+/g, ' ').trim().slice(0, 500)) {
      item.recall_fingerprint = safeText(msg.recall_fingerprint, 500)
    }
    if (raw && (item.local_bot || receipt)) this._historyItemWithRaw(key, item, raw)
    if (raw && (outbound || receipt)) item.raw_sha256 = historyRawDigest(raw)
    const itemKey = this._historyItemKey(key, seq)
    if (db && !supplied && await this._historyGet(this._historyRawKey(key, seq)) !== undefined) throw historyImportConflict()
    const replaced = supplied ? (db ? await this._historyGet(itemKey) : list.find(old => Number(old.seq) === seq)) : null
    if (db && replaced) this._checkHistoryItemKey(key, itemKey, replaced)
    const rows = db ? null : replaced ? list.map(old => old === replaced ? item : old) : [...list, item]
    await this._commitHistory({ selfId, targetOpenid, type: msg.type === 'user' ? 'user' : 'group', key, rows, removed: replaced ? [replaced] : [], lastSeq: Math.max(lastSeq, seq), count: head.count === null ? null : head.count + (replaced ? 0 : 1), item, raw, receipt, allowedBusiness, historyOnly, protectedOrder, durableInbound: msg.durableInbound, outboundReceipt, outboundPending })
    return seq
  }

  async _indexLegacyOutboundReceipts (key) {
    const marker = OUTBOUND_RECEIPT_MIGRATION + key
    if (await this._historyGet(marker)) return
    const db = this._diskHistory(), head = await this._historyHead(key)
    const ops = new Map()
    let scanned = 0
    if (head.count !== 0) for await (const [itemKey, item] of db.iterator(this._historyItemRange(key))) {
      if (++scanned % 96 === 0) await new Promise(resolve => setImmediate(resolve))
      const id = item && outboundHistoryKey(key, item, true)
      if (!id) continue
      this._checkHistoryItemKey(key, itemKey, item)
      const path = LEGACY_OUTBOUND_PREFIX + id
      const previous = ops.get(path)?.value ?? await this._historyGet(path)
      const seq = Number(item.seq)
      if (!previous?.sequences?.includes(seq)) {
        const sequences = [...(previous?.sequences || []), seq]
        ops.set(path, { type: 'put', key: path, value: { sequences, conflict: previous?.conflict === true || sequences.length > 1 } })
      }
      if (ops.size >= 96) { await db.batch([...ops.values()], { sync: true }); ops.clear() }
    }
    await db.batch([...ops.values(), { type: 'put', key: marker, value: true }], { sync: true })
  }

  async _upgradeOutboundHistoryRaw (db, key, itemKey, item, raw, pendingKey, receiptOps) {
    if (!isHistoryRaw(raw) || raw.id !== item.message_id) throw outboundPendingConflict()
    const updated = { ...item, has_raw: true, outbound_receipt: true, attachment_preview: historyAttachmentPreview(raw), raw_sha256: historyRawDigest(raw) }
    try { this._historyItemWithRaw(key, updated, raw) } catch { throw outboundPendingConflict() }
    const rawKey = this._historyRawKey(key, item.seq)
    const ops = [{ type: 'put', key: itemKey, value: updated }, { type: 'put', key: rawKey, value: raw }, { type: 'del', key: pendingKey }, ...receiptOps]
    const search = this.historySearch, write = search?.beginWrite()
    try {
      if (write) ops.push(...await search.upgradeRawOps(key, itemKey, updated, raw, write.id))
      await db.batch(ops, { sync: true }).catch(async error => {
        if (!sameHistoryValue(await this._historyGet(itemKey), updated) || !sameHistoryValue(await this._historyGet(rawKey), raw)) throw error
      })
    } finally { write?.done() }
  }

  async _dialogTargets (selfId, openid, type) {
    if (type !== 'user') return [openid]
    const names = await this.listUserOpenidAliases(selfId, openid, 'history')
    return names.length ? names : [openid]
  }

  async findPrivateHistoryRawPage (selfId, openid, seq, scope) {
    const names = await this._dialogTargets(selfId, openid, 'user')
    // Resolve the physical key together with the row. Looking up the spelling
    // again after reading raw can bind the next page to a newly created alias.
    let match
    for (const name of names.includes(openid) ? [openid] : names) {
      const row = await this._findDialogSeq(selfId, name, seq, 'user', true, scope)
      if (!row) continue
      if (match) return null
      match = { ...row, target_user_openid: name }
    }
    return match || null
  }

  async _startHistoryRead (selfId, targetOpenid, type, scope, options) {
    const snapshot = !options || (options.page && scope && this._diskHistory())
    if (type !== 'user') return snapshot ? this._openHistoryViews(selfId, [targetOpenid], type, scope, options) : { targets: [targetOpenid] }
    const owner = this._historyKey(selfId, targetOpenid, type).toUpperCase()
    const previous = this._historyViewStarts.get(owner)
    let opening
    const setup = (async () => {
      if (previous) await previous
      // A first write to a new spelling only registers it at commit. Drain
      // earlier queues for this friend before consulting even a warm directory.
      const pending = this._pendingPrivateHistory(owner)
      if (pending.length) await Promise.allSettled(pending)
      const targets = await this._dialogTargets(selfId, targetOpenid, type)
      // Reserve all physical cursors in one turn. Later appends wait only
      // for the snapshots to open, never for the merge or the consumer.
      opening = !snapshot && targets.length === 1 ? { targets } : this._openHistoryViews(selfId, targets, type, scope, options, true)
    })()
    const ready = setup.catch(() => {})
    this._historyViewStarts.set(owner, ready)
    try { await setup } finally {
      if (this._historyViewStarts.get(owner) === ready) this._historyViewStarts.delete(owner)
    }
    return opening
  }

  // Merge immutable per-key sequences without inventing a new sequence or
  // retaining an entire conversation in memory. Each source owns its cursor.
  async * _mergeDialogs (targets, open, ascending = false) {
    const sources = targets.map(target => ({ target, cursor: open(target) }))
    const advance = async source => {
      const { value, done } = await source.cursor.next()
      source.row = done ? null : value
      if (!done) source.time = value.sort_time ?? this._historyTimeMs(value.time, 0)
    }
    try {
      for (const source of sources) await advance(source)
      for (;;) {
        let next
        for (const source of sources) {
          if (!source.row) continue
          if (!next || (source.time - next.time || source.row.seq - next.row.seq) * (ascending ? -1 : 1) > 0) next = source
        }
        if (!next) return
        yield { ...next.row, target_user_openid: next.target }
        await advance(next)
      }
    } finally { await Promise.all(sources.map(source => source.cursor.return?.())) }
  }

  async * _dialogRows (selfId, target, scope, through = MAX_HISTORY_SEQ, view) {
    const key = this._historyKey(selfId, target, 'user')
    if (this._diskHistory()) {
      if (view) view.items.seek(this._historyItemKey(key, through))
      else await this._queueHistoryWrite(key, () => this._historyHead(key))
      yield * this._reverseHistoryRows(key, through, scope, Infinity, undefined, view?.items)
    } else {
      const rows = view?.rows || await this._loadHistory(key)
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].seq <= through && inHistoryScope(rows[i], scope)) yield rows[i]
    }
  }

  async getHistory (selfId = '', targetOpenid = '', seq = 0, count = 20, type = 'group', scope) {
    const n = Math.min(HISTORY_LIMIT, Math.max(0, Math.floor(Number(count) || 0)))
    if (n <= 0) return []
    const targetSeq = Math.min(MAX_HISTORY_SEQ, Math.floor(Number(seq)))
    if (!Number.isSafeInteger(targetSeq) || targetSeq <= 0) return []
    const { targets, views, close } = await this._startHistoryRead(selfId, targetOpenid, type, scope, { targetOpenid, targetSeq })
    if (views) {
      try {
        const result = []
        const anchor = views.get(targetOpenid)?.anchor
        const cutoff = anchor && (anchor.sort_time ?? this._historyTimeMs(anchor.time, 0))
        const open = name => this._dialogRows(selfId, name, scope, name === targetOpenid || !cutoff ? targetSeq : undefined, views.get(name))
        for await (const row of this._mergeDialogs(targets, open)) {
          if (cutoff && row.target_user_openid !== targetOpenid) {
            const at = row.sort_time ?? this._historyTimeMs(row.time, 0)
            if (!at || at >= cutoff) continue
          }
          result.push(await this._viewHistoryRaw(views.get(row.target_user_openid), row))
          if (result.length === n) break
        }
        if (scope && this._diskHistory()) await this._repairHistoryViewScope(views, result, scope)
        return result
      } finally { await close() }
    }
    const key = this._historyKey(selfId, targets[0], type)
    if (this._diskHistory()) return this._readHistoryRows(key, { through: targetSeq, limit: n, reverse: true, withRaw: true, scope })
    return this._queueHistoryWrite(key, async () => {
      const list = await this._loadHistoryForWrite(key)
      return Promise.all(list.filter(item => Number(item.seq) <= targetSeq && inHistoryScope(item, scope)).slice(-n).reverse()
        .map(item => this._loadHistoryRawItem(key, item)))
    })
  }

  async _repairHistoryViewScope (views, rows, scope, singleTarget) {
    const db = this._diskHistory()
    const entries = rows.map(row => {
      const { key } = views.get(singleTarget ?? row.target_user_openid)
      return { key, seq: row.seq, op: scopeSequenceOp(key, row)[0] }
    })
    if (!entries.length) return
    const keys = entries.map(entry => entry.op.key)
    const found = db.getMany ? await db.getMany(keys) : await Promise.all(keys.map(key => this._historyGet(key)))
    const missing = new Map()
    entries.forEach((entry, i) => {
      if (found[i] === true) return
      if (!missing.has(entry.key)) missing.set(entry.key, [])
      missing.get(entry.key).push(entry)
    })
    // The snapshot may outlive a deletion. Verify current ownership under the
    // physical write queue before restoring any index key from the old view.
    await Promise.all([...missing].map(([key, gaps]) => this._queueHistoryWrite(key, async () => {
      const ops = []
      for (const { seq, op } of gaps) {
        const itemKey = this._historyItemKey(key, seq), row = await this._historyGet(itemKey)
        if (!row) continue
        this._checkHistoryItemKey(key, itemKey, row)
        if (inHistoryScope(row, scope)) ops.push(op)
      }
      if (ops.length) await db.batch(ops)
    })))
  }

  async getRecentHistory (selfId = '', targetOpenid = '', count = 20, type = 'group') {
    const n = Math.min(HISTORY_LIMIT, Math.max(0, Math.floor(Number(count) || 0)))
    if (n <= 0) return []
    const targets = await this._dialogTargets(selfId, targetOpenid, type)
    if (targets.length > 1) {
      const result = []
      for await (const row of this._mergeDialogs(targets, name => this._dialogRows(selfId, name))) {
        result.push(row)
        if (result.length === n) break
      }
      return result
    }
    const key = this._historyKey(selfId, targets[0], type)
    if (this._diskHistory()) return this._readHistoryRows(key, { limit: n, reverse: true })
    const list = await this._loadHistory(key)
    return list.slice(-n).reverse()
  }

  _dialogPageKey (selfId, targetOpenid, type) {
    return this._historyKey(selfId, type === 'user' ? userIdentity(targetOpenid) : targetOpenid, type)
  }

  _beginDialogPage (owner, dialog, scope, now) {
    // Reserve before the first await. Only a newer *confirmed* reply supersedes
    // an earlier request. Keep pending reads separate from delivered pages.
    const pending = this._dialogPageRequests, until = now + RECENT_GROUP_SNAPSHOT_TTL
    let request = pending.get(owner)
    if (!request || request.until <= now) request = { dialog, scope, latest: 0, confirmed: 0 }
    const order = ++request.latest
    request.until = until
    pending.delete(owner)
    if (pending.size >= DIALOG_PAGE_LIMIT) pending.delete(pending.keys().next().value)
    pending.set(owner, request)
    return bounds => {
      if (pending.get(owner) !== request || order <= request.confirmed || until <= Date.now()) return
      request.confirmed = order
      if (order === request.latest) pending.delete(owner)
      this._dialogPages.delete(owner)
      if (!bounds) return
      if (this._dialogPages.size >= DIALOG_PAGE_LIMIT) this._dialogPages.delete(this._dialogPages.keys().next().value)
      this._dialogPages.set(owner, { dialog, scope, bounds, until })
    }
  }

  // The head and reverse cursor were captured together. Count only appends
  // beyond a confirmed page boundary, including late changes of ownership
  // below that boundary in the current head. No write queue is held here.
  async _boundHistoryPage (view, scope) {
    if (!view.tail) return
    let visited = 0
    while (true) {
      const entry = await view.items.next()
      if (!entry) break
      this._checkHistoryItemKey(view.key, ...entry)
      if (entry[1].seq <= view.through) break
      if (inHistoryScope(entry[1], scope)) view.expected--
      if (++visited % 256 === 0) await new Promise(resolve => setImmediate(resolve))
    }
  }

  async getRecentHistoryPage (selfId = '', targetOpenid = '', page = 1, size = 20, type = 'group', scope, event) {
    // A reply can itself append to the queried dialog. Keep only per-physical-key
    // sequence bounds, never message bodies or an open cursor between commands.
    const operator = scope && event && getQQBotCommandOperator(event)
    const dialog = this._dialogPageKey(selfId, targetOpenid, type)
    const owner = operator && JSON.stringify([dialog, scope, operator, getQQBotCommandConversation(event), size])
    const now = Date.now()
    const saved = owner && page != null && this._dialogPages.get(owner)
    const bounds = saved && saved.until > now ? saved.bounds : null
    const commit = owner && !bounds && this._beginDialogPage(owner, dialog, scope, now)
    const next = new Map()
    const { targets, views, close } = await this._startHistoryRead(selfId, targetOpenid, type, scope, { page: true, bounds })
    const key = this._historyKey(selfId, targets[0], type)
    const through = bounds ? bounds.get(targets[0]) ?? 0 : undefined
    let result
    if (views) {
      try {
        for (const view of views.values()) await this._boundHistoryPage(view, scope)
        const total = targets.reduce((sum, name) => sum + views.get(name).expected, 0)
        size = Math.min(100, Math.max(1, Math.floor(Number(size)) || 20))
        const pageCount = Math.max(1, Math.ceil(total / size)), current = Math.min(pageCount, Math.max(1, Math.floor(Number(page)) || 1))
        let skip = (current - 1) * size
        const list = []
        for (const [name, view] of views) next.set(name, view.through)
        const single = targets.length === 1 ? targets[0] : undefined
        const source = views.get(single)
        let rows
        if (source) {
          let end = source.through
          if (source.dense) {
            end -= skip
            skip = 0
          } else if (source.check && skip) {
            const { stride, positions } = source.check
            const rank = total - skip, block = Math.ceil(rank / stride)
            const position = positions[block - 1]
            if (position && position <= end) {
              end = position
              skip = block * stride - rank
            }
          }
          source.items.seek(this._historyItemKey(key, end))
          rows = this._reverseHistoryRows(key, end, scope, Math.min(total, skip + size), undefined, source.items)
        } else {
          const open = name => this._dialogRows(selfId, name, scope, views.get(name).through, views.get(name))
          rows = this._mergeDialogs(targets.filter(name => views.get(name).expected), open)
        }
        for await (const row of rows) {
          if (skip) { skip--; continue }
          const view = source || views.get(row.target_user_openid)
          list.push(await this._withAttachmentPreview(view.key, row, view))
          if (list.length === size) break
        }
        if (scope && this._diskHistory()) await this._repairHistoryViewScope(views, list, scope, single)
        result = { total, list, page: current, pageCount }
      } finally { await close() }
    } else if (this._diskHistory()) {
      result = await this._queueHistoryWrite(key, async () => {
        let total = scope === undefined ? (await this._historyLayout(key)).count : await this._scopedHistoryCount(key, scope, through)
        if (commit) next.set(targets[0], (await this._historyHead(key)).seq)
        size = Math.min(100, Math.max(1, Number(size) || 20))
        for (let attempt = 0; attempt < 2; attempt++) {
          const pageCount = Math.max(1, Math.ceil(total / size)), current = Math.min(pageCount, Math.max(1, Math.floor(Number(page)) || 1))
          const list = await this._readStoredHistoryRows(key, { scope, through, reverse: true, limit: size, skip: (current - 1) * size })
          if (list) return { list, page: current, pageCount, total }
          // A missing and a stale key can cancel out in the count.
          if (attempt === 0) {
            total = await this._repairScopeIndex(key, scope)
            if (through != null) total = await this._scopedHistoryCount(key, scope, through)
          }
        }
        throw historyImportConflict()
      })
    } else {
      const rows = await this._loadHistory(key)
      next.set(targets[0], rows.at(-1)?.seq ?? 0)
      result = pageSlice(rows.filter(row => (through == null || row.seq <= through) && inHistoryScope(row, scope)).reverse(), page, size)
    }
    const user = type === 'user' ? await this.getUser(selfId, targetOpenid, scope) : null
    result.list = await Promise.all(result.list.map(async item => {
      const preview = views ? item : await this._withAttachmentPreview(key, item)
      return {
        ...preview, ...(targets.length === 1 && targets[0] !== targetOpenid && { target_user_openid: targets[0] }),
        nickname: historyNickname(preview, type === 'group', user?.official_nickname || user?.nickname || '')
      }
    }))
    if (commit) {
      const candidate = result.pageCount > 1 ? next : null
      result.confirmPage = () => commit(candidate)
    }
    return result
  }

  async _withAttachmentPreview (key, item, view) {
    // Resolve ambiguous legacy briefs only on the displayed page. Never
    // carry the original event in list responses or rewrite the saved item.
    const ambiguous = !item.local_bot && !item.literal_preview && (!item.raw_message || String(item.raw_message).includes('<'))
    const possiblePoke = !item.local_bot && !item.nudge_action && typeof item.raw_message === 'string' && item.raw_message.endsWith('戳了戳你')
    if (!item.has_raw || (!ambiguous && !possiblePoke && item.attachment_preview !== '[附件]')) return item
    try {
      const { raw } = view ? await this._viewHistoryRaw(view, item) : await this._loadHistoryRawItem(key, item)
      const preview = historyAttachmentPreview(raw)
      const literal = ambiguous && literalHistoryPreview(raw)
      const poke = historyNudge(item, raw)
      if (poke || literal || (preview && preview !== item.attachment_preview)) {
        return { ...item, ...(poke && { nudge_action: poke }), ...(literal && { literal_preview: literal }), ...(preview && { attachment_preview: preview }) }
      }
    } catch (error) {
      if (!isHistoryDataError(error)) throw error
    }
    return item
  }

  async _openHistoryViews (selfId, targets, type, scope, options, reserved = false) {
    const db = this._diskHistory(), views = new Map(), cursors = []
    const close = () => Promise.allSettled(cursors.map(async cursor => cursor.close?.()))
    const open = (prefix, options) => {
      const cursor = db.iterator({ gte: prefix, lt: `${prefix}\uffff`, ...options })
      cursors.push(cursor)
      return cursor
    }
    // Enqueue every snapshot in one turn, before any layout repair can yield.
    // Wait for all opens even on error so cleanup owns every cursor.
    const results = await Promise.allSettled(targets.map(target => {
      const key = this._historyKey(selfId, target, type)
      return this._queueHistoryWrite(key, async () => {
        const view = { key }
        views.set(target, view)
        const through = options?.bounds ? options.bounds.get(target) ?? 0 : undefined
        if (!db) {
          view.rows = (await this._loadHistoryForWrite(key)).filter(row => (through == null || row.seq <= through) && inHistoryScope(row, scope))
          view.through = through ?? view.rows.at(-1)?.seq ?? 0
          view.jsonRaw = new Map(view.rows.map(item => [item.seq, this._jsonHistoryRaw[this._historyRawKey(key, item.seq)]]))
          view.expected = view.rows.length
          if (target === options?.targetOpenid) view.anchor = view.rows.find(row => Number(row.seq) === options.targetSeq)
          return
        }
        if (options?.page) {
          const head = await this._historyLayout(key, { verifyTimeIndex: Boolean(scope) })
          view.through = Math.min(through ?? head.seq, head.seq)
          const count = head.scopeCounts?.[`scope:${scope}`] ?? 0
          if (scope && head.count > 100) view.check = this._checkHistoryPageIndex(key, scope, head)
          // A small scope in a large shared dialog is cheaper to read by
          // its verified keys than by decoding unrelated message bodies.
          if (targets.length === 1 && count <= 100) return
          if (scope === undefined) view.expected = head.count
          else if (!view.check) {
            view.expected = await this._scopedHistoryCount(key, scope, through)
          } else {
            view.dense = count === head.count && head.count === head.seq
            view.expected = view.dense || view.through === 0 ? view.through : count
            view.tail = !view.dense && view.through > 0 && view.through < head.seq
          }
        } else if (options) {
          await this._historyHead(key)
          if (target === options.targetOpenid) {
            const itemKey = this._historyItemKey(key, options.targetSeq), row = await this._historyGet(itemKey)
            if (row) this._checkHistoryItemKey(key, itemKey, row)
            if (row && inHistoryScope(row, scope)) view.anchor = row
          }
        } else {
          view.expected = (await this._historyLayout(key, { checkTimeEntries: true })).count
          view.times = open(`historyTime:${key}:`)
        }
        view.items = open(`historyItem:${key}:`, { reverse: Boolean(options) })
        // A seek for a legacy row without raw may land on another account's frame.
        view.original = open(`historyRaw:${key}:`, { valueEncoding: 'utf8' })
      }, reserved)
    }))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) { await close(); throw failure.reason }
    if (options?.page) {
      let valid
      try { valid = await Promise.all([...views.values()].map(view => view.check?.ready)) } catch (error) { await close(); throw error }
      if (valid.includes(false)) {
        await close()
        if (options.repaired) throw historyImportConflict()
        return this._openHistoryViews(selfId, targets, type, scope, { ...options, repaired: true })
      }
    }
    // Keep the original serialized reader for small scoped indexes and
    // iterator-only adapters that cannot seek a page or raw attachment.
    const single = db && options?.page && targets.length === 1 && views.get(targets[0])
    if (single && (typeof single.items?.seek !== 'function' || typeof single.original?.seek !== 'function')) {
      await close()
      return { targets }
    }
    return { targets, views, close }
  }

  async _viewHistoryRaw ({ key, original, jsonRaw }, item) {
    if (jsonRaw) return this._historyItemWithRaw(key, item, jsonRaw.get(item.seq))
    const rawKey = this._historyRawKey(key, item.seq)
    original.seek(rawKey)
    const frame = await original.next()
    const stored = frame?.[0] === rawKey ? frame[1] : undefined
    return this._historyItemWithRaw(key, item, typeof stored === 'string' ? JSON.parse(stored) : stored)
  }

  async * exportHistory (selfId, targetOpenid, type, scope) {
    const { targets, views, close } = await this._startHistoryRead(selfId, targetOpenid, type, scope)
    try {
      const open = name => this._exportDialog(views.get(name), scope)
      if (targets.length === 1) yield * open(targets[0])
      else yield * this._mergeDialogs(targets, open, true)
    } finally { await close() }
  }

  async * _exportDialog (view, scope) {
    const { key, rows, times, items, expected } = view
    if (rows) {
      rows.sort((a, b) => this._historyTimeMs(a.time) - this._historyTimeMs(b.time) || Number(a.seq) - Number(b.seq))
      for (const item of rows) yield this._viewHistoryRaw(view, item)
      return
    }
    let count = 0
    for await (const [timeKey, seq] of times) {
      const itemKey = this._historyItemKey(key, seq)
      items.seek(itemKey)
      const entry = await items.next()
      if (entry?.[0] !== itemKey) continue
      const item = entry[1]
      this._checkHistoryItemKey(key, itemKey, item)
      if (timeKey !== this._historyTimeKey(key, item)) continue
      count++
      if (inHistoryScope(item, scope)) yield this._viewHistoryRaw(view, item)
    }
    if (count !== expected) throw Object.assign(new Error('发言时间索引与留存记录不一致。'), { code: 'QQBOT_HISTORY_EXPORT_INDEX' })
  }

  async listRecentGroupHistories (selfId = '', page = 1, size = 20, scope) {
    const requested = Math.max(1, Number(page) || 1)
    const windowNo = Math.floor((requested - 1) / RECENT_GROUP_WINDOW_PAGES)
    if (requested > RECENT_GROUP_MAX_PAGES) return { list: [], page: requested, pageCount: requested, total: 0, historyLimit: true }
    const windowKey = n => `${String(selfId)}:${size}:${n}:${scope ?? '*'}`
    const cacheKey = windowKey(windowNo)
    const revision = () => this._recentDeletionRevision.get(JSON.stringify([String(selfId), scope])) || 0
    const reload = () => {
      if (this._recentSnapshots.get(cacheKey) === snapshot) this._recentSnapshots.delete(cacheKey)
      return this.listRecentGroupHistories(selfId, requested, size, scope)
    }
    let snapshot = this._recentSnapshots.get(cacheKey)
    if (!snapshot || snapshot.expires_at <= Date.now()) {
      const now = Date.now()
      for (const [key, entry] of this._recentSnapshots) if (entry.expires_at <= now) this._recentSnapshots.delete(key)
      // A new earlier window supersedes any independently loaded later pages.
      for (let n = windowNo + 1; n * RECENT_GROUP_WINDOW_PAGES < RECENT_GROUP_MAX_PAGES; n++) this._recentSnapshots.delete(windowKey(n))
      const previous = this._recentSnapshots.get(windowKey(windowNo - 1))
      const load = async () => {
        if (!previous) return this._loadRecentGroupWindow(selfId, windowNo, size, scope)
        const rows = previous.list || await previous.loading
        const boundary = rows[RECENT_GROUP_WINDOW_PAGES * size - 1]
        return boundary ? this._loadRecentGroupWindow(selfId, windowNo, size, scope, boundary) : []
      }
      snapshot = { scope, revision: revision(), loading: load(), created_at: previous?.created_at ?? now, expires_at: previous?.expires_at ?? now + RECENT_GROUP_SNAPSHOT_TTL }
      if (this._recentSnapshots.size >= RECENT_GROUP_SNAPSHOT_LIMIT) this._recentSnapshots.delete(this._recentSnapshots.keys().next().value)
      this._recentSnapshots.set(cacheKey, snapshot)
    }
    if (snapshot.loading) {
      let rows
      try { rows = await snapshot.loading } catch (error) {
        if (this._recentSnapshots.get(cacheKey) === snapshot) this._recentSnapshots.delete(cacheKey)
        throw error
      }
      if (snapshot.revision !== revision()) return reload()
      snapshot.list = rows.slice(0, RECENT_GROUP_WINDOW_PAGES * size)
      snapshot.hasMore = rows.length > snapshot.list.length && (windowNo + 1) * RECENT_GROUP_WINDOW_PAGES < RECENT_GROUP_MAX_PAGES
      delete snapshot.loading
    }
    const localPage = requested - windowNo * RECENT_GROUP_WINDOW_PAGES
    const list = []
    for (const index of snapshot.list.slice((localPage - 1) * size, localPage * size)) {
      const item = await this.findHistoryBySeq(selfId, index.group_openid, index.seq, 'group', false, scope)
      if (snapshot.revision !== revision()) return reload()
      if (item) list.push({ ...await this._withAttachmentPreview(this._historyKey(selfId, index.group_openid), item), nickname: historyNickname(item, true), group_openid: index.group_openid })
    }
    if (snapshot.revision !== revision()) return reload()
    const knownPages = windowNo * RECENT_GROUP_WINDOW_PAGES + Math.ceil(snapshot.list.length / size)
    const hasMore = snapshot.hasMore
    return { list, page: requested, pageCount: Math.max(requested, knownPages, hasMore && requested % RECENT_GROUP_WINDOW_PAGES === 0 ? requested + 1 : 0), total: windowNo * RECENT_GROUP_WINDOW_PAGES * size + snapshot.list.length, hasMore, snapshot_at: snapshot.created_at }
  }

  async listRecentlyReceivedGroups (selfId = '', limit = 50, { scope, signal, acceptGroup = () => true } = {}) {
    if (scope === '') return []
    const id = String(selfId)
    const db = this._diskHistory(), count = Math.min(50, Math.max(1, Number(limit) || 50))
    if (db) {
      signal?.throwIfAborted()
      await this._ensureGroupTimeline(id)
      const base = `historyReceivedGroup:${id}:`, prefix = scope ? `${base}${encodeURIComponent(scope)}:` : base
      const groups = new Map(), keys = db.keys({ gte: prefix, lt: `${prefix}\uffff`, reverse: true })
      for await (const key of keys) {
        signal?.throwIfAborted()
        const [environment, openid, time] = key.slice(base.length).split(':')
        if (acceptGroup(openid)) groups.set(openid, Math.max(groups.get(openid) || 0, Number(time)))
        // Jump over this group's remaining messages in the same environment.
        keys.seek?.(`${base}${environment}:${openid}:`)
      }
      return [...groups].sort((a, b) => b[1] - a[1]).slice(0, count).map(([openid, receivedAt]) => ({ openid, receivedAt }))
    }
    await this._ensureLegacyRecentIndex(id, 'group')
    if (this._unverifiedRecentIndexes.has(`group:${id}`)) await this._withHistoryCommit(`group:${id}`, () => this._reloadRecentIndex('group', id))
    signal?.throwIfAborted()
    const result = [], seen = new Set()
    const indexes = [...(this._recentGroupIndexes.get(id) || [])].reverse()
    for (const index of indexes) {
      signal?.throwIfAborted()
      if (seen.has(index.group_openid) || index.received === false || !acceptGroup(index.group_openid)) continue
      if (scope && index.inbound_scope && index.inbound_scope !== scope) continue
      // Older indexes may lack direction or scope even when the history row
      // has both. An unowned row is retained but cannot establish recency.
      if (index.received !== true || (scope && !index.inbound_scope)) {
        const item = await this.findHistoryBySeq(id, index.group_openid, index.seq)
        signal?.throwIfAborted()
        if (!item || item.local_bot === true || (scope && item.inbound_scope !== scope)) continue
      }
      seen.add(index.group_openid)
      result.push({ openid: index.group_openid, receivedAt: index.time_ms })
      if (result.length >= count) break
    }
    if (result.length < count) {
      for (const [dialog, rows] of Object.entries(this._jsonHistories)) {
        if (!dialog.startsWith(`${id}:`)) continue
        const openid = dialog.slice(id.length + 1)
        if (seen.has(openid) || !acceptGroup(openid)) continue
        let receivedAt = 0
        for (const row of rows) if (!row.local_bot && (!scope || row.inbound_scope === scope)) receivedAt = Math.max(receivedAt, this._historyTimeMs(row.time))
        if (receivedAt) result.push({ openid, receivedAt })
      }
      result.sort((a, b) => b.receivedAt - a.receivedAt)
    }
    return result.slice(0, count)
  }

  _groupTimelineKey (selfId, groupOpenid, row) {
    const time = Math.max(0, Math.min(9999999999999, Math.floor(row.sort_time ?? this._historyTimeMs(row.time, 0))))
    return `${GROUP_TIMELINE_PREFIX}${selfId}:${String(time).padStart(13, '0')}:${String(row.seq).padStart(12, '0')}:${groupOpenid}`
  }

  _timelineOps (id, target, row, type = 'put') {
    const key = this._groupTimelineKey(id, target, row)
    const op = { type, key, ...(type === 'put' && { value: historyScope(row) || true }) }
    const ops = [op, { ...op, key: GROUP_CHECK_PREFIX + key.slice(GROUP_TIMELINE_PREFIX.length) }]
    if (row.local_bot === true) ops.push(...this._robotTimelineOps(id, target, row, type))
    return ops
  }

  // Keep the sparse index under the two existing history families so online
  // backup, history exclusion and rollback preserve their existing semantics.
  _robotTimelineOps (id, target, row, type = 'put') {
    const key = this._groupTimelineKey(`robot:${id}`, target, row)
    const op = { type, key, ...(type === 'put' && { value: row.outbound_scope || true }) }
    return [op, { ...op, key: GROUP_CHECK_PREFIX + key.slice(GROUP_TIMELINE_PREFIX.length) }]
  }

  _receivedGroupKey (id, group, row) {
    const time = row.sort_time ?? this._historyTimeMs(row.time, 0)
    return `historyReceivedGroup:${id}:${encodeURIComponent(row.inbound_scope || '')}:${group}:${String(Math.floor(time)).padStart(13, '0')}:${String(row.seq).padStart(12, '0')}`
  }

  _groupTimelineRef (key, prefix) {
    const [time, seq, ...target] = key.slice(prefix.length).split(':')
    return { group_openid: target.join(':'), seq: Number(seq), time_ms: Number(time) }
  }

  _ensureGroupTimeline (selfId) {
    const id = String(selfId)
    if (this._timelineReady.has(id)) return
    if (this._timelineMigrations.has(id)) return this._timelineMigrations.get(id)
    const task = this._buildGroupTimeline(id).finally(() => this._timelineMigrations.delete(id))
    this._timelineMigrations.set(id, task)
    return task
  }

  async _buildGroupTimeline (id) {
    const db = this._diskHistory(), stateKey = `meta:groupTimeline:7:${id}`
    const saved = await this._historyGet(stateKey)
    const legacy = saved ? null : await this._historyGet(`meta:groupTimeline:6:${id}`) || await this._historyGet(`meta:groupTimeline:5:${id}`) || await this._historyGet(`meta:groupTimeline:4:${id}`) || await this._historyGet(`meta:groupTimeline:3:${id}`) || await this._historyGet(`meta:groupTimeline:2:${id}`) || await this._historyGet(`meta:groupTimeline:1:${id}`)
    let { phase, after } = saved || legacy || { phase: 'history:', after: '' }
    if (legacy && phase !== 'history:') { phase = 'historyItem:'; after = '' }
    const blocked = `meta:groupTimelineBlocked:${id}:`
    const migrateArray = async (history, retry = false) => {
      const marker = blocked + history.slice(id.length + 1)
      try { await this._migrateHistoryArray(history, { allowPartial: true }) } catch (error) {
        if (!isHistoryDataError(error)) throw error
        if (!retry) await db.batch([{ type: 'put', key: marker, value: true }])
        return
      }
      if (retry) await db.batch([{ type: 'del', key: marker }])
    }
    for await (const [marker] of db.iterator({ gte: blocked, lt: `${blocked}\uffff` })) {
      if (this._timelineStopping) return
      const history = `${id}:${marker.slice(blocked.length)}`
      await this._queueHistoryWrite(history, () => migrateArray(history, true))
    }
    while (!this._timelineStopping && phase !== 'done') {
      const prefix = `${phase}${id}:`, range = { ...(after ? { gt: after } : { gte: prefix }), lt: `${prefix}\uffff`, limit: TIMELINE_MIGRATION_BATCH }
      const keys = []
      if (db.keys) for await (const key of db.keys(range)) keys.push(key)
      else for await (const [key] of db.iterator(range)) keys.push(key)
      if (!keys.length) {
        phase = { 'history:': 'historyItem:', 'historyItem:': GROUP_TIMELINE_PREFIX }[phase] || 'done'
        after = ''
      }
      else {
        const work = new Map()
        const checking = phase === GROUP_TIMELINE_PREFIX
        for (const key of keys) {
          const ref = checking ? this._groupTimelineRef(key, prefix) : null
          const history = ref ? `${id}:${ref.group_openid}` : phase === 'history:' ? key.slice(phase.length) : key.slice(phase.length, key.lastIndexOf(':'))
          if (!work.has(history)) work.set(history, [])
          work.get(history).push({ key, item: ref ? this._historyItemKey(history, ref.seq) : key })
        }
        for (const [history, references] of work) {
          if (this._timelineStopping) return
          await this._queueHistoryWrite(history, async () => {
            if (phase === 'history:') { await migrateArray(history); return }
            const target = history.slice(id.length + 1), ops = []
            const rowKeys = references.map(ref => ref.item)
            const items = db.getMany ? await db.getMany(rowKeys) : await Promise.all(rowKeys.map(key => this._historyGet(key)))
            for (const [index, item] of items.entries()) {
              const canonical = item && this._groupTimelineKey(id, target, item)
              if (!checking && item && !item.local_bot && !id.startsWith('user:')) ops.push({ type: 'put', key: this._receivedGroupKey(id, target, item), value: true })
              if (checking) {
                const { key } = references[index]
                if (key === canonical) continue
                ops.push({ type: 'del', key })
              }
              if (canonical) ops.push(...this._timelineOps(id, target, item))
            }
            if (ops.length) await db.batch(ops)
          })
        }
        after = keys.at(-1)
      }
      await db.batch([{ type: 'put', key: stateKey, value: { phase, after } }])
      await new Promise(resolve => setImmediate(resolve))
    }
    if (phase === 'done') this._timelineReady.add(id)
  }

  async * _verifiedTimeline (id, scope, limit = Infinity, before, interval) {
    if (scope === '') return
    const lane = interval?.robot ? `robot:${id}` : id
    const db = this._diskHistory(), prefix = `${GROUP_TIMELINE_PREFIX}${lane}:`, check = `${GROUP_CHECK_PREFIX}${lane}:`
    const upper = before ? this._groupTimelineKey(id, before.group_openid, { seq: before.seq, sort_time: before.time_ms }).slice(prefix.length) : '\uffff'
    const open = start => db.iterator(interval
      ? { gte: start + interval.lower, lt: start + interval.upper, fillCache: false }
      : { gte: start, lt: start + upper, reverse: true })
    // Take both snapshots in the same turn. Merge before counting or skipping
    // rows so a missing entry cannot move a message across a page boundary.
    const primary = open(prefix)
    let mirror, count = 0
    try {
      mirror = open(check)
      let left = await primary.next(), right = await mirror.next(), visited = 0
      while (left || right) {
        if (interval && ++visited % 512 === 0) await interval.checkpoint()
        const a = left?.[0].slice(prefix.length), b = right?.[0].slice(check.length)
        const suffix = !right || (left && (interval ? a < b : a > b)) ? a : b
        const key = prefix + suffix, ref = this._groupTimelineRef(key, prefix)
        let owner = left?.[1]
        if (a !== b || owner !== right?.[1]) {
          const dialog = `${id}:${ref.group_openid}`
          owner = await this._queueHistoryWrite(dialog, async () => {
            const itemKey = this._historyItemKey(dialog, ref.seq)
            const row = await this._historyGet(itemKey)
            if (row) this._checkHistoryItemKey(dialog, itemKey, row)
            if (row && (!interval?.robot || row.local_bot === true) && this._groupTimelineKey(lane, ref.group_openid, row) === key) {
              await db.batch(this._timelineOps(id, ref.group_openid, row))
              return historyScope(row) || true
            }
            await db.batch([{ type: 'del', key }, { type: 'del', key: check + suffix }])
          })
        }
        if (owner && (scope === undefined || scope === owner)) {
          yield ref
          if (++count >= limit) break
        }
        if (a === suffix) left = await primary.next()
        if (b === suffix) right = await mirror.next()
      }
    } finally { await Promise.allSettled([primary, mirror].map(async cursor => cursor?.close?.())) }
  }

  async _loadRecentGroupWindow (selfId, windowNo, size, scope, before) {
    const db = this._diskHistory(), width = RECENT_GROUP_WINDOW_PAGES * size, start = before ? 0 : windowNo * width
    if (db) {
      await this._ensureGroupTimeline(selfId)
      const items = []
      let seen = 0
      for await (const ref of this._verifiedTimeline(selfId, scope, start + width + 1, before)) {
        if (seen++ < start) continue
        items.push(ref)
      }
      return items
    }
    const source = new Map()
    if (scope === undefined) for (const index of this._recentGroupIndexes.get(String(selfId)) || []) source.set(`${index.group_openid}:${index.seq}`, index)
    if (scope !== undefined || windowNo > 0 || source.size >= width) {
      for (const [historyKey, list] of Object.entries(this._jsonHistories)) {
        if (!historyKey.startsWith(`${String(selfId)}:`) || !Array.isArray(list)) continue
        const groupOpenid = historyKey.slice(String(selfId).length + 1)
        for (const item of list) if (inHistoryScope(item, scope)) source.set(`${groupOpenid}:${item.seq}`, { group_openid: groupOpenid, seq: Number(item.seq) || 0, time_ms: this._historyTimeMs(item.time) })
      }
    }
    const compare = (a, b) => (b.time_ms || 0) - (a.time_ms || 0) || (b.seq || 0) - (a.seq || 0) ||
      (a.group_openid < b.group_openid ? 1 : a.group_openid > b.group_openid ? -1 : 0)
    return [...source.values()].filter(row => !before || compare(row, before) > 0).sort(compare).slice(start, start + width + 1)
  }

  _invalidateRecentSnapshots (id, targetOpenid, type, removed) {
    const scopes = new Set([undefined, ...removed.map(historyScope)])
    const dialog = this._dialogPageKey(id, targetOpenid, type)
    for (const pages of [this._dialogPages, this._dialogPageRequests]) {
      for (const [owner, page] of pages) if (page.dialog === dialog && scopes.has(page.scope)) pages.delete(owner)
    }
    const selfId = type === 'group' ? id : `user:${id}`
    for (const scope of scopes) {
      const key = JSON.stringify([String(selfId), scope])
      this._recentDeletionRevision.set(key, (this._recentDeletionRevision.get(key) || 0) + 1)
    }
    const prefix = `${String(selfId)}:`
    for (const [key, snapshot] of this._recentSnapshots) if (key.startsWith(prefix) && scopes.has(snapshot.scope)) this._recentSnapshots.delete(key)
  }

  async listRecentUserHistories (selfId = '', page = 1, size = 20, allowedOpenids = null, scope, friendVersions) {
    const allowed = allowedOpenids == null ? null : new Set(Array.from(allowedOpenids, userIdentity))
    const id = String(selfId), timeline = `user:${id}`
    const filter = allowed ? createHash('sha256').update(JSON.stringify([...allowed].sort().map(openid => [openid, friendVersions?.get(openid) ?? 0]))).digest('hex') : '*'
    const cacheKey = `${timeline}:${allowed ? 'friends' : 'all'}:${scope}`
    if (allowed && !allowed.size) {
      this._recentSnapshots.delete(cacheKey)
      return { ...pageSlice([], 1, size), list: [] }
    }
    await this._ensureLegacyRecentIndex(selfId, 'user')
    if (this._unverifiedRecentIndexes.has(timeline)) await this._withHistoryCommit(timeline, () => this._reloadRecentIndex('user', id))
    const revision = () => this._recentDeletionRevision.get(JSON.stringify([timeline, scope])) || 0
    for (;;) {
      const version = revision(), now = Date.now()
      let snapshot = scope === undefined ? null : this._recentSnapshots.get(cacheKey)
      if (!snapshot || snapshot.filter !== filter || snapshot.expires_at <= now) {
        snapshot = { scope, filter, expires_at: now + RECENT_GROUP_SNAPSHOT_TTL, loading: this._loadRecentUserIndexes(id, page, size, allowed, scope) }
        // Unscoped maintenance reads may load only enough indexes for one page.
        if (scope !== undefined) {
          for (const [key, entry] of this._recentSnapshots) if (entry.expires_at <= now) this._recentSnapshots.delete(key)
          if (!this._recentSnapshots.has(cacheKey) && this._recentSnapshots.size >= RECENT_GROUP_SNAPSHOT_LIMIT) this._recentSnapshots.delete(this._recentSnapshots.keys().next().value)
          this._recentSnapshots.set(cacheKey, snapshot)
        }
      }
      let result
      try { result = await snapshot.loading } catch (error) {
        if (this._recentSnapshots.get(cacheKey) === snapshot) this._recentSnapshots.delete(cacheKey)
        throw error
      }
      if (version !== revision()) continue
      const indexPage = pageSlice(result.indexes, Math.min(500, Math.max(1, Number(page) || 1)), size)
      const rows = []
      for (const index of indexPage.list) {
        const item = await this._findDialogSeq(selfId, index.user_openid, index.seq, 'user', false, scope)
        if (item) {
          const user = await this.getUser(selfId, index.user_openid, scope)
          const preview = await this._withAttachmentPreview(this._historyKey(selfId, index.user_openid, 'user'), item)
          rows.push({ ...preview, nickname: historyNickname(preview, false, user?.official_nickname || user?.nickname || ''), target_user_openid: index.user_openid })
        }
      }
      if (version !== revision()) continue
      const total = Math.min(RECENT_GROUP_LIMIT, result.filteredTotal ?? indexPage.total)
      return { ...indexPage, list: rows, pageCount: Math.min(500, Math.max(1, Math.ceil(total / size))), total }
    }
  }

  async _loadRecentUserIndexes (id, page, size, allowed, scope) {
    const indexes = []
    const db = this._diskHistory(), timeline = `user:${id}`
    let filteredTotal
    if (db && allowed && scope === undefined) {
      filteredTotal = 0
      const width = Math.min(RECENT_GROUP_LIMIT, Math.max(1, Math.min(500, Number(page) || 1)) * size)
      let visitedFriends = 0
      for (const idName of allowed) for (const user_openid of await this._dialogTargets(id, idName, 'user')) {
        if (++visitedFriends % 64 === 0) await new Promise(resolve => setImmediate(resolve))
        const dialog = `${timeline}:${user_openid}`, prefix = `historyTime:${dialog}:`
        const head = await this._queueHistoryWrite(dialog, () => this._historyLayout(dialog, { verifyTimeIndex: true }))
        filteredTotal += head.count
        if (!head.count) continue
        const cutoff = indexes.length >= width ? indexes[width - 1].order : ''
        let accepted = 0
        for await (const key of db.keys({ gte: prefix, lt: `${prefix}\uffff`, reverse: true })) {
          const suffix = key.slice(prefix.length), order = `${suffix}:${user_openid}`
          if (cutoff && order <= cutoff) break
          const seq = Number(suffix.slice(suffix.lastIndexOf(':') + 1))
          const item = await this._historyGet(this._historyItemKey(dialog, seq))
          if (!item || this._historyTimeKey(dialog, item) !== key) continue
          indexes.push({ user_openid, seq, order })
          if (++accepted >= width) break
        }
        indexes.sort((a, b) => a.order < b.order ? 1 : a.order > b.order ? -1 : 0)
        indexes.length = Math.min(width, indexes.length)
      }
    } else if (db) {
      await this._ensureGroupTimeline(timeline)
      for await (const { group_openid: user_openid, seq } of this._verifiedTimeline(timeline, scope)) {
        if (!allowed || allowed.has(userIdentity(user_openid))) indexes.push({ user_openid, seq })
        if (indexes.length >= RECENT_GROUP_LIMIT) break
      }
    } else {
      for (const [dialog, rows] of Object.entries(this._jsonHistories)) {
        if (!dialog.startsWith(`${timeline}:`)) continue
        const user_openid = dialog.slice(timeline.length + 1)
        if (!allowed || allowed.has(userIdentity(user_openid))) for (const row of rows) if (inHistoryScope(row, scope)) indexes.push({ user_openid, seq: row.seq, time_ms: this._historyTimeMs(row.time) })
      }
      indexes.sort((a, b) => b.time_ms - a.time_ms || b.seq - a.seq)
      indexes.length = Math.min(indexes.length, RECENT_GROUP_LIMIT)
    }
    return { indexes, filteredTotal }
  }

  async countRecentHistory (selfId, targetOpenid, type, limit, scope) {
    let count = 0
    for (const name of await this._dialogTargets(selfId, targetOpenid, type)) {
      count += await this._countDialog(selfId, name, type, limit - count, scope)
      if (count >= limit) break
    }
    return count
  }

  async _countDialog (selfId, targetOpenid, type, limit, scope) {
    const key = this._historyKey(selfId, targetOpenid, type)
    const db = this._diskHistory()
    return this._queueHistoryWrite(key, async () => {
      if (!db) return Math.min(limit, (await this._loadHistoryForWrite(key)).filter(row => inHistoryScope(row, scope)).length)
      if (scope !== undefined) {
        if (limit === Infinity) return this._scopedHistoryCount(key, scope)
        const head = await this._historyHead(key)
        let found = 0
        for await (const _ of this._reverseHistoryRows(key, head.seq, scope, limit)) found++
        return found
      }
      const head = await this._historyHead(key)
      if (head.count !== null) return Math.min(limit, head.count)
      const bounds = { ...this._historyItemRange(key), ...(Number.isFinite(limit) && { limit }) }
      let count = 0
      for await (const entry of db.keys?.(bounds) || db.iterator(bounds)) count++
      return count
    })
  }

  async deleteRecentHistory (selfId = '', targetOpenid = '', count = 20, type = 'group', options = {}) {
    const scope = options.scope ?? options.beforeScope
    return this._withDeletionAudit(options.audit, { selfId, target: targetOpenid, type, requested: String(count), ...(scope && { account_scope: scope }) }, options.checkCurrent, async (audit, deletedKeys) => {
      const targets = await this._dialogTargets(selfId, targetOpenid, type)
      const params = { ...options, scope, audit, deletedKeys }
      let deleted = 0
      if (targets.length === 1) deleted = await this._deleteHistory(selfId, targets[0], count, type, params)
      else {
        const plan = await this._planPrivateDeletion(selfId, targets, targetOpenid, count, params)
        for (const [name, ranges] of plan) {
          deleted += await this._deleteHistory(selfId, name, '全部', type, { ...params, through: ranges.at(-1)[1], ranges, beforeMessageId: undefined })
        }
      }
      return deleted
    })
  }

  async _planPrivateDeletion (selfId, targets, targetOpenid, count, options) {
    const { beforeMessageId, beforeAliases = [], beforeTarget, checkCurrent, scope } = options
    const source = beforeTarget || targetOpenid
    const bounds = new Map([[source, options.through]]), commandTimes = new Map()
    let cutoff = Infinity
    const excluded = new Set([beforeMessageId, ...beforeAliases].filter(Boolean).map(String))
    if (beforeMessageId) {
      // An A/B copy can reveal B after we already visited its dialog. Probe
      // each new ID on every spelling, keeping sequence bounds physical.
      const dialogs = new Set([source, ...targets])
      let pending = [...excluded], initial = true
      while (pending.length) {
        const related = new Set()
        for (const name of dialogs) {
          checkCurrent?.()
          const key = this._historyKey(selfId, name, 'user')
          const anchor = initial && name === source
          let earliestTimedSeq = Infinity
          const remember = (row, removed) => {
            const time = row && (row.sort_time ?? this._historyTimeMs(row.time, 0))
            // A numeric boundary merged with a later bridge has links but no
            // reliable time. Require a time only if it wins the sequence bound.
            if (row) for (const id of [row.message_id, ...(row.aliases || [])]) if (id) related.add(String(id))
            if (removed && time === 0) return
            if (!time) throw Object.assign(new Error('无法核对不同大小写历史的删除命令时间，请重新发起。'), { code: 'QQBOT_HISTORY_DELETE_BOUNDARY_UNKNOWN' })
            // A late replay can have a larger sequence and an earlier timestamp.
            earliestTimedSeq = Math.min(earliestTimedSeq, row.seq)
            commandTimes.set(name, Math.min(commandTimes.get(name) ?? Infinity, time))
            cutoff = Math.min(cutoff, time)
          }
          const params = { beforeMessageId: pending[0], beforeAliases: pending.slice(1), beforeScope: options.beforeScope ?? scope,
            through: anchor ? options.through : undefined, probe: !anchor, onCopy: remember }
          const through = await this._queueHistoryWrite(key, async () => this._historyDeletionBoundary(key, 'user', params,
            this._diskHistory() ? undefined : await this._loadHistoryForWrite(key)))
          if (through === undefined || (!anchor && through >= bounds.get(name))) continue
          if (earliestTimedSeq !== through + 1) remember(await this._findDialogSeq(selfId, name, through + 1, 'user', false, scope))
          bounds.set(name, through)
        }
        pending = [...related].filter(id => !excluded.has(id))
        for (const id of pending) excluded.add(id)
        initial = false
      }
    }
    // Pin the selected source key and sequence ranges before the first batch.
    // A deletion or append during commit must never substitute another row.
    const plan = new Map(), limit = count === '全部' ? Infinity : Math.floor(Number(count))
    if (!(limit > 0)) return plan
    // A whole-second command can follow a millisecond-stamped reply. Only
    // the key with the earliest command has a sequence bound for that time.
    const latest = cutoff % 1000 === 0 ? cutoff + 999 : cutoff
    let selected = 0
    for await (const row of this._mergeDialogs(targets, name => this._dialogRows(selfId, name, scope, bounds.get(name)))) {
      checkCurrent?.()
      const name = row.target_user_openid
      if (beforeMessageId) {
        const at = row.sort_time ?? this._historyTimeMs(row.time, 0)
        if (!at || at > latest || (at >= cutoff && commandTimes.get(name) !== cutoff) || excluded.has(row.message_id) || row.aliases?.some(id => excluded.has(id))) continue
      }
      const seq = Number(row.seq), ranges = plan.get(name) || [], tail = ranges.at(-1)
      if (tail && tail[0] === seq + 1) tail[0] = seq
      else ranges.push([seq, seq])
      plan.set(name, ranges)
      if (++selected >= limit) break
    }
    for (const ranges of plan.values()) ranges.reverse()
    return plan
  }

  async historyDeletionMessageAliases (selfId, openid, type, id, seq, scope, aliases = []) {
    const ids = new Set([id, ...aliases].filter(value => value && ['string', 'number'].includes(typeof value)).map(String))
    const atSeq = historySequence(seq) && await this._findDialogSeq(selfId, openid, seq, type)
    if (atSeq && !atSeq.local_bot && atSeq.message_id === id && inHistoryScope(atSeq, scope)) {
      for (const alias of atSeq.aliases || []) if (alias) ids.add(String(alias))
    }
    const targets = await this._dialogTargets(selfId, openid, type)
    let pending = targets.length === 1 ? ids : new Set(ids)
    while (pending.size) {
      const next = new Set()
      for (const name of targets) {
        const key = this._historyKey(selfId, name, type)
        await this._queueHistoryWrite(key, async () => {
          let list
          if (this._diskHistory()) {
            if (!(await this._historyHead(key)).seq) return
          } else list = await this._loadHistoryForWrite(key)
          await this._visitHistoryAliases(key, pending, scope, list, row => {
            if (!inHistoryScope(row, scope)) return
            for (const value of [row.message_id, ...(row.aliases || [])]) {
              if (!value || ids.has(String(value))) continue
              ids.add(String(value))
              if (targets.length > 1) next.add(String(value))
            }
          })
        })
      }
      pending = next
    }
    ids.delete(String(id))
    return [...ids]
  }

  _removedCommandBoundaryKey (key, scope, id) {
    return `historyDeleteBoundary:${createHash('sha256').update(JSON.stringify([key, scope, String(id)])).digest('hex')}`
  }

  _boundaryIndexOps (dialog, row, type) {
    if (row.local_bot) return []
    return [...new Set([row.message_id, ...(row.aliases || [])].filter(Boolean))].map(id => ({ type,
      key: `historyAlias:${JSON.stringify([dialog, String(id)])}:${String(row.seq).padStart(12, '0')}`, ...(type === 'put' && { value: row.inbound_scope || '' }) }))
  }

  async _ensureHistoryAliasIndex (key) {
    const db = this._diskHistory(), marker = HISTORY_ALIAS_MARKER + key
    if (await this._historyGet(marker)) return
    let ops = []
    for await (const [itemKey, row] of db.iterator(this._historyItemRange(key))) {
      this._checkHistoryItemKey(key, itemKey, row)
      ops.push(...this._boundaryIndexOps(key, row, 'put'))
      if (ops.length >= 128) { await db.batch(ops); ops = [] }
    }
    await db.batch([...ops, { type: 'put', key: marker, value: true }])
  }

  // The deletion boundary and the durable claim must traverse the same links.
  // Iterate only the indexed IDs in this round. A Set can grow during a
  // single-dialog traversal, while private callers fan new IDs out to siblings.
  async _visitHistoryAliases (key, ids, beforeScope, list, visit) {
    const db = this._diskHistory()
    if (!db) {
      const byId = new Map()
      for (const row of list) {
        if (row.local_bot || (beforeScope && row.inbound_scope && row.inbound_scope !== beforeScope)) continue
        for (const id of [row.message_id, ...(row.aliases || [])]) if (id) {
          const name = String(id)
          if (!byId.has(name)) byId.set(name, [])
          byId.get(name).push(row)
        }
      }
      for (const id of ids) for (const row of byId.get(id) || []) visit(row)
      return
    }
    await this._ensureHistoryAliasIndex(key)
    const seen = new Set()
    for (const id of ids) {
      if (beforeScope) {
        const saved = await this._historyGet(this._removedCommandBoundaryKey(key, beforeScope, id))
        if (saved !== undefined) {
          // Earlier versions stored only a sequence. It still bounds this
          // physical dialog, but supplies no time or links to other copies.
          const seq = inboundHistoryReceiptSeq(saved)
          visit({ seq, message_id: id, inbound_scope: beforeScope, aliases: saved.aliases, sort_time: saved.sort_time }, true)
        }
      }
      const prefix = `historyAlias:${JSON.stringify([key, id])}:`
      for await (const [name, scope] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
        if (beforeScope && scope && scope !== beforeScope) continue
        const seq = Number(name.slice(prefix.length))
        if (seen.has(seq)) continue
        const itemKey = this._historyItemKey(key, seq), row = await this._historyGet(itemKey)
        if (!row || row.local_bot || (beforeScope && row.inbound_scope && row.inbound_scope !== beforeScope) ||
            (String(row.message_id) !== id && !row.aliases?.some(alias => String(alias) === id))) throw historyImportConflict()
        this._checkHistoryItemKey(key, itemKey, row)
        seen.add(seq)
        visit(row)
      }
    }
  }

  async _historyDeletionBoundary (key, type, { through, beforeMessageId, beforeAliases = [], scope, beforeScope = scope, probe, onCopy }, list) {
    const db = this._diskHistory()
    const head = db && await this._historyHead(key) // also migrates any legacy array before looking up command copies
    if (!beforeMessageId) return through ?? (head ? head.seq : Infinity)
    const ids = new Set([beforeMessageId, ...beforeAliases].filter(Boolean).map(String))
    const matches = row => row && !row.local_bot && (ids.has(String(row.message_id)) || row.aliases?.some(id => ids.has(String(id))))
    const inScope = row => matches(row) && (!beforeScope || row.inbound_scope === beforeScope)
    const collect = (row, expand = !onCopy, removed = false) => {
      if (!inScope(row)) return
      onCopy?.(row, removed)
      if (expand) for (const id of [row.message_id, ...(row.aliases || [])]) if (id) ids.add(String(id))
    }
    const range = this._historyItemRange(key)
    let anchor, firstSeq
    if (through != null) {
      const itemKey = this._historyItemKey(key, through + 1)
      anchor = db ? await this._historyGet(itemKey) : list.find(row => Number(row.seq) === through + 1)
      if (anchor && db) this._checkHistoryItemKey(key, itemKey, anchor)
      if (!matches(anchor) || (beforeScope && anchor.inbound_scope && anchor.inbound_scope !== beforeScope)) anchor = undefined
    }
    if (!anchor && db && !probe) {
      for await (const [itemKey, row] of db.iterator({ ...range, reverse: true, limit: HISTORY_LIMIT })) {
        this._checkHistoryItemKey(key, itemKey, row)
        if (inScope(row)) { anchor = row; break }
      }
    } else if (!anchor && !db) anchor = list.findLast(inScope)
    if (anchor) {
      collect(anchor, true)
      firstSeq = Number(anchor.seq)
    }
    // An older, unowned copy may narrow a proven boundary, but cannot
    // establish a scoped one or connect otherwise unrelated message IDs.
    let earliest = Infinity
    await this._visitHistoryAliases(key, ids, beforeScope, list, (row, removed) => {
      if (removed) {
        if (row.seq > head.seq) throw historyImportConflict()
        firstSeq = Math.min(firstSeq ?? Infinity, row.seq)
        // Only require a timestamp for a legacy sequence-only receipt if
        // it actually sets the private dialog's earliest boundary.
        if (row.sort_time === undefined && !row.aliases?.length) return
      }
      earliest = Math.min(earliest, Number(row.seq))
      collect(row, !onCopy, removed)
    })
    // A deleted full/mention copy still has a durable sequence receipt. Its
    // earlier boundary also protects rows between the two gateway deliveries.
    if (db) {
      const kinds = type === 'group' ? ['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'] : ['C2C_MESSAGE_CREATE']
      for (const t of kinds) for (const id of ids) {
        const receipt = await this._historyGet(this._inboundReceipt(key, { t, d: { id } }, id, false, beforeScope))
        if (receipt === undefined) continue
        const seq = inboundHistoryReceiptSeq(receipt)
        if (seq > head.seq) throw historyImportConflict()
        firstSeq = Math.min(firstSeq ?? Infinity, seq)
      }
    }
    if (firstSeq == null && !probe) throw Object.assign(new Error('无法确认删除命令之前的记录范围，请重新发送命令。'), { code: 'QQBOT_HISTORY_DELETE_BOUNDARY_UNKNOWN' })
    through = Math.min(through ?? Infinity, (firstSeq ?? Infinity) - 1, earliest - 1)
    return through === Infinity ? undefined : through
  }

  // A missing secondary index key must never shift a destructive selection
  // onto the next older message. Read canonical rows backwards up to the limit.
  async * _reverseHistoryRows (key, through, scope, limit, ranges, cursor) {
    if (!through || limit <= 0) return
    const { gte } = this._historyItemRange(key)
    const lt = `${this._historyItemKey(key, through)}\u0000`
    let visited = 0, found = 0
    for await (const [itemKey, row] of cursor || this._diskHistory().iterator({ gte, lt, reverse: true, ...(scope === undefined && !ranges && Number.isFinite(limit) && { limit }) })) {
      this._checkHistoryItemKey(key, itemKey, row)
      if (++visited % 256 === 0) await new Promise(resolve => setImmediate(resolve))
      if (!inHistoryScope(row, scope) || !inDeletionPreview(ranges, row.seq)) continue
      yield row
      if (++found >= limit) return
    }
  }

  async _deleteHistory (selfId, targetOpenid, count, type, options) {
    const { audit, checkCurrent } = options
    checkCurrent?.()
    const key = this._historyKey(selfId, targetOpenid, type)
    await this._ensureLegacyRecentIndex(selfId, type)
    const frozen = options.batches && previewSequences(options.ranges)
    if (frozen && !this._diskHistory()) throw historyImportConflict()
    if (!this._diskHistory()) return this._queueHistoryWrite(key, () => this._deleteRecentHistory(selfId, targetOpenid, count, type, key, options))
    const n = count === '全部' ? Infinity : Math.max(0, Math.floor(Number(count) || 0))
    if (!n) return 0
    // Only confirmation may import a legacy array. Use the paged importer
    // so that live appends can run between validation and import batches.
    if (frozen && !this._historyHeads.has(key)) {
      const page = {}
      do {
        await this._queueHistoryWrite(key, () => {
          checkCurrent()
          return this._migrateHistoryArray(key, { page })
        })
        if (page.more) await new Promise(resolve => setImmediate(resolve))
      } while (page.more)
    }
    let through = frozen ? options.through : await this._queueHistoryWrite(key, () => this._historyDeletionBoundary(key, type, options))
    let deleted = 0, batch = 0
    while (through > 0 && deleted < n) {
      if (this.deletionJobs) await this.deletionJobs.gate(checkCurrent)
      const length = await this._queueHistoryWrite(key, async () => {
        checkCurrent?.()
        // An exact sequence list needs no time-index rebuild or scan over
        // intervening messages. Preserve an unknown count until normal repair.
        const head = frozen || options.scope === undefined || this.deletionJobs ? await this._historyHead(key) : await this._historyLayout(key, { verifyTimeIndex: true })
        const removed = []
        const limit = Math.min(HISTORY_DELETE_BATCH, n - deleted)
        if (frozen) {
          const { size, digest } = options.batches[batch++]
          if (size > limit) throw historyImportConflict()
          const keys = Array.from({ length: size }, () => this._historyItemKey(key, frozen.next().value))
          const db = this._diskHistory()
          const rows = db.getMany ? await db.getMany(keys) : await Promise.all(keys.map(name => this._historyGet(name)))
          for (const [i, row] of rows.entries()) {
            this._checkHistoryItemKey(key, keys[i], row)
            if (row.seq > through || !inHistoryScope(row, options.scope)) throw historyImportConflict()
          }
          if (historyBatchDigest(rows) !== digest) throw historyImportConflict()
          removed.push(...rows)
        } else {
          let approx = 0
          for await (const row of this._reverseHistoryRows(key, through, options.scope, limit, options.ranges)) {
            removed.push(row)
            approx += historyDeletionBytes(row)
            if (approx >= 512 * 1024) break
          }
        }
        if (!removed.length) return 0
        const nextAudit = { ...audit, deleted: audit.deleted + removed.length, conversations: audit.conversations + (deleted ? 0 : 1) }
        await this._commitHistory({ selfId, targetOpenid, type, key, removed, lastSeq: head.seq, count: head.count === null ? null : Math.max(0, head.count - removed.length), audit: nextAudit, checkCurrent })
        Object.assign(audit, nextAudit)
        if (this.deletionJobs) this.deletionJobs.committed(audit, removed.length)
        else options.deletedKeys.record(key, removed)
        through = removed.at(-1).seq - 1
        return removed.length
      })
      if (!length) break
      deleted += length
      await new Promise(resolve => setImmediate(resolve))
    }
    return deleted
  }

  async _deleteRecentHistory (selfId, targetOpenid, count, type, key, options) {
    const { audit, checkCurrent } = options
    checkCurrent?.()
    const list = await this._loadHistoryForWrite(key)
    const n = String(count) === '全部' ? Infinity : Math.max(0, Math.floor(Number(count) || 0))
    if (n <= 0) return 0
    const through = await this._historyDeletionBoundary(key, type, options, list)
    const removed = list.filter(row => row.seq <= through && inHistoryScope(row, options.scope) && inDeletionPreview(options.ranges, row.seq)).sort((a, b) => b.seq - a.seq).slice(0, n)
    if (!removed.length) return 0
    const maxSeq = list.reduce((max, item) => Math.max(max, Number(item?.seq) || 0), 0)
    const savedSeq = this._data.historySeqs[key] ?? (this.type === 'level' && this._db ? await this._db.get(`historySeq:${key}`) : 0)
    const deleted = new Set(removed)
    const nextAudit = { ...audit, deleted: audit.deleted + removed.length, conversations: audit.conversations + 1 }
    await this._commitHistory({ selfId, targetOpenid, type, key, rows: list.filter(row => !deleted.has(row)), removed,
      lastSeq: Math.max(Number(savedSeq) || 0, maxSeq), audit: nextAudit, checkCurrent })
    Object.assign(audit, nextAudit)
    return removed.length
  }

  async _historyDialogKeys (selfId, type, checkpoint) {
    const db = this._diskHistory(), prefix = `${type === 'user' ? 'user:' : ''}${selfId}:`
    const keys = new Set()
    let scanned = 0
    if (db) for (const kind of ['historySeq:', 'history:', 'historyItem:']) {
      const start = kind + prefix
      if (kind === 'historyItem:') {
        // Seek straight to the next conversation instead of scanning all message keys.
        const iterator = (db.keys || db.iterator).call(db, { gte: start, lt: `${start}\uffff` })
        try {
          if (iterator.seek && iterator.next) {
            let entry
            while ((entry = await iterator.next()) !== undefined) {
              const path = (Array.isArray(entry) ? entry[0] : entry).slice(kind.length)
              const key = path.slice(0, path.lastIndexOf(':'))
              keys.add(key); iterator.seek(`${kind}${key}:\uffff`)
              if (checkpoint && ++scanned % 500 === 0) await checkpoint(keys.size)
            }
          } else for await (const value of iterator) {
            const entry = Array.isArray(value) ? value[0] : value
            keys.add(entry.slice(kind.length, entry.lastIndexOf(':')))
            if (checkpoint && ++scanned % 500 === 0) await checkpoint(keys.size)
          }
        } finally { await iterator.close?.() }
      } else {
        const range = { gte: start, lt: `${start}\uffff` }
        for await (const value of db.keys?.(range) || db.iterator(range)) {
          keys.add((Array.isArray(value) ? value[0] : value).slice(kind.length))
          if (checkpoint && ++scanned % 500 === 0) await checkpoint(keys.size)
        }
      }
    }
    else for (const key of Object.keys(this._jsonHistories)) if (key.startsWith(prefix)) keys.add(key)
    return { keys, prefix }
  }

  async * _legacyAgeRows (cursor) {
    for await (const [name, list] of cursor) {
      if (!Array.isArray(list)) throw historyImportConflict()
      const key = name.slice('history:'.length)
      let prior
      for (const row of list.slice().sort((a, b) => b?.seq - a?.seq)) {
        validateLegacyHistoryRow(row)
        if (Number(prior?.seq) === Number(row.seq)) {
          if (!sameHistoryValue(prior, row)) throw historyImportConflict()
          continue
        }
        prior = row
        yield [this._historyItemKey(key, row.seq), row]
      }
    }
  }

  // Merge an interrupted array import with canonical rows without starting
  // migration, taking a write lock or trusting secondary indexes.
  async * _ageRows (items, arrays) {
    const legacy = this._legacyAgeRows(arrays)
    let old = (await legacy.next()).value
    for await (const [name, row] of items) {
      while (old && old[0] > name) {
        yield old
        old = (await legacy.next()).value
      }
      if (old?.[0] === name) {
        if (!sameHistoryValue({ raw_message: '', ...old[1] }, { raw_message: '', ...row })) throw historyImportConflict()
        old = (await legacy.next()).value
      }
      yield [name, row]
    }
    if (old) yield old
    yield * legacy
  }

  async planHistoryAgeDeletion (selfId, types, scope, matches, checkCurrent) {
    const db = this._diskHistory(), cursors = []
    if (!db || !scope) throw historyImportConflict()
    const snapshot = prefix => {
      const cursor = db.iterator({ gte: prefix, lt: prefix + '\uffff', reverse: true })
      cursors.push(cursor)
      return cursor
    }
    try {
      // Open both kinds of conversation before yielding to live appends.
      const sources = types.map(type => {
        const prefix = this._historyKey(selfId, '', type)
        return { type, prefix, items: snapshot(`historyItem:${prefix}`), arrays: snapshot(`history:${prefix}`) }
      })
      const plans = []
      let visited = 0
      for (const { type, prefix, items, arrays } of sources) {
        const plan = { type, scope, targets: [], count: 0, bytes: 0 }
        let target, rows = [], bytes = 0
        const flush = () => {
          if (rows.length) target.batches.push({ size: rows.length, digest: historyBatchDigest(rows) })
          rows = []
          bytes = 0
        }
        for await (const [name, row] of this._ageRows(items, arrays)) {
          if (++visited % 128 === 0) {
            await new Promise(resolve => setImmediate(resolve))
            checkCurrent()
          }
          const key = name.slice('historyItem:'.length, name.lastIndexOf(':'))
          const openid = key.slice(prefix.length)
          if (!row || !isKnownQQBotOpenid(openid) || !inHistoryScope(row, scope) || !matches(row)) continue
          this._checkHistoryItemKey(key, name, row)
          const seq = Number(row.seq)
          if (target?.openid !== openid) {
            flush()
            target?.ranges.reverse()
            target = { openid, through: seq, count: 0, ranges: [], batches: [] }
            plan.targets.push(target)
          }
          const last = target.ranges.at(-1)
          if (last && last[0] === seq + 1) last[0] = seq
          else target.ranges.push([seq, seq])
          target.count++
          plan.count++
          plan.bytes += Buffer.byteLength(JSON.stringify(Object.hasOwn(row, 'raw') ? { ...row, raw: undefined } : row))
          rows.push(row)
          bytes += historyDeletionBytes(row)
          if (rows.length === HISTORY_DELETE_BATCH || bytes >= 512 * 1024) flush()
        }
        flush()
        target?.ranges.reverse()
        plans.push(plan)
      }
      checkCurrent()
      return plans
    } finally {
      await Promise.all(cursors.map(cursor => cursor.close?.()))
    }
  }

  async planHistoryDeletion (selfId, type, scope, checkCurrent) {
    // Both primary ranges are pinned before the first yield. Do not hold a
    // dialog's append queue while previewing hundreds of thousands of rows.
    if (scope && this._diskHistory() && this.deletionJobs) {
      const [plan] = await this.planHistoryAgeDeletion(selfId, [type], scope, () => true, checkCurrent || (() => {}))
      return plan
    }
    await this._ensureLegacyRecentIndex(selfId, type)
    const db = this._diskHistory(), targets = []
    const { keys, prefix } = await this._historyDialogKeys(selfId, type)
    let count = 0
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue
      const head = await this._queueHistoryWrite(key, async () => {
        const rows = db ? this._reverseHistoryRows(key, (await this._historyHead(key)).seq, scope, Infinity)
          : (await this._loadHistoryForWrite(key)).filter(row => inHistoryScope(row, scope)).sort((a, b) => b.seq - a.seq)
        const ranges = []
        let count = 0
        for await (const row of rows) {
          const seq = Number(row.seq), tail = ranges.at(-1)
          if (tail && tail[0] === seq + 1) tail[0] = seq
          else ranges.push([seq, seq])
          count++
        }
        return { through: ranges[0]?.[1] || 0, count, ranges: ranges.reverse() }
      })
      if (head.count) { targets.push({ openid: key.slice(prefix.length), ...head }); count += head.count }
    }
    return { count, targets, ...(scope !== undefined && { scope }) }
  }

  async clearHistories (selfId, type, plan, audit, checkCurrent = () => {}) {
    const scope = audit?.account_scope ?? plan?.scope
    if (plan && plan.scope !== scope) throw historyImportConflict()
    return this._withDeletionAudit(audit, { selfId, type, target: '', requested: '全部', ...(scope && { account_scope: scope }) }, checkCurrent, async (current, deletedKeys) => {
      plan ||= await this.planHistoryDeletion(selfId, type, scope)
      let messageCount = 0, groupCount = 0
      for (const { openid, through, ranges, batches, count: confirmedCount } of plan.targets) {
        if (scope !== undefined && !ranges) throw historyImportConflict()
        const count = await this._deleteHistory(selfId, openid, Math.min(confirmedCount ?? plan.count, plan.count - messageCount), type, { through, ranges, batches, scope, audit: current, checkCurrent, deletedKeys })
        if (count) { messageCount += count; groupCount++ }
      }
      return { messageCount, groupCount }
    })
  }

  clearGroupHistories (selfId = '') { return this.clearHistories(selfId, 'group') }

  _auditKey (audit) { return `historyAudit:${audit.selfId}:${String(audit.time).padStart(13, '0')}:${audit.id}` }

  async _withDeletionAudit (audit, details, checkCurrent, run) {
    const execute = async current => {
      const deletedKeys = deletedSearchRows()
      // Only confirmed batches were recorded. Keep the original interruption
      // and report unfinished cleanup even when a later batch failed.
      const prune = async () => {
        try { await deletedKeys.prune(this.historySearch, details.selfId, checkCurrent) } catch { current.index_cleanup_pending = true }
      }
      let result
      try { result = await run(current, deletedKeys) } catch (error) {
        await prune()
        if (current.index_cleanup_pending && error?.code === 'QQBOT_HISTORY_DELETE_UNCONFIRMED') {
          // The last batch may have advanced the durable counters. Annotate
          // only the reread audit, never the earlier in-memory progress.
          const saved = await this._historyGet(this._auditKey(current)).catch(() => null)
          if (saved && saved.id === current.id && saved.selfId === current.selfId && saved.account_scope === current.account_scope) {
            await this.saveHistoryAudit({ ...saved, index_cleanup_pending: true }).catch(() => {})
          }
        }
        throw error
      }
      await prune()
      return result
    }
    if (audit) return execute(audit)
    audit = { ...details, id: randomUUID(), time: Date.now(), operator: '', source: '存储接口', deleted: 0, conversations: 0, status: '处理中／中断待核实' }
    await this.saveHistoryAudit(audit)
    let result
    try {
      result = await execute(audit)
    } catch (error) {
      if (error?.code !== 'QQBOT_HISTORY_DELETE_UNCONFIRMED') {
        audit.status = audit.deleted ? '部分完成' : '失败'
        await this.saveHistoryAudit(audit).catch(() => {})
      }
      throw error
    }
    audit.status = '完成'
    await this.saveHistoryAudit(audit)
    return result
  }

  async saveHistoryAudit (audit) {
    const key = this._auditKey(audit), db = this._diskHistory()
    if (db) {
      const write = () => db.batch([{ type: 'put', key, value: { ...audit } }], { sync: true })
      for (let attempt = 0; attempt < 2; attempt++) {
        try { await write(); return } catch (error) {
          const saved = await this._historyGet(key).catch(cause => {
            throw Object.assign(new Error('无法核实删除审计是否已提交', { cause }), { code: 'QQBOT_HISTORY_DELETE_UNCONFIRMED' })
          })
          if (sameHistoryValue(saved, audit)) return
          // Retry only the final status, once, after verifying the batch progress.
          const progress = { ...audit, status: '处理中／中断待核实' }
          delete progress.index_cleanup_pending
          if (attempt || audit.status !== '完成' || !sameHistoryValue(saved, progress)) throw error
        }
      }
    } else {
      this._data.historyAudits[key] = { ...audit }
      this._scheduleSave()
    }
  }

  async getHistoryDeletionRequest (selfId, requestId) {
    const auditKey = await this._historyGet(`historyDeleteRequest:${selfId}:${requestId}`)
    return auditKey ? this._historyGet(auditKey) : null
  }

  async claimHistoryDeletion (audit, requestId, checkCurrent, { aliases = [], legacy = [] } = {}) {
    return this._withHistoryCommit(`delete-request:${audit.selfId}`, async () => {
      const prefix = `historyDeleteRequest:${audit.selfId}:`
      const keys = [requestId, ...aliases].map(id => prefix + id)
      const saved = await Promise.all(keys.map(key => this._historyGet(key)))
      let claimed = saved.find(Boolean), existing
      if (claimed) existing = await this._historyGet(claimed)
      else for (const id of legacy) {
        const oldKey = await this._historyGet(prefix + id)
        if (!oldKey) continue
        const old = await this._historyGet(oldKey)
        if (!old) throw historyImportConflict()
        const sameTarget = audit.type === 'user' ? userIdentity(old.target) === userIdentity(audit.target) : old.target === audit.target
        if (old.type === audit.type && sameTarget && old.requested === audit.requested && old.source === audit.source) {
          claimed = oldKey; existing = old; break
        }
      }
      if ((claimed && !existing) || saved.some(value => value && value !== claimed)) throw historyImportConflict()
      const auditKey = claimed || this._auditKey(audit)
      const ops = keys.filter((_, index) => !saved[index]).map(key => ({ type: 'put', key, value: auditKey }))
      if (!claimed) ops.push({ type: 'put', key: auditKey, value: audit })
      checkCurrent?.()
      if (ops.length) await this._diskHistory().batch(ops, { sync: true }).catch(async error => {
        // Every alias and the initial audit commit atomically. Verify a newly written key.
        const saved = await this._historyGet(ops[0].key).catch(cause => {
          throw Object.assign(new Error('无法核实删除确认是否已领取'), { code: 'QQBOT_HISTORY_DELETE_UNCONFIRMED', cause })
        })
        if (saved !== auditKey) throw error
      })
      return claimed ? { existing } : { claimed: true }
    })
  }

  async listHistoryAudit (selfId, page = 1, size = 10, scope) {
    return this._listHistoryAudit(selfId, page, size, scope === undefined ? null : audit => audit.account_scope === scope)
  }

  async listLegacyHistoryAudit (selfId, page, size) {
    return this._listHistoryAudit(selfId, page, size, audit => !audit.account_scope && String(audit.selfId) === String(selfId))
  }

  // An explicit overview may read this bot's audit range. Normal pagination
  // still stops at the first entry beyond the requested page.
  async historyAuditSummary (selfId, scope, current) {
    const db = this._diskHistory(), prefix = `historyAudit:${selfId}:`
    const rows = db ? db.iterator({ gte: prefix, lt: prefix + '\uffff' }) : Object.entries(this._data.historyAudits)
    const legacy = { count: 0 }, active = { count: 0 }
    let visited = 0
    for await (const [key, row] of rows) {
      if (++visited % 256 === 0) {
        await new Promise(resolve => setImmediate(resolve))
        if (!current()) return
      }
      if (!key.startsWith(prefix) || String(row?.selfId) !== String(selfId)) continue
      const bucket = !row.account_scope ? legacy : row.account_scope === scope ? active : null
      if (!bucket) continue
      bucket.count++
      const time = typeof row.time === 'string' ? Date.parse(row.time) : row.time
      if (!Number.isSafeInteger(time) || time <= 0 || time > 8640000000000000) continue
      bucket.first = Math.min(bucket.first ?? time, time)
      bucket.last = Math.max(bucket.last ?? time, time)
    }
    return { legacy, active }
  }

  async _listHistoryAudit (selfId, page, size, matches) {
    const db = this._diskHistory(), prefix = `historyAudit:${selfId}:`, range = { gte: prefix, lt: `${prefix}\uffff`, reverse: true }
    const skip = (page - 1) * size, list = []
    if (!db) {
      const keys = Object.keys(this._data.historyAudits).filter(key => key.startsWith(prefix) && (!matches || matches(this._data.historyAudits[key]))).sort().reverse()
      return { list: keys.slice(skip, skip + size).map(key => ({ ...this._data.historyAudits[key] })), more: keys.length > skip + size }
    }
    if (matches) {
      let seen = 0
      for await (const [, audit] of db.iterator(range)) {
        if (!matches(audit) || seen++ < skip) continue
        if (list.length === size) return { list, more: true }
        list.push(audit)
      }
      return { list, more: false }
    }
    if (skip && db.keys) {
      let edge, visited = 0
      for await (const key of db.keys({ ...range, limit: skip })) { edge = key; visited++ }
      if (visited < skip) return { list, more: false }
      range.lt = edge
    }
    let left = db.keys ? 0 : skip
    for await (const [, audit] of db.iterator({ ...range, limit: left + size + 1 })) {
      if (left) { left--; continue }
      list.push(audit)
    }
    return { list: list.slice(0, size), more: list.length > size }
  }

  async _quoteRows (selfId, targetOpenid, type, scope, boundary, uncertain) {
    const targets = await this._dialogTargets(selfId, targetOpenid, type)
    let rows = targets.length === 1 ? await this._loadHistory(this._historyKey(selfId, targets[0], type), scope) : []
    if (targets.length === 1 && targets[0] !== targetOpenid) rows = rows.map(row => ({ ...row, target_user_openid: targets[0] }))
    if (targets.length > 1) {
      for await (const row of this._mergeDialogs(targets, name => this._dialogRows(selfId, name, scope))) {
        rows.push(row)
        if (rows.length === HISTORY_LIMIT) break
      }
      rows.reverse()
    }
    if (!boundary) return rows
    const ids = new Set((boundary.ids || []).filter(Boolean).map(String))
    const at = Number(boundary.time)
    const latest = at > 0 && at % 1000 === 0 ? at + 999 : at
    return rows.filter(row => {
      if (ids.has(String(row.message_id)) || row.aliases?.some(id => ids.has(String(id)))) return false
      const sameKey = (row.target_user_openid || targets[0]) === targetOpenid
      const time = row.sort_time ?? this._historyTimeMs(row.time, 0)
      if (sameKey && boundary.seq > 0) {
        if (row.seq < boundary.seq) return !boundary.time || time <= latest
        // A delayed HTTP receipt can be appended after the quote. Only an
        // earlier official send second can override that append order.
        return row.seq > boundary.seq && row.local_bot === true && row.official_time === true &&
          time > 0 && Math.floor(time / 1000) < Math.floor(at / 1000)
      }
      // Different physical keys have independent sequences. An unordered
      // same-second copy can rule out a unique match but cannot supply one.
      if (uncertain && time >= at && time <= latest && at > 0) {
        uncertain.add(row)
        return true
      }
      return time > 0 && time < at
    })
  }

  async findHistoryByMessageId (selfId = '', targetOpenid = '', messageId = '', type = 'group', scope) {
    if (!messageId) return null
    const list = await this._quoteRows(selfId, targetOpenid, type, scope)
    const id = String(messageId)
    return list.find(item => item.message_id === id || item.aliases?.includes?.(id)) || null
  }

  async findUniqueHistoryByMessageId (selfId = '', targetOpenid = '', messageId = '', type = 'group', scope) {
    if (!messageId) return null
    const list = await this._quoteRows(selfId, targetOpenid, type, scope)
    const id = String(messageId)
    const matches = list.filter(item => item.message_id === id || item.aliases?.includes?.(id))
    if (new Set(matches.map(item => item.message_id).filter(Boolean)).size !== 1) return null
    const latest = matches.at(-1)
    const localBot = matches.some(item => item.local_bot === true)
    return localBot ? { ...latest, local_bot: true, user_openid: selfId } : latest
  }

  async findHistoryByAnyId (selfId = '', targetOpenid = '', ids = [], type = 'group', scope, boundary, { exactOnly = false, indexOnly = false } = {}) {
    const refs = new Set(ids.filter(Boolean).map(String))
    if (!refs.size) return null
    const list = await this._quoteRows(selfId, targetOpenid, type, scope, boundary)
    if (exactOnly) return this._uniqueQuote(list.filter(row => refs.has(String(row.message_id ?? ''))))
    const exact = list.filter(row => refs.has(row.message_id) && !/^(?:REFIDX_|TMP_)/i.test(row.message_id))
    const matches = !indexOnly && exact.length ? exact : list.filter(row => refs.has(row.message_id) || row.aliases?.some(id => refs.has(String(id))))
    return this._uniqueQuote(matches)
  }

  _uniqueQuote (matches) {
    if (matches.length <= 1) return matches[0] || null
    const id = matches[0].message_id
    return id && !/^(?:REFIDX_|TMP_)/i.test(id) && matches.every(row => row.message_id === id) ? matches.at(-1) : null
  }

  async findRecentHistoryByContent (selfId = '', targetOpenid = '', content = '', bot, type = 'group', scope, boundary) {
    const text = safeText(String(content || '').replace(/\s+/g, ' ').trim(), 0)
    if (!text || text.length >= 500) return null
    const uncertain = new Set()
    const list = await this._quoteRows(selfId, targetOpenid, type, scope, boundary, uncertain)
    const matches = await this._quoteContentMatches(selfId, targetOpenid, text, bot, type, scope, list, uncertain)
    return matches && this._uniqueQuote(matches)
  }

  // [] means no matching evidence; null means ambiguous or unverifiable.
  async _quoteContentMatches (selfId, targetOpenid, text, bot, type, scope, list, uncertain) {
    const matches = [], compact = text.replace(/ /g, '')
    for (const item of list) {
      if (typeof bot === 'boolean' && item.bot !== bot) continue
      if (item.content_fingerprint?.length >= 500) continue
      let candidate = safeText(String(item.content_fingerprint || item.raw_message || '').replace(/\s+/g, ' ').trim(), 0)
      if (candidate.replace(/ /g, '') !== compact) continue
      // Older briefs removed tabs and newlines. Verify only possible matches
      // against their own original, without changing stored rows or sequences.
      if (!item.local_bot && !item.content_fingerprint && (item.has_raw || item.raw)) {
        const row = await this._findDialogSeq(selfId, item.target_user_openid || targetOpenid, item.seq, type, true, scope)
        if (!row) return null
        const original = (row.raw?.d || row.raw)?.content
        if (typeof original === 'string' && /[\t-\r]/.test(original)) {
          // The adapter may already have removed a leading/trailing mention
          // before the old preview lost its line breaks. Require an exact
          // reproduction of that preview before using the restored spacing.
          const stripped = original.replace(/^\s*(?:<@!?[^<>\s]+>\s*)+/, '').replace(/(?:\s*<@!?[^<>\s]+>)+\s*$/, '')
          for (const source of [original, stripped]) {
            if (safeText(source, RAW_TEXT_LIMIT).replace(/\s+/g, ' ').trim() !== candidate) continue
            candidate = safeText(source.replace(/\s+/g, ' ').trim(), 0)
            break
          }
        }
      }
      if (candidate === text) {
        if (uncertain?.has(item)) return null
        matches.push(item)
        if (matches.length > 1 && (!item.message_id || item.message_id !== matches[0].message_id)) return null
      }
    }
    return matches
  }

  async allowsGroupRecallByContent (selfId, targetOpenid, content, id, options) {
    const { scope, beforeTime, beforeSeq, limitMs, excludeMessageIds, authorBot } = options
    const text = safeText(String(content || '').replace(/\s+/g, ' ').trim(), 0)
    if (!text || text.length >= 500 || !id || !scope || !(beforeTime > 0)) return false
    const key = this._historyKey(selfId, targetOpenid, 'group')
    const start = Math.max(0, beforeTime - limitMs), end = beforeTime % 1000 === 0 ? beforeTime + 999 : beforeTime
    const excluded = new Set(excludeMessageIds.filter(Boolean).map(String))
    const rows = await this._queueHistoryWrite(key, async () => {
      const db = this._diskHistory()
      if (!db) return this._loadHistoryForWrite(key)
      const head = await this._historyHead(key)
      const rows = await this._readStoredHistoryRows(key, { limit: HISTORY_LIMIT, reverse: true })
      if (rows.length < HISTORY_LIMIT) return rows
      // A busy group or a delayed replay can put a conflicting message beyond
      // the last 500 sequences. Extend by time, never scan the whole database.
      if (head.timeIndex !== HISTORY_TIME_INDEX_VERSION) return null
      const bound = time => `historyTime:${key}:${String(Math.floor(time)).padStart(13, '0')}:`
      const tail = rows.at(-1).seq
      let visited = 0
      for await (const [name, seq] of db.iterator({ gte: bound(start), lt: bound(end + 1) })) {
        if (++visited > 2048 || !historySequence(seq)) return null
        if (seq >= tail) continue
        const row = await this._historyGet(this._historyItemKey(key, seq))
        if (!row || row.seq !== seq || this._historyTimeKey(key, row) !== name) return null
        rows.push(row)
      }
      return rows
    })
    if (!rows) return false
    const list = rows.filter(row => {
      if (!inHistoryScope(row, scope) || excluded.has(String(row.message_id)) || row.aliases?.some(alias => excluded.has(String(alias)))) return false
      const at = row.sort_time ?? this._historyTimeMs(row.time, 0)
      if (at && (at < start || at > end)) return false
      if (beforeSeq > 0 && row.seq >= beforeSeq && !(row.seq > beforeSeq && row.local_bot && row.official_time && Math.floor(at / 1000) < Math.floor(beforeTime / 1000))) return false
      return true
    })
    if (list.some(row => row.message_id !== id && (typeof authorBot !== 'boolean' || (row.local_bot || row.bot) === authorBot) &&
        row.recall_fingerprint === text)) return false
    const matches = await this._quoteContentMatches(selfId, targetOpenid, text, authorBot, 'group', scope, list)
    return matches !== null && matches.every(row => row.message_id === id)
  }

  async findHistoryBySeq (selfId = '', targetOpenid = '', seq = 0, type = 'group', withRaw = false, scope) {
    const targets = await this._dialogTargets(selfId, targetOpenid, type)
    if (targets.length === 1) return this._findDialogSeq(selfId, targets[0], seq, type, withRaw, scope)
    if (targets.includes(targetOpenid)) {
      const exact = await this._findDialogSeq(selfId, targetOpenid, seq, type, withRaw, scope)
      // A raw link names a physical dialog. Its sequence stays reserved after
      // deletion. Only a spelling with no physical history is an alias lookup.
      if (exact || withRaw) return exact
    }
    let match
    for (const name of targets) {
      if (name === targetOpenid) continue
      const row = await this._findDialogSeq(selfId, name, seq, type, withRaw, scope)
      if (!row) continue
      if (match) return null
      match = row
    }
    return match || null
  }

  async _findDialogSeq (selfId, targetOpenid, seq, type, withRaw, scope) {
    const targetSeq = Number(String(seq).replace(/^#/, '')) || 0
    if (!targetSeq) return null
    const key = this._historyKey(selfId, targetOpenid, type)
    return this._queueHistoryWrite(key, async () => {
      let hit
      if (this._diskHistory()) {
        const itemKey = this._historyItemKey(key, targetSeq)
        hit = await this._historyGet(itemKey)
        if (!hit) {
          await this._historyHead(key)
          hit = await this._historyGet(itemKey)
        }
        if (hit) this._checkHistoryItemKey(key, itemKey, hit)
      } else {
        const list = await this._loadHistoryForWrite(key)
        hit = list.find(item => Number(item.seq) === targetSeq)
      }
      if (!hit || !inHistoryScope(hit, scope)) return null
      return withRaw ? this._loadHistoryRawItem(key, hit) : hit
    })
  }

  _historyRawKey (key, seq) { return `historyRaw:${key}:${seq}` }

  _historyDeleteOps (key, item) {
    return [this._historyItemKey(key, item.seq), this._historyTimeKey(key, item), this._historyRawKey(key, item.seq)].map(key => ({ type: 'del', key }))
  }

  async findHistoryRawBySeq (selfId, targetOpenid, seq, type = 'group', scope) {
    return this.findHistoryBySeq(selfId, targetOpenid, seq, type, true, scope)
  }

  _historyItemWithRaw (history, item, stored) {
    if (!item || (stored === undefined && item.raw == null && !item.has_raw && !item.inbound_receipt && !item.outbound_receipt && !item.raw_sha256)) return item
    const raw = stored === undefined ? item.raw : stored
    if (!isHistoryRaw(raw)) throw missingHistoryRaw()
    if (item.raw != null && stored !== undefined && !sameHistoryValue(item.raw, stored)) throw historyImportConflict()
    const inbound = ['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'].includes(raw.t)
    const privateHistory = history.startsWith('user:'), expectedTarget = history.slice(history.lastIndexOf(':') + 1)
    if (item.inbound_receipt && (!inbound || !isHistoryRaw(raw.d))) throw missingHistoryRaw()
    if (item.local_bot) {
      if (item.outbound_receipt && (typeof raw.id !== 'string' || !raw.id.trim())) throw missingHistoryRaw()
      if (raw.id != null && item.message_id && String(item.message_id) !== String(raw.id)) throw historyImportConflict()
      if (isKnownQQBotOpenid(raw.group_openid) && (privateHistory || String(raw.group_openid) !== expectedTarget)) throw historyImportConflict()
    } else if (inbound) {
      const privateFrame = raw.t === 'C2C_MESSAGE_CREATE'
      const groupOpenid = raw.d?.group_openid || (/^[a-f0-9]{32}$/i.test(raw.d?.group_id || '') ? raw.d.group_id : '')
      const target = privateFrame ? getQQBotMessageUserOpenid(raw.d || {}) : groupOpenid
      if (privateHistory !== privateFrame || (isKnownQQBotOpenid(target) && String(target) !== expectedTarget)) throw historyImportConflict()
      const id = raw.d?.id || raw.id
      if (id && item.message_id && String(item.message_id) !== String(id) && !item.aliases?.includes?.(String(id))) throw historyImportConflict()
    }
    if (item.raw_sha256 && item.raw_sha256 !== historyRawDigest(raw)) throw historyImportConflict()
    return { ...item, raw }
  }

  async _loadHistoryRawItem (historyKey, item) {
    if (!item) return item
    const key = this._historyRawKey(historyKey, item.seq)
    const stored = this._diskHistory() ? await this._historyGet(key) : this._jsonHistoryRaw[key]
    return this._historyItemWithRaw(historyKey, item, stored)
  }

  // Physical keys are immutable. Build the directory once per bot, using only
  // keys on disk, and include appends that race the initial scan.
  _noteUserKey (selfId, openid, kind) {
    const index = this._userAliases.get(`${kind}:${selfId}`)
    if (!index || !/^[a-f\d]{32}$/i.test(openid)) return
    const id = userIdentity(openid)
    if (!index.rows.has(id)) index.rows.set(id, openid)
    else {
      const names = index.rows.get(id)
      if (typeof names !== 'string') names.add(openid)
      else if (names !== openid) index.rows.set(id, new Set([names, openid]))
    }
  }

  async listUserOpenidAliases (selfId, openid, kind = 'profile') {
    const id = userIdentity(openid)
    if (!/^[A-F\d]{32}$/.test(id)) return [openid]
    const key = `${kind}:${selfId}`
    let index = this._userAliases.get(key)
    if (!index) {
      index = { rows: new Map() }
      this._userAliases.set(key, index)
      index.ready = (async () => {
        if (kind === 'history') {
          const { keys, prefix } = await this._historyDialogKeys(selfId, 'user')
          for (const name of keys) this._noteUserKey(selfId, name.slice(prefix.length), kind)
          return
        }
        const db = this._diskHistory(), prefix = db ? `user:${selfId}:` : `${selfId}:`
        const range = { gte: prefix, lt: `${prefix}\uffff` }
        const keys = db ? (db.keys?.(range) || db.iterator(range)) : Object.keys(this._data.users)
        for await (const entry of keys) {
          const name = Array.isArray(entry) ? entry[0] : entry
          if (name.startsWith(prefix)) this._noteUserKey(selfId, name.slice(prefix.length), kind)
        }
      })().catch(error => { this._userAliases.delete(key); throw error })
    }
    await index.ready
    index.loaded = true
    return this._aliasNames(index, id)
  }

  _aliasNames (index, id) {
    const names = index.rows.get(id)
    return !names ? [] : typeof names === 'string' ? [names] : [...names].sort()
  }

  async _groupPage (selfId, page, size, scope, match, currentInfo, knownGroups) {
    const results = openidPage(page, size, 10), extra = new Set(scope && knownGroups || [])
    const append = row => {
      const info = currentInfo?.(row.openid)
      const item = info ? { ...row, name: info.group_name || row.name, group_finger_memo: info.group_finger_memo ?? row.group_finger_memo,
        group_class_text: info.group_class_text ?? row.group_class_text, group_tags: info.group_tags ?? row.group_tags,
        last_seen_at: row.last_seen_at || info.fetched_at } : row
      if (!match || match(item)) results.add(item)
    }
    // An official join can precede the first message. Merge before matching
    // and paging, keeping any scoped profile and its user-entered remarks.
    for await (const row of this.iterateGroups(selfId, scope)) {
      extra.delete(row.openid)
      if (knownGroups?.isPresent?.(row.openid, row.account_scopes?.includes(scope)) === false) continue
      append(row)
    }
    for (const openid of extra) append({ self_id: selfId, openid })
    return results.result()
  }

  async listUsers (selfId = '', page = 1, size = 10, scope, markers) {
    return this._userPage(selfId, '', page, size, scope, markers)
  }

  async listGroups (selfId = '', page = 1, size = 10, scope, currentInfo, knownGroups) {
    return this._groupPage(selfId, page, size, scope, null, currentInfo, knownGroups)
  }

  async * iterateGroups (selfId, scope) {
    const prefix = `group:${selfId}:`, db = this._diskHistory()
    if (db) {
      for await (const [, group] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
        const view = scopedGroup(group, scope)
        if (view) yield view
      }
    } else {
      for (const group of Object.values(this._data.groups)) {
        if (group.self_id !== selfId) continue
        const view = scopedGroup(group, scope)
        if (view) yield view
      }
    }
  }

  // The entity cache also contains uncommitted writes. Publish only committed
  // relations here, including the background retry of a failed user batch.
  _noteFriendWrite (row, uncertain = false) {
    const groups = this._userAliases.get(`profile:${row.self_id}`)?.members
    if (groups) this._indexMemberGroups(groups, row)
    const scopes = this._friendCounts.get(String(row.self_id))
    if (!scopes || !/^[a-f\d]{32}$/i.test(row.openid)) return
    const id = row.openid.toUpperCase()
    for (const [scope, counter] of scopes) {
      noteFriendAlias(counter, id, row.openid)
      if (uncertain || counter.loading || counter.aliases.has(id) || counter.pending.has(id)) counter.pending.set(id, ++counter.version)
      else if (scopedUserInfo(row, scope)?.friend === true) counter.friends.add(id)
      else counter.friends.delete(id)
    }
  }

  async _readFriendContacts (selfId, scope, counter) {
    const prefix = `user:${selfId}:`, db = this._diskHistory()
    const entries = db ? db.iterator({ gte: prefix, lt: `${prefix}\uffff` }) : Object.entries(this._data.users)
    const contacts = new Map()
    for await (const [, row] of entries) {
      if (String(row.self_id) !== String(selfId) || !/^[a-f\d]{32}$/i.test(row.openid)) continue
      const id = row.openid.toUpperCase(), contact = foldFriend(row, contacts.get(id), scope)
      if (counter) noteFriendAlias(counter, id, row.openid)
      if (contact) contacts.set(id, contact)
    }
    return contacts
  }

  async readFriendRelations (selfId, scope) {
    const db = this._diskHistory(), prefix = `user:${selfId}:`
    if (!this._ready || !db) throw Error('好友资料存储尚未就绪')
    // Retain just the relationship evidence. Nickname-only contacts and
    // message profiles can vastly outnumber actual friends.
    const rows = new Map(), aliases = new Map()
    let visited = 0
    for await (const [, user] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
      if (++visited % 512 === 0) await new Promise(resolve => setImmediate(resolve))
      if (String(user.self_id) !== String(selfId) || !/^[a-f\d]{32}$/i.test(user.openid)) continue
      const id = user.openid.toUpperCase(), info = scopedUserInfo(user, scope)
      if (!info) continue
      if (id === user.openid) {
        if (typeof info.friend === 'boolean') rows.set(id, friendRelation(info))
      } else {
        if (!aliases.has(id)) aliases.set(id, [])
        aliases.get(id).push({ openid: user.openid, user_info: info })
      }
    }
    for (const [id, legacy] of aliases) {
      const { info } = friendData(await this._historyGet(prefix + id), legacy, scope)
      if (typeof info.friend === 'boolean') rows.set(id, friendRelation(info))
      else rows.delete(id)
    }
    return rows
  }

  async applyFriendRelations (selfId, scope, targets, job, check, matches, publish) {
    const db = this._diskHistory()
    if (!this._ready || !db) throw Error('好友资料存储尚未就绪')
    const keys = await Promise.all(targets.map(async ({ id }) => {
      const names = await this.listUserOpenidAliases(selfId, id)
      return [...new Set([id, ...names])].map(name => `user:${this._key(selfId, name)}`)
    }))
    return this._queueLegacyEntities(keys.flat(), async () => {
      const rows = await Promise.all(keys.map(names => Promise.all(names.map(key => this._historyGet(key)))))
      check()
      if (this._diskHistory() !== db) throw Error('好友资料存储已变化')
      const changes = [], accepted = []
      for (const [i, target] of targets.entries()) {
        const { id, time, present, version } = target
        const [canonical, ...aliases] = rows[i]
        const user = canonical || { self_id: selfId, openid: id, groups: {} }
        const { info, profile } = friendData(user, aliases, scope)
        const current = friendRelation(info)
        const savedVersion = typeof current.present === 'boolean' ? current.version : null
        if ((current.job !== job && savedVersion !== version) || !matches(target)) continue
        const update = current.job !== job && (present || current.present === true) &&
          (current.present !== present || current.time !== time)
        let value = user
        if (update) {
          const scopes = { ...user.user_info_scopes }
          if (user.user_info?.scope) scopes[user.user_info.scope] ??= user.user_info
          // A merged read can mask an existing grant while a friend is absent.
          // Never publish that derived mask over the stored authorization.
          const next = { ...info, ...scopedUserInfo(user, scope), scope, friend: present, relation_time: time,
            relation_job: job, relation_from_notice: false }
          scopes[scope] = next
          value = { ...user, user_info_scopes: scopes, user_info: next }
          changes.push({ type: 'put', key: keys[i][0], value })
        }
        accepted.push({ ...target, value, changed: update || current.job === job, state: { friend: present,
          username: profile?.official_nickname || profile?.nickname, nickname_at: profile?.nickname_at ?? info.profile_at,
          nickname_event: profile?.nickname_event, avatar: profile?.avatar, avatar_at: profile?.avatar_at ?? info.profile_at,
          avatar_event: profile?.avatar_event } })
      }
      // Reserve canonical and historical spellings through secondary publication.
      // A later real notice always publishes last, including during a retry.
      if (changes.length) {
        try { await db.batch(changes, { sync: true }) } catch (error) {
          for (const { key, value } of changes) {
            this._entityCaches.user.delete(key.slice(5))
            this._entityReads.delete(key)
            this._noteFriendWrite(value, true)
          }
          throw error
        }
      }
      for (const { changed, value, id } of accepted) {
        if (!changed) continue
        this._cacheEntity('user', this._key(selfId, id), value)
        this._noteFriendWrite(value)
      }
      await publish(accepted)
      return targets.length - accepted.length
    })
  }

  _friendCounter (selfId, scope) {
    const key = String(selfId)
    if (!this._friendCounts.has(key)) this._friendCounts.set(key, new Map())
    const scopes = this._friendCounts.get(key)
    const current = scopes.get(scope)
    if (current) return current
    // Reuse the normal contact restore scan. Discard profiles as soon as the
    // caller finishes, retaining just trusted IDs and non-canonical spellings.
    const counter = { friends: new Set(), aliases: new Map(), pending: new Map(), version: 0 }
    scopes.set(scope, counter)
    counter.loading = this._readFriendContacts(selfId, scope, counter).then(contacts => {
      for (const [id, contact] of contacts) if (contact.user_info.friend === true) counter.friends.add(id)
      counter.loading = null
      return contacts
    }).catch(error => { scopes.delete(scope); throw error })
    return counter
  }

  async friendCount (selfId, scope) {
    const counter = this._friendCounter(selfId, scope)
    if (counter.loading) await counter.loading
    // Concurrent commits during a cold scan, uncertain writes and aliases
    // require only point reads of the affected identities. Bypass dirty rows.
    while (counter.pending.size) {
      counter.refresh ||= this._refreshFriendCount(selfId, scope, counter).finally(() => { counter.refresh = null })
      await counter.refresh
    }
    return counter.friends.size
  }

  async _refreshFriendCount (selfId, scope, counter) {
    const db = this._diskHistory()
    for (const [id, version] of counter.pending) {
      const names = [id, ...(counter.aliases.get(id) || [])].sort()
      const keys = names.map(name => this._key(selfId, name))
      const rows = db ? await Promise.all(keys.map(key => this._historyGet(`user:${key}`))) : keys.map(key => this._data.users[key])
      if (counter.pending.get(id) !== version) continue
      let contact
      for (const row of rows) {
        if (row && String(row.self_id) === String(selfId) && userIdentity(row.openid) === id) contact = foldFriend(row, contact, scope)
      }
      if (contact?.user_info.friend === true) counter.friends.add(id)
      else counter.friends.delete(id)
      counter.pending.delete(id)
    }
  }

  async * friendContacts (selfId, scope, reconcile) {
    const counter = this._friendCounter(selfId, scope)
    const contacts = await (counter.loading || this._readFriendContacts(selfId, scope))
    for (const [openid, row] of contacts) {
      const info = row.user_info, profile = row.profile_scopes[scope]
      if (reconcile && info.friend === false) await reconcile(openid, info)
      yield { user_openid: openid, friend: info.friend, username: profile?.official_nickname || profile?.nickname,
        nickname_at: profile?.nickname_at ?? info.profile_at, ...(profile?.nickname_event && { nickname_event: profile.nickname_event }), avatar: profile?.avatar,
        ...(profile?.avatar && { avatar_at: profile.avatar_at ?? info.profile_at }), ...(profile?.avatar_event && { avatar_event: profile.avatar_event }) }
    }
  }

  _profileRows (selfId) {
    const db = this._diskHistory()
    return db ? db.iterator({ gte: `user:${selfId}:`, lt: `user:${selfId}:\uffff` }) : Object.entries(this._data.users)
  }

  _indexMemberGroups (index, row) {
    const id = userIdentity(row.openid)
    const add = (scope, cards) => {
      for (const group of Object.keys(cards || {})) {
        if (!index.has(scope)) index.set(scope, new Map())
        const groups = index.get(scope)
        if (!groups.has(group)) groups.set(group, new Set())
        groups.get(group).add(id)
      }
    }
    add(undefined, row.groups)
    for (const [scope, cards] of Object.entries(row.group_scopes || {})) add(scope, cards)
  }

  // Share the first scan with the spelling directory and its invalidation
  // on legacy import. Concurrent commits add candidates even during the scan.
  // Only IDs are retained. Current cards and join/leave markers decide presence.
  async _memberDirectory (selfId) {
    const key = `profile:${selfId}`
    let index = this._userAliases.get(key)
    if (!index) {
      index = { rows: new Map() }
      this._userAliases.set(key, index)
    }
    if (!index.members) {
      index.members = new Map()
      index.memberReady = (async () => {
        let visited = 0
        for await (const [, row] of this._profileRows(selfId)) {
          if (row.self_id !== selfId) continue
          this._noteUserKey(selfId, row.openid, 'profile')
          this._indexMemberGroups(index.members, row)
          if (++visited % 512 === 0) await new Promise(resolve => setImmediate(resolve))
        }
      })().catch(error => {
        if (this._userAliases.get(key) === index) this._userAliases.delete(key)
        throw error
      })
      index.ready ||= index.memberReady
    }
    await index.memberReady
    return index
  }

  async * _memberProfiles (selfId, scope, group, marked) {
    const db = this._diskHistory()
    if (db && !db.getMany && !db.get) { yield * this._profileRows(selfId); return }
    const index = await this._memberDirectory(selfId)
    const ids = new Set(index.members.get(scope)?.get(group))
    for (const id of marked) ids.add(id)
    const read = async keys => {
      if (!db) return keys.map(name => this._data.users[this._key(selfId, name)] || this._data.users[name])
      const names = keys.map(name => `user:${this._key(selfId, name)}`)
      return db.getMany ? db.getMany(names) : Promise.all(names.map(name => this._historyGet(name)))
    }
    let keys = []
    for (const id of ids) {
      const names = this._aliasNames(index, id)
      // One spelling seeds the same alias merge as the full user listing.
      keys.push(names[0] || id)
      if (keys.length === 96) {
        for (const row of await read(keys)) if (row) yield [null, row]
        keys = []
      }
    }
    if (keys.length) for (const row of await read(keys)) if (row) yield [null, row]
  }

  async * _matchingUsers (selfId, keyword, scope, markers, nicknameOnly, group) {
    // Keep one candidate per Session until all spellings have been seen.
    // Comparing across Sessions earlier can discard the deciding departure.
    const streamOf = ({ member_event: event }) => event?.stream && Number.isSafeInteger(event.seq) ? event.stream : null
    const markerTime = marker => marker.event_at ?? (Date.parse(marker.updated_at) || 0)
    const newer = (a, b) => {
      const at = markerTime(a), prior = markerTime(b)
      return at > prior || (at === prior && a.left)
    }
    const remaining = new Map()
    for (const [name, changes] of markers || []) {
      const id = userIdentity(name), merged = remaining.get(id) || new Map()
      for (const [group, change] of changes) {
        const existing = merged.get(group)
        if (!existing) { merged.set(group, change); continue }
        const streams = existing instanceof Map ? existing : new Map([[streamOf(existing), existing]])
        const stream = streamOf(change), prior = streams.get(stream)
        const ordered = prior && stream && change.member_event.seq !== prior.member_event.seq
        if (ordered ? change.member_event.seq > prior.member_event.seq : !prior || newer(change, prior)) streams.set(stream, change)
        merged.set(group, streams)
      }
      remaining.set(id, merged)
    }
    const project = (openid, views = []) => {
      const changes = remaining.get(openid)
      const periods = new Map()
      for (const [id, entries] of changes || []) {
        let marker = entries
        if (entries instanceof Map) {
          marker = null
          for (const change of entries.values()) if (!marker || newer(change, marker)) marker = change
          changes.set(id, marker)
        }
        periods.set(id, !marker.left && !marker.member_event && marker.speech_at != null && marker.speech_at === marker.event_at
          ? marker.member_boundary : marker)
      }
      let user = mergeUserViews(openid, views, periods)
      if (changes) {
        remaining.delete(openid)
        const groups = { ...user?.groups }
        for (const [id, marker] of changes) {
          const row = groups[id]
          const period = periods.get(id)
          // Legacy projections without a group stamp or a sequenced join
          // carry no period evidence. Preserve their old presence semantics.
          const boundary = period?.member_event || row?.group_openid || row?.card_evidence ? period : undefined
          if (marker.left && (!row || !inMembership(marker, row.event_at, row.member_message_event))) delete groups[id]
          else groups[id] = memberInPeriod(row, boundary) || { group_openid: id }
        }
        if (user || Object.keys(groups).length) user = { self_id: selfId, openid, ...user, groups }
      }
      return user && (!keyword || (nicknameOnly ? String(user.nickname || '').toLowerCase().includes(keyword) : matchesUser(user, keyword))) ? user : null
    }
    const rows = group === undefined ? this._profileRows(selfId) : this._memberProfiles(selfId, scope, group, remaining.keys())
    const seen = new Set()
    for await (const [, row] of rows) {
      if (row.self_id !== selfId) continue
      const id = userIdentity(row.openid)
      if (seen.has(id)) continue
      seen.add(id)
      const names = await this.listUserOpenidAliases(selfId, id)
      const profiles = names.length > 1 ? await Promise.all(names.map(name => this._getEntity('user', this._key(selfId, name)))) : [row]
      const views = profiles.map(profile => scopedUser(profile, scope))
      // A restored friend can have relation evidence but no activity profile.
      // Resolve all spellings before exposing even the ID in this account.
      if (scope && group === undefined && !views.some(Boolean) && profiles.some(item => item?.user_info_scopes || item?.user_info) &&
          friendData(profiles[0], profiles.slice(1), scope).info.friend === true) {
        views.push({ self_id: selfId, openid: id, groups: {} })
      }
      const user = project(id, views)
      if (user) yield user
    }
    // A member may have joined without speaking or acquiring a profile yet.
    for (const openid of remaining.keys()) {
      const user = project(openid)
      if (user) yield user
    }
  }

  async searchUsers (selfId = '', keyword = '', scope, markers) {
    const kw = String(keyword || '').trim().toLowerCase()
    if (!kw) return []
    const result = []
    for await (const user of this._matchingUsers(selfId, kw, scope, markers)) result.push(user)
    return result
  }

  async searchUsersPage (selfId = '', keyword = '', page = 1, size = 50, scope, markers) {
    const kw = String(keyword || '').trim().toLowerCase()
    if (!kw) return pageSlice([], page, size)
    return this._userPage(selfId, kw, page, size, scope, markers)
  }

  async _userPage (selfId, kw, page, size, scope, markers, nicknameOnly) {
    const results = openidPage(page, size, 50)
    for await (const user of this._matchingUsers(selfId, kw, scope, markers, nicknameOnly)) results.add(user)
    return results.result()
  }

  async searchGroupsPage (selfId = '', keyword = '', page = 1, size = 50, scope, currentInfo, knownGroups) {
    const kw = String(keyword || '').trim().toLowerCase()
    if (!kw) return pageSlice([], page, size)
    const match = item => [item.openid, item.name, item.remark_name, item.real_group_id, item.group_finger_memo, item.group_class_text, ...(item.group_tags || [])].filter(Boolean).join('\n').toLowerCase().includes(kw)
    return this._groupPage(selfId, page, size, scope, match, currentInfo, knownGroups)
  }

  async searchUsersByNicknamePage (selfId = '', keyword = '', page = 1, size = 50, scope) {
    const kw = String(keyword || '').trim().toLowerCase()
    if (!kw) return pageSlice([], page, size)
    return this._userPage(selfId, kw, page, size, scope, undefined, true)
  }
  async getUser (selfId = '', openid = '', scope) {
    if (scope === undefined) return this._getEntity('user', this._key(selfId, openid))
    const names = await this.listUserOpenidAliases(selfId, openid)
    const views = await Promise.all((names.length ? names : [openid]).map(async name => scopedUser(await this._getEntity('user', this._key(selfId, name)), scope)))
    return mergeUserViews(userIdentity(openid), views)
  }
  peekUser (selfId = '', openid = '', scope, { mergeAliases = false } = {}) {
    const cached = name => {
      const key = this._key(selfId, name)
      return this._entityCaches.user.get(key) || this._data.users[key] || null
    }
    if (!mergeAliases || scope === undefined) return scopedUser(cached(openid), scope)
    // A partially scanned directory or evicted spelling requires getUser().
    const index = this._userAliases.get(`profile:${selfId}`)
    if (!index?.loaded) return null
    const id = userIdentity(openid), rows = this._aliasNames(index, id).map(cached)
    if (rows.some(row => !row)) return null
    return mergeUserViews(id, rows.map(row => scopedUser(row, scope)))
  }
  async getGroup (selfId = '', openid = '', scope) { return scopedGroup(await this._getEntity('group', this._key(selfId, openid)), scope) }
  peekGroup (selfId = '', openid = '', scope) { const key = this._key(selfId, openid); return scopedGroup(this._entityCaches.group.get(key) || this._data.groups[key] || null, scope) }
  async getGroupMembers (selfId = '', groupOpenid = '', page = 1, size = 10, scope, includeMember, markers = new Map()) {
    const requested = Math.max(1, Math.floor(Number(page)) || 1)
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(size)) || 10))
    const list = []
    // A first message moves a marker-only member into the profile iterator.
    // Page by canonical user ID after merging aliases and applying departures.
    function * groupMarkers () {
      for (const [openid, marker] of markers) yield [openid, [[groupOpenid, marker]]]
    }
    for await (const user of this._matchingUsers(selfId, '', scope, groupMarkers(), false, groupOpenid)) {
      const { openid } = user, card = user.groups?.[groupOpenid]
      if (!card || (includeMember && !includeMember(openid))) continue
      const member = { self_id: selfId, openid, nickname: card.member_nickname || card.nickname || user.official_nickname || user.nickname || '',
        official_nickname: user.official_nickname || '', groups: scope === undefined ? user.groups : { [groupOpenid]: card },
        ...(user.first_seen_at && { first_seen_at: user.first_seen_at }), ...(user.last_seen_at && { last_seen_at: user.last_seen_at }) }
      list.push(member)
    }
    list.sort((a, b) => a.openid < b.openid ? -1 : a.openid > b.openid ? 1 : 0)
    return pageSlice(list, requested, pageSize)
  }

  async setGroupRemark (selfId = '', groupOpenid = '', key = '', value = '', checkCurrent, scope) {
    if (!selfId || !groupOpenid || String(groupOpenid).startsWith('qg')) return null
    const storageKey = this._key(selfId, groupOpenid)
    if (scope === '') return null
    return this._queueEntityWrite('group', storageKey, () => this._recordGroup(selfId, groupOpenid, { account_scope: scope }, storageKey, { [key]: safeText(value, 120) }, checkCurrent))
  }

  async setBlackUser (selfId = '', openid = '', operator = '', enabled = true, reason = '', options) {
    if (!selfId || !isKnownQQBotOpenid(openid)) return false
    return this._setBlacklist('blackUser', 'blacklistUsers', selfId, openid, operator, enabled, reason, options)
  }

  async setBlackGroup (selfId = '', openid = '', operator = '', enabled = true, reason = '', options) {
    return this._setBlacklist('blackGroup', 'blacklistGroups', selfId, openid, operator, enabled, reason, options)
  }

  _blacklistKeys (prefix, key) {
    if (prefix === 'blackGroup') return [key]
    return this._managementKeys(this._data.blacklistUsers, key,
      row => this._scopedEntityKey(row.self_id, userIdentity(row.openid), row.account_scope))
  }

  _blacklistRemovalKey (dbKey) {
    return `meta:legacyBlacklistRemoved:${dbKey}`
  }

  _setBlacklist (prefix, field, selfId, openid, operator, enabled, reason, { scope = '', checkCurrent, prefixedOpenid } = {}) {
    const key = this._scopedEntityKey(selfId, prefix === 'blackUser' ? userIdentity(openid) : openid, scope)
    return this._queueEntityWrite(prefix, key, async () => {
      // An old quick action may arrive after another operator added a reason.
      // Check again inside the same queue as the write, including lost receipts.
      if (enabled && !reason) await this._readPendingBlacklist(prefix, field, key)
      const keys = this._blacklistKeys(prefix, key)
      const primary = keys.find(name => this._data[field][name]) || key
      // A previous command may have saved the adapter prefix literally. Only
      // retire that exact row when the operator supplies it in this scope.
      const legacy = prefixedOpenid && this._scopedEntityKey(selfId, prefixedOpenid, scope)
      const legacyItem = legacy && this._data[field][legacy]
      if (legacyItem && !keys.includes(legacy)) keys.push(legacy)
      const pending = this._unverifiedBlacklist.get(`${prefix}:${key}`)
      if (pending) for (const name of pending.keys) if (!keys.includes(name)) keys.push(name)
      const existing = enabled && !reason && (prefix === 'blackUser' ? this.getBlackUser(selfId, openid, scope) : this.getBlackGroup(selfId, openid, scope))
      if (existing && !legacyItem) { checkCurrent?.(); return }
      const item = enabled ? { self_id: selfId, openid: this._data[field][primary]?.openid || openid,
        ...(scope && { account_scope: scope }), operator, reason: safeText(reason || existing?.reason || legacyItem?.reason || '', 200), time: nowIso() } : undefined
      // Keep an existing physical spelling and remove duplicate rows in the same commit.
      const changes = keys.map(name => ({ field, key: name, item: name === primary ? item : undefined }))
      const db = this._diskHistory()
      if (!db) return this._flushJson(changes, checkCurrent)
      const ops = changes.map(({ key, item }) => item ? { type: 'put', key: `${prefix}:${key}`, value: item } : { type: 'del', key: `${prefix}:${key}` })
      // A missing row alone cannot distinguish a live removal from a pending
      // import. Keep that decision outside the list, under the canonical key.
      if (scope) {
        const removal = this._blacklistRemovalKey(`${prefix}:${key}`)
        ops.push(enabled ? { type: 'del', key: removal } : { type: 'put', key: removal, value: true })
      }
      checkCurrent?.()
      try { await db.batch(ops, { sync: true }) } catch (error) {
        const saved = await Promise.all(ops.map(op => this._historyGet(op.key))).catch(cause => {
          if (item) this._data[field][primary] ||= item
          this._unverifiedBlacklist.set(`${prefix}:${key}`, { selfId, scope, prefix, key, keys })
          throw unconfirmedManagementWrite(error, cause, '黑名单保存结果暂时无法核实')
        })
        this._updateBlacklistCache(prefix, field, keys, saved)
        if (ops.some((op, i) => !sameHistoryValue(saved[i], op.value))) throw error
        return
      }
      this._updateBlacklistCache(prefix, field, keys, ops.map(op => op.value))
    })
  }

  _updateBlacklistCache (prefix, field, keys, rows) {
    keys.forEach((key, i) => {
      if (rows[i]) this._data[field][key] = rows[i]
      else delete this._data[field][key]
    })
    this._unverifiedBlacklist.delete(`${prefix}:${keys[0]}`)
  }

  reconcileBlacklist (selfId, openid, type, scope = '', requireVerified = false) {
    const prefix = type === 'group' ? 'blackGroup' : 'blackUser'
    const key = this._scopedEntityKey(selfId, type === 'group' ? openid : userIdentity(openid), scope)
    return this._reconcileBlacklistKey(prefix, key, requireVerified)
  }

  async reconcileBlacklistList (selfId, type, scope) {
    const prefix = type === 'group' ? 'blackGroup' : 'blackUser'
    for (const row of this._unverifiedBlacklist.values()) {
      if (row.selfId === selfId && row.scope === scope && row.prefix === prefix) {
        await this._reconcileBlacklistKey(prefix, row.key, true)
      }
    }
  }

  _reconcileBlacklistKey (prefix, key, requireVerified) {
    const field = prefix === 'blackGroup' ? 'blacklistGroups' : 'blacklistUsers'
    const dbKey = `${prefix}:${key}`
    if (!this._unverifiedBlacklist.has(dbKey)) return
    return this._queueEntityWrite(prefix, key, async () => {
      try { await this._readPendingBlacklist(prefix, field, key) } catch (error) {
        if (requireVerified) throw error
        return // Dispatch retains the stricter local state until storage recovers.
      }
    })
  }

  async _readPendingBlacklist (prefix, field, key) {
    const pending = this._unverifiedBlacklist.get(`${prefix}:${key}`)
    if (!pending) return
    const saved = await Promise.all(pending.keys.map(name => this._historyGet(`${prefix}:${name}`)))
    this._updateBlacklistCache(prefix, field, pending.keys, saved)
  }

  isBlackUser (selfId = '', openid = '', scope = '') { return !!this.getBlackUser(selfId, openid, scope) }
  isBlackGroup (selfId = '', openid = '', scope = '') { return !!this.getBlackGroup(selfId, openid, scope) }
  getBlackUser (selfId = '', openid = '', scope = '') {
    if (!isKnownQQBotOpenid(openid)) return null
    const key = this._scopedEntityKey(selfId, userIdentity(openid), scope)
    let latest = null
    for (const name of this._blacklistKeys('blackUser', key)) {
      const row = this._data.blacklistUsers[name]
      if (row && (!latest || (row.time || '') > (latest.time || ''))) latest = row
    }
    return latest
  }
  getBlackGroup (selfId = '', openid = '', scope = '') { return this._data.blacklistGroups[this._scopedEntityKey(selfId, openid, scope)] || null }
  listBlackUsers (selfId = '', page = 1, size = 10, scope = '') {
    const ids = new Set()
    for (const row of Object.values(this._data.blacklistUsers)) {
      if (row.self_id === selfId && (row.account_scope || '') === scope) ids.add(userIdentity(row.openid))
    }
    return pageSlice(Array.from(ids, id => this.getBlackUser(selfId, id, scope)).filter(Boolean), page, size)
  }
  listBlackGroups (selfId = '', page = 1, size = 10, scope = '') { return pageSlice(Object.values(this._data.blacklistGroups).filter(i => i.self_id === selfId && (i.account_scope || '') === scope), page, size) }

  _scopedEntityKey (selfId, openid, scope) {
    return scope ? JSON.stringify([scope, openid]) : this._key(selfId, openid)
  }

  _pendingCancelKeys (selfId, openid, scope) {
    const id = userIdentity(openid)
    const keys = new Set([this._scopedEntityKey(selfId, id, scope)])
    for (const [key, row] of Object.entries(this._data.pendingCancels)) {
      if (row?.self_id === selfId && (row.account_scope || '') === scope && userIdentity(row.openid) === id) keys.add(key)
    }
    return [...keys]
  }

  _latestPendingCancel (rows) {
    const now = Date.now()
    return rows.filter(row => Number(row?.expire_at) > now).sort((a, b) => b.expire_at - a.expire_at)[0] || null
  }

  async setPendingCancel (selfId = '', openid = '', code = '', { scope = '', checkCurrent, days, blockDays } = {}) {
    if (!selfId || !isKnownQQBotOpenid(openid)) return null
    const id = userIdentity(openid), key = this._scopedEntityKey(selfId, id, scope)
    return this._queueEntityWrite('cancel', selfId, async () => {
      checkCurrent?.()
      const now = Date.now()
      const entries = Object.entries(this._data.pendingCancels)
        .filter(([oldKey, item]) => oldKey !== key && item?.self_id === selfId && (item.account_scope || '') === scope)
        .sort((a, b) => Number(a[1]?.expire_at) - Number(b[1]?.expire_at))
      const active = entries.filter(([, item]) => userIdentity(item.openid) !== id && Number(item.expire_at) > now)
      const keep = new Set(active.slice(-999).map(([oldKey]) => oldKey))
      const remove = entries.map(([oldKey]) => oldKey).filter(oldKey => !keep.has(oldKey))
      const item = { self_id: selfId, openid, ...(scope && { account_scope: scope }), code, expire_at: now + 60000, time: nowIso(),
        ...(days !== undefined && blockDays !== undefined && { days, blockDays }) }
      const db = this._diskHistory()
      if (db) {
        const pendingKey = `pendingCancel:${key}`
        await db.batch([...remove.map(oldKey => ({ type: 'del', key: `pendingCancel:${oldKey}` })),
          { type: 'put', key: pendingKey, value: item }], { sync: true }).catch(async error => {
          const saved = await this._historyGet(pendingKey).catch(cause => { throw unconfirmedManagementWrite(error, cause) })
          if (!sameHistoryValue(saved, item)) throw error
        })
        for (const oldKey of remove) delete this._data.pendingCancels[oldKey]
        this._data.pendingCancels[key] = item
      } else await this._flushJson([{ field: 'pendingCancels', remove }, { field: 'pendingCancels', key, item }], checkCurrent)
      return item
    })
  }

  getPendingCancel (selfId = '', openid = '', scope = '') {
    return this._latestPendingCancel(this._pendingCancelKeys(selfId, openid, scope).map(key => this._data.pendingCancels[key]))
  }

  // New rows use canonical keys. Index only legacy spellings, once per loaded
  // table, and keep writing existing rows under their original physical keys.
  _managementKeys (table, key, keyFor) {
    this._managementAliases ||= new WeakMap()
    let aliases = this._managementAliases.get(table)
    if (!aliases) {
      aliases = new Map()
      for (const [key, row] of Object.entries(table)) {
        const canonical = keyFor(row)
        if (canonical === key) continue
        if (!aliases.has(canonical)) aliases.set(canonical, [])
        aliases.get(canonical).push(key)
      }
      this._managementAliases.set(table, aliases)
    }
    return [key, ...(aliases.get(key) || [])]
  }

  _cancelKeys (selfId, openid, scope) {
    return this._managementKeys(this._data.cancellations, this._scopedEntityKey(selfId, userIdentity(openid), scope),
      row => this._scopedEntityKey(row.self_id, userIdentity(row.openid), row.account_scope))
  }

  _preferredCancel (entries) {
    const now = Date.now()
    const priority = item => Number(item.block_until || Infinity) <= now ? 0 : item.forced ? 2 : 1
    return entries.filter(([, row]) => row && !row.withdrawn).sort(([, a], [, b]) =>
      priority(b) - priority(a) || Date.parse(b.requested_at) - Date.parse(a.requested_at) || b.block_until - a.block_until)[0]
  }

  async _readCancels (selfId, openid, scope) {
    const db = this._diskHistory()
    return Promise.all(this._cancelKeys(selfId, openid, scope).map(async key =>
      [key, db ? await this._historyGet(`cancel:${key}`) : this._data.cancellations[key]]))
  }

  async startCancel (selfId = '', openid = '', days = 7, blockDays = 3650, extra = {}) {
    if (!selfId || !isKnownQQBotOpenid(openid)) return null
    const { scope = '', checkCurrent } = extra
    const forced = extra.forced === true
    if (forced && !/^[a-f0-9]{32}$/i.test(openid)) return null
    return this._queueEntityWrite('cancel', selfId, async () => {
      checkCurrent?.()
      if (extra.reportExisting && this._unverifiedCancellations.size) {
        for (const key of this._cancelKeys(selfId, openid, scope)) {
          const pending = this._unverifiedCancellations.get(key)
          if (pending) await this._reconcileCancellation(key, pending)
        }
        checkCurrent?.()
      }
      const db = this._diskHistory()
      const entries = await this._readCancels(selfId, openid, scope)
      const [key, old] = this._preferredCancel(entries) || entries.find(([, row]) => row) || entries[0]
      const now = Date.now()
      const until = Number(old?.block_until || Infinity)
      if (!forced && old?.forced && !old.withdrawn && !(until <= now)) {
        throw Object.assign(new Error('你已被强制注销，只有开发者强制撤回才能解除'), { code: 'QQBOT_CANCEL_FORCED' })
      }
      const confirm = extra.code !== undefined
      const pendingKeys = confirm || forced ? this._pendingCancelKeys(selfId, openid, scope) : []
      if (confirm) {
        const pending = db ? this._latestPendingCancel(await Promise.all(pendingKeys.map(key => this._historyGet(`pendingCancel:${key}`))))
          : this.getPendingCancel(selfId, openid, scope)
        if (!pending && extra.reportExisting && old && !old.withdrawn && !old.forced && until > now) {
          return { ...old, alreadySubmitted: true }
        }
        if (!pending || pending.code !== extra.code) return null
        // Read the terms from the same row as the code, inside the serialized
        // confirmation. Legacy codes predate the snapshot and use the defaults.
        if (Object.hasOwn(pending, 'days') || Object.hasOwn(pending, 'blockDays')) {
          if (pending.days == null || pending.blockDays == null) return null
          days = pending.days
          blockDays = pending.blockDays
        }
      }
      const cancelAt = now + Number(days) * 86400000
      const blockUntil = cancelAt + Number(blockDays) * 86400000
      if (!Number.isFinite(new Date(blockUntil).getTime()) || cancelAt < now || blockUntil <= cancelAt) return null
      const item = { self_id: selfId, openid: old?.openid || openid, ...(scope && { account_scope: scope }), requested_at: nowIso(), cancel_at: cancelAt, block_until: blockUntil,
        days, blockDays, withdrawn: false, forced, operator: extra.operator || '', reason: safeText(extra.reason || '', 200) }
      await this._saveCancellation([[key, item]], pendingKeys, checkCurrent)
      return item
    })
  }

  async _saveCancellation (entries, pendingKeys, checkCurrent) {
    const db = this._diskHistory()
    if (!db) {
      const changes = entries.map(([key, item]) => ({ field: 'cancellations', key, item }))
      if (pendingKeys.length) changes.push({ field: 'pendingCancels', remove: pendingKeys })
      return this._flushJson(changes, checkCurrent)
    }
    const ops = entries.map(([key, value]) => ({ type: 'put', key: `cancel:${key}`, value }))
    for (const key of pendingKeys) ops.push({ type: 'del', key: `pendingCancel:${key}` })
    checkCurrent?.()
    try { await db.batch(ops, { sync: true }) } catch (error) {
      for (const [key, item] of entries) {
        const restriction = item.withdrawn ? this._data.cancellations[key] || { ...item, withdrawn: false } : item
        this._unverifiedCancellations.set(key, { restriction, pendingKeys })
      }
      const rows = await Promise.all(entries.map(([key]) => this._historyGet(`cancel:${key}`)))
        .catch(cause => { throw unconfirmedManagementWrite(error, cause) })
      entries.forEach(([key], i) => {
        if (rows[i]) this._data.cancellations[key] = rows[i]
        else delete this._data.cancellations[key]
        this._unverifiedCancellations.delete(key)
      })
      // The cancellation and confirmation-code deletion share one atomic batch.
      if (entries.some(([, item], i) => !sameHistoryValue(rows[i], item))) throw error
    }
    for (const [key, item] of entries) {
      this._unverifiedCancellations.delete(key)
      this._data.cancellations[key] = item
    }
    for (const key of pendingKeys) delete this._data.pendingCancels[key]
  }

  getCancel (selfId = '', openid = '', scope = '') {
    if (!isKnownQQBotOpenid(openid)) return null
    const entries = this._cancelKeys(selfId, openid, scope).map(key => [key, this._data.cancellations[key]])
    return this._preferredCancel(entries)?.[1] || null
  }

  async _reconcileCancellation (key, pending) {
    // Confirmation codes share the cancellation batch. Read their current
    // values too, since a newer application may already have replaced one.
    const [saved, ...codes] = await Promise.all([this._historyGet(`cancel:${key}`),
      ...pending.pendingKeys.map(name => this._historyGet(`pendingCancel:${name}`))])
    if (saved) this._data.cancellations[key] = saved
    else delete this._data.cancellations[key]
    pending.pendingKeys.forEach((name, i) => {
      if (codes[i]) this._data.pendingCancels[name] = codes[i]
      else delete this._data.pendingCancels[name]
    })
    this._unverifiedCancellations.delete(key)
  }

  reconcileCancellationList (selfId, scope) {
    if (!this._unverifiedCancellations.size) return
    return this._queueEntityWrite('cancel', selfId, async () => {
      for (const [key, pending] of this._unverifiedCancellations) {
        const row = pending.restriction
        if (row.self_id === selfId && (row.account_scope || '') === scope) await this._reconcileCancellation(key, pending)
      }
    })
  }

  getCancelForDispatch (selfId, openid, scope = '') {
    if (!this._unverifiedCancellations.size) return this.getCancel(selfId, openid, scope)
    const keys = this._cancelKeys(selfId, openid, scope)
    if (!keys.some(key => this._unverifiedCancellations.has(key))) return this.getCancel(selfId, openid, scope)
    return this._queueEntityWrite('cancel', selfId, async () => {
      for (const key of keys) {
        const entry = this._unverifiedCancellations.get(key)
        if (!entry) continue
        try { await this._reconcileCancellation(key, entry) } catch {
          // Until storage can be read, keep an existing or newly requested restriction in force.
          const current = this.getCancel(selfId, openid, scope), pending = entry.restriction
          return Number(current?.block_until || 0) >= Number(pending?.block_until || 0) ? current : pending
        }
      }
      return this.getCancel(selfId, openid, scope)
    })
  }

  * activeCancels (selfId, scope = '', { requireVerified = false } = {}) {
    // Snapshot identities once. Resolve each row at the point of use so a
    // withdrawal during an earlier erase cannot shift pages or erase stale data.
    const ids = new Set()
    for (const row of Object.values(this._data.cancellations)) {
      if (row.self_id === selfId && (row.account_scope || '') === scope && !row.withdrawn) ids.add(userIdentity(row.openid))
    }
    for (const id of ids) {
      // A withdrawal may have committed but failed read-back since the
      // checkpoint reconciled the list. Retry after verification, never erase
      // based on the last known restriction in that case.
      if (requireVerified && this._unverifiedCancellations.size &&
          this._cancelKeys(selfId, id, scope).some(key => this._unverifiedCancellations.has(key))) {
        throw unconfirmedManagementWrite(undefined, undefined, '注销状态待核实，暂缓清理个人统计')
      }
      const row = this.getCancel(selfId, id, scope)
      if (row) yield row
    }
  }

  listCancels (selfId = '', page = 1, size = 10, scope = '') {
    return pageSlice([...this.activeCancels(selfId, scope)], page, size)
  }

  async withdrawCancel (selfId = '', openid = '', operator = '', { force = false, scope = '', checkCurrent } = {}) {
    if (!selfId || !isKnownQQBotOpenid(openid)) return false
    return this._queueEntityWrite('cancel', selfId, async () => {
      checkCurrent?.()
      const rows = (await this._readCancels(selfId, openid, scope)).filter(([, row]) => row && !row.withdrawn)
      if (!rows.length) return false
      if (this._preferredCancel(rows)[1].forced && !force) throw Object.assign(new Error('你已被强制注销，只有开发者强制撤回才能解除'), { code: 'QQBOT_CANCEL_FORCED' })
      const withdrawnAt = nowIso()
      await this._saveCancellation(rows.map(([key, item]) => [key, { ...item, withdrawn: true, withdrawn_at: withdrawnAt, withdrawn_by: operator }]), [], checkCurrent)
      return true
    })
  }

  _fullBindingKey (selfId, user, group, scope) {
    const id = userIdentity(user)
    return scope ? JSON.stringify([scope, id, group]) : `${selfId}:${id}:${group}`
  }

  _fullBindingView (id) {
    const table = this._data.fullBindings
    const keys = this._managementKeys(table, id, row => this._fullBindingKey(row.self_id, row.user_openid, row.group_openid, row.account_scope))
      .filter(key => table[key])
    if (keys.length < 2) return { key: keys[0] || id, row: table[keys[0]] || {} }
    // The earliest nonempty number wins even if a later alias sorts first on disk.
    const created = key => new Date(table[key].created_at || table[key].updated_at || 0).getTime() || 0
    const updated = key => new Date(table[key].updated_at || table[key].created_at || 0).getTime() || 0
    const key = keys.sort((a, b) => created(a) - created(b) || a.localeCompare(b)).find(key => table[key].troop_uin) || keys[0]
    const latest = table[keys.sort((a, b) => updated(b) - updated(a))[0]]
    return { key, row: { ...table[key], nickname: latest.nickname || table[key].nickname, updated_at: latest.updated_at || latest.created_at } }
  }

  _fullBindingIds (selfId, scope) {
    const ids = new Set()
    for (const row of Object.values(this._data.fullBindings)) {
      if (row?.self_id === selfId && (row.account_scope || '') === scope) ids.add(this._fullBindingKey(selfId, row.user_openid, row.group_openid, scope))
    }
    return ids
  }

  async recordFullBinding (selfId = '', userOpenid = '', groupOpenid = '', info = {}, { scope = '', checkCurrent } = {}) {
    if (!selfId || !isKnownQQBotOpenid(userOpenid) || !groupOpenid) return null
    const id = this._fullBindingKey(selfId, userOpenid, groupOpenid, scope)
    return this._queueEntityWrite('fullBinding', selfId, async () => {
      await this._reconcileFullBindings(selfId, scope)
      checkCurrent?.()
      const { key, row: old } = this._fullBindingView(id)
      const item = {
        ...old,
        self_id: selfId,
        ...(scope && { account_scope: scope }),
        user_openid: old.user_openid || userOpenid,
        group_openid: groupOpenid,
        troop_uin: safeText(old.troop_uin || info.troop_uin || '', 20),
        nickname: safeText(info.nickname || old.nickname || '', 80),
        updated_at: nowIso(),
        created_at: old.created_at || this._data.fullBindings[key]?.updated_at || nowIso()
      }
      const db = this._diskHistory()
      if (db) {
        try { await db.batch([{ type: 'put', key: `fullBinding:${key}`, value: item }], { sync: true }) } catch (error) {
          await this._verifyFullBindingWrite(selfId, scope, [key]).catch(cause => { throw unconfirmedManagementWrite(error, cause) })
          if (!sameHistoryValue(this._data.fullBindings[key], item)) throw error
        }
        this._data.fullBindings[key] = item
      } else await this._flushJson([{ field: 'fullBindings', key, item }], checkCurrent)
      return item
    })
  }

  async _reconcileFullBindings (selfId, scope) {
    const account = scope || selfId, keys = this._unverifiedFullBindings.get(account)
    if (!keys) return
    for (const key of keys) {
      const saved = await this._historyGet(`fullBinding:${key}`)
      if (saved) this._data.fullBindings[key] = saved
      else delete this._data.fullBindings[key]
      keys.delete(key)
    }
    this._unverifiedFullBindings.delete(account)
  }

  _verifyFullBindingWrite (selfId, scope, keys) {
    this._unverifiedFullBindings.set(scope || selfId, new Set(keys))
    return this._reconcileFullBindings(selfId, scope)
  }

  reconcileFullBindings (selfId, scope = '') {
    return this._queueEntityWrite('fullBinding', selfId, () => this._reconcileFullBindings(selfId, scope))
  }

  listFullBindings (selfId = '', page = 1, size = 10, scope = '') {
    return pageSlice([...this._fullBindingIds(selfId, scope)].map(id => this._fullBindingView(id).row)
      .sort((a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0)), page, size)
  }

  async recordFullGroupEvent (selfId = '', groupOpenid = '', scope = '') {
    if (!selfId || !groupOpenid) return null
    const key = this._scopedEntityKey(selfId, groupOpenid, scope)
    return this._queueEntityWrite('fullGroupEvent', key, async () => {
      const old = this._data.fullGroupEvents[key] || {}
      const item = { ...old, self_id: selfId, group_openid: groupOpenid, ...(scope && { account_scope: scope }), first_seen_at: old.first_seen_at || nowIso(), last_seen_at: nowIso() }
      this._data.fullGroupEvents[key] = item
      if (Object.keys(old).length) await this._markDirtyEntity('fullGroupEvent', key, item)
      else await this._save('fullGroupEvent', key, item)
      return item
    })
  }

  isFullGroupEventSeen (selfId = '', groupOpenid = '', scope = '') {
    return Boolean(this._data.fullGroupEvents[this._scopedEntityKey(selfId, groupOpenid, scope)])
  }

  async clearFullBindings (selfId = '', { scope = '', checkCurrent, progress } = {}) {
    return this._queueEntityWrite('fullBinding', selfId, async () => {
      await this._reconcileFullBindings(selfId, scope)
      checkCurrent?.()
      const keys = [], ids = new Set()
      let visited = 0
      for (const key in this._data.fullBindings) {
        if (++visited % 512 === 0) { await new Promise(resolve => setImmediate(resolve)); checkCurrent?.() }
        const item = this._data.fullBindings[key]
        if (item?.self_id !== selfId || (item.account_scope || '') !== scope) continue
        keys.push(key)
        ids.add(this._fullBindingKey(selfId, item.user_openid, item.group_openid, scope))
      }
      if (!keys.length) return 0
      const count = ids.size
      const db = this._diskHistory()
      if (db) {
        for (let i = 0; i < keys.length; i += 512) {
          if (i) await new Promise(resolve => setImmediate(resolve))
          checkCurrent?.()
          const batch = keys.slice(i, i + 512)
          await db.batch(batch.map(key => ({ type: 'del', key: `fullBinding:${key}` })), { sync: true }).catch(async error => {
            await this._verifyFullBindingWrite(selfId, scope, batch).catch(cause => { throw unconfirmedManagementWrite(error, cause) })
            if (batch.some(key => this._data.fullBindings[key])) throw error
          })
          for (const key of batch) delete this._data.fullBindings[key]
          if (progress) progress.committed = i + batch.length
        }
      } else await this._flushJson([{ field: 'fullBindings', remove: keys }], checkCurrent)
      return count
    })
  }
}

export default new UserManageStore()
