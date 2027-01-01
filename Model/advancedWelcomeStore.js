import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pluginPath } from './common.js'
import { isKnownQQBotOpenid } from './messageIdentity.js'
import { addMemberCheckpoint, hasMemberCheckpoint, saveMemberCheckpoints } from './groupMemberWindows.js'
import { importWelcome } from './legacyCommunity.js'

const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotAdvancedWelcome')
const LEVEL_DATA_DIR = join(pluginPath, 'db', 'advancedWelcome')
const MESSAGE_INDEX_TTL_MS = 24 * 60 * 60 * 1000
const MESSAGE_INDEX_MAX_PER_BOT = 50000
const LOCAL_MESSAGE_INDEX_MAX_PER_BOT = 20000
const PENDING_COMPLAINT_MAX_PER_BOT = 1000
const ACTUAL_MESSAGE_IDS_MAX = 100
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000
const LEVEL_INDEX_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000
const INDEX_CLEANUP_DELAY_MS = 30000
const INDEX_EXPIRY_QUEUE_MAX = 4096
const INDEX_LIMITS = new Map([['msg:', MESSAGE_INDEX_MAX_PER_BOT], ['localmsg:', LOCAL_MESSAGE_INDEX_MAX_PER_BOT]])
const INDEX_MEMORY_CACHE_MAX = 2000
const INDEX_DELETE_BATCH_SIZE = 128
const retryWriteDelay = failures => failures ? Math.min(30000, 250 * 2 ** Math.min(failures - 1, 7)) : 0

function nowIso () { return new Date().toISOString() }

// Usually we need only the oldest 10%. For a very large legacy database
// keep the newest 90% of the limit instead and stream the rest to deletion.
function overflowSelection (count, keep) {
  const oldest = count - keep <= keep
  const limit = oldest ? count - keep : keep
  const heap = []
  const older = (a, b) => a.time < b.time || (a.time === b.time && a.key < b.key)
  const first = oldest ? (a, b) => older(b, a) : older
  return {
    remaining: oldest ? heap : [],
    add (item) {
      if (heap.length < limit) {
        let i = heap.length
        while (i > 0) {
          const parent = (i - 1) >> 1
          if (!first(item, heap[parent])) break
          heap[i] = heap[parent]
          i = parent
        }
        heap[i] = item
        return
      }
      if (first(item, heap[0])) return oldest ? undefined : item
      const displaced = heap[0]
      let i = 0
      while (i * 2 + 1 < limit) {
        let child = i * 2 + 1
        if (child + 1 < limit && first(heap[child + 1], heap[child])) child++
        if (!first(heap[child], item)) break
        heap[i] = heap[child]
        i = child
      }
      heap[i] = item
      if (!oldest) return displaced
    }
  }
}

function canonicalTarget (target, type) {
  return type === 'user' && typeof target === 'string' && /^[a-f\d]{32}$/i.test(target) ? target.toUpperCase() : target
}

function compactChatAudit (row) {
  if (row.kind !== 'chat-message' || (!row.history_saved && row.status !== 'rejected') ||
      !['payload', 'file_names', 'nickname', 'search_reply'].some(field => Object.hasOwn(row, field))) return row
  const { payload, file_names, nickname, search_reply, ...receipt } = row
  return receipt
}

function welcomeSendTime (value) {
  if (typeof value === 'number' || /^\d+$/.test(value)) {
    const number = Number(value)
    return number > 0 && number < 8640000000000000 ? (number < 10000000000 ? number * 1000 : number) : NaN
  }
  // A date-only legacy value cannot place a delivery on either side of midnight.
  return typeof value === 'string' && /T\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d)$/i.test(value) ? Date.parse(value) : NaN
}

function welcomeSendTimes (state) {
  const times = Array.isArray(state.sent_times) ? state.sent_times.map(welcomeSendTime).filter(Number.isFinite) : []
  const last = welcomeSendTime(state.last_sent_at)
  if (state.sent_count > times.length && Number.isFinite(last) && !times.includes(last)) times.push(last)
  return times
}

function countWelcomeActivity (entries = [], since, scope) {
  let count = 0
  for (const [source, at] of entries) {
    if (at >= since && (scope === undefined || source === scope)) count++
  }
  return count
}

function dayKey (date = new Date()) { return date.toISOString().slice(0, 10) }
function weekKey (date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

class AdvancedWelcomeStore {
  constructor () {
    this.type = 'level'
    this._data = { groups: {}, pendingComplaints: {}, complaintBlacklist: {}, messageIds: {}, localMessageIds: {} }
    this._db = null
    this._ready = false
    this._saveTimer = null
    this._writeQueue = Promise.resolve()
    this._groupWrites = Promise.resolve()
    this._unverifiedGroupChange = null
    this._unverifiedComplaintWrite = null
    this._pendingAuditOrigins = new Map()
    this._privateAuditKeys = new Map()
    this._directAuditAliases = new Map()
    this._unfinishedDeliveries = new Map()
    this._pendingWelcomeCounts = new Map()
    this._welcomeActivityCounts = new Map()
    this._unfinishedAuditDecisions = new Map()
    this._auditCompactions = new Set()
    this._auditNoticeWork = new Map()
    this._pendingAuditNotices = new Map()
    this._damagedWelcomeGroups = new Set()
    this._missingWelcomeAuditIds = new Map()
    this._ordinaryRegistrations = new Map()
    this._registrationInboxScanned = false
    this._fileRecalls = new Map()
    this._jsonSaveFailures = 0
    this._jsonAuditCompactionPending = false
    this._writeSeq = 0
    this._indexCounts = { messageIds: new Map(), localMessageIds: new Map() }
    this._lastCleanup = 0
    this._indexCacheOrder = { messageIds: new Map(), localMessageIds: new Map() }
    this._legacyPrivateTargets = new Map()
    this._levelIndexCleanupPromise = null
    this._levelIndexCleanupTimer = null
    this._levelIndexCleanupAt = 0
    this._levelIndexSummaries = new Map()
    this.indexCleanupStats = { running: false, scanned: 0, removed: 0, lastAt: 0, mode: '等待清理' }
    this._pendingGroupSaves = new Set()
    this._groupSaveTimer = null
    this._groupSavePromise = null
    this._groupSaveWaiters = []
    this._pendingIndexPuts = new Map()
    this._pendingIndexDeletes = new Set()
    this._indexInFlight = new Map()
    this._indexAccess = Promise.resolve()
    this._indexWriteWaiters = []
    this._indexWriteTimer = null
    this._indexWritePromise = null
    this._groupSaveFailures = 0
    this._indexWriteFailures = 0
    this._closing = false
  }

  _jsonPath () { return join(JSON_DATA_DIR, 'advancedWelcome.json') }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init (sep = ':') {
    if (this._maintenanceClosing || this._sealed) throw Error('高级群欢迎存储已关闭')
    if (this._ready) return
    this._closing = false
    this.type = 'level'
    this._pendingAuditOrigins.clear()
    this._privateAuditKeys.clear()
    this._directAuditAliases.clear()
    this._unfinishedDeliveries.clear()
    this._pendingWelcomeCounts.clear()
    this._welcomeActivityCounts.clear()
    this._unfinishedAuditDecisions.clear()
    this._auditCompactions.clear()
    this._damagedWelcomeGroups.clear()
    this._missingWelcomeAuditIds.clear()
    this._pendingAuditNotices.clear()
    this._registrationInboxScanned = false
    this._data = { groups: {}, pendingComplaints: {}, complaintBlacklist: {}, messageIds: {}, localMessageIds: {} }
    this._indexCounts = { messageIds: new Map(), localMessageIds: new Map() }
    this._lastCleanup = Date.now()
    this._indexCacheOrder.messageIds.clear()
    this._indexCacheOrder.localMessageIds.clear()
    this._legacyPrivateTargets.clear()
    this._levelIndexCleanupPromise = null
    this._levelIndexSummaries.clear()
    Object.assign(this.indexCleanupStats, { running: false, scanned: 0, removed: 0, lastAt: 0, mode: '等待清理' })
    if (this._levelIndexCleanupTimer) clearTimeout(this._levelIndexCleanupTimer)
    this._levelIndexCleanupTimer = null
    this._pendingGroupSaves.clear()
    if (this._groupSaveTimer) clearTimeout(this._groupSaveTimer)
    this._groupSaveTimer = null
    this._groupSavePromise = null
    this._groupSaveWaiters = []
    this._pendingIndexPuts.clear()
    this._pendingIndexDeletes.clear()
    this._indexWriteWaiters = []
    if (this._indexWriteTimer) clearTimeout(this._indexWriteTimer)
    this._indexWriteTimer = null
    this._indexWritePromise = null
    this._groupSaveFailures = this._indexWriteFailures = 0
    this._unverifiedGroupChange = null
    this._unverifiedComplaintWrite = null
    this._jsonSaveFailures = 0
    this._jsonAuditCompactionPending = false
    let data
    try {
      data = JSON.parse(fs.readFileSync(this._jsonPath(), 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('高级群欢迎 JSON 格式无效')
      this.type = 'json'
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (this.type === 'level') {
      const marker = join(LEVEL_DATA_DIR, 'CURRENT'), existingLevel = Boolean(fs.statSync(marker, { throwIfNoEntry: false }))
      if (!existingLevel && fs.statSync(LEVEL_DATA_DIR, { throwIfNoEntry: false }) && fs.readdirSync(LEVEL_DATA_DIR).some(name => /^(?:MANIFEST-|\d+\.(?:sst|ldb|log)$)/.test(name))) throw new Error('审核库缺少 CURRENT，已保留旧数据库文件')
      try {
        const { default: Level } = await import('./level.js')
        fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
        this._db = new Level(LEVEL_DATA_DIR, { skipCleanupPrefixes: ['deliveryAudit:', 'auditDecision:', 'msg:', 'localmsg:'] })
        await this._db.open({ cleanup: false })
        for (const prefix of ['deliveryAudit:', 'auditDecision:']) {
          // Decode individual rows here so one malformed value cannot abort the iterator.
          for await (const [key, bytes] of this._db.db.iterator({ gte: prefix, lt: `${prefix}\uffff`, valueEncoding: 'utf8' })) {
            let row, value
            try {
              value = typeof bytes === 'string' ? JSON.parse(bytes) : bytes
              row = compactChatAudit(this._checkedAuditRow(key, value))
              this._loadAuditRecord(key, row)
            } catch {
              this._retainWelcomeActivity(key)
              this._auditCompactions.add(key)
              this.onAuditRecoveryError?.(new Error(`审核账本记录无效，已保留原记录 (${key})`))
              continue
            }
            if (row !== value) {
              try { await this._db.db.put(key, row, { sync: true }) } catch (error) {
                this._auditCompactions.add(key)
                this.onAuditRecoveryError?.(error, row.self_id, row.account_scope)
              }
            }
          }
        }
        const deletes = []
        for (const prefix of ['group:', 'pending:', 'complaintBlack:']) {
          for await (const [key, value] of this._db.db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
            if (this._isStoredRecordExpired(key, value)) deletes.push(String(key))
            else this._setByKey(key, value)
          }
        }
        deletes.push(...this._prunePendingComplaints())
        deletes.push(...this._pruneIndexStore('messageIds', MESSAGE_INDEX_MAX_PER_BOT), ...this._pruneIndexStore('localMessageIds', LOCAL_MESSAGE_INDEX_MAX_PER_BOT))
        await this._persistDeletes(deletes)
      } catch (err) {
        if (this._db) { try { await this._db.close() } catch {}; this._db = null }
        if (existingLevel || fs.statSync(marker, { throwIfNoEntry: false }) || ['EACCES', 'EPERM'].includes(err.code)) throw err
        logger.error('[QQBot-Plugin] advancedWelcomeStore LevelDB init failed, fallback to json:', err.message)
        this.type = 'json'
      }
    }
    if (this.type === 'json') {
      fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
      if (data) {
        this._data.groups = data.groups || {}
        if (data.legacyOwners) this._data.legacyOwners = data.legacyOwners
        if (data.deliveryAudits) this._data.deliveryAudits = data.deliveryAudits
        this._data.auditDecisions = data.auditDecisions || {}
        let compacted = false
        for (const table of ['deliveryAudits', 'auditDecisions']) {
          for (const [key, value] of Object.entries(data[table] || {})) {
            try {
              const row = compactChatAudit(this._checkedAuditRow(key, value))
              this._loadAuditRecord(key, row)
              if (row !== value) { this._data[table][key] = row; compacted = true }
            } catch (error) {
              this._retainWelcomeActivity(key)
              this._auditCompactions.add(key)
              this.onAuditRecoveryError?.(error)
            }
          }
        }
        this._data.complaintBlacklist = data.complaintBlacklist || {}
        for (const [key, value] of Object.entries(data.pendingComplaints || {})) {
          if (!this._isPendingExpired(value)) this._data.pendingComplaints[key] = value
        }
        for (const [key, value] of Object.entries(data.messageIds || {})) {
          if (!this._isMessageIndexExpired(value)) this._setIndexItem('messageIds', key, value)
        }
        for (const [key, value] of Object.entries(data.localMessageIds || {})) {
          if (!this._isMessageIndexExpired(value)) this._setIndexItem('localMessageIds', key, value)
        }
        const deletes = []
        deletes.push(...this._prunePendingComplaints())
        deletes.push(...this._pruneIndexStore('messageIds', MESSAGE_INDEX_MAX_PER_BOT), ...this._pruneIndexStore('localMessageIds', LOCAL_MESSAGE_INDEX_MAX_PER_BOT))
        if (compacted) {
          this._jsonAuditCompactionPending = true
          await this.flushJson(true).catch(error => this.onAuditRecoveryError?.(error))
        }
        else if (deletes.length || Object.keys(data.pendingComplaints || {}).length !== Object.keys(this._data.pendingComplaints).length || Object.keys(data.messageIds || {}).length !== Object.keys(this._data.messageIds).length || Object.keys(data.localMessageIds || {}).length !== Object.keys(this._data.localMessageIds).length) this._scheduleSave()
      }
    }
    try {
      await this._normalizeGroupSwitches(sep)
    } catch (error) {
      if (this._db) { try { await this._db.close() } catch {}; this._db = null }
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      throw error
    }
    // A crash can leave activity from an HTTP attempt that never produced an audit.
    if (fs.existsSync(join(JSON_DATA_DIR, 'audit-inbox'))) await this._readRegistrationInbox(error => this.onAuditRecoveryError?.(error))
    for (const [key, group] of Object.entries(this._data.groups)) {
      if (group?.audit_activity && !this._keepWelcomeActivity(key)) delete group.audit_activity
    }
    if (fs.existsSync(join(JSON_DATA_DIR, 'welcome-activity.sqlite'))) {
      const live = new Set()
      for (const group of Object.values(this._data.groups)) for (const field of ['speech_disk', 'failures_disk']) {
        const disk = group.audit_activity?.[field]
        if (disk) live.add(disk.series)
      }
      const db = this._activityDatabase()
      for (const { series } of db.prepare('SELECT DISTINCT series FROM activity').all()) {
        if (!live.has(series)) db.prepare('DELETE FROM activity WHERE series=?').run(series)
      }
    }
    this._ready = true
    for (const [key, task] of this._fileRecalls) this._scheduleFileRecall(key, task)
    this._scheduleLevelIndexCleanup()
  }

  _setByKey (key, value) {
    if (String(key).startsWith('group:')) {
      if (Array.isArray(value?.recent_message_ids) && value.recent_message_ids.length > 20) value.recent_message_ids = value.recent_message_ids.slice(-20)
      this._data.groups[String(key).slice(6)] = value
    }
    else if (String(key).startsWith('pending:')) this._data.pendingComplaints[String(key).slice(8)] = value
    else if (String(key).startsWith('complaintBlack:')) this._data.complaintBlacklist[String(key).slice(15)] = value
    else if (String(key).startsWith('localmsg:')) this._setIndexItem('localMessageIds', String(key).slice(9), value)
    else if (String(key).startsWith('msg:')) this._setIndexItem('messageIds', String(key).slice(4), value)
  }

  _indexTime (item) {
    const expires = Number(item?.expire_at)
    if (Number.isFinite(expires) && expires > 0) return expires - MESSAGE_INDEX_TTL_MS
    const numeric = Number(item?.time)
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 10000000000 ? numeric * 1000 : numeric
    return Date.parse(item?.time || '') || 0
  }

  _isMessageIndexExpired (item, now = Date.now()) {
    const expires = Number(item?.expire_at)
    if (Number.isFinite(expires) && expires > 0) return expires <= now
    const time = this._indexTime(item)
    return time > 0 && now - time >= MESSAGE_INDEX_TTL_MS
  }

  _isPendingExpired (item, now = Date.now()) {
    const expires = Number(item?.expire_at)
    return Number.isFinite(expires) && expires > 0 && expires <= now
  }

  _isStoredRecordExpired (key, value, now = Date.now()) {
    const storedKey = String(key)
    if (storedKey.startsWith('pending:')) return this._isPendingExpired(value, now)
    if (storedKey.startsWith('msg:') || storedKey.startsWith('localmsg:')) return this._isMessageIndexExpired(value, now)
    return false
  }

  _setIndexItem (store, key, item) {
    const old = this._data[store][key]
    const oldBot = String(old?.self_id || '')
    const bot = String(item?.self_id || '')
    if (this.type !== 'level' && (!old || oldBot !== bot)) {
      if (old) {
        const oldCount = Math.max(0, (this._indexCounts[store].get(oldBot) || 1) - 1)
        if (oldCount) this._indexCounts[store].set(oldBot, oldCount)
        else this._indexCounts[store].delete(oldBot)
      }
      this._indexCounts[store].set(bot, (this._indexCounts[store].get(bot) || 0) + 1)
    }
    this._data[store][key] = item
    if (this.type === 'level') {
      const order = this._indexCacheOrder[store]
      order.delete(key)
      order.set(key, true)
      while (order.size > INDEX_MEMORY_CACHE_MAX) {
        const oldest = order.keys().next().value
        order.delete(oldest)
        delete this._data[store][oldest]
      }
    }
  }

  _deleteIndexItem (store, key) {
    const item = this._data[store][key]
    if (!item) return
    const bot = String(item.self_id || '')
    if (this.type !== 'level') {
      const count = Math.max(0, (this._indexCounts[store].get(bot) || 1) - 1)
      if (count) this._indexCounts[store].set(bot, count)
      else this._indexCounts[store].delete(bot)
    }
    delete this._data[store][key]
    this._indexCacheOrder[store]?.delete(key)
  }

  _pruneIndexStore (store, max, selfId = '') {
    if (this.type === 'level') return []
    const prefix = store === 'messageIds' ? 'msg:' : 'localmsg:'
    const bots = selfId ? [String(selfId)] : [...this._indexCounts[store].keys()]
    const deletes = []
    for (const bot of bots) {
      if ((this._indexCounts[store].get(bot) || 0) <= max) continue
      const items = Object.entries(this._data[store])
        .filter(([, item]) => String(item?.self_id || '') === bot)
        .sort((a, b) => this._indexTime(a[1]) - this._indexTime(b[1]))
      for (const [key] of items.slice(0, Math.max(0, items.length - Math.floor(max * 0.9)))) {
        this._deleteIndexItem(store, key)
        deletes.push(`${prefix}${key}`)
      }
    }
    return deletes
  }

  _removeExpired (now = Date.now()) {
    const deletes = []
    for (const [key, item] of Object.entries(this._data.pendingComplaints)) {
      if (!this._isPendingExpired(item, now)) continue
      delete this._data.pendingComplaints[key]
      deletes.push(`pending:${key}`)
    }
    if (this.type === 'level') return deletes // Level index cleanup shares the index write queue.
    for (const [store, prefix] of [['messageIds', 'msg:'], ['localMessageIds', 'localmsg:']]) {
      for (const [key, item] of Object.entries(this._data[store])) {
        if (!this._isMessageIndexExpired(item, now)) continue
        this._deleteIndexItem(store, key)
        deletes.push(`${prefix}${key}`)
      }
    }
    return deletes
  }

  _prunePendingComplaints (pending = this._data.pendingComplaints, keep = '') {
    const partition = item => JSON.stringify([item?.self_id || '', item?.account_scope || ''])
    const selected = keep ? partition(pending[keep]) : undefined
    const buckets = new Map()
    for (const entry of Object.entries(pending)) {
      const [key, item] = entry, scope = partition(item)
      if (key === keep || (selected !== undefined && scope !== selected)) continue
      if (!buckets.has(scope)) buckets.set(scope, [])
      buckets.get(scope).push(entry)
    }
    const deletes = []
    for (const items of buckets.values()) {
      items.sort((a, b) => (Date.parse(b[1]?.created_at || '') || 0) - (Date.parse(a[1]?.created_at || '') || 0))
      for (const [key] of items.slice(PENDING_COMPLAINT_MAX_PER_BOT - Number(Boolean(keep)))) {
        delete pending[key]
        deletes.push(`pending:${key}`)
      }
    }
    return deletes
  }

  async _persistDeletes (keys) {
    const unique = [...new Set(keys)]
    if (!unique.length) return
    if (this.type === 'level' && this._db) await this._db.db.batch(unique.map(key => ({ type: 'del', key })))
    else this._scheduleSave()
  }

  _accountIndexRow (summary, key, item, delta) {
    if (!item) return
    const bot = String(item.self_id || '')
    if (bot) {
      // A concurrent change can arrive before its original snapshot row.
      const count = (summary.counts.get(bot) || 0) + delta
      if (count) summary.counts.set(bot, count)
      else summary.counts.delete(bot)
      if (count > summary.max) summary.overflow.add(bot)
      else summary.overflow.delete(bot)
    }
    if (delta < 0) return summary.expires.delete(key)
    const time = this._indexTime(item)
    const expires = Number(item.expire_at) > 0 ? Number(item.expire_at) : time > 0 ? time + MESSAGE_INDEX_TTL_MS : Infinity
    if (expires <= summary.start || expires > summary.fullAt) return
    if (summary.expires.size >= INDEX_EXPIRY_QUEUE_MAX) {
      // Reads still enforce TTL. Reconcile untracked rows at most hourly.
      summary.fullAt = Math.min(summary.fullAt, Math.max(summary.start + 3600000, expires))
      return
    }
    summary.expires.set(key, expires)
    summary.due = Math.min(summary.due, expires)
  }

  _trackIndexChange (key, previous, value) {
    const summary = this._levelIndexSummaries.get(key.startsWith('msg:') ? 'msg:' : 'localmsg:')
    if (!summary) return
    this._accountIndexRow(summary, key, previous, -1)
    this._accountIndexRow(summary, key, value, 1)
    if (value && (summary.overflow.size || summary.due < this._levelIndexCleanupAt || summary.fullAt < this._levelIndexCleanupAt)) {
      this._scheduleLevelIndexCleanup()
    }
  }

  async _pruneLevelOverflow (prefix, summary, now) {
    const selections = new Map(), batch = [], stats = this.indexCleanupStats
    const rows = this._indexRows(prefix, () => {
      for (const bot of summary.overflow) {
        selections.set(bot, overflowSelection(summary.counts.get(bot), Math.floor(summary.max * 0.9)))
      }
    })
    for await (const [key, value] of rows) {
      if (this._closing) return
      if (++stats.scanned % 512 === 0) await new Promise(resolve => setTimeout(resolve, 2))
      const bot = String(value?.self_id || ''), selection = selections.get(bot)
      if (!selection || this._isMessageIndexExpired(value, now)) continue
      const remove = selection.add({ key, time: this._indexTime(value), expireAt: Number(value.expire_at) || 0, selfId: bot })
      if (remove) batch.push(remove)
      if (batch.length >= INDEX_DELETE_BATCH_SIZE) stats.removed += await this._deleteIndexKeys(batch.splice(0))
    }
    for (const { remaining } of selections.values()) {
      for (const item of remaining) {
        if (this._closing) return
        batch.push(item)
        if (batch.length >= INDEX_DELETE_BATCH_SIZE) stats.removed += await this._deleteIndexKeys(batch.splice(0))
      }
    }
    if (batch.length) stats.removed += await this._deleteIndexKeys(batch)
  }

  async _cleanIndexPrefix (prefix, max, now) {
    const stats = this.indexCleanupStats, batch = []
    let summary = this._levelIndexSummaries.get(prefix)
    if (!summary || now >= summary.fullAt || summary.overflow.size) {
      stats.mode = '完整清理'
      summary = { max, counts: new Map(), overflow: new Set(), expires: new Map(), due: Infinity, start: now, fullAt: now + LEVEL_INDEX_CLEANUP_INTERVAL_MS }
      // Install the new counters at the snapshot boundary. Staged changes
      // then contribute exactly once even if their disk batch is retried.
      const rows = this._indexRows(prefix, () => this._levelIndexSummaries.set(prefix, summary))
      for await (const [key, value] of rows) {
        if (this._closing) return
        if (++stats.scanned % 512 === 0) await new Promise(resolve => setTimeout(resolve, 2))
        this._accountIndexRow(summary, key, value, 1)
        if (this._isMessageIndexExpired(value, now)) batch.push(key)
        if (batch.length >= INDEX_DELETE_BATCH_SIZE) stats.removed += await this._deleteExpiredIndexKeys(batch.splice(0), now)
      }
    } else if (now >= summary.due) {
      summary.due = Infinity
      for (const [key, expires] of summary.expires) {
        if (this._closing) return
        if (expires > now) { summary.due = Math.min(summary.due, expires); continue }
        summary.expires.delete(key)
        stats.scanned++
        batch.push(key)
        if (batch.length >= INDEX_DELETE_BATCH_SIZE) stats.removed += await this._deleteExpiredIndexKeys(batch.splice(0), now)
      }
    }
    if (batch.length) stats.removed += await this._deleteExpiredIndexKeys(batch, now)
    if (!this._closing && summary.overflow.size) await this._pruneLevelOverflow(prefix, summary, now)
  }

  async _cleanupLevelIndexes (now = Date.now()) {
    if (this.type !== 'level' || !this._db || this._closing) return
    if (this._levelIndexCleanupPromise) return this._levelIndexCleanupPromise
    clearTimeout(this._levelIndexCleanupTimer)
    this._levelIndexCleanupTimer = null
    const stats = this.indexCleanupStats
    Object.assign(stats, { running: true, started: Date.now(), lastAt: 0, failed: false, scanned: 0, removed: 0, mode: '增量清理' })
    this._levelIndexCleanupPromise = (async () => {
      for (const [prefix, max] of INDEX_LIMITS) {
        if (this._closing) break
        try { await this._cleanIndexPrefix(prefix, max, now) } catch (error) {
          this._levelIndexSummaries.delete(prefix)
          stats.failed = true
          throw error
        }
      }
    })().finally(() => {
      stats.running = false
      stats.lastAt = Date.now()
      this._levelIndexCleanupPromise = null
      this._scheduleLevelIndexCleanup()
    })
    return this._levelIndexCleanupPromise
  }

  _scheduleLevelIndexCleanup () {
    if (!this._ready || this._closing || this.type !== 'level' || !this._db || this._levelIndexCleanupPromise) return
    const now = Date.now()
    let at = now + LEVEL_INDEX_CLEANUP_INTERVAL_MS
    for (const prefix of INDEX_LIMITS.keys()) {
      const summary = this._levelIndexSummaries.get(prefix)
      if (!summary || summary.overflow.size) at = Math.min(at, now + INDEX_CLEANUP_DELAY_MS)
      if (summary) at = Math.min(at, summary.fullAt, Math.max(now + INDEX_CLEANUP_DELAY_MS, summary.due))
    }
    if (this._levelIndexCleanupTimer && this._levelIndexCleanupAt <= at) return
    clearTimeout(this._levelIndexCleanupTimer)
    this._levelIndexCleanupAt = at
    this._levelIndexCleanupTimer = setTimeout(() => {
      this._levelIndexCleanupTimer = null
      return this._cleanupLevelIndexes().catch(err => logger.error('[QQBot-Plugin] advancedWelcomeStore index cleanup error:', err))
    }, Math.max(0, at - now))
    this._levelIndexCleanupTimer.unref?.()
  }

  async _deleteIndexKeys (items = []) {
    return this._removeIndexCandidates(items, (current, item) =>
      String(current.self_id || '') === item.selfId && this._indexTime(current) === item.time && Number(current.expire_at || 0) === item.expireAt)
  }

  async _deleteExpiredIndexKeys (keys = [], now = Date.now()) {
    return this._removeIndexCandidates(new Set(keys), current => this._isMessageIndexExpired(current, now))
  }

  async _removeIndexCandidates (items, matches) {
    if (this.type !== 'level' || !this._db) return 0
    const deletes = []
    await this._updateIndex(async () => {
      const lookups = []
      for (const item of items) {
        const key = item.key || item
        const local = key.startsWith('localmsg:')
        const store = local ? 'localMessageIds' : 'messageIds', id = key.slice(local ? 9 : 4)
        lookups.push({ key, item, store, id })
      }
      // Keep staged changes authoritative. Fetch only disk candidates in one
      // bounded read while the index queue excludes renewals and new staging.
      const db = this._db.db
      const disk = db.getMany ? lookups.filter(({ key }) => !this._pendingIndexDeletes.has(key) &&
        !this._pendingIndexPuts.has(key) && !this._indexInFlight.has(key)) : []
      if (disk.length) {
        const values = await db.getMany(disk.map(row => row.key), { fillCache: false })
        for (const [i, row] of disk.entries()) row.value = values[i]
      }
      for (const row of lookups) {
        const { key, item, store, id } = row
        const current = Object.hasOwn(row, 'value') ? row.value : await this._readIndexItem(store, id)
        if (current && matches(current, item)) deletes.push({ key, store, id, current })
      }
      for (const { key, store, id, current } of deletes) {
        this._trackIndexChange(key, current, null)
        this._deleteIndexItem(store, id)
      }
      return { deletes: deletes.map(({ key }) => key) }
    })
    return deletes.length
  }

  _queueIndexAccess (readOrStage) {
    const task = this._indexAccess.then(readOrStage)
    this._indexAccess = task.catch(() => {})
    return task
  }

  async _updateIndex (stage) {
    // Serialize read/modify/stage, but release before the batched disk write.
    const { saved } = await this._queueIndexAccess(async () => {
      const { puts = [], deletes = [] } = await stage()
      return { saved: puts.length || deletes.length ? this._persistIndexBatch(puts, deletes) : undefined }
    })
    await saved
  }

  async _persistIndexBatch (puts = [], deletes = []) {
    if (this._sealed) throw Error('高级群欢迎存储已关闭')
    if (this.type !== 'level' || !this._db) {
      if (puts.length || deletes.length) this._scheduleSave()
      return
    }
    for (const item of puts) {
      const key = String(item.key)
      this._trackIndexChange(key, item.previous, item.value)
      this._pendingIndexPuts.set(key, { key, value: item.value })
      this._pendingIndexDeletes.delete(key)
    }
    for (const key of new Set(deletes.map(String))) {
      if (this._pendingIndexPuts.has(key)) this._pendingIndexPuts.delete(key)
      this._pendingIndexDeletes.add(key)
    }
    const keys = new Set([...puts.map(item => String(item.key)), ...deletes.map(String)])
    const promise = new Promise((resolve, reject) => this._indexWriteWaiters.push({ keys, resolve, reject }))
    if (this._indexWriteTimer || this._indexWritePromise) return promise
    this._indexWriteTimer = setTimeout(() => {
      this._indexWriteTimer = null
      this._flushIndexWrites().catch(err => logger.error('[QQBot-Plugin] advancedWelcomeStore index save error:', err))
    }, retryWriteDelay(this._indexWriteFailures))
    return promise
  }

  async _readIndexItem (store, key) {
    const dbKey = `${store === 'messageIds' ? 'msg:' : 'localmsg:'}${key}`
    if (this._pendingIndexDeletes.has(dbKey)) return null
    const pending = this._pendingIndexPuts.get(dbKey)
    if (pending) return pending.value
    if (this._indexInFlight.has(dbKey)) return this._indexInFlight.get(dbKey)
    const cached = this._data[store][key]
    if (cached) return cached
    if (this.type !== 'level' || !this._db) return null
    let item
    try {
      const db = this._db.db
      item = await (db.get ? db.get(dbKey) : this._db.get(dbKey))
    } catch (error) {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    }
    if (item && !this._isMessageIndexExpired(item)) this._setIndexItem(store, key, item)
    return item
  }

  async * _indexRows (prefix, onSnapshot) {
    // Capture the Level snapshot and all newer writes together. Release the
    // staging queue before expiry cleanup, which uses the same queue.
    const { rows, changes } = await this._queueIndexAccess(() => {
      const changes = new Map()
      for (const [key, value] of this._indexInFlight) if (key.startsWith(prefix)) changes.set(key, value)
      for (const [key, { value }] of this._pendingIndexPuts) if (key.startsWith(prefix)) changes.set(key, value)
      for (const key of this._pendingIndexDeletes) if (key.startsWith(prefix)) changes.set(key, undefined)
      onSnapshot?.()
      return { rows: this._db.db.iterator({ gte: prefix, lt: `${prefix}\uffff`, fillCache: false }), changes }
    })
    for await (const [key, value] of rows) if (!changes.has(String(key))) yield [String(key), value]
    for (const [key, value] of changes) if (value) yield [key, value, true]
  }

  async _forEachMessageIndex (visit) {
    if (this.type === 'level' && this._db) {
      let deletes = []
      for await (const [key, item, staged] of this._indexRows('msg:')) {
        if (this._isMessageIndexExpired(item)) {
          // A lookup must not await or modify an outstanding writer's batch.
          if (staged) continue
          deletes.push(String(key))
          if (deletes.length >= INDEX_DELETE_BATCH_SIZE) {
            await this._deleteExpiredIndexKeys(deletes)
            deletes = []
          }
          continue
        }
        if (!item?.index_lookup_only) await visit(item)
      }
      if (deletes.length) await this._deleteExpiredIndexKeys(deletes)
      return
    }
    for (const item of Object.values(this._data.messageIds)) if (!item?.index_lookup_only) await visit(item)
  }

  async _flushIndexWrites (drain = false) {
    if (this._indexWritePromise) return this._indexWritePromise
    if (!this._pendingIndexPuts.size && !this._pendingIndexDeletes.size) return
    // After a failure, keep one caller's atomic update separate from the
    // background retries. A bad index key must not poison the next message.
    const keys = !drain && this._indexWriteFailures && this._indexWriteWaiters[0]?.keys
    const waiters = []
    for (const waiter of this._indexWriteWaiters.splice(0)) {
      if (keys && [...waiter.keys].some(key => !keys.has(key) && (this._pendingIndexPuts.has(key) || this._pendingIndexDeletes.has(key)))) {
        this._indexWriteWaiters.push(waiter)
      } else waiters.push(waiter)
    }
    const puts = keys ? [...keys].map(key => this._pendingIndexPuts.get(key)).filter(Boolean) : [...this._pendingIndexPuts.values()]
    const deletes = keys ? [...keys].filter(key => this._pendingIndexDeletes.has(key)) : [...this._pendingIndexDeletes]
    for (const item of puts) this._pendingIndexPuts.delete(item.key)
    for (const key of deletes) this._pendingIndexDeletes.delete(key)
    const putKeys = new Set(puts.map(item => item.key))
    const operations = [
      ...puts.map(item => ({ type: 'put', key: item.key, value: item.value })),
      ...deletes.filter(key => !putKeys.has(key)).map(key => ({ type: 'del', key }))
    ]
    this._indexInFlight = new Map(operations.map(({ key, value }) => [key, value]))
    this._indexWritePromise = Promise.resolve().then(() => this._db.db.batch(operations)).then(() => {
      if (!keys || (!this._pendingIndexPuts.size && !this._pendingIndexDeletes.size)) this._indexWriteFailures = 0
      for (const waiter of waiters) waiter.resolve()
    }).catch(err => {
      this._indexWriteFailures++
      for (const item of puts) {
        if (!this._pendingIndexPuts.has(item.key) && !this._pendingIndexDeletes.has(item.key)) this._pendingIndexPuts.set(item.key, item)
      }
      for (const key of deletes) if (!this._pendingIndexPuts.has(key)) this._pendingIndexDeletes.add(key)
      for (const waiter of waiters) waiter.reject(err)
      throw err
    }).finally(() => {
      this._indexInFlight.clear()
      this._indexWritePromise = null
      if ((!this._closing || this._indexWriteWaiters.length) && (this._pendingIndexPuts.size || this._pendingIndexDeletes.size)) {
        this._indexWriteTimer = setTimeout(() => {
          this._indexWriteTimer = null
          this._flushIndexWrites().catch(err => logger.error('[QQBot-Plugin] advancedWelcomeStore index save error:', err))
        }, retryWriteDelay(this._indexWriteFailures))
      }
    })
    return this._indexWritePromise
  }

  _maybeCleanup () {
    const now = Date.now()
    if (now - this._lastCleanup < CLEANUP_INTERVAL_MS) return
    this._lastCleanup = now
    this._queueGroupWrite(() => this._persistDeletes(this._removeExpired(now)))
      .catch(err => logger.error('[QQBot-Plugin] advancedWelcomeStore cleanup error:', err))
  }

  _scheduleSave () {
    if (this._sealed) return
    if (this.type === 'level' && this._db) return
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      void this.flushJson().catch(err => logger.error('[QQBot-Plugin] advancedWelcomeStore JSON save error:', err))
    }, Math.max(1000, retryWriteDelay(this._jsonSaveFailures)))
  }

  async flushJson (durable = false, change) {
    if (this._saveTimer || durable) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      this._writeQueue = this._writeQueue.catch(() => {}).then(async () => {
        if (this._sealed) throw Error('高级群欢迎存储已关闭')
        const file = this._jsonPath()
        const tmp = `${file}.${process.pid}.${Date.now()}.${++this._writeSeq}.tmp`
        try {
          const data = change ? change.snapshot(this._data) : this._data
          await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', flush: durable })
          if (this._sealed) throw Error('高级群欢迎存储已关闭')
          change?.checkCurrent?.()
          await fs.promises.rename(tmp, file)
          if (change?.verify) await change.verify(file)
          this._jsonSaveFailures = 0
          this._jsonAuditCompactionPending = false
          change?.commit()
        } catch (err) {
          try { await fs.promises.unlink(tmp) } catch {}
          this._jsonSaveFailures++
          if (!this._closing && !this._saveTimer) this._scheduleSave()
          throw err
        }
      })
    }
    await this._writeQueue
  }

  async _save (key, value, durable = false) {
    if (this.type === 'level' && this._db) {
      if (durable) await this._db.db.put(key, value, { sync: true })
      else await this._db.set(key, value, 0)
    } else if (durable) await this.flushJson(true)
    else this._scheduleSave()
  }

  _groupKey (selfId, groupOpenid) { return `${selfId}:${groupOpenid}` }

  migrateLegacy (selfId, scope, runtime) {
    return importWelcome(this, selfId, scope, runtime, LEVEL_DATA_DIR)
  }

  _writeLegacyGroups (keys, write) {
    return this._queueGroupWrite(async () => {
      // Member, speech and send events update live objects before queuing I/O.
      // Hold only events touching this batch until its patches are published.
      const { promise, resolve } = Promise.withResolvers()
      this._legacyGroups = new Map(keys.map(key => [key, promise]))
      try { return await write() } finally {
        this._legacyGroups = null
        resolve()
      }
    })
  }

  // Older developer commands saved the complete adapter ID as a second row.
  // Gateway counters and complaints belong to the bare, case-sensitive ID.
  async _normalizeGroupSwitches (sep) {
    const changes = []
    let groups
    for (const [key, legacy] of Object.entries(this._data.groups)) {
      const id = legacy?.self_id, full = legacy?.group_openid
      if (!id || typeof full !== 'string' || !full.startsWith(`${id}${sep}`) || key !== this._groupKey(id, full)) continue
      const group = full.slice(`${id}${sep}`.length)
      if (!/^[a-f\d]{32}$/i.test(group)) continue
      const bare = this._groupKey(id, group), current = this._data.groups[bare]
      const next = current ? structuredClone(current) : { ...legacy, group_openid: group }
      if (current) {
        // Before scoped commands, the adapter-ID row carried the bare switch.
        // A newer re-enable must win over a previous automatic closure.
        if ((legacy.disabled || legacy.switch_time) && ((!current.disabled && !current.switch_time) ||
            Date.parse(legacy.switch_time) > (Date.parse(current.switch_time) || 0))) {
          for (const field of ['disabled', 'switch_time', 'switch_source', 'auto_disabled_reason']) {
            if (Object.hasOwn(legacy, field)) next[field] = legacy[field]
            else delete next[field]
          }
        }
        for (const [scope, setting] of Object.entries(legacy.switch_scopes || {})) {
          if (typeof setting?.disabled !== 'boolean') continue
          const saved = current.switch_scopes?.[scope]
          const time = Date.parse(setting.switch_time || legacy.updated_at) || 0
          if (saved && time <= (Date.parse(saved.switch_time || current.updated_at) || 0)) continue
          ;(next.switch_scopes ||= {})[scope] = setting
          // Re-enabling clears only automatic closures that predate the command.
          if (!setting.disabled) {
            if (Date.parse(next.error_switches?.[scope]?.switch_time) < time) delete next.error_switches[scope]
            if (Date.parse(next.complaint_scopes?.[scope]?.switch?.switch_time) < time) delete next.complaint_scopes[scope].switch
          }
          if (time > Date.parse(next.updated_at)) next.updated_at = setting.switch_time || legacy.updated_at
        }
      }
      groups ||= { ...this._data.groups }
      groups[bare] = next
      delete groups[key]
      changes.push({ type: 'put', key: `group:${bare}`, value: next }, { type: 'del', key: `group:${key}` })
    }
    if (!changes.length) return
    // Publish both halves together. A restart must never reapply an old toggle.
    const commit = () => { this._data.groups = groups }
    if (this.type === 'level') {
      await this._db.db.batch(changes, { sync: true })
      commit()
    } else await this.flushJson(true, { snapshot: data => ({ ...data, groups }), commit })
  }

  _defaultGroup (selfId, groupOpenid) {
    return {
      self_id: selfId,
      group_openid: groupOpenid,
      created_at: nowIso(),
      updated_at: nowIso(),
      disabled: false,
      join_count: 0,
      leave_count: 0,
      sent_count: 0,
      failed_count: 0,
      consecutive_failed_count: 0,
      last_failed_at: '',
      last_failed_reason: '',
      last_sent_at: '',
      last_sent_event_id: '',
      speech_since_sent: 0,
      full_message_active: false,
      full_message_create_count: 0,
      recent_message_ids: [],
      sent_times: [],
      joins: {},
      leaves: {},
      complaints: {},
      withdrawn_complaints: {}
    }
  }

  getGroup (selfId = '', groupOpenid = '', create = false) {
    if (!selfId || !groupOpenid) return null
    const key = this._groupKey(selfId, groupOpenid)
    let item = this._data.groups[key]
    if (!item && create) {
      item = this._defaultGroup(selfId, groupOpenid)
      this._data.groups[key] = item
    }
    return item || null
  }

  hasGroupScope (item, scope) {
    return Boolean(item && (!scope || item.member_scopes?.[scope] || item.delivery_scopes?.[scope] ||
      item.switch_scopes?.[scope] || item.error_switches?.[scope] || item.complaint_scopes?.[scope]))
  }

  getGroups (selfId = '', scope = '') {
    return Object.values(this._data.groups).filter(item => (!selfId || item.self_id === selfId) && this.hasGroupScope(item, scope))
  }

  getMemberCounts (item, scope) {
    const state = scope ? item?.member_scopes?.[scope] : item
    return { joined: Number(state?.join_count) || 0, left: Number(state?.leave_count) || 0 }
  }

  getGroupSwitch (item, scope) {
    if (!scope) return item
    const manual = item?.switch_scopes?.[scope]
    if (manual?.disabled) return manual
    return item?.complaint_scopes?.[scope]?.switch || item?.error_switches?.[scope] || manual || (item && { disabled: false })
  }

  async saveGroup (item, durable = false) {
    if (!item?.self_id || !item?.group_openid) return false
    item.updated_at = nowIso()
    const key = this._groupKey(item.self_id, item.group_openid)
    this._data.groups[key] = item
    await this._queueGroupWrite(() => this._save(`group:${key}`, this._data.groups[key], durable))
    return true
  }

  _queueGroupWork (task) {
    if (this._sealed) return Promise.reject(Error('高级群欢迎存储已关闭'))
    const work = this._groupWrites.catch(() => {}).then(task)
    this._groupWrites = work
    return work
  }

  _queueGroupWrite (write) {
    return this._queueGroupWork(async () => {
      await this._reconcileGroupChange()
      await this._reconcileComplaintWrite()
      return write()
    })
  }

  async _reconcileComplaintWrite () {
    if (!this._unverifiedComplaintWrite) return
    await this._unverifiedComplaintWrite.verify()
    this._unverifiedComplaintWrite = null
  }

  // Join the write queue, but never resubmit a change or settle an unrelated
  // delivery ledger entry just because someone opened a management page.
  reconcileWelcomeView (selfId, scope, { blacklist, group } = {}) {
    return this._queueGroupWork(() => {
      if (blacklist) {
        const pending = this._unverifiedComplaintWrite
        if (pending?.blacklist && pending.selfId === selfId && pending.scope === scope) return this._reconcileComplaintWrite()
      } else {
        const pending = this._unverifiedGroupChange
        if (pending?.item.self_id === selfId && pending.scope === scope && (!group || pending.item.group_openid === group)) return this._reconcileGroupChange()
      }
    })
  }

  isGroupChangeUnconfirmed (selfId, groupOpenid) {
    return this._unverifiedGroupChange?.key === this._groupKey(selfId, groupOpenid)
  }

  _readGroupValue (key) {
    return this._db.db.get(key).catch(error => {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    })
  }

  async _verifyComplaintWrite (write, operations, publish, context) {
    try { await write() } catch (error) {
      const read = () => Promise.all(operations.map(({ key }) => this._readGroupValue(key)))
      const saved = await read().catch(cause => {
        this._unverifiedComplaintWrite = { ...context, verify: async () => publish(await read()) }
        if (!context) throw cause // Preserve the delivery ledger's read error.
        throw this._unconfirmedWrite(error, cause)
      })
      publish(saved)
      if (operations.some(({ value }, index) => JSON.stringify(saved[index]) !== JSON.stringify(value))) throw error
      return
    }
    publish(operations.map(({ value }) => value))
  }

  _unconfirmedWrite (cause, readError) {
    return Object.assign(new Error(`欢迎设置或记录未确认：${readError.message}`, { cause }), { code: 'QQBOT_MANAGEMENT_UNCONFIRMED', readError })
  }

  async _reconcileGroupChange () {
    if (!this._unverifiedGroupChange) return
    const { key, item, fields, pendingKeys } = this._unverifiedGroupChange
    const [saved, ...codes] = await Promise.all([
      this._readGroupValue(`group:${key}`), ...pendingKeys.map(id => this._readGroupValue(`pending:${id}`))
    ])
    // Chat counters can advance in memory while a setting write is in flight.
    // Restore only the fields this transaction could have changed.
    if (saved) for (const field of fields) {
      if (Object.hasOwn(saved, field)) item[field] = saved[field]
      else delete item[field]
    }
    for (const [i, pendingKey] of pendingKeys.entries()) {
      const pending = codes[i]
      if (pending) this._data.pendingComplaints[pendingKey] = pending
      else delete this._data.pendingComplaints[pendingKey]
    }
    this._unverifiedGroupChange = null
  }

  _scheduleGroupSave (key) {
    if (this.type !== 'level' || !this._db) {
      this._scheduleSave()
      return Promise.resolve()
    }
    if (key) this._pendingGroupSaves.add(key)
    const promise = new Promise((resolve, reject) => this._groupSaveWaiters.push({ resolve, reject }))
    if (this._groupSaveTimer || this._groupSavePromise) return promise
    this._groupSaveTimer = setTimeout(() => {
      this._groupSaveTimer = null
      this._flushGroupSaves().catch(err => logger.error('[QQBot-Plugin] advancedWelcomeStore batch group save error:', err))
    }, retryWriteDelay(this._groupSaveFailures))
    return promise
  }

  async _flushGroupSaves () {
    if (this._groupSavePromise) return this._groupSavePromise
    if (!this._pendingGroupSaves.size) return
    const keys = [...this._pendingGroupSaves]
    const waiters = this._groupSaveWaiters.splice(0)
    this._pendingGroupSaves.clear()
    this._groupSavePromise = this._queueGroupWrite(async () => {
      const operations = keys
        .map(key => ({ key: `group:${key}`, value: this._data.groups[key] }))
        .filter(item => item.value)
        .map(item => ({ type: 'put', key: item.key, value: item.value }))
      if (operations.length) await this._db.db.batch(operations)
    }).then(() => {
      this._groupSaveFailures = 0
      for (const waiter of waiters) waiter.resolve()
    }).catch(err => {
      this._groupSaveFailures++
      for (const key of keys) this._pendingGroupSaves.add(key)
      for (const waiter of waiters) waiter.reject(err)
      throw err
    }).finally(() => {
      this._groupSavePromise = null
      if (!this._closing && this._pendingGroupSaves.size && !this._groupSaveTimer) {
        this._groupSaveTimer = setTimeout(() => {
          this._groupSaveTimer = null
          this._flushGroupSaves().catch(err => logger.error('[QQBot-Plugin] advancedWelcomeStore batch group save error:', err))
        }, retryWriteDelay(this._groupSaveFailures))
      }
    })
    return this._groupSavePromise
  }

  async setGroupDisabled (selfId = '', groupOpenid = '', disabled = false, source = '', { onlyIfChanged = false, scope = '', checkCurrent, withStatus = false } = {}) {
    return this._queueGroupWrite(async () => {
      checkCurrent?.()
      const previous = this.getGroup(selfId, groupOpenid)
      const state = this.getGroupSwitch(previous, scope)
      if (onlyIfChanged && Boolean(state?.disabled) === Boolean(disabled)) return null
      const existed = this.hasGroupScope(previous, scope)
      const item = previous || this.getGroup(selfId, groupOpenid, true)
      const updated_at = nowIso()
      const setting = { disabled: !!disabled, switch_time: updated_at, ...(source && { switch_source: source }) }
      const patch = scope ? { updated_at, switch_scopes: { ...item.switch_scopes, [scope]: setting } }
        : { updated_at, ...setting }
      if (!disabled && scope && item.error_switches?.[scope]) {
        patch.error_switches = { ...item.error_switches }
        delete patch.error_switches[scope]
      }
      if (!disabled && scope && item.complaint_scopes?.[scope]?.switch) {
        const complaints = { ...item.complaint_scopes[scope] }
        delete complaints.switch
        patch.complaint_scopes = { ...item.complaint_scopes, [scope]: complaints }
      }
      await this._commitGroupChange(item, patch, [], checkCurrent, scope)
      return withStatus ? { item, existed } : item
    })
  }

  _bumpWindow (bucket, date, amount = 1) {
    bucket.total = (Number(bucket.total) || 0) + amount
    bucket[dayKey(date)] = (Number(bucket[dayKey(date)]) || 0) + amount
    bucket[weekKey(date)] = (Number(bucket[weekKey(date)]) || 0) + amount
  }

  async recordMemberEvent (selfId = '', groupOpenid = '', type = 'join', timestamp = '', scope = '') {
    return this.recordMemberEvents(selfId, groupOpenid, [{ type, timestamp, scope }])
  }

  async recordMemberEvents (selfId, groupOpenid, events) {
    if (!events.length) return null
    const pending = this._legacyGroups?.get(this._groupKey(selfId, groupOpenid))
    if (pending) await pending
    const item = this.getGroup(selfId, groupOpenid, true)
    const checkpoints = new Map()
    for (const { type, timestamp, checkpoint, scope = checkpoint?.scope } of events) {
      addMemberCheckpoint(checkpoints, checkpoint)
      if (hasMemberCheckpoint(item.member_event_checkpoint, checkpoint)) continue
      const numeric = /^\d+$/.test(String(timestamp || '')) ? Number(timestamp) : NaN
      const date = new Date(Number.isFinite(numeric) ? (numeric < 10000000000 ? numeric * 1000 : numeric) : (timestamp || Date.now()))
      const safeDate = Number.isNaN(date.getTime()) ? new Date() : date
      const counts = scope ? ((item.member_scopes ||= {})[scope] ||= {}) : item
      if (type === 'leave') {
        counts.leave_count = (Number(counts.leave_count) || 0) + 1
        this._bumpWindow(counts.leaves ||= {}, safeDate)
      } else {
        counts.join_count = (Number(counts.join_count) || 0) + 1
        this._bumpWindow(counts.joins ||= {}, safeDate)
      }
    }
    if (checkpoints.size) item.member_event_checkpoint = saveMemberCheckpoints(item.member_event_checkpoint, checkpoints)
    await this.saveGroup(item, checkpoints.size > 0)
    return item
  }

  getDeliveryState (selfId, groupOpenid, scope) {
    const item = this.getGroup(selfId, groupOpenid)
    return scope ? item?.delivery_scopes?.[scope] : item
  }

  _deliveryState (item, scope) {
    if (!scope) return item
    item.delivery_scopes ||= {}
    return item.delivery_scopes[scope] ||= {}
  }

  _retainWelcomeActivity (key) {
    if (!key.startsWith('deliveryAudit:')) return
    try {
      const [scope, kind, group] = JSON.parse(key.slice('deliveryAudit:'.length))
      if (kind === 'advanced-welcome') this._damagedWelcomeGroups.add(this._groupKey(JSON.parse(scope)[0], group))
    } catch { this._damagedWelcomeGroups.add('*') }
  }

  _keepWelcomeActivity (key) {
    return this._welcomeActivityCounts.has(key) || this._keepUnregisteredActivity(key)
  }

  _keepUnregisteredActivity (key) {
    if (this._damagedWelcomeGroups.has(key) || this._damagedWelcomeGroups.has('*') || this._registrationInboxUnreadable) return true
    for (const group of this._missingWelcomeAuditIds.values()) if (group === key) return true
    for (const { origin } of this._ordinaryRegistrations.values()) {
      if (origin.welcome_event_id && this._groupKey(origin.self_id, origin.target_id) === key) return true
    }
    return false
  }

  _watchWelcomeActivity (selfId, group, delta) {
    const key = this._groupKey(selfId, group)
    const count = (this._welcomeActivityCounts.get(key) || 0) + delta
    if (count > 0) this._welcomeActivityCounts.set(key, count)
    else this._welcomeActivityCounts.delete(key)
  }

  async _releaseWelcomeActivity (selfId, group) {
    const key = this._groupKey(selfId, group)
    const item = this.getGroup(selfId, group)
    if (!item?.audit_activity || this._keepWelcomeActivity(key)) return
    const activity = item.audit_activity
    delete item.audit_activity
    if (!activity.speech_disk && !activity.failures_disk) return
    await this.saveGroup(item, true)
    const remove = this._activityDatabase().prepare('DELETE FROM activity WHERE series=?')
    for (const disk of [activity.speech_disk, activity.failures_disk]) if (disk) remove.run(disk.series)
  }

  async trackWelcomeAttempt (selfId, group, send, scope) {
    // The decision can precede the HTTP receipt. Keep event times from the
    // start of the request until every overlapping request/audit has ended.
    this._watchWelcomeActivity(selfId, group, 1)
    try { return await send() } finally {
      this._watchWelcomeActivity(selfId, group, -1)
      await this._releaseWelcomeActivity(selfId, group).catch(error => this.onAuditRecoveryError?.(error, selfId, scope))
    }
  }

  _activityDatabase () {
    if (this._sealed) throw Error('高级群欢迎存储已关闭')
    if (this._activityDb) return this._activityDb
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    fs.mkdirSync(JSON_DATA_DIR, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(JSON_DATA_DIR, 'welcome-activity.sqlite'))
    try {
      db.exec('CREATE TABLE IF NOT EXISTS activity (series TEXT, seq INTEGER, scope TEXT, at INTEGER, PRIMARY KEY(series,seq)) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS activity_time ON activity(series,at)')
    } catch (error) { db.close(); throw error }
    return this._activityDb = db
  }

  _recordWelcomeActivity (item, field, scope, at) {
    if (!this._keepWelcomeActivity(this._groupKey(item.self_id, item.group_openid))) return
    const activity = item.audit_activity ||= {}
    const entries = activity[field] ||= []
    if (entries.length >= 256) {
      const db = this._activityDatabase(), key = `${field}_disk`
      const disk = activity[key] || { series: randomUUID(), length: 0 }
      const put = db.prepare('INSERT OR REPLACE INTO activity VALUES (?,?,?,?)')
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const [i, [source, time]] of entries.entries()) put.run(disk.series, disk.length + i, source || '', time)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
      activity[key] = { series: disk.series, length: disk.length + entries.length }
      entries.length = 0
    }
    entries.push([scope, at])
  }

  _countWelcomeActivity (activity, field, since, scope) {
    const tail = countWelcomeActivity(activity?.[field], since, scope), disk = activity?.[`${field}_disk`]
    if (!disk) return tail
    const db = this._activityDatabase()
    const where = scope === undefined ? '' : ' AND scope=?'
    if (db.prepare('SELECT count(*) AS n FROM activity WHERE series=? AND seq>=0 AND seq<?').get(disk.series, disk.length).n !== disk.length) throw new Error('欢迎审核活动明细缺失，暂缓结算')
    const row = db.prepare(`SELECT count(*) AS n FROM activity WHERE series=? AND seq<? AND at>=?${where}`).get(disk.series, disk.length, since, ...(scope === undefined ? [] : [scope]))
    return tail + row.n
  }

  async recordSpeech (selfId = '', groupOpenid = '', messageId = '', fullMessageCreate = false, scope = '', receivedAt = Date.now(), durable = false, deliveryKey) {
    if (!selfId || !groupOpenid || fullMessageCreate !== true) return false
    const pending = this._legacyGroups?.get(this._groupKey(selfId, groupOpenid))
    if (pending) await pending
    const item = this.getGroup(selfId, groupOpenid, true)
    const scoped = this._deliveryState(item, scope)
    if ((deliveryKey && item.speech_receipts?.[deliveryKey]) || (messageId && scoped.recent_message_ids?.includes(messageId))) {
      if (deliveryKey) {
        (item.speech_receipts ||= {})[deliveryKey] = true
        if (durable) await this.saveGroup(item, true)
      }
      return false
    }
    this._recordWelcomeActivity(item, 'speech', scope, receivedAt)
    for (const state of scope ? [item, scoped] : [item]) {
      state.full_message_active = true
      state.full_message_create_count = (Number(state.full_message_create_count) || 0) + 1
      if (messageId) state.recent_message_ids = [...(state.recent_message_ids || []).slice(-19), messageId]
      if (!(receivedAt < Date.parse(state.last_sent_at))) state.speech_since_sent = (Number(state.speech_since_sent) || 0) + 1
    }
    if (deliveryKey) (item.speech_receipts ||= {})[deliveryKey] = true
    if (durable) await this.saveGroup(item, true)
    else if (!deliveryKey) await this._scheduleGroupSave(this._groupKey(selfId, groupOpenid))
    return true
  }

  forgetSpeechReceipt (selfId, group, key) {
    const receipts = this.getGroup(selfId, group)?.speech_receipts
    if (receipts) delete receipts[key]
  }

  getSentWindowCounts (selfId = '', groupOpenid = '', now = Date.now(), scope = '', includePending = false) {
    const item = this.getDeliveryState(selfId, groupOpenid, scope) || {}
    const times = welcomeSendTimes(item).filter(time => time <= now)
    const held = includePending ? this.pendingWelcomeCount(selfId, groupOpenid, scope) : 0
    const countSince = ms => held + times.filter(time => now - time < ms).length
    const shifted = now + 8 * 3600000
    const startOfDay = Math.floor(shifted / 86400000) * 86400000 - 8 * 3600000
    const daysSinceMonday = (new Date(shifted).getUTCDay() + 6) % 7
    const startOfWeek = startOfDay - daysSinceMonday * 86400000
    return {
      total: (Number(item.sent_count) || 0) + held,
      day: held + times.filter(time => time >= startOfDay).length,
      week: held + times.filter(time => time >= startOfWeek).length,
      hour5: countSince(5 * 60 * 60 * 1000),
      hour1: countSince(60 * 60 * 1000),
      min5: countSince(5 * 60 * 1000),
      min1: countSince(60 * 1000)
    }
  }

  async recordSendSuccess (selfId = '', groupOpenid = '', eventId = '', scope = '') {
    const pending = this._legacyGroups?.get(this._groupKey(selfId, groupOpenid))
    if (pending) await pending
    const item = this.getGroup(selfId, groupOpenid, true)
    const scoped = this._deliveryState(item, scope)
    const last = scope ? scoped.last_sent_event_id || item.last_sent_events?.[scope] : item.last_sent_event_id
    if (eventId && last === eventId) return this.saveGroup(item, true)
    const now = Date.now()
    for (const state of scope ? [item, scoped] : [item]) {
      state.sent_times = welcomeSendTimes(state).filter(time => now - time < 31 * 86400000)
      state.sent_count = (Number(state.sent_count) || 0) + 1
      if (state === scoped) state.consecutive_failed_count = 0
      state.last_sent_at = new Date(now).toISOString()
      state.last_sent_event_id = eventId || ''
      state.speech_since_sent = 0
      state.sent_times.push(now)
    }
    await this.saveGroup(item, true)
    return item
  }

  async recordSendFailure (selfId = '', groupOpenid = '', reason = '', count = true, scope = '') {
    const pending = this._legacyGroups?.get(this._groupKey(selfId, groupOpenid))
    if (pending) await pending
    const item = this.getGroup(selfId, groupOpenid, true)
    const state = this._deliveryState(item, scope)
    const failedAt = nowIso()
    state.last_counted_failure_at ??= state.consecutive_failed_count > 0 ? state.last_failed_at || '' : ''
    if (count) {
      state.last_counted_failure_at = failedAt
      this._recordWelcomeActivity(item, 'failures', scope, Date.parse(failedAt))
      state.failed_count = (Number(state.failed_count) || 0) + 1
      state.consecutive_failed_count = (Number(state.consecutive_failed_count) || 0) + 1
    }
    state.last_failed_at = failedAt
    state.last_failed_reason = String(reason || '发送失败').slice(0, 300)
    await this.saveGroup(item)
    return item
  }

  async autoDisableGroup (selfId = '', groupOpenid = '', reason = '', scope = '', canDisable = () => true) {
    return this._queueGroupWrite(async () => {
      const item = this.getGroup(selfId, groupOpenid, true)
      if (!canDisable() || this.getGroupSwitch(item, scope)?.disabled) return item
      const state = this._autoDisablePatch(reason)
      const patch = scope ? { error_switches: { ...item.error_switches, [scope]: state } } : state
      const cancelled = new Error('欢迎自动关闭条件已变化')
      try {
        await this._commitGroupChange(item, { ...patch, updated_at: nowIso() }, [], () => {
          if (!canDisable()) throw cancelled
        }, scope)
      } catch (error) {
        if (error !== cancelled) throw error
      }
      return item
    })
  }

  _deliveryAuditKey ({ account_scope, kind, target_id, event_id, part_id }) {
    const key = [account_scope, kind, target_id, event_id]
    if (part_id !== undefined) key.push(part_id)
    return `deliveryAudit:${JSON.stringify(key)}`
  }

  async getDeliveryAudit (origin) {
    const key = this._deliveryAuditKey(origin)
    const row = await this._auditValue('deliveryAudits', key)
    if (row || this._auditOriginType(origin) !== 'user') return row
    const canonical = this._deliveryAuditKey({ ...origin, target_id: canonicalTarget(origin.target_id, 'user') })
    const alias = this._privateAuditKeys.get(canonical) || canonical
    if (alias !== key) {
      const other = await this._auditValue('deliveryAudits', alias)
      if (other && this._auditOriginType(other) === 'user') return other
    }
  }

  _decisionKey (selfId, scope, auditId, target, type) { return `auditDecision:${JSON.stringify(target ? [selfId, scope, auditId, target, type || ''] : [selfId, scope, auditId])}` }

  _auditOriginType (origin) {
    if (origin.type) return origin.type
    if (origin.kind === 'chat-message') return origin.part_id
    if (['advanced-welcome', 'ws-business-probe', 'group-icebreaker', 'group-proactive'].includes(origin.kind)) return 'group'
    if (['friend-icebreaker', 'recall-send'].includes(origin.kind)) return 'user'
  }

  _loadAuditRecord (key, row) {
    // Keep the original keys for validation and updates, including pre-existing
    // mixed-case receipts. Only private OpenIDs have equivalent spellings.
    const target = canonicalTarget(row.target_id, this._auditOriginType(row))
    if (target !== row.target_id) {
      const canonical = key.startsWith('auditDecision:')
        ? this._decisionKey(row.self_id, row.account_scope, row.audit_id, target, row.type)
        : this._deliveryAuditKey({ ...row, target_id: target })
      this._privateAuditKeys.set(canonical, key)
    }
    if (row.status === 'pending' && !(typeof row.audit_id === 'string' && row.audit_id.trim())) {
      if (row.kind === 'advanced-welcome') this._missingWelcomeAuditIds.set(key, this._groupKey(row.self_id, row.target_id))
      this.onAuditRecoveryError?.(new Error('待审核投递缺少审核 ID，等待原始回执补全'), row.self_id, row.account_scope)
      return
    }
    this._missingWelcomeAuditIds.delete(key)
    if (key.startsWith('auditDecision:')) {
      // 只索引已由私信投递证明的另一目标字段，保留首次决定的物理键和原始帧。
      const alternate = row.type === 'direct' ? row.bound_channel_id : row.type === 'channel' && row.bound_target_id
      if (alternate) {
        const alias = this._decisionKey(row.self_id, row.account_scope, row.audit_id, alternate, row.type === 'direct' ? 'channel' : 'direct')
        const prior = this._directAuditAliases.get(alias)
        this._directAuditAliases.set(alias, prior === undefined || prior === key ? key : null)
      }
      if (row.notice_pending && row.applied) this._pendingAuditNotices.set(key, row)
      else this._pendingAuditNotices.delete(key)
      if (!row.applied) this._unfinishedAuditDecisions.set(key, row)
      else this._unfinishedAuditDecisions.delete(key)
      return
    }
    if (['chat-message', 'outbound-dau', 'inbound-dau', 'file-recall'].includes(row.kind)) {
      if (row.kind === 'chat-message' && row.status === 'passed' && row.message_id && ['channel', 'direct'].includes(row.type)) {
        this.recordChannelRefs?.(row)
      }
      if (row.status === 'passed' && row.message_id && row.recall_time > 0) {
        if (row.recalled || row.recall_failure) {
          clearTimeout(this._fileRecalls.get(key)?.timer)
          this._fileRecalls.delete(key)
        } else if (!this._fileRecalls.has(key)) {
          const due = Date.parse(row.decision_time) + row.recall_time * 1000
          if (Number.isFinite(due)) {
            const task = { due, selfId: row.self_id, scope: row.account_scope }
            this._fileRecalls.set(key, task)
            this._scheduleFileRecall(key, task)
          }
        }
      }
      if (row.status === 'passed' && (row.button_ids?.length || row.media_urls?.length || !row.history_saved || row.indexes_pending || (row.dau_enabled && !row.dau_saved))) {
        // Keep concurrent recovery on the same in-flight material update.
        if (!this._unfinishedDeliveries.has(key)) this._unfinishedDeliveries.set(key, { scope: row.account_scope, audit: row.audit_id, selfId: row.self_id })
      } else this._unfinishedDeliveries.delete(key)
    }
    const decisionKey = this._decisionKey(row.self_id, row.account_scope, row.audit_id)
    let entries = this._pendingAuditOrigins.get(decisionKey)
    const pending = row.status === 'pending'
    if (pending === Boolean(entries?.has(key))) return
    if (pending) {
      if (!entries) this._pendingAuditOrigins.set(decisionKey, entries = new Set())
      entries.add(key)
    } else {
      entries.delete(key)
      if (!entries.size) this._pendingAuditOrigins.delete(decisionKey)
    }
    if (row.kind === 'advanced-welcome') {
      this._watchWelcomeActivity(row.self_id, row.target_id, pending ? 1 : -1)
      const group = JSON.stringify([row.self_id, row.target_id, row.account_scope])
      const count = (this._pendingWelcomeCounts.get(group) || 0) + (pending ? 1 : -1)
      if (count) this._pendingWelcomeCounts.set(group, count)
      else this._pendingWelcomeCounts.delete(group)
    }
  }

  pendingWelcomeCount (selfId, target, scope) {
    let count = this._pendingWelcomeCounts.get(JSON.stringify([selfId, target, scope])) || 0
    // A wire receipt may be waiting in the inbox for the ledger to recover.
    for (const { origin, auditId } of this._ordinaryRegistrations.values()) {
      if (!origin.welcome_event_id || origin.self_id !== selfId || origin.account_scope !== scope || origin.target_id !== target) continue
      const taskKey = this._deliveryAuditKey({ account_scope: scope, kind: 'advanced-welcome', target_id: target, event_id: origin.welcome_event_id })
      if (!this._pendingAuditOrigins.get(this._decisionKey(selfId, scope, auditId))?.has(taskKey)) count++
    }
    return count
  }

  _scheduleFileRecall (key, task, retryDelay = 0) {
    if (!this._ready || this._closing || task.timer || task.running) return
    const delay = Math.min(2147483647, Math.max(task.due - Date.now(), retryDelay))
    task.timer = setTimeout(() => {
      task.timer = null
      if (Date.now() < task.due) return this._scheduleFileRecall(key, task)
      task.running = this._recallFile(key, task, true).catch(error => this.onAuditRecoveryError?.(error, task.selfId, task.scope)).finally(() => {
        task.running = null
        if (this._fileRecalls.get(key) === task) this._scheduleFileRecall(key, task, 30000)
      })
    }, delay)
    task.timer.unref?.()
  }

  async _recallFile (key, task, scheduled = false) {
    const row = await this._auditValue('deliveryAudits', key)
    if (row?.status !== 'passed' || row.recalled || row.recall_failure) {
      this._fileRecalls.delete(key)
      return
    }
    // Keep the network request outside the ledger queue. Remember success while
    // retrying its checkpoint, and merge with the latest history/DAU flags.
    if (!task.outcome) {
      const result = await this.recallFile(row, scheduled)
      // Fix the attempt number before writing: a lost acknowledgement must
      // never turn a second local save into a second HTTP attempt.
      task.outcome = !result?.retry_failure ? result : result.recall_attempts >= 2 || row.recall_attempts
        ? { recall_failure: result.retry_failure, recall_attempts: 2 } : { recall_attempts: 1 }
    }
    if (task.outcome) await this._queueGroupWrite(async () => {
      const latest = await this._auditValue('deliveryAudits', key)
      await this._writeAuditValue('deliveryAudits', key, { ...latest, ...(task.outcome === true ? { recalled: true } : task.outcome) })
      if (task.outcome.recall_attempts === 1 && !task.outcome.recalled && !task.outcome.recall_failure) task.outcome = null
    })
  }

  _checkedAuditRow (key, row) {
    const decision = key.startsWith('auditDecision:')
    if (!row || typeof row !== 'object' || !row.self_id || !row.account_scope || (decision
      ? !['passed', 'rejected'].includes(row.status) || !row.audit_id || key !== this._decisionKey(row.self_id, row.account_scope, row.audit_id, row.target_id, row.type)
      : !row.kind || !['pending', 'passed', 'rejected'].includes(row.status) || key !== this._deliveryAuditKey(row))) {
      throw new Error(`审核账本记录无效，已保留原记录 (${key})`)
    }
    return row
  }

  _auditValue (table, key) {
    const check = row => row === undefined ? undefined : this._checkedAuditRow(key, row)
    return this.type === 'level' && this._db ? this._readGroupValue(key).then(check) : check(this._data[table]?.[key])
  }

  async _targetedDecision (selfId, scope, auditId, target, type) {
    const key = this._decisionKey(selfId, scope, auditId, target, type)
    const row = await this._auditValue('auditDecisions', key)
    if (row?.paired_key) return this._auditValue('auditDecisions', row.paired_key)
    if (row || type !== 'user') return row
    const canonical = this._decisionKey(selfId, scope, auditId, canonicalTarget(target, type), type)
    const alias = this._privateAuditKeys.get(canonical) || canonical
    if (alias !== key) return this._auditValue('auditDecisions', alias)
  }

  async getAuditDecision (selfId, scope, auditId, target, type, guildId) {
    if (!scope || !auditId) return
    if (target) {
      let match
      for (const name of type ? [type] : ['group', 'user', 'channel', 'direct']) {
        const decision = await this._targetedDecision(selfId, scope, auditId, target, name)
        if (decision && match) return
        if (decision) match = decision
      }
      if (match) return match
    }
    const saved = await this._auditValue('auditDecisions', this._decisionKey(selfId, scope, auditId))
    // 私信回执按 guild_id 绑定，后续审核帧则可能按 channel_id 定位。
    if (type === 'channel' && target && saved?.bound_type === 'direct') {
      // 只有频道号时必须命中首次绑定的频道，不能推断旧回执缺失的频道号。
      if (guildId && saved.bound_target_id !== guildId) return
      if (saved.bound_channel_id ? saved.bound_channel_id === target : guildId) return saved
    }
    if (!target || (saved?.bound_target_id && (!type || type === saved.bound_type) &&
      canonicalTarget(saved.bound_target_id, saved.bound_type) === canonicalTarget(target, saved.bound_type))) return saved
  }

  async _bindAuditDecision (key, incoming) {
    if (incoming.target_id && !['direct', 'channel'].includes(incoming.type)) return incoming
    let binding, channelId
    for (const origin of this._pendingAuditOrigins.get(key) || []) {
      const row = await this._auditValue('deliveryAudits', origin)
      const type = this._auditOriginType(row)
      if (incoming.type === 'channel') {
        if (type === 'channel' && row.target_id === incoming.target_id) return incoming
        if (type !== 'direct' || row.channel_id !== incoming.target_id ||
            (incoming.raw?.d?.guild_id && row.target_id !== incoming.raw.d.guild_id)) continue
      } else if (incoming.target_id && (type !== 'direct' || row.target_id !== incoming.target_id)) continue
      if (!type || !row.target_id || (binding && (binding.bound_type !== type || canonicalTarget(binding.bound_target_id, type) !== canonicalTarget(row.target_id, type)))) return incoming
      binding = { bound_target_id: row.target_id, bound_type: type }
      if (type === 'direct' && row.channel_id) {
        if (channelId && channelId !== row.channel_id) return incoming
        channelId = row.channel_id
      }
    }
    if (!binding) return incoming
    if (incoming.type === 'channel') return { ...incoming, ...binding, bound_channel_id: channelId }
    if (incoming.target_id) return channelId ? { ...incoming, bound_channel_id: channelId } : incoming
    // A scoped decision may have already removed a different target from the pending set.
    const prefix = key.slice(0, -1) + ','
    const keys = this.type === 'level' && this._db ? this._db.db.keys({ gte: prefix, lt: `${prefix}\uffff`, limit: 1 }) : Object.keys(this._data.auditDecisions || {})
    for await (const name of keys) if (name.startsWith(prefix)) return incoming
    return { ...incoming, ...binding, ...(channelId && { bound_channel_id: channelId }) }
  }

  // Two early frames can name opposite ends of a DM. Preserve each decision
  // independently, deferring only the second notification until a receipt
  // identifies the pair. An unrelated notice remains recoverable on timeout.
  async _earlyAuditPeers (incoming) {
    const { self_id, account_scope, audit_id, type } = incoming
    if (!['channel', 'direct'].includes(type) || incoming.bound_channel_id || incoming.bound_target_id) return
    const base = this._decisionKey(self_id, account_scope, audit_id)
    // Unrelated destinations can share an audit ID. Only a pending receipt
    // for this endpoint rules out treating it as an early frame. Ambiguous
    // and legacy receipts may lack the binding fields checked above.
    for (const origin of this._pendingAuditOrigins.get(base) || []) {
      const row = await this._auditValue('deliveryAudits', origin)
      const route = this._auditOriginType(row)
      if (route === type && row.target_id === incoming.target_id) return
      if (type === 'channel' && route === 'direct' && row.channel_id === incoming.target_id &&
          (!incoming.raw?.d?.guild_id || row.target_id === incoming.raw.d.guild_id)) return
    }
    const prefix = base.slice(0, -1) + ','
    const keys = this.type === 'level' && this._db ? this._db.db.keys({ gte: prefix, lt: `${prefix}\uffff` })
      : Object.keys(this._data.auditDecisions || {}).filter(key => key.startsWith(prefix))
    const peers = []
    for await (const key of keys) {
      if (!key.startsWith(prefix) || this._auditCompactions.has(key)) continue
      const other = await this._auditValue('auditDecisions', key)
      if (other?.type !== (type === 'direct' ? 'channel' : 'direct') || other.paired_key || other.bound_channel_id || other.bound_target_id) continue
      const guild = (type === 'channel' ? incoming : other).raw?.d?.guild_id
      if (guild && guild !== (type === 'direct' ? incoming : other).target_id) continue
      // Keep arrival order evidence even when several sessions are possible.
      // Only the eventual delivery receipt can select a counterpart.
      peers.push(key)
    }
    return peers
  }

  async _pairEarlyAudit (row, channelKey, channel) {
    const { self_id, account_scope, audit_id, target_id } = row
    const directKey = this._decisionKey(self_id, account_scope, audit_id, target_id, 'direct')
    const direct = await this._auditValue('auditDecisions', directKey)
    if (!direct || direct.bound_channel_id || channel.bound_target_id || direct.paired_key) return
    const follows = (decision, key) => decision.earlier_peer === key || decision.earlier_peers?.includes(key)
    const directFirst = follows(channel, directKey)
    if (!directFirst && !follows(direct, channelKey)) return
    const base = this._decisionKey(self_id, account_scope, audit_id)
    const guild = await this._bindAuditDecision(base, direct), route = await this._bindAuditDecision(base, channel)
    if (guild.bound_channel_id !== row.channel_id || route.bound_target_id !== target_id) return
    const [first, second, key, alias] = directFirst ? [guild, channel, directKey, channelKey] : [route, direct, channelKey, directKey]
    // Atomic alias and original writes keep the original raw frame on both
    // physical keys and prevent recovery dispatching the superseded notice.
    await this._writeAuditValue('auditDecisions', key, first, undefined, { type: 'put', key: alias,
      value: { ...second, paired_key: key, applied: true, notice_pending: false } })
    globalThis.Bot?.makeLog?.('info', '频道私信发送回执已确认审核关联，沿用首次决定', self_id)
    return first
  }

  async _originAuditDecision (row) {
    const { self_id: selfId, account_scope: scope, audit_id: auditId, target_id: target } = row
    const type = this._auditOriginType(row)
    if (type !== 'direct') return this.getAuditDecision(selfId, scope, auditId, target, type)
    // /dms uses the DM guild ID. Its audit event can identify the channel instead.
    if (row.channel_id) {
      const key = this._decisionKey(selfId, scope, auditId, row.channel_id, 'channel')
      const decision = await this._targetedDecision(selfId, scope, auditId, row.channel_id, 'channel')
      const guild = decision?.bound_target_id || decision?.raw?.d?.guild_id
      if (decision?.type === 'direct') {
        if (decision.target_id === target && decision.bound_channel_id === row.channel_id) return decision
      } else if (decision && (!guild || guild === target)) return await this._pairEarlyAudit(row, key, decision) || decision
    } else {
      // Older registrations contain just the guild. Only an explicit guild in
      // the original decision supplies the missing link to its channel.
      const prefix = this._decisionKey(selfId, scope, auditId).slice(0, -1) + ','
      const keys = this.type === 'level' && this._db
        ? this._db.db.keys({ gte: prefix, lt: `${prefix}\uffff` })
        : Object.keys(this._data.auditDecisions || {})
      for await (const key of keys) {
        if (!key.startsWith(prefix) || this._auditCompactions.has(key)) continue
        const decision = await this._auditValue('auditDecisions', key)
        if (decision?.type === 'channel' && decision.raw?.d?.guild_id === target) return decision
      }
    }
    const saved = await this.getAuditDecision(selfId, scope, auditId, target, type)
    if (!row.channel_id || !saved?.bound_channel_id || saved.bound_channel_id === row.channel_id) return saved
  }

  async _writeAuditValue (table, key, value, group, linked) {
    const publish = () => {
      group?.commit()
      this._loadAuditRecord(key, value)
      if (linked) this._loadAuditRecord(linked.key, linked.value)
    }
    if (this.type === 'level' && this._db) {
      const db = this._db.db
      const entry = { type: 'put', key, value }
      const write = () => {
        if (linked) return db.batch([entry, linked], { sync: true })
        if (group) return db.batch([entry, { type: 'put', key: `group:${group.key}`, value: group.snapshot() }], { sync: true })
        return db.put(key, value, { sync: true })
      }
      // The ledger and group are one Level batch. A lost acknowledgement can
      // be verified by its ledger entry before permitting another group write.
      if (!group) {
        // A ledger-only put can be retried from the row. An unreadable key
        // must not install a verification barrier on unrelated group writes.
        try { await write() } catch (error) {
          const saved = await this._readGroupValue(key)
          if (JSON.stringify(saved) !== JSON.stringify(value)) throw error
        }
        publish()
      } else await this._verifyComplaintWrite(write, [entry], ([saved]) => {
        if (saved === value || JSON.stringify(saved) === JSON.stringify(value)) publish()
      })
    } else await this.flushJson(true, {
      snapshot: data => ({ ...data, [table]: { ...data[table], [key]: value, ...(linked && { [linked.key]: linked.value }) }, ...(group && { groups: { ...data.groups, [group.key]: group.snapshot() } }) }),
      checkCurrent: group?.checkCurrent,
      commit: () => {
        (this._data[table] ||= {})[key] = value
        if (linked) this._data[table][linked.key] = linked.value
        publish()
      }
    })
  }

  _welcomeAuditChange (row, decision) {
    const scope = row.account_scope, item = this.getGroup(row.self_id, row.target_id, true)
    const at = Date.parse(decision.time), passed = decision.status === 'passed'
    const key = this._groupKey(row.self_id, row.target_id)
    const rejectionCount = () => (Number(item.delivery_scopes?.[scope]?.consecutive_failed_count) || 0) + 1
    const shouldDisable = () => {
      const limit = this.getErrorAutoCloseThreshold?.(row.self_id, scope)
      const state = this.getGroupSwitch(item, scope)
      return limit > 0 && rejectionCount() >= limit && !state?.disabled &&
        !(Date.parse(state?.switch_time) > at) && !(Date.parse(item.delivery_scopes?.[scope]?.last_sent_at) >= at)
    }
    let disabled
    const change = group => {
      const scoped = this._deliveryState(group, scope)
      const releaseActivity = this._welcomeActivityCounts.get(key) === 1 && !this._keepUnregisteredActivity(key)
      if (passed) {
        for (const state of scope ? [group, scoped] : [group]) {
          state.sent_times = [...welcomeSendTimes(state).filter(t => Date.now() - t < 31 * 86400000), at]
          state.sent_count = (Number(state.sent_count) || 0) + 1
          if (!(Date.parse(state.last_sent_at) > at)) {
            state.last_sent_at = decision.time
            state.last_sent_event_id = row.event_id
            state.speech_since_sent = this._countWelcomeActivity(group.audit_activity, 'speech', at, state === group ? undefined : scope)
            if (state === scoped) {
              const countedAt = state.last_counted_failure_at ?? state.last_failed_at
              if (group.audit_activity?.failures || group.audit_activity?.failures_disk || !(Date.parse(countedAt) > at)) {
                state.consecutive_failed_count = this._countWelcomeActivity(group.audit_activity, 'failures', at + 1, scope)
              }
            }
          }
        }
      } else {
        scoped.failed_count = (Number(scoped.failed_count) || 0) + 1
        if (!(Date.parse(scoped.last_counted_failure_at) > at)) scoped.last_counted_failure_at = decision.time
        if (!(Date.parse(scoped.last_sent_at) >= at)) scoped.consecutive_failed_count = (Number(scoped.consecutive_failed_count) || 0) + 1
        if (!releaseActivity) this._recordWelcomeActivity(group, 'failures', scope, at)
        if (!(Date.parse(scoped.last_failed_at) > at)) {
          scoped.last_failed_at = decision.time
          scoped.last_failed_reason = '消息审核未通过'
        }
        if (disabled) (group.error_switches ||= {})[scope] = disabled
      }
      if (releaseActivity) delete group.audit_activity
      return group
    }
    return {
      key,
      snapshot: () => {
        if (!passed && shouldDisable()) disabled = this._autoDisablePatch(`连续错误${rejectionCount()}次自动关闭: 消息审核未通过`)
        return change(structuredClone(item))
      },
      checkCurrent: () => {
        if (!passed && Boolean(disabled) !== shouldDisable()) throw new Error('欢迎自动关闭条件已变化，等待重新结算')
      },
      commit: () => change(item)
    }
  }

  async _bindDeliveryButtons (key, row) {
    if (row.kind !== 'chat-message' || row.status !== 'passed' || !row.button_ids?.length || !row.message_id) return row
    // Only live, unbound callbacks in the sending account accept this ID.
    await this.recordButtonMessage?.(row, row.message_id)
    const { button_ids, ...bound } = row
    await this._writeAuditValue('deliveryAudits', key, bound)
    return bound
  }

  async _applyDeliveryDecision (key, row) {
    // A terminal put can reach Level even if both its acknowledgement and
    // verification read failed. Rebuild work from the durable row on replay.
    if (row.status !== 'pending') {
      this._loadAuditRecord(key, row)
      return this._bindDeliveryButtons(key, row)
    }
    const decision = await this._originAuditDecision(row)
    if (!decision) return row
    // 审核可能早于发送回执。此时才有证据把私信会话和频道关联起来。
    // 在投递转为终态前补写原决定，失败时仍可从待处理投递重试。
    if (this._auditOriginType(row) === 'direct' && row.channel_id && decision.target_id &&
        ((decision.type === 'direct' && !decision.bound_channel_id) || (decision.type === 'channel' && !decision.bound_target_id))) {
      const { self_id, account_scope, audit_id } = row
      const bound = await this._bindAuditDecision(this._decisionKey(self_id, account_scope, audit_id), decision)
      if (bound !== decision) {
        const original = this._decisionKey(self_id, account_scope, audit_id, decision.target_id, decision.type)
        await this._writeAuditValue('auditDecisions', original, bound)
      }
    }
    const updated = compactChatAudit({ ...row, status: decision.status, audit_event: decision.raw, decision_time: decision.time, ...(decision.message_id && { message_id: decision.message_id }) })
    if (row.kind === 'chat-message') {
      // Retain only the material references needed after history compaction.
      if (decision.status === 'rejected' || !decision.message_id) delete updated.button_ids
      if (decision.status === 'rejected') delete updated.media_urls
      else if (row.payload && !row.media_detail) {
        const urls = this.mediaImageReferences?.(row.payload)
        if (urls?.size) updated.media_urls = [...urls]
      }
    }
    const group = row.kind === 'advanced-welcome' ? this._welcomeAuditChange(row, decision) : undefined
    const state = group && this.getGroup(row.self_id, row.target_id)
    const disk = [state?.audit_activity?.speech_disk, state?.audit_activity?.failures_disk].filter(Boolean)
    await this._writeAuditValue('deliveryAudits', key, updated, group)
    if (disk.length && !state.audit_activity) {
      const remove = this._activityDatabase().prepare('DELETE FROM activity WHERE series=?')
      for (const { series } of disk) remove.run(series)
    }
    return this._bindDeliveryButtons(key, updated)
  }

  recordDeliveryAudit (origin, auditId, raw) {
    return this._queueGroupWrite(async () => {
      if (typeof auditId !== 'string' || !auditId.trim()) throw new Error('待审核投递缺少审核 ID')
      let existing = await this.getDeliveryAudit(origin)
      const key = this._deliveryAuditKey(existing || origin)
      if (existing?.status === 'pending' && !(typeof existing.audit_id === 'string' && existing.audit_id.trim())) {
        origin = { ...origin, target_id: existing.target_id }
        existing = undefined
      }
      if (existing && existing.audit_id !== auditId) {
        this._loadAuditRecord(key, existing)
        return existing
      }
      const row = existing || { ...origin, status: 'pending', audit_id: auditId, raw }
      let linked
      if (row.kind === 'chat-message' && (row.group_run_id || row.recall_run_id || row.export_reply_id || row.welcome_event_id)) {
        const { self_id, account_scope, target_id, type } = row
        const task = { self_id, account_scope, target_id, type,
          kind: row.welcome_event_id ? 'advanced-welcome' : row.export_reply_id ? 'txt-export' : row.group_run_id ? 'group-proactive' : 'recall-send',
          event_id: row.welcome_event_id || row.export_reply_id || row.group_run_id || row.recall_run_id,
          ...(row.export_reply_id && { part_id: row.export_part_id }) }
        const saved = await this.getDeliveryAudit(task)
        // A committed batch can lose both its acknowledgement and first readback.
        // Rebuild both indexes from the original rows before releasing the inbox.
        if (saved?.audit_id === auditId) this._loadAuditRecord(this._deliveryAuditKey(saved), saved)
        else if (!existing && (!saved || (saved.status === 'pending' && !(typeof saved.audit_id === 'string' && saved.audit_id.trim())))) {
          if (saved) task.target_id = saved.target_id
          linked = { type: 'put', key: this._deliveryAuditKey(task), value: { ...task, status: 'pending', audit_id: auditId, raw } }
        }
      }
      if (!existing) await this._writeAuditValue('deliveryAudits', key, row, undefined, linked)
      else if (row.status === 'pending') this._loadAuditRecord(key, row)
      return this._applyDeliveryDecision(key, row)
    })
  }

  recordAuditDecision (incoming) {
    return this._queueGroupWrite(async () => {
      const { self_id: selfId, account_scope: scope, audit_id: auditId, target_id: target, type } = incoming
      const key = this._decisionKey(selfId, scope, auditId, target, type)
      // A previously targetless decision bound to this exact destination
      // owns the original decision and notice key across restarts.
      const guild = incoming.raw?.d?.guild_id
      let saved = await this.getAuditDecision(selfId, scope, auditId, target, type, guild)
      if (!saved && type === 'channel' && guild) {
        const direct = await this._targetedDecision(selfId, scope, auditId, guild, 'direct')
        if (direct && (!direct.bound_channel_id || direct.bound_channel_id === target)) saved = direct
      } else if (!saved && (type === 'direct' || type === 'channel')) {
        const alias = this._directAuditAliases.get(key)
        if (alias) saved = await this._auditValue('auditDecisions', alias)
      }
      let decision = saved || await this._bindAuditDecision(this._decisionKey(selfId, scope, auditId), incoming)
      if (!saved) {
        const peers = await this._earlyAuditPeers(decision)
        if (peers?.length) decision = { ...decision, ...(peers.length === 1 ? { earlier_peer: peers[0] } : { earlier_peers: peers }), defer_notice_until: Date.now() + 60000 }
        await this._writeAuditValue('auditDecisions', key, decision)
      }
      else this._loadAuditRecord(this._decisionKey(selfId, scope, auditId, saved.target_id, saved.type), saved)
      for (const origin of this._pendingAuditOrigins.get(this._decisionKey(selfId, scope, auditId)) || []) {
        const row = await this._auditValue('deliveryAudits', origin)
        await this._applyDeliveryDecision(origin, row)
      }
      return decision
    })
  }

  unfinishedAuditDecisions () { return [...this._unfinishedAuditDecisions.values()] }

  pendingAuditNotices () { return this._pendingAuditNotices.values() }

  recordOrdinaryAudit (origin, auditId, raw) {
    const key = this._deliveryAuditKey(origin)
    if (!this._ordinaryRegistrations.has(key)) this._ordinaryRegistrations.set(key, structuredClone({ origin, auditId, raw }))
    return this._saveOrdinaryRegistration(key, this._ordinaryRegistrations.get(key))
  }

  _saveOrdinaryRegistration (key, entry) {
    if (this._sealed) return Promise.reject(Error('高级群欢迎存储已关闭'))
    if (entry.saving) return entry.saving
    entry.saving = (async () => {
      const { origin, auditId, raw } = entry
      const register = () => {
        if (!['file-recall', 'inbound-dau', 'outbound-dau'].includes(origin.kind) && !(origin.kind === 'txt-export' && origin.status === 'passed')) return this.recordDeliveryAudit(origin, auditId, raw)
        return this._queueGroupWrite(async () => {
          const previous = await this.getDeliveryAudit(origin)
          if (previous) {
            this._loadAuditRecord(this._deliveryAuditKey(previous), previous)
            return previous
          }
          await this._writeAuditValue('deliveryAudits', key, origin)
          return origin
        })
      }
      let row
      try { row = await register() } catch {
        try { row = await register() } catch (error) {
          if (!this._sealed && !entry.file && this._ordinaryRegistrations.get(key) === entry) {
            // The primary database may be unavailable. The inbox is independent
            // of either storage backend and contains only the original wire data.
            const dir = join(JSON_DATA_DIR, 'audit-inbox')
            const file = this._registrationInboxFile(key)
            await fs.promises.mkdir(dir, { recursive: true })
            const tmp = `${file}.${process.pid}.${++this._writeSeq}.tmp`
            try {
              await fs.promises.writeFile(tmp, JSON.stringify({ origin, auditId, raw }), { flush: true, mode: 0o600 })
              if (this._sealed) throw Error('高级群欢迎存储已关闭')
              await fs.promises.rename(tmp, file)
              entry.file = file
            } finally { await fs.promises.rm(tmp, { force: true }) }
          }
          throw error
        }
      }
      if (entry.file) await fs.promises.rm(entry.file, { force: true })
      if (this._ordinaryRegistrations.get(key) === entry) this._ordinaryRegistrations.delete(key)
      if (origin.welcome_event_id) await this._releaseWelcomeActivity(origin.self_id, origin.target_id).catch(error => this.onAuditRecoveryError?.(error, origin.self_id, origin.account_scope))
      return row
    })().finally(() => { entry.saving = null })
    return entry.saving
  }

  _registrationInboxFile (key) {
    return join(JSON_DATA_DIR, 'audit-inbox', `${createHash('sha256').update(key).digest('hex')}.json`)
  }

  recordConfirmedFileRecall (record) {
    return this.recordOrdinaryAudit({ ...record, kind: 'file-recall', event_id: record.message_id, part_id: record.type,
      status: 'passed', history_saved: true })
  }

  async _readRegistrationInbox (onError) {
    if (!this._registrationInboxScanned) {
      const dir = join(JSON_DATA_DIR, 'audit-inbox')
      let complete = true
      try {
        for (const name of await fs.promises.readdir(dir)) {
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
          try {
            const file = join(dir, name)
            const { origin, auditId, raw } = JSON.parse(await fs.promises.readFile(file, 'utf8'))
            const key = this._deliveryAuditKey(origin)
            const entry = this._ordinaryRegistrations.get(key) || { origin, auditId, raw }
            entry.file = file
            this._ordinaryRegistrations.set(key, entry)
          } catch (error) {
            if (error.code !== 'ENOENT') { complete = false; onError(error) }
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') { complete = false; onError(error) }
      }
      this._registrationInboxScanned = complete
      this._registrationInboxUnreadable = !complete
    }
  }

  async recoverOrdinaryRegistrations (onError) {
    const restored = { recall: false, group: false }
    await this._readRegistrationInbox(onError)
    for (const [key, entry] of this._ordinaryRegistrations) {
      try {
        await this._saveOrdinaryRegistration(key, entry)
        if (entry.origin.recall_run_id) restored.recall = true
        if (entry.origin.group_run_id) restored.group = true
      } catch (error) { onError(error, entry.origin.self_id, entry.origin.account_scope) }
    }
    return restored
  }

  deferOutboundDau (record) {
    return this.recordOrdinaryAudit({ ...record, kind: 'outbound-dau', event_id: record.message_id, part_id: record.type,
      status: 'passed', history_saved: true, dau_enabled: true })
  }

  // History calls this with a verified row before its delete/replacement batch.
  // It holds the dialogue queue, so this ledger operation must never call history.
  async compactDeletedChatAudit (origin, messageId, seq, historyRaw) {
    if (!this._ready) throw new Error('消息审核账本尚未初始化')
    const key = this._deliveryAuditKey(origin)
    // Registration can be writing an independent inbox file after a lost
    // acknowledgement. Let that writer finish before removing its copy.
    await this._ordinaryRegistrations.get(key)?.saving?.catch(() => {})
    await this._queueGroupWrite(async () => {
      const row = await this.getDeliveryAudit(origin)
      if (!row || row.status !== 'passed' || row.message_id !== messageId || row.self_id !== origin.self_id || row.type !== origin.part_id) {
        throw new Error('聊天历史与审核回执不匹配，已保留历史')
      }
      if (!row.history_saved && (JSON.stringify(row.payload) !== JSON.stringify(historyRaw.payload) ||
          JSON.stringify(row.raw) !== JSON.stringify(historyRaw.audit_raw) || JSON.stringify(row.audit_event) !== JSON.stringify(historyRaw.audit_event))) {
        throw new Error('聊天历史与待结算的审核正文不匹配，已保留历史')
      }
      const next = compactChatAudit(row.history_saved ? row : { ...row, history_saved: true, indexes_pending: true, history_seq: seq })
      if (next !== row) await this._writeAuditValue('deliveryAudits', this._deliveryAuditKey(row), next)
      else if (this._jsonAuditCompactionPending) await this.flushJson(true)
      await fs.promises.rm(this._registrationInboxFile(key), { force: true })
      this._ordinaryRegistrations.delete(key)
    })
  }

  async _recoverMediaUsage (key, row) {
    // Uploads and cleanup share the material queue. Do not hold the audit
    // ledger lock while waiting for them, or block history on a failed save.
    await this.writeMediaUsage(row)
    await this._queueGroupWrite(async () => {
      const current = await this._auditValue('deliveryAudits', key)
      if (!current.media_urls?.length) return
      const { media_urls, ...saved } = current
      await this._writeAuditValue('deliveryAudits', key, saved)
    })
  }

  async recoverOrdinaryDeliveries (scope, auditId, onError) {
    for (const [key, entry] of this._unfinishedDeliveries) {
      if ((scope && scope !== entry.scope) || (auditId && auditId !== entry.audit)) continue
      try {
        // Never hold the ledger queue while reading or writing history. The
        // outbound receipt also covers concurrent retries and tombstones.
        const snapshot = await this._auditValue('deliveryAudits', key)
        if (snapshot.button_ids?.length) await this._queueGroupWrite(async () => {
          await this._bindDeliveryButtons(key, await this._auditValue('deliveryAudits', key))
        })
        if (snapshot.media_urls?.length) {
          entry.mediaWork ??= this._recoverMediaUsage(key, snapshot).finally(() => { delete entry.mediaWork })
          try { await entry.mediaWork } catch (error) {
            const report = onError || this.onAuditRecoveryError
            if (!report) throw error
            report(error, entry.selfId, entry.scope)
          }
        }
        const seq = !snapshot.history_saved && await this.writeOrdinaryHistory(snapshot)
        const saved = await this._queueGroupWrite(async () => {
          let row = await this._auditValue('deliveryAudits', key)
          if (!row.history_saved) {
            if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('未取得已保存聊天历史的序号')
            row = compactChatAudit({ ...row, history_saved: true, indexes_pending: true, history_seq: seq })
            await this._writeAuditValue('deliveryAudits', key, row)
          }
          return row
        })
        if (saved.indexes_pending) await this.writeOrdinaryHistory(saved)
        await this._queueGroupWrite(async () => {
          let row = await this._auditValue('deliveryAudits', key)
          if (saved.indexes_pending && row.indexes_pending) {
            const { indexes_pending, ...indexed } = row
            row = indexed
            await this._writeAuditValue('deliveryAudits', key, row)
          }
          if (row.dau_enabled && !row.dau_saved && await this.writeOutboundDau(row)) {
            await this._writeAuditValue('deliveryAudits', key, { ...row, dau_saved: true })
          } else this._loadAuditRecord(key, row)
        })
      } catch (error) {
        if (!onError) throw error
        onError(error, entry.selfId, entry.scope)
      }
    }
  }

  async recoverDeliveryAudits (onError) {
    for (const key of this._auditCompactions) {
      let previous
      try {
        await this._queueGroupWrite(async () => {
          const table = key.startsWith('auditDecision:') ? 'auditDecisions' : 'deliveryAudits'
          previous = await this._auditValue(table, key)
          if (!previous) return
          const row = compactChatAudit(previous)
          if (row !== previous) await this._writeAuditValue(table, key, row)
          else this._loadAuditRecord(key, row)
        })
        this._auditCompactions.delete(key)
      } catch (error) {
        if (!onError) throw error
        onError(error, previous?.self_id, previous?.account_scope)
      }
    }
    for (const keys of this._pendingAuditOrigins.values()) {
      for (const key of keys) {
        let row
        try {
          await this._queueGroupWrite(async () => {
            row = await this._auditValue('deliveryAudits', key)
            await this._applyDeliveryDecision(key, row)
          })
        } catch (error) {
          if (!onError) throw error
          onError(error, row?.self_id, row?.account_scope)
        }
      }
    }
  }

  finishAuditDecision (decision) {
    return this._queueGroupWrite(async () => {
      const key = this._decisionKey(decision.self_id, decision.account_scope, decision.audit_id, decision.target_id, decision.type)
      // 回执可能在结算期间补齐私信关联，提交时以队列中的最新记录为准。
      const latest = this._unfinishedAuditDecisions.get(key)
      if (!latest) return false
      await this._writeAuditValue('auditDecisions', key, { ...latest, applied: true })
      return true
    })
  }

  dispatchAuditNotice (decision, dispatch) {
    const canonical = this._decisionKey(decision.self_id, decision.account_scope, decision.audit_id, canonicalTarget(decision.target_id, decision.type), decision.type)
    const key = this._privateAuditKeys.get(canonical) || canonical
    if (this._auditNoticeWork.has(key)) return this._auditNoticeWork.get(key)
    const work = (async () => {
      const saved = await this._auditValue('auditDecisions', key)
      if (!saved?.notice_pending || saved.status !== decision.status || saved.message_id !== decision.message_id || !saved.applied) return
      if (saved.defer_notice_until > Date.now() && !saved.bound_channel_id && !saved.bound_target_id) return
      await dispatch(key)
      await this._queueGroupWrite(async () => {
        const latest = await this._auditValue('auditDecisions', key)
        if (latest?.notice_pending) await this._writeAuditValue('auditDecisions', key, { ...latest, notice_pending: false })
      })
    })().finally(() => this._auditNoticeWork.delete(key))
    this._auditNoticeWork.set(key, work)
    return work
  }

  _autoDisablePatch (reason) {
    return { disabled: true, switch_time: nowIso(), switch_source: 'system', auto_disabled_reason: String(reason || '自动关闭').slice(0, 300) }
  }

  _pendingKey (selfId, groupOpenid, userOpenid, scope) {
    return scope ? JSON.stringify([scope, groupOpenid, userOpenid]) : `${selfId}:${groupOpenid}:${userOpenid}`
  }

  getComplaintState (item, scope) {
    const state = (scope ? item?.complaint_scopes?.[scope] : item) || {}
    if (!state.complaints && !state.withdrawn_complaints) return state
    const merge = (rows, field) => {
      const result = Object.create(null)
      for (const [key, row] of Object.entries(rows || {})) {
        const id = canonicalTarget(key, 'user')
        if (!result[id] || (Date.parse(row?.[field]) || 0) > (Date.parse(result[id]?.[field]) || 0)) result[id] = row
      }
      return result
    }
    const complaints = merge(state.complaints, 'time'), withdrawn = merge(state.withdrawn_complaints, 'withdrawn_at')
    for (const [id, row] of Object.entries(withdrawn)) {
      if (!complaints[id]) continue
      // Only a demonstrably later complaint supersedes a withdrawal.
      if (Date.parse(complaints[id].time) > Date.parse(row?.withdrawn_at)) delete withdrawn[id]
      else delete complaints[id]
    }
    return { ...state, complaints, withdrawn_complaints: withdrawn }
  }

  _legacyComplaintState (item, scope) {
    const current = this.getComplaintState(item, scope)
    const valid = rows => Object.fromEntries(Object.entries(rows || {}).filter(([key, row]) =>
      isKnownQQBotOpenid(key) && row && typeof row === 'object' && !Array.isArray(row) &&
      (!row.user_openid || canonicalTarget(row.user_openid, 'user') === canonicalTarget(key, 'user'))))
    const old = this.getComplaintState({ complaints: valid(item.complaints), withdrawn_complaints: valid(item.withdrawn_complaints) })
    const next = { ...current }
    let changed = false, conflict = false
    for (const field of ['complaints', 'withdrawn_complaints']) {
      next[field] = Object.assign(Object.create(null), current[field])
      for (const [id, row] of Object.entries(old[field])) {
        // A scoped decision (including a withdrawal) always takes precedence.
        if (current.complaints?.[id] || current.withdrawn_complaints?.[id]) { conflict = true; continue }
        next[field][id] = { ...row, user_openid: row.user_openid || id }
        changed = true
      }
    }
    return { changed, conflict, next }
  }

  // Old pending codes used the original spelling as their physical key.
  // Replacing or consuming one must retire every spelling in the same batch.
  _complaintCodes (selfId, groupOpenid, userOpenid, scope) {
    const id = canonicalTarget(userOpenid, 'user')
    return Object.entries(this._data.pendingComplaints).filter(([, row]) => row?.self_id === selfId &&
      row.group_openid === groupOpenid && (row.account_scope || '') === scope && canonicalTarget(row.user_openid, 'user') === id)
      .sort(([, a], [, b]) => (b.expire_at || 0) - (a.expire_at || 0))
  }

  _checkComplaintPolicy (group, scope, isEnabled, pending, checkCurrent) {
    checkCurrent?.()
    if (!isEnabled() || this.getGroupSwitch(group, scope)?.disabled) {
      throw Object.assign(new Error('当前群的推送已关闭。'), { code: 'QQBOT_WELCOME_COMPLAINT_DISABLED' })
    }
    if (pending && this._isPendingExpired(pending)) {
      throw Object.assign(new Error('确认码无效或已过期，请重新提交投诉'), { code: 'QQBOT_WELCOME_COMPLAINT_EXPIRED' })
    }
  }

  async setPendingComplaint (selfId = '', groupOpenid = '', userOpenid = '', code = '', isEnabled = () => true, scope = '', checkCurrent) {
    if (!selfId || !groupOpenid || !isKnownQQBotOpenid(userOpenid)) return null
    return this._queueGroupWrite(async () => {
      checkCurrent?.()
      if (this.isComplaintBlacklisted(selfId, groupOpenid, scope)) return { blacklisted: true }
      const group = this.getGroup(selfId, groupOpenid)
      if (!isEnabled() || this.getGroupSwitch(group, scope)?.disabled) return { disabled: true }
      const id = canonicalTarget(userOpenid, 'user')
      if (this.getComplaintState(group, scope).complaints?.[id]) return { duplicate: true }
      const key = this._pendingKey(selfId, groupOpenid, id, scope)
      const item = { self_id: selfId, group_openid: groupOpenid, user_openid: userOpenid, ...(scope && { account_scope: scope }), code, expire_at: Date.now() + 60000, created_at: nowIso() }
      const pendingComplaints = { ...this._data.pendingComplaints, [key]: item }
      const deletes = []
      for (const [old] of this._complaintCodes(selfId, groupOpenid, id, scope)) {
        if (old === key) continue
        delete pendingComplaints[old]
        deletes.push(`pending:${old}`)
      }
      deletes.push(...this._prunePendingComplaints(pendingComplaints, key))
      const commit = () => { this._data.pendingComplaints = pendingComplaints }
      const checkPolicy = () => this._checkComplaintPolicy(group, scope, isEnabled, item, checkCurrent)
      if (this.type === 'level' && this._db) {
        const db = this._db.db, currentKey = `pending:${key}`
        const ops = [{ type: 'put', key: currentKey, value: item }, ...deletes.map(key => ({ type: 'del', key }))]
        checkPolicy()
        await this._verifyComplaintWrite(() => db.batch(ops, { sync: true }), ops, saved => {
          for (const [index, op] of ops.entries()) {
            const key = op.key.slice('pending:'.length)
            if (saved[index] === undefined) delete this._data.pendingComplaints[key]
            else this._data.pendingComplaints[key] = saved[index]
          }
        }, { selfId, scope })
      } else await this.flushJson(true, { snapshot: data => ({ ...data, pendingComplaints }), commit, checkCurrent: checkPolicy })
      return item
    })
  }

  getPendingComplaint (selfId = '', groupOpenid = '', userOpenid = '', scope = '') {
    const item = this._complaintCodes(selfId, groupOpenid, userOpenid, scope)[0]?.[1]
    return item && !this._isPendingExpired(item) ? item : null
  }

  findPendingComplaintByCode (selfId = '', groupOpenid = '', code = '', scope = '') {
    const target = String(code || '')
    if (!target) return null
    for (const item of Object.values(this._data.pendingComplaints)) {
      if (item?.self_id === selfId && item?.group_openid === groupOpenid && (item.account_scope || '') === scope && item.code === target && !this._isPendingExpired(item)) return item
    }
    return null
  }

  async addComplaint (selfId = '', groupOpenid = '', userOpenid = '', code, autoCloseAt = 0, isEnabled = () => true, scope = '', checkCurrent) {
    const { changed, ...result } = await this._changeComplaint(selfId, groupOpenid, userOpenid, true, code, autoCloseAt, isEnabled, scope, checkCurrent)
    return { added: changed, ...result }
  }

  async withdrawComplaint (selfId = '', groupOpenid = '', userOpenid = '', scope = '', checkCurrent) {
    const result = await this._changeComplaint(selfId, groupOpenid, userOpenid, false, undefined, 0, undefined, scope, checkCurrent)
    return { withdrawn: result.changed, item: result.item }
  }

  _changeComplaint (selfId, groupOpenid, userOpenid, add, code, autoCloseAt, isEnabled, scope, checkCurrent) {
    if (!selfId || !groupOpenid || !isKnownQQBotOpenid(userOpenid)) return { changed: false, item: null }
    return this._queueGroupWrite(async () => {
      checkCurrent?.()
      const group = this.getGroup(selfId, groupOpenid)
      if (add && this.isComplaintBlacklisted(selfId, groupOpenid, scope)) return { changed: false, item: group, blacklisted: true }
      const id = canonicalTarget(userOpenid, 'user')
      const state = this.getComplaintState(group, scope)
      const codes = this._complaintCodes(selfId, groupOpenid, id, scope)
      // The same atomic batch consumes the code and may disable this group.
      if (add && !codes.length && state.complaints?.[id]) return { changed: false, item: group, duplicate: true }
      if (add && (!isEnabled() || this.getGroupSwitch(group, scope)?.disabled)) return { changed: false, item: group, disabled: true }
      const pendingKeys = codes.map(([key]) => key)
      const pending = add && codes.length && !this._isPendingExpired(codes[0][1]) ? codes[0][1] : null
      if (add && code !== undefined && pending?.code !== code) return { changed: false, item: group, expired: true }
      const readThreshold = () => typeof autoCloseAt === 'function' ? autoCloseAt() : autoCloseAt
      const threshold = readThreshold()
      const checkPolicy = add ? () => {
        this._checkComplaintPolicy(group, scope, isEnabled, pending, checkCurrent)
        if (readThreshold() !== threshold) throw new Error('投诉自动关闭阈值已变更，请重试。')
      } : checkCurrent
      if (Boolean(state.complaints?.[id]) === add) {
        if (pending && code !== undefined) await this._commitGroupChange(group, { updated_at: nowIso() }, pendingKeys, checkPolicy, scope)
        return { changed: false, item: group }
      }
      const item = group || this.getGroup(selfId, groupOpenid, true)
      const updated_at = nowIso()
      const complaints = { ...state.complaints }, withdrawn = { ...state.withdrawn_complaints }
      const next = { complaints, withdrawn_complaints: withdrawn, ...(state.switch && { switch: state.switch }) }
      const patch = scope ? { complaint_scopes: { ...item.complaint_scopes, [scope]: next }, updated_at }
        : { complaints, withdrawn_complaints: withdrawn, updated_at }
      if (add) {
        complaints[id] = { user_openid: userOpenid, time: updated_at }
        delete withdrawn[id]
        const count = Object.keys(complaints).length
        if (threshold > 0 && count >= threshold) {
          const disabled = this._autoDisablePatch(`被投诉${count}次自动关闭`)
          if (scope) next.switch = disabled
          else Object.assign(patch, disabled)
        }
      } else {
        withdrawn[id] = { ...complaints[id], withdrawn_at: updated_at }
        delete complaints[id]
      }
      await this._commitGroupChange(item, patch, pendingKeys, checkPolicy, scope)
      return { changed: true, item }
    })
  }

  async _commitGroupChange (item, patch, pendingKeys = [], checkCurrent, scope = '') {
    const key = this._groupKey(item.self_id, item.group_openid)
    const consume = list => { for (const id of pendingKeys) delete list[id] }
    const commit = () => { Object.assign(item, patch); consume(this._data.pendingComplaints) }
    if (this.type === 'level' && this._db) {
      const db = this._db.db, groupKey = `group:${key}`
      const value = { ...item, ...patch }
      const ops = [{ type: 'put', key: groupKey, value }]
      for (const id of pendingKeys) ops.push({ type: 'del', key: `pending:${id}` })
      // Other group counters can change during I/O; verify the submitted snapshot.
      const expected = JSON.stringify(value)
      checkCurrent?.()
      await db.batch(ops, { sync: true }).catch(async error => {
        const saved = await this._readGroupValue(groupKey).catch(cause => {
          this._unverifiedGroupChange = { key, item, fields: Object.keys(patch), pendingKeys, scope }
          throw this._unconfirmedWrite(error, cause)
        })
        if (JSON.stringify(saved) !== expected) throw error
      })
      commit()
    } else await this.flushJson(true, {
      snapshot: data => {
        const pendingComplaints = { ...data.pendingComplaints }
        consume(pendingComplaints)
        return { ...data, groups: { ...data.groups, [key]: { ...item, ...patch } }, pendingComplaints }
      },
      commit, checkCurrent
    })
  }

  _complaintBlackKey (selfId, groupOpenid, scope) {
    return scope ? JSON.stringify([scope, groupOpenid]) : `${selfId}:${groupOpenid}`
  }

  isComplaintBlacklisted (selfId = '', groupOpenid = '', scope = '') {
    const row = this._data.complaintBlacklist[this._complaintBlackKey(selfId, groupOpenid, scope)]
    return Boolean(row && !row.legacy_removed)
  }

  async setComplaintBlacklisted (selfId = '', groupOpenid = '', enabled = true, operator = '', checkCurrent, scope = '') {
    if (!selfId || !groupOpenid) return false
    const key = this._complaintBlackKey(selfId, groupOpenid, scope)
    return this._queueGroupWrite(async () => {
      checkCurrent?.()
      // A paused or restarted import can still see the unscoped source. Keep
      // the scoped removal on the same physical key as a subsequent re-add.
      const legacy = scope && this._data.complaintBlacklist[this._complaintBlackKey(selfId, groupOpenid)]
      const importing = scope && this.type === 'json' && !(this._data.legacyOwners?.[scope]?.version >= 2)
      const item = enabled || legacy || importing ? { self_id: selfId, group_openid: groupOpenid, ...(scope && { account_scope: scope }),
        ...(enabled ? { operator, time: nowIso() } : { legacy_removed: true }) } : null
      const apply = (list, value = item) => { if (value) list[key] = value; else delete list[key] }
      if (this.type === 'level' && this._db) {
        const db = this._db.db, path = `complaintBlack:${key}`
        const write = () => item ? db.put(path, item, { sync: true }) : db.del(path, { sync: true })
        await this._verifyComplaintWrite(write, [{ key: path, value: item ?? undefined }],
          ([saved]) => apply(this._data.complaintBlacklist, saved ?? null), { selfId, scope, blacklist: true })
      } else await this.flushJson(true, {
        snapshot: data => {
          const complaintBlacklist = { ...data.complaintBlacklist }
          apply(complaintBlacklist)
          return { ...data, complaintBlacklist }
        },
        commit: () => apply(this._data.complaintBlacklist), checkCurrent
      })
      return true
    })
  }

  listComplaintBlacklist (selfId = '', page = 1, size = 10, scope = '') {
    const list = Object.values(this._data.complaintBlacklist)
      .filter(item => item && !item.legacy_removed && String(item.self_id) === String(selfId) && (item.account_scope || '') === scope)
      .sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))
    const total = list.length
    const pageCount = Math.max(1, Math.ceil(total / size))
    const current = Math.min(pageCount, Math.max(1, Number(page) || 1))
    return { list: list.slice((current - 1) * size, current * size), total, page: current, pageCount }
  }

  getSummary (selfId = '', scope = '') {
    const groups = this.getGroups(selfId, scope)
    let joinTotal = 0, leaveTotal = 0
    for (const item of groups) {
      const { joined, left } = this.getMemberCounts(item, scope)
      joinTotal += joined
      leaveTotal += left
    }
    const recordTotal = groups.length
    const disabledTotal = groups.filter(item => this.getGroupSwitch(item, scope)?.disabled).length
    let complaintGroups = 0, activeComplaintGroups = 0
    for (const item of groups) {
      const { complaints, withdrawn_complaints } = this.getComplaintState(item, scope)
      const active = Object.keys(complaints || {}).length
      if (active) activeComplaintGroups++
      if (active || Object.keys(withdrawn_complaints || {}).length) complaintGroups++
    }
    return {
      recordTotal,
      disabledTotal,
      enabledCandidates: Math.max(0, recordTotal - disabledTotal),
      closeRate: recordTotal ? disabledTotal / recordTotal : 0,
      sentTotal: groups.reduce((sum, item) => sum + (Number(scope ? item.delivery_scopes?.[scope]?.sent_count : item.sent_count) || 0), 0),
      joinTotal,
      leaveTotal,
      complaintGroups, activeComplaintGroups
    }
  }

  async recordMessageIndex (record = {}) {
    if (!record.message_id) return false
    this._maybeCleanup()
    await this._updateIndex(() => this._stageMessageIndex(record))
    return true
  }

  async _stageMessageIndex (record) {
    const scopedKey = this._scopedMessageKey(record)
    const scope = record.account_scope
    const legacy = scope && scopedKey ? null : await this._readIndexItem('messageIds', record.message_id)
    const scoped = scopedKey && await this._readIndexItem('messageIds', scopedKey)
    const storedItem = scoped || (!scope && legacy)
    const oldItem = storedItem && !this._isMessageIndexExpired(storedItem) ? storedItem : null
    const sameContext = oldItem?.self_id === record.self_id && oldItem?.type === record.type &&
      canonicalTarget(oldItem.target_id, record.type) === canonicalTarget(record.target_id, record.type)
    const item = {
      ...record,
      local_bot: record.local_bot === true || (sameContext && oldItem.local_bot === true),
      time: record.time || nowIso(),
      expire_at: Date.now() + MESSAGE_INDEX_TTL_MS
    }
    // Keep the bare ID for callers without a complete conversation and for
    // legacy lookups. Only the scoped record participates in content scans.
    const entries = scopedKey ? [[scopedKey, item, scoped]] : [[record.message_id, item, legacy]]
    if (!scope && scopedKey) entries.push([record.message_id, { ...item, index_lookup_only: true }, legacy])
    const retainLegacy = async old => {
      if (!old || old.actual_message_id || old.index_lookup_only || this._isMessageIndexExpired(old)) return
      const key = this._scopedMessageKey(old)
      if (key && key !== scopedKey && !await this._readIndexItem('messageIds', key)) entries.push([key, old])
    }
    if (!scope) await retainLegacy(legacy)
    for (const alias of new Set(Array.isArray(record.aliases) ? record.aliases : [])) {
      if (!alias || alias === record.message_id) continue
      const aliasItem = { ...item, message_id: alias, actual_message_id: record.message_id }
      if (!scope) {
        const previous = await this._readIndexItem('messageIds', alias)
        await retainLegacy(previous)
        entries.push([alias, aliasItem, previous])
      }
      if (record.self_id && record.target_id && record.type) {
        const scopedAlias = this._messageAliasKey(record.self_id, record.type, record.target_id, alias, scope)
        const storedScoped = await this._readIndexItem('messageIds', scopedAlias)
        const oldScoped = storedScoped && !this._isMessageIndexExpired(storedScoped) ? storedScoped : null
        const oldActualId = oldScoped?.actual_message_id || oldScoped?.message_id || ''
        const actualMessageIds = [...new Set([...(oldScoped?.actual_message_ids || [oldActualId]), record.message_id].filter(Boolean))].slice(-ACTUAL_MESSAGE_IDS_MAX)
        const scopedItem = {
          ...aliasItem,
          ambiguous: actualMessageIds.length > 1,
          actual_message_ids: actualMessageIds
        }
        entries.push([scopedAlias, scopedItem, storedScoped])
      }
    }
    for (const [key, value] of entries) this._setIndexItem('messageIds', key, value)
    const puts = entries.map(([key, value, previous]) => ({ key: `msg:${key}`, value, previous }))
    return { puts, deletes: this._pruneIndexStore('messageIds', MESSAGE_INDEX_MAX_PER_BOT, record.self_id) }
  }

  _messageAliasKey (selfId, type, targetId, alias, scope) {
    return `alias:${this._localMessageKey(selfId, type, targetId, alias, scope)}`
  }

  _messageIndexKey (selfId, type, targetId, id, scope) {
    return `id:${this._localMessageKey(selfId, type, targetId, id, scope)}`
  }

  _scopedMessageKey ({ self_id: selfId, type, target_id: targetId, message_id: id, account_scope: scope }) {
    return selfId && type && targetId && id ? this._messageIndexKey(selfId, type, targetId, id, scope) : ''
  }

  _messagePrefix (selfId, type, scope) {
    return scope ? `scope:${encodeURIComponent(scope)}:${type}:` : `${selfId}:${type}:`
  }

  _localMessageKey (selfId = '', type = '', targetId = '', alias = '', scope = '') {
    return `${this._messagePrefix(selfId, type, scope)}${canonicalTarget(targetId, type)}:${alias}`
  }

  async _privateIndexTargets (store, prefix, id) {
    // New writes use uppercase keys. Discover old spellings once per account
    // and index, without reading bodies or moving the original records.
    const table = store === 'localMessageIds' ? 'localmsg:' : 'msg:'
    const start = table + prefix
    if (!this._legacyPrivateTargets.has(start)) {
      const names = new Map()
      const remember = key => {
        if (!key.startsWith(start)) return
        const target = key.slice(start.length, start.length + 32)
        const user = canonicalTarget(target, 'user')
        if (user === target || key[start.length + 32] !== ':') return
        if (!names.has(user)) names.set(user, new Set())
        names.get(user).add(target)
      }
      for (const key of Object.keys(this._data[store])) remember(table + key)
      const db = this.type === 'level' && this._db?.db
      if (db?.iterator) {
        const range = { gte: start, lt: `${start}\uffff` }
        if (typeof db.keys === 'function') {
          for await (const key of db.keys(range)) remember(String(key))
        } else {
          for await (const [key] of db.iterator(range)) remember(String(key))
        }
      }
      this._legacyPrivateTargets.set(start, names)
    }
    return this._legacyPrivateTargets.get(start).get(id) || []
  }

  async _readConversationIndex (kind, messageId, { selfId, type, targetId, scope }) {
    const store = kind ? 'messageIds' : 'localMessageIds'
    const id = canonicalTarget(targetId, type)
    const prefix = kind + this._messagePrefix(selfId, type, scope)
    const read = name => this._readIndexItem(store, `${prefix}${name}:${messageId}`)
    if (type !== 'user' || !/^[A-F\d]{32}$/.test(id)) return read(id)
    const rows = []
    const collect = async name => {
      const row = await read(name)
      if (row?.self_id === selfId && row.type === type && (row.account_scope || '') === (scope || '') &&
          canonicalTarget(row.target_id, type) === id && !this._isMessageIndexExpired(row)) rows.push(row)
    }
    await collect(id)
    if (kind === 'id:' && rows.length) return rows[0]
    for (const name of await this._privateIndexTargets(store, prefix, id)) await collect(name)
    if (rows.length < 2 || kind === 'id:') return rows[0]
    rows.sort((a, b) => this._indexTime(a) - this._indexTime(b))
    const ids = [...new Set(rows.flatMap(row => row.actual_message_ids || [row.actual_message_id || row.message_id]))]
    return { ...rows.at(-1), actual_message_ids: ids.slice(-ACTUAL_MESSAGE_IDS_MAX), ambiguous: ids.length > 1 || rows.some(row => row.ambiguous) }
  }

  async recordLocalMessageResponse (record = {}) {
    if (!record.message_id || !record.self_id || !record.type || !record.target_id) return false
    this._maybeCleanup()
    await this._updateIndex(() => this._stageLocalMessageResponse(record))
    return true
  }

  async _stageLocalMessageResponse (record) {
    const aliases = [...new Set([record.message_id, ...(record.aliases || [])].filter(Boolean).map(String))]
    const puts = []
    for (const alias of aliases) {
      const key = this._localMessageKey(record.self_id, record.type, record.target_id, alias, record.account_scope)
      const stored = await this._readIndexItem('localMessageIds', key)
      const old = stored && !this._isMessageIndexExpired(stored) ? stored : null
      const actualMessageIds = [...new Set([
        ...(old?.actual_message_ids || []),
        old?.actual_message_id,
        record.message_id
      ].filter(Boolean).map(String))].slice(-ACTUAL_MESSAGE_IDS_MAX)
      const item = {
        ...record,
        alias,
        actual_message_id: record.message_id,
        actual_message_ids: actualMessageIds,
        local_bot: true,
        time: record.time || nowIso(),
        expire_at: Date.now() + MESSAGE_INDEX_TTL_MS
      }
      puts.push({ key: `localmsg:${key}`, value: item, previous: stored })
    }
    for (const { key, value } of puts) this._setIndexItem('localMessageIds', key.slice(9), value)
    return { puts, deletes: this._pruneIndexStore('localMessageIds', LOCAL_MESSAGE_INDEX_MAX_PER_BOT, record.self_id) }
  }

  async getLocalMessageResponse (messageId = '', context = {}) {
    if (!messageId || !context.selfId || !context.type || !context.targetId) return null
    this._maybeCleanup()
    const item = await this._queueIndexAccess(() => this._readConversationIndex('', messageId, context))
    return item && !this._isMessageIndexExpired(item) ? item : null
  }

  async getMessageIndex (messageId = '', context = {}) {
    if (!messageId) return null
    this._maybeCleanup()
    return this._queueIndexAccess(() => this._getMessageIndex(messageId, context))
  }

  async _getMessageIndex (messageId, context) {
    if (context.selfId && context.type && context.targetId) {
      const primaryKey = this._messageIndexKey(context.selfId, context.type, context.targetId, messageId, context.scope)
      const primary = await this._readConversationIndex('id:', messageId, context)
      if (primary && this._scopedMessageKey(primary) === primaryKey && !this._isMessageIndexExpired(primary)) return primary
      const scoped = await this._readConversationIndex('alias:', messageId, context)
      if (scoped && !this._isMessageIndexExpired(scoped)) return scoped.ambiguous ? null : scoped
    }
    if (context.scope) return null
    const item = await this._readIndexItem('messageIds', messageId)
    if (!item || this._isMessageIndexExpired(item)) return null
    if (context.selfId && item.self_id !== context.selfId) return null
    if (context.type && item.type !== context.type) return null
    if (context.targetId && canonicalTarget(item.target_id, item.type) !== canonicalTarget(context.targetId, item.type)) return null
    return item
  }

  async findRecallCandidatesByContent (selfId = '', targetId = '', content = '', options = {}) {
    this._maybeCleanup()
    const text = String(content || '').replace(/\s+/g, ' ').trim()
    if (!selfId || !targetId || !text) return { items: [], total: 0, truncated: false }
    const beforeTime = Number(options.beforeTime) || Date.now()
    // A whole-second gateway timestamp can precede the local receipt by up
    // to 999 ms. Such a row can disprove uniqueness even without a sequence.
    const latest = beforeTime % 1000 === 0 ? beforeTime + 999 : beforeTime
    const beforeSeq = Number(options.beforeSeq) || 0
    const limitMs = Math.max(1, Number(options.limitMs) || 10 * 60 * 1000)
    const limit = Math.max(1, Number(options.limit) || 20)
    const excludedIds = new Set((options.excludeMessageIds || []).filter(Boolean).map(String))
    let total = 0
    const candidates = []
    await this._forEachMessageIndex(async item => {
        if (!item || item.actual_message_id || item.self_id !== selfId || item.target_id !== targetId || item.type !== 'group') return
        if ((item.account_scope || '') !== (options.scope || '')) return
        if (excludedIds.has(String(item.message_id || '')) || (Array.isArray(item.aliases) && item.aliases.some(id => excludedIds.has(String(id))))) return
        if (!/^ROBOT\d+\.\d+_/i.test(String(item.message_id || ''))) return
        const localBot = item.local_bot === true
        if (!localBot && (item.bot === true || item.member_role !== 'member')) return
        if (typeof options.authorBot === 'boolean' && localBot !== options.authorBot) return
        // The last character of a capped fingerprint may itself be a space.
        if (item.content_fingerprint?.length >= 500 || String(item.content_fingerprint || '').replace(/\s+/g, ' ').trim() !== text) return
        const itemTime = Date.parse(item.time || '') || Number(item.time) || 0
        if (!(itemTime > 0 && itemTime <= latest && beforeTime - itemTime <= limitMs)) return
        const itemSeq = Number(item.seq) || 0
        if (beforeSeq && itemSeq && itemSeq >= beforeSeq) return
        total++
        if (itemTime > beforeTime && !(beforeSeq > 0 && itemSeq > 0)) return
        candidates.push(item)
        if (candidates.length > limit) {
          candidates.sort((a, b) => (Date.parse(b.time || '') || Number(b.time) || 0) - (Date.parse(a.time || '') || Number(a.time) || 0))
          candidates.pop()
        }
      })
    candidates.sort((a, b) => (Date.parse(b.time || '') || Number(b.time) || 0) - (Date.parse(a.time || '') || Number(a.time) || 0))
    return {
      items: candidates,
      total,
      truncated: total > limit
    }
  }

  async findRecentMessageByContent (selfId = '', targetId = '', content = '', options = {}) {
    this._maybeCleanup()
    const text = String(content || '').trim()
    if (!selfId || !targetId || !text) return null
    const limitMs = Number(options.limitMs) || 10 * 60 * 1000
    const authorBot = options.bot
    const now = Date.now()
    let latest = null
    let latestTime = -Infinity
    await this._forEachMessageIndex(async item => {
        if (!item || item.actual_message_id) return
        if (item.self_id !== selfId || item.target_id !== targetId || item.type !== 'group') return
        if (item.content_fingerprint !== text) return
        if (authorBot !== undefined && item.bot !== authorBot) return
        const time = Date.parse(item.time || '')
        if (!Number.isFinite(time) || now - time <= limitMs) {
          const comparableTime = Number.isFinite(time) ? time : 0
          if (!latest || comparableTime >= latestTime) {
            latest = item
            latestTime = comparableTime
          }
        }
      })
    return latest
  }

  async flush () {
    for (const [key, entry] of this._ordinaryRegistrations) {
      try { await this._saveOrdinaryRegistration(key, entry) } catch (error) { if (!entry.file) throw error }
    }
    await this._queueGroupWrite(() => {})
    await this._indexAccess
    if (this.type !== 'level' || !this._db) return this.flushJson()
    // A failed in-flight batch put its work back in the pending sets.
    await Promise.allSettled([this._groupSavePromise, this._indexWritePromise])
    clearTimeout(this._groupSaveTimer)
    clearTimeout(this._indexWriteTimer)
    this._groupSaveTimer = this._indexWriteTimer = null
    const results = await Promise.allSettled([this._flushGroupSaves(), this._flushIndexWrites(true)])
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  async close () {
    this._closing = true
    this._ready = false
    clearTimeout(this._levelIndexCleanupTimer)
    this._levelIndexCleanupTimer = null
    for (const task of this._fileRecalls.values()) clearTimeout(task.timer)
    await Promise.allSettled([...this._fileRecalls.values()].map(task => task.running))
    this._fileRecalls.clear()
    if (this._maintenanceClosing) {
      await Promise.all(this._auditNoticeWork.values())
      await this.flush()
    }
    await this._groupWrites.catch(() => {})
    await this._levelIndexCleanupPromise?.catch?.(() => {})
    this._levelIndexSummaries.clear()
    await this._indexAccess
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    if (this._groupSaveTimer) {
      clearTimeout(this._groupSaveTimer)
      this._groupSaveTimer = null
    }
    if (this._indexWriteTimer) {
      clearTimeout(this._indexWriteTimer)
      this._indexWriteTimer = null
    }
    await this._groupSavePromise?.catch?.(() => {})
    await this._indexWritePromise?.catch?.(() => {})
    const failed = error => { if (this._maintenanceClosing) throw error }
    await this._flushGroupSaves().catch(failed)
    await this._flushIndexWrites(true).catch(failed)
    if (this.type === 'json') {
      if (!this._maintenanceClosing) this._scheduleSave()
      await this.flushJson(!!this._maintenanceClosing).catch(failed)
    }
    if (this._db) {
      try { await this._db.close() } catch (error) { failed(error) }
      this._db = null
    }
    this._activityDb?.close()
    this._activityDb = null
  }
}

const store = new AdvancedWelcomeStore()
export default store
