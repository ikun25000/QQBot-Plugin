import _ from 'lodash'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import moment from 'moment'
import Level from './level.js'
import { join } from 'node:path'
import schedule from 'node-schedule'
import puppeteer from '../../../lib/puppeteer/puppeteer.js'
import { createDauGroupChanges, dauGroupDay, dauRedisPrefix } from './dauGroupChanges.js'
import { selectDauBackend } from './dauBackend.js'
import { DauRedisWriter } from './dauRedis.js'
import { getQQBotMessageUserOpenid, isKnownQQBotOpenid } from './messageIdentity.js'
import { readOverview } from './overview.js'
import { createDauProView } from './dauPro.js'

//! 需顺序
const dauAttr = {
  receive_msg_count: '上行消息量',
  receive_msg_full_count: '上行消息量(全量)',
  receive_msg_at_count: '上行消息量(非全量)',
  send_msg_count: '下行消息量',
  user_count: '上行消息人数',
  user_full_count: '上行消息人数(全量)',
  user_at_count: '上行消息人数(非全量)',
  group_count: '上行消息群数',
  group_full_count: '上行消息群数(全量)',
  group_at_count: '上行消息群数(非全量)',
  group_increase_count: '新增群数',
  group_decrease_count: '减少群数',
  friend_add_count: '新增好友数',
  friend_delete_count: '删除好友数'
}

const numToChinese = {
  /* eslint-disable object-property-newline */
  1: '一', 2: '二', 3: '三', 4: '四', 5: '五',
  6: '六', 7: '七', 8: '八', 9: '九', 10: '十',
  11: '十一', 12: '十二', 13: '十三', 14: '十四', 15: '十五',
  16: '十六', 17: '十七', 18: '十八', 19: '十九', 20: '二十',
  21: '二十一', 22: '二十二', 23: '二十三', 24: '二十四', 25: '二十五',
  26: '二十六', 27: '二十七', 28: '二十八', 29: '二十九', 30: '三十',
  31: '三十一'
}

const _path = process.cwd()
// DAU follows node-schedule's local business day. Production runs in Asia/Shanghai.
const getDauDate = (offset = 0) => moment().add(offset, 'day').format('YYYY-MM-DD')
const dauRedisErrorAt = new Map()
const ARCHIVE_PENDING = 'archive_pending:v1'
const ARCHIVE_DAY = 'archive_day:v1'
const ARCHIVE_RETRY_MS = 30000
// Receipts never expire. Recompute the two live detail ranges for each
// midnight pass, even when it starts before the DAU rollover job.
const dauLevelOptions = { skipCleanupPrefixes: () => [
  'received:', 'received-id:', 'received-private:', 'outbound_message:', 'outbound_receipts:', 'robot_groups_v2_',
  `user_group_stats:${getDauDate()}`, `user_group_stats:${getDauDate(-1)}`
] }

function logDauRedisError (selfId, error) {
  const now = Date.now()
  const last = dauRedisErrorAt.get(String(selfId)) || 0
  if (now - last < 60000) return
  dauRedisErrorAt.set(String(selfId), now)
  logger.error(`[QQBot-Plugin] DAU Redis计数失败(${selfId})`, error)
}

export default class Dau {
  constructor (self_id, sep, dauDB, accountScope = '', deferredStore) {
    this.self_id = String(self_id)
    this.sep = sep
    this.dauDB = dauDB
    this.accountScope = accountScope
    this._levelHistoryKey = `dau-level-history:${encodeURIComponent(accountScope)}`
    this.deferredStore = deferredStore
    this.storagePath = accountScope ? join('scopes-v3', encodeURIComponent(accountScope)) : this.self_id
    this._pendingArchives = new Map()
  }

  /**
   * 对数据初始化
   */
  async init () {
    if (this._closing) await this._closing
    const maintenance = globalThis[Symbol.for('QQBotPlugin.maintenance')]
    if (this._maintenanceClosing || maintenance?.active || maintenance?.sealed) throw Error('维护期间不能启动 DAU')
    if (this._initialized) return
    if (this._initializing) return this._initializing
    this._archiveClosing = false
    this._closeFailure = null
    this._archiveLoaded = false
    this._levelInboundReady = false
    this._initializing = this._initialize().then(result => {
      this._initialized = true
      return result
    }).catch(async error => {
      this._levelInboundReady = false
      await this._redisWriter?.close().catch(() => {})
      try { await (this._scopeDb || this.db)?.close?.() } catch {}
      this._scopeDb = null
      this.db = null
      throw error
    }).finally(() => { this._initializing = null })
    return this._initializing
  }

  get closed () { return this._archiveClosing === true }

  // The date and daily maps are published before startup recovery finishes.
  // Queries must fail promptly even when the backend never finishes opening.
  get _queryUnavailable () {
    return !this.today || this.db === null || this._initialized === false || Boolean(this._initializing || this._archiveLoading)
  }

  async _initialize () {
    // 时间
    this.today = getDauDate()
    this.yesterday = getDauDate(-1)
    if (this.accountScope && ['level', 'redis'].includes(this.dauDB)) {
      // The scope's Level lock serializes selection and migration across restarts.
      this._scopeDb = new Level(join(_path, 'plugins', 'QQBot-Plugin', 'db', this.storagePath), dauLevelOptions)
      await this._scopeDb.open({ cleanup: false })
      const directory = join(_path, 'data', 'QQBotDAU', this.storagePath)
      this._sharedReceipts = await selectDauBackend(this, typeof redis === 'undefined' ? null : redis, directory, async (backend, shared) => {
        const source = new Dau(this.self_id, this.sep, backend, this.accountScope, this.deferredStore)
        Object.assign(source, { today: this.today, yesterday: this.yesterday, tomorrow: getDauDate(1), _scopeDb: this._scopeDb, _sharedReceipts: shared })
        // No jobs or background writers on the source. Finish uncertain writes
        // and old monthly archives before copying only the native daily data.
        try {
          await source._openBackend()
          if (backend === 'redis' && source.deferredStore) await source.recoverRedisInbound()
          source._archiveClosing = true
          await source._loadArchives()
        } finally { await source._redisWriter?.close() }
        if (!source._archiveLoaded || source._recoverArchivesUntil || source._pendingArchives.size || source._archiveJournal || source._archiveDayMarker !== source.today) {
          throw new Error('DAU 原库归档未完成，请先恢复原库或月文件后重试切换')
        }
        return source
      })
    }
    if (await this._openBackend() === false) return false
    await this._loadArchives()

    // 定时任务
    if (!this._archiveClosing) this.job = this.setScheduleJob()
    if (!this._archiveClosing && this.dauDB === 'redis' && this.deferredStore) {
      const recover = () => this.recoverRedisInbound().catch(error => logDauRedisError(this.self_id, error))
      void recover()
      this._redisInboundTimer = setInterval(recover, 30000)
      this._redisInboundTimer.unref?.()
    }
  }

  async _openBackend () {
    switch (this.dauDB) {
      case 'redis': {
        const prefix = dauRedisPrefix(this.self_id, this.accountScope)
        const normalizeRedisKey = key => {
          const params = String(key).split(':')
          if (params.length < 2) params.push(this.today)
          return `${prefix}${params.join(':')}`
        }
        const incrementRedisKeys = async (keys = [], memberships = []) => {
          const redisKeys = [...new Set(keys.filter(Boolean).map(normalizeRedisKey))]
          if (!redisKeys.length) return []
          if (typeof redis.multi === 'function') {
            const batch = redis.multi()
            for (const redisKey of redisKeys) batch.incr(redisKey)
            for (const [key, id] of memberships) batch.sAdd(normalizeRedisKey(key), id)
            return batch.exec()
          }
          if (typeof redis.incr === 'function') return Promise.all([
            ...redisKeys.map(key => redis.incr(key)),
            ...memberships.map(([key, id]) => redis.sAdd(normalizeRedisKey(key), id))
          ])
          throw new Error('Redis client does not support incr or multi')
        }
        this.db = {
          get: async (key) => {
            const data = await redis.get(normalizeRedisKey(key))
            switch (typeof data) {
              case 'number':
                return data
              case 'string':
                try {
                  return JSON.parse(data)
                } catch (error) {
                  return data
                }
              default:
                return data
            }
          },
          set: (key, data, expire) => {
            const params = key.split(':')
            if (params.length < 2) params.push(this.today)
            key = params.join(':')
            switch (params[0]) {
              case 'archive_pending':
              case 'archive_day':
              case 'friend_add':
              case 'friend_delete':
                return redis.set(`${prefix}${key}`, JSON.stringify(data))
              case 'call_stats':
              case 'group_decrease':
              case 'group_increase':
                return redis.set(`${prefix}${key}`, JSON.stringify(data), expire ? { EX: expire * 24 * 60 * 60 } : undefined)
              case 'dau_stats':
              case 'all_user':
              case 'all_group':
              case 'all_group_member':
              case 'user_group_stats':
                break
              case 'receive_msg_count':
              case 'receive_msg_full_count':
              case 'receive_msg_at_count':
              case 'send_msg_count':
                return redis.incr(`${prefix}${key}`)
              default:
                break
            }
          },
          increment: incrementRedisKeys,
          // Only pre-upgrade writers used mixed spellings. Normalize once on
          // open/rollover, keeping SCARD and the atomic report on the hot path.
          normalizeActiveUsers: async day => {
            for (const kind of ['user', 'user_full', 'user_at']) {
              const key = `${prefix}active_${kind}:${day}`
              let cursor = '0'
              do {
                // TRSS SQLite SSCAN sorts and slices the entire set on every
                // call. Normalizing in place would move its offset mid-scan.
                const page = redis.sScan && !redis.isSqlite ? await redis.sScan(key, cursor, { COUNT: 512 })
                  : { cursor: 0, members: await redis.sMembers(key) }
                cursor = page.cursor
                let batch, queued = 0
                for (const id of page.members) {
                  const canonical = this._dailyUserId(id)
                  if (canonical === id) continue
                  batch ||= redis.multi()
                  // Adding first preserves both membership and any existing TTL.
                  batch.sAdd(key, canonical)
                  batch.sRem(key, id)
                  if (++queued % 512 === 0) { await batch.exec(); batch = null }
                }
                if (batch) await batch.exec()
              } while (cursor != 0)
            }
          },
          async activitySnapshot (day, counts, kinds, members) {
            const transaction = redis.multi()
            for (const name of counts) transaction.get(normalizeRedisKey(`${name}:${day}`))
            for (const kind of kinds) {
              const key = normalizeRedisKey(`active_${kind}:${day}`)
              if (members && Object.hasOwn(members, kind)) transaction.sMembers(key)
              else transaction.sCard(key)
            }
            const result = await transaction.exec()
            return result.map((value, index) => {
              if (Array.isArray(value)) {
                members[kinds[index - counts.length]] = value
                return value.length
              }
              return value == null ? null : Number(value)
            })
          },
          cardinality: key => redis.sCard(prefix + key),
          members: key => redis.sMembers(prefix + key),
          async retainFriendMap (kind, date) {
            // The empty map proves that this direction was measured. PERSIST
            // removes a legacy TTL without replacing a concurrent update.
            const key = `${prefix}${kind}:${date}`
            await redis.set(key, '{}', { NX: true })
            await redis.persist(key)
          },
          expireFriends: date => Promise.all(['friend_add', 'friend_delete'].map(kind => redis.expire(`${prefix}${kind}:${date}`, 2 * 86400))),
          expireMembers: date => Promise.all(['user', 'user_full', 'user_at', 'group', 'group_full', 'group_at']
            .map(kind => redis.expire(`${prefix}active_${kind}:${date}`, 2 * 86400)))
        }
        break
      }
      case 'level': {
        this.db = this._scopeDb || new Level(join(_path, 'plugins', 'QQBot-Plugin', 'db', this.storagePath), dauLevelOptions)
        if (!this._scopeDb) await this.db.open({ cleanup: false })
        break
      }
      default:
        this.dauDB = false
        this.db = {
          get: () => { },
          set: () => { }
        }
        return false
    }
    this._receiptDb = this._sharedReceipts ? this._scopeDb : this.dauDB === 'level' ? this.db : null
    this.robotGroups = createDauGroupChanges(this._receiptDb?.db, this._receiptDb ? null : redis, this.self_id, this.accountScope)
    await this.robotGroups.init()
    await this.initData()
    if ((this._receiptDb || this._scopeDb) && this.deferredStore?.pendingLevelInboundKeys) {
      // Before a later Redis startup, a Resume can reach the journal before
      // the selector opens. Record only that native Level receipts may exist.
      if (this._receiptDb && this.accountScope && !await this.deferredStore.read(this._levelHistoryKey)) {
        await (await this.deferredStore.db()).put(this._levelHistoryKey, true, { sync: true })
      }
      // A failed switch can leave the requested backend's queue on disk.
      // Only the selected Level owner can settle redis-in locally. Migration
      // from Redis first resolves all uncertain writes on the source.
      if (this.dauDB === 'level' && this._scopeDb && this.deferredStore.pendingRedisInboundKeys) {
        await this.recoverRedisInbound()
      }
      // A verified replay may refer to any physical spelling of an older
      // private ID. Settle the old queue through the normal receipt checks
      // before exposing business-key reconciliation to concurrent deliveries.
      for await (const key of this.deferredStore.pendingLegacyLevelInboundKeys(this.accountScope)) {
        await this._commitLevelInbound(key)
      }
      // Include rows staged during the first pass in the second snapshot.
      this._levelInboundReady = true
      for await (const key of this.deferredStore.pendingLevelInboundKeys(this.accountScope)) {
        await this._commitLevelInbound(key)
      }
    }
  }

  async _loadArchives () {
    this._archiveLoading = true
    try { await this._loadArchiveCheckpoint() } finally { this._archiveLoading = false }
  }

  async _loadArchiveCheckpoint () {
    // Keep a durable pointer to the days whose snapshots may still exist only
    // in the daily counters. Advance it only after committing the journal.
    this._archiveDayMarker = await this._readDauArchiveValue(ARCHIVE_DAY)
    if (this._archiveDayMarker != null && (typeof this._archiveDayMarker !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(this._archiveDayMarker) ||
        !Number.isFinite(Date.parse(this._archiveDayMarker)))) throw new Error('DAU归档日期检查点无效')
    if (!this._archiveDayMarker) {
      // Give the current day's legacy Level row the new rollover lifetime too.
      const key = `dau_stats:${this.today}`
      if (this.dauDB === 'level' && this.db.db && (await this._readDauArchiveValue(key))?.expiredTime) {
        await this.db.db.put(key, this.stats, { sync: true })
      }
      await this._markArchiveDay(this.today)
    }
    this._recoverArchivesUntil = this.today
    await this._flushDayArchives()
  }

  _emptyStats () {
    return _.reduce(_.keys(dauAttr), (acc, key) => {
      acc[key] = 0
      return acc
    }, {})
  }

  async ensureCurrentDay () {
    if (this._queryUnavailable) throw new Error('DAU 初始化尚未完成')
    if (this._dayRollover) return this._dayRollover
    if (this._archiveClosing) return
    const currentDay = getDauDate()
    if (currentDay === this.today) return
    this._dayRollover = (async () => {
      await Promise.allSettled(this._pendingDailyWrites || [])
      await this._verifyDailyWrite?.()
      const previousDay = this.today
      const snapshot = { ...await this.getStats(previousDay), time: previousDay }
      // A running retry may already have scanned receipts for its own days.
      if (this._archiveWrite) await this._archiveWrite
      this._pendingArchives.set(previousDay, snapshot)
      const checkpointed = await this._flushDayArchives()

      const yesterday = moment(currentDay).subtract(1, 'day').format('YYYY-MM-DD')
      await this.initData(currentDay, yesterday)
      if (checkpointed && this._archiveDayMarker) {
        try { await this._markArchiveDay(currentDay) } catch (error) {
          logger.error(`[QQBot-Plugin] DAU归档日期保存失败(${this.self_id})`, error)
        }
      }
    })().finally(() => { this._dayRollover = null })
    return this._dayRollover
  }

  _flushDayArchives () {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.resolve(false)
    if (this._archiveWrite) return this._archiveWrite
    clearTimeout(this._archiveRetry)
    this._archiveRetry = null
    this._archiveWrite = this._writeDayArchives().finally(() => {
      this._archiveWrite = null
      if ((!this._archiveLoaded || this._recoverArchivesUntil || this._pendingArchives.size || this._archiveJournal || this._archiveDayMarker < this.today) && !this._archiveClosing) {
        this._archiveRetry = setTimeout(() => { void this._flushDayArchives() }, ARCHIVE_RETRY_MS)
        this._archiveRetry.unref?.()
      }
    })
    return this._archiveWrite
  }

  async _readDauArchiveValue (key) {
    if (this.dauDB !== 'level' || !this.db.db) return this.db.get(key)
    try { return await this.db.db.get(key) } catch (error) {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    }
  }

  async _markArchiveDay (day) {
    if (this._archiveDayMarker >= day) return
    if (this.dauDB === 'level' && this.db.db) await this.db.db.put(ARCHIVE_DAY, day, { sync: true })
    else await this.db.set(ARCHIVE_DAY, day, 0)
    this._archiveDayMarker = day
  }

  async _recoverDayArchives (until) {
    for (let day = this._archiveDayMarker; day < until; day = moment(day).add(1, 'day').format('YYYY-MM-DD')) {
      if (this.getArchivedStats(day, { recovering: true })) continue
      const daily = await this.getCurrentStats(day, { recovering: true })
      const combined = await this.withOutboundReceipts(day, daily)
      const row = await this.robotGroups.stats(day, combined, { current: true }) ?? combined
      if (row) this._pendingArchives.set(day, { ...row, time: day })
    }
    this._recoverArchivesUntil = null
  }

  async _writeDayArchives () {
    const save = rows => this.dauDB === 'level' && this.db.db
      ? this.db.db.put(ARCHIVE_PENDING, rows, { sync: true })
      : this.db.set(ARCHIVE_PENDING, rows, 0)
    let snapshots, checkingRedis = false
    try {
      if (!this._archiveLoaded) {
        // The generic Level wrapper converts read errors to null. Only a
        // missing key permits starting a new journal.
        const saved = await this._readDauArchiveValue(ARCHIVE_PENDING)
        if (saved != null && (!Array.isArray(saved) || saved.some(row => !/^\d{4}-\d{2}-\d{2}$/.test(row?.time)))) {
          throw new Error('待归档记录格式无效')
        }
        this._archiveJournal = Boolean(saved?.length)
        for (const row of saved || []) if (!this._pendingArchives.has(row.time)) this._pendingArchives.set(row.time, row)
        this._archiveLoaded = true
      }
      // Resolve Redis receipts before sealing native sets on both restart and
      // rollover. Once the sets expire we cannot determine member overlap.
      // A saved snapshot may predate the recovered journal revision.
      if (this.dauDB === 'redis' && this.deferredStore?.pendingRedisInboundKeys &&
          (this._archiveDayMarker < this._recoverArchivesUntil || this._pendingArchives.size)) {
        checkingRedis = true
        await this._scanRedisInbound({ archiving: true })
        for (const [day, snapshot] of this._pendingArchives) {
          this._validateArchiveRows([snapshot], day.slice(0, 7))
          this._pendingArchives.set(day, await this.withDeferredDau(day, snapshot))
        }
        checkingRedis = false
        this._pendingArchiveReadError = null
      }
      if (this._recoverArchivesUntil) await this._recoverDayArchives(this._recoverArchivesUntil)
      this._archiveReadError = null
      snapshots = [...this._pendingArchives.values()]
      if (snapshots.length || this._archiveJournal) await save(snapshots)
      this._archiveJournal = snapshots.length > 0
      if (this._archiveDayMarker < this.today) await this._markArchiveDay(this.today)
    } catch (error) {
      // Pending rows can predate the checkpoint, or come from a live rollover
      // with no recovery interval. Their native zeros still need Redis receipts.
      if (checkingRedis) this._pendingArchiveReadError = error
      // A failed read can hide whole days. A failed save still leaves all
      // snapshots available in memory for queries and the next retry.
      if (!this._archiveLoaded || this._recoverArchivesUntil) this._archiveReadError = error
      logger.error(`[QQBot-Plugin] DAU待归档记录读写失败(${this.self_id})`, error)
      return false
    }

    let archived = false
    for (const snapshot of snapshots) {
      const day = snapshot.time
      try {
        await this._archiveDay(snapshot)
        if (this.dauDB === 'level' && this.db.db) await this.db.db.del(`dau_stats:${day}`)
        // Yesterday's user comparison still needs identities. Keep the sets
        // until the totals are safely archived, then match Level's two-day retention.
        if (this.dauDB === 'redis' && this.accountScope) await this.db.expireMembers(day)
        if (this.dauDB === 'redis') await this.db.expireFriends(day)
        if (this._pendingArchives.get(day) === snapshot) { this._pendingArchives.delete(day); archived = true }
      } catch (error) {
        logger.error(`[QQBot-Plugin] DAU归档失败，稍后重试(${this.self_id}, ${day})`, error)
      }
    }
    if (archived) {
      try {
        const pending = [...this._pendingArchives.values()]
        await save(pending)
        this._archiveJournal = pending.length > 0
      } catch (error) {
        logger.error(`[QQBot-Plugin] DAU待归档记录保存失败(${this.self_id})`, error)
      }
    }
    return true
  }

  async _archiveDay (snapshot) {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('DAU 归档已关闭')
    if (typeof snapshot?.time !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.time)) throw new Error('DAU 待归档日期无效')
    const month = snapshot.time.slice(0, 7)
    const directory = join(_path, 'data', 'QQBotDAU', this.storagePath)
    const file = join(directory, `${month}.json`)
    const tmp = `${file}.${randomUUID()}.tmp`
    await fs.promises.mkdir(directory, { recursive: true })
    const history = await fs.promises.readFile(file, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    // Check the original file before replacing even the matching day. Never
    // discard evidence of a corrupt row or retire its pending replacement.
    this._validateArchiveRows(history, month)
    this._validateArchiveRows([snapshot], month)
    const index = history.findIndex(item => item.time.slice(0, 10) === snapshot.time)
    if (index >= 0) history[index] = snapshot
    else history.push(snapshot)
    history.sort((a, b) => String(a?.time || '').localeCompare(String(b?.time || '')))
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(history, null, '\t'), { encoding: 'utf8', flush: true })
      if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('DAU 归档已关闭')
      await fs.promises.rename(tmp, file)
    } finally { await fs.promises.unlink(tmp).catch(() => {}) }
  }

  async _deferredSnapshot (days) {
    if (!this.deferredStore) return
    // A concurrent archive retry can clear the error while a report is
    // reading. Never capture pre-recovery rows for use after that retry.
    this._checkArchiveRead(days[0], this.yesterday)
    // A backup moves a replay between two dates in one batch. Per-day reads
    // can straddle that batch. Recheck monotonic revisions (including absent
    // days) after the last detail read without holding locks across dates.
    const read = summaryOnly => Promise.all(days.map(day => this.deferredStore.deferredDau(this.accountScope, day, { summaryOnly })))
    for (let attempt = 0; attempt < 3; attempt++) {
      const rows = await read(false), summaries = await read(true)
      if (rows.every((row, i) => row?.revision === summaries[i]?.revision)) {
        return new Map(days.map((day, i) => [day, rows[i]]))
      }
    }
    throw new Error('DAU 跨日统计正在更正，请稍后重试')
  }

  async getStats (time = this.today, groupDay = time, activity = {}) {
    if (this._queryUnavailable) throw new Error('DAU 初始化尚未完成')
    // Decide which identities are needed before reading native totals. Keep
    // both the deferred revision and native detail local to this report.
    if (activity.deferred) activity.early = activity.deferred.get(time)
    else if (time === this.today) activity.early = await this.deferredStore?.deferredDau(this.accountScope, time)
    if (time === this.today) {
      activity.members = {}
      for (const kind of Object.keys(activity.early?.members || {})) activity.members[kind] = null
      if (activity.compareUsers) activity.members.user = null
    }
    const current = time === this.today
    const base = current ? await this.getCurrentStats(time, { members: activity.members }) : this.getArchivedStats(time)
    const row = await this.withOutboundReceipts(time, base, current || activity.deferred ? activity : undefined)
    if (groupDay === time || !this.robotGroups) return await this.robotGroups?.stats(time, row, { current }) ?? row
    // The existing TRSS message-count keys use the local calendar. Keep their
    // date and show official group changes under their own Beijing date.
    const groupToday = groupDay === dauGroupDay()
    const groupArchive = this.getArchivedStats(groupDay)
    const groups = await this.robotGroups.stats(groupDay, groupArchive || (groupToday ? {} : null), { current: groupToday && !groupArchive })
    if (!row && !groups) return null
    const note = [`群变动按北京时间 ${groupDay} 统计`, groups?.group_count_note].filter(Boolean).join('，')
    return {
      ...row, group_increase_count: groups?.group_increase_count ?? null, group_decrease_count: groups?.group_decrease_count ?? null,
      group_count_only: !row || !!row.group_count_only, group_count_basis: groups?.group_count_basis, group_count_note: note
    }
  }

  async withOutboundReceipts (day, row, activity) {
    if (!this.dauDB) return row
    row = await this.withDeferredDau(day, row, activity)
    const key = `outbound_receipts:${day}`
    const count = Number(await this._readReceipt(key)) || 0
    const archived = Number(row?.outbound_receipt_count) || 0
    if (!count || count <= archived) return row
    row = this._withReceiptActivity(row)
    return { ...row, send_msg_count: (Number(row.send_msg_count) || 0) + count - archived, outbound_receipt_count: count }
  }

  _withReceiptActivity (row) {
    if (row && !row.group_count_only) return row
    return { ...row, group_count_only: false, group_count_basis: 'partial', activity_count_basis: 'deferred' }
  }

  async withDeferredDau (day, row, activity) {
    const early = activity ? activity.early : await this.deferredStore?.deferredDau(this.accountScope, day)
    if (!early || row?.early_dau?.revision === early.revision) return row
    // Archives may already include an earlier revision. Keep its native counts
    // so a delayed replay cannot add the same message or contact twice.
    // Receipt-only days have neither legacy group totals nor a measured zero
    // for native users. Preserve that distinction across archive and restart.
    row = this._withReceiptActivity(row)
    const base = { ...row.early_dau?.base }, result = { ...row }
    const original = field => {
      if (!Object.hasOwn(base, field)) base[field] = row[field] ?? (row.activity_count_basis === 'deferred' ? 0 : null)
      return base[field]
    }
    const full = early.messages.receive_msg_full || 0, at = early.messages.receive_msg_at || 0
    for (const [field, count] of Object.entries({ receive_msg_count: full + at, receive_msg_full_count: full, receive_msg_at_count: at })) {
      if (count || Object.hasOwn(base, field)) result[field] = original(field) == null ? null : base[field] + count
    }
    const today = day === this.today
    const levelActivity = this.dauDB === 'level' && !today && await this.getDB('user_group_stats', day)
    // A corrected replay may have removed the last deferred member of a
    // kind after archival. The archived base is then the exact native total.
    for (const kind of Object.keys(early.memberRevisions || {})) {
      const field = `${kind}_count`
      if (!early.members[kind] && Object.hasOwn(base, field)) result[field] = base[field]
    }
    for (const [kind, ids] of Object.entries(early.members)) {
      const field = `${kind}_count`, native = original(field)
      if (!today && row?.early_dau && Number.isFinite(result[field]) &&
          (early.memberRevisions?.[kind] ?? early.memberRevisionBase ?? Infinity) <= row.early_dau.revision) continue
      let recorded = activity?.members?.[kind]
      if (!recorded) {
        if (kind.startsWith('friend_')) recorded = Object.keys((today ? this[kind] : await this.getDB(kind, day)) || {})
        else if (this.dauDB === 'level') recorded = Object.keys((today ? this.today_user_data : levelActivity)?.[kind] || {})
        else recorded = await this.db.members(`active_${kind}:${day}`)
      }
      // Expired pre-upgrade details cannot prove overlap with a positive aggregate.
      const normalize = values => kind.startsWith('group') ? values : values.map(this._dailyUserId)
      const all = new Set(normalize(recorded))
      const complete = native === 0 || recorded.length === native || all.size === native
      for (const id of normalize(ids)) all.add(id)
      result[field] = complete ? all.size : null
    }
    result.early_dau = { revision: early.revision, base }
    return result
  }

  async getCurrentStats (time = this.today, { recovering = false, members } = {}) {
    if (!recovering && this._queryUnavailable) throw new Error('DAU 初始化尚未完成')
    if (time !== this.today && !recovering) {
      const archived = this.getArchivedStats(time)
      if (archived || this.dauDB === 'level') return archived
      recovering = true
    }
    if (this.dauDB === 'level') {
      if (recovering && time !== this.today) {
        const stats = await this.getDB('dau_stats', time)
        if (!stats) return stats
        const activity = await this.getDB('user_group_stats', time)
        for (const kind of ['user', 'user_full', 'user_at']) this._mergeDailyUsers(activity?.[kind], stats, kind)
        for (const kind of ['friend_add', 'friend_delete']) this._mergeDailyUsers(await this.getDB(kind, time), stats, kind)
        return stats
      }
      // The Level writer publishes maps and totals together. Capture both
      // synchronously, before a later batch can replace either one.
      for (const kind of Object.keys(members || {})) {
        const entries = kind.startsWith('friend_') ? this[kind] : this.today_user_data?.[kind]
        members[kind] = Object.keys(entries || {})
      }
      return { ...this.stats }
    } else {
      const counts = ['receive_msg_count', 'receive_msg_full_count', 'receive_msg_at_count', 'send_msg_count']
      const kinds = ['user', 'user_full', 'user_at', 'group', 'group_full', 'group_at']
      if (recovering && this.accountScope && time !== this.today) await this.db.normalizeActiveUsers(time)
      const snapshot = this.accountScope && await this.db.activitySnapshot(time, counts, kinds, members)
      const values = snapshot ? snapshot.slice(0, counts.length) : await Promise.all(counts.map(key => this.db.get(`${key}:${time}`)))
      const active = snapshot ? snapshot.slice(counts.length) : await Promise.all(kinds.map(async kind => {
        if (kind === 'user' || kind === 'group') {
          const ids = await this.legacyActiveIds(kind, time)
          if (members && Object.hasOwn(members, kind)) members[kind] = ids
          return ids.length
        }
        return null
      }))
      const sizes = await Promise.all(['group_increase', 'group_decrease', 'friend_add', 'friend_delete'].map(async key => {
        const entries = time === this.today ? this[key] : await this.getDB(key, time)
        if (recovering && entries == null && key.startsWith('friend_')) return null
        if (time !== this.today && key.startsWith('friend_')) this._mergeDailyUsers(entries)
        const ids = Object.keys(entries || {})
        if (members && Object.hasOwn(members, key)) members[key] = ids
        return ids.length
      }))
      if (recovering && values.every(value => value == null) && active.every(value => !value) &&
          !sizes[0] && !sizes[1] && sizes[2] == null && sizes[3] == null) return null
      const stats = {
        ...Object.fromEntries(counts.map((key, index) => [key, values[index] || 0])),
        ...Object.fromEntries(kinds.map((kind, index) => [`${kind}_count`, active[index]])),
        activity_count_basis: this.accountScope ? 'openid' : 'framework',
        group_increase_count: sizes[0], group_decrease_count: sizes[1],
        friend_add_count: sizes[2], friend_delete_count: sizes[3]
      }
      if (this._sharedReceipts) {
        const missing = time === this.today ? this._missingMetrics : await this.getDB('missing_metrics', time)
        for (const key of missing || []) stats[key] = null
      }
      const legacy = time === this.today ? this._legacyStats : this.accountScope && await this.getDB('legacy_stats', time)
      if (legacy) {
        stats.activity_count_basis = legacy.activity_count_basis
        stats.group_count_basis = 'legacy'
        for (const key of ['group_increase_count', 'group_decrease_count']) stats[key] = legacy[key]
        // The framework did not measure at/full membership. An old Level
        // total can also outlive its identities. Avoid adding overlapping sets.
        for (const key of Object.keys(stats)) {
          if (legacy[key] === null) stats[key] = null
          else if (/^(user|group|friend)_/.test(key) && Number.isFinite(legacy[key])) {
            stats[key] = Math.max(stats[key] ?? 0, legacy[key])
          }
        }
      }
      return stats
    }
  }

  _checkArchiveRead (first, last) {
    if (this._queryUnavailable) throw new Error('DAU 初始化尚未完成')
    if (this._pendingArchiveReadError) {
      for (const day of this._pendingArchives.keys()) {
        if (day >= first && day <= last) throw this._pendingArchiveReadError
      }
    }
    if (this._archiveReadError && (!this._archiveLoaded || (first < this._recoverArchivesUntil && last >= this._archiveDayMarker))) {
      throw this._archiveReadError
    }
  }

  getArchivedStats (date, { recovering = false } = {}) {
    const text = String(date || '')
    if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return null
    const day = text.slice(0, 10), month = day.slice(0, 7)
    if (!recovering) this._checkArchiveRead(day, day)
    const pending = this._pendingArchives?.get(day)
    if (pending) {
      this._validateArchiveRows([pending], month)
      return this.archivedMetrics(pending)
    }
    const file = join(_path, 'data', 'QQBotDAU', this.storagePath, `${month}.json`)
    let content
    try { content = fs.readFileSync(file, 'utf8') } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return null
    }
    const selected = this._parseArchiveMonth(content, month).get(day)
    return selected ? this.archivedMetrics(selected) : null
  }

  // 单日、月平均和重启补记都必须能确认整份月档有效，才能判断某日缺失。
  _parseArchiveMonth (content, month) {
    return this._validateArchiveRows(JSON.parse(content), month)
  }

  _validateArchiveRows (stored, month) {
    if (!Array.isArray(stored)) throw new Error(`DAU 月归档 ${month} 格式无效`)
    const dates = new Map()
    const invalidCount = value => value != null && (!Number.isSafeInteger(value) || value < 0)
    for (const row of stored) {
      const time = row?.time
      const day = typeof time === 'string' ? time.slice(0, 10) : ''
      if (!/^\d{4}-\d{2}-\d{2}(?:[T ].+)?$/.test(time) || day.slice(0, 7) !== month ||
          !Number.isFinite(Date.parse(time)) || new Date(day).toISOString().slice(0, 10) !== day || dates.has(day)) {
        throw new Error(`DAU 月归档 ${month} 第 ${dates.size + 1} 行日期无效或重复`)
      }
      const metrics = Object.keys(dauAttr).filter(key => Object.hasOwn(row, key))
      if (!metrics.length || [...metrics, 'outbound_receipt_count'].some(key => invalidCount(row[key]))) {
        throw new Error(`DAU 月归档 ${day} 统计值无效`)
      }
      if (Object.hasOwn(row, 'early_dau')) {
        const early = row.early_dau, base = early?.base
        if (!Number.isSafeInteger(early?.revision) || early.revision < 0 || !base || typeof base !== 'object' || Array.isArray(base) ||
            Object.entries(base).some(([key, value]) => !Object.hasOwn(dauAttr, key) || invalidCount(value))) {
          throw new Error(`DAU 月归档 ${day} early_dau 统计基数无效`)
        }
      }
      dates.set(day, row)
    }
    return dates
  }

  async scan (MATCH) {
    let cursor = 0
    const keys = new Set()
    do {
      const res = await redis.scan(cursor, { MATCH, COUNT: 10000 })
      cursor = res.cursor
      for (const key of res.keys) keys.add(key)
    } while (cursor != 0)
    return [...keys]
  }

  async legacyActiveIds (kind, time) {
    const prefix = `Yz:count:receive:msg:${kind}:${this.self_id}${this.sep}`
    const suffix = `:${time.replaceAll('-', ':')}`
    const pattern = prefix.replace(/[\\*?\[\]]/g, '\\$&') + '*' + suffix
    const keys = await this.scan(pattern)
    const ids = keys.filter(key => key.startsWith(prefix) && key.endsWith(suffix) && key.length > prefix.length + suffix.length)
      .map(key => key.slice(prefix.length, -suffix.length))
    if (kind !== 'user') return ids
    return [...new Set(ids.map(id => /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id))]
  }

  archivedMetrics (row) {
    const stats = { ...row }
    // Old receipt-only days synthesized zero bases for the affected fields.
    // Only receipt totals are present, with no independent daily counters.
    const base = row.early_dau?.base
    if (!row.activity_count_basis && base?.user_count === 0 && Object.values(base).every(value => value === 0) &&
        (row.send_msg_count == null || row.send_msg_count === row.outbound_receipt_count)) {
      stats.activity_count_basis = 'deferred'
    }
    if (row.group_count_only) {
      for (const key of Object.keys(dauAttr)) {
        if (key !== 'group_increase_count' && key !== 'group_decrease_count') stats[key] = null
      }
    } else if (row.activity_count_basis !== 'openid') {
      // Legacy monthly files may contain rows from either backend. A positive
      // total with two zero breakdowns cannot be a measured pair of zeros.
      for (const kind of ['user', 'group']) {
        const full = `${kind}_full_count`, at = `${kind}_at_count`
        if (row.activity_count_basis === 'framework' || (row[`${kind}_count`] > 0 && row[full] === 0 && row[at] === 0)) {
          stats[full] = stats[at] = null
        }
      }
    }
    return stats
  }

  _recentDays (today, days = 30) {
    const dates = []
    for (let day = moment(today).subtract(days, 'days'); day.format('YYYY-MM-DD') < today; day = day.add(1, 'day')) dates.push(day.format('YYYY-MM-DD'))
    return dates
  }

  async getDauStatsMsg (e, pro, queryDate = '', { days, more = false, summaryOnly = false } = {}) {
    await this.ensureCurrentDay()
    const selectedDate = queryDate || this.today
    const report = pro && !queryDate && typeof readOverview === 'function'
      ? await readOverview(e.bot, { days, hourly: days == null }) : null
    if (report && !report.ok) return report.message
    const deferred = !report && !queryDate && this.deferredStore ? await this._deferredSnapshot([...this._recentDays(selectedDate), selectedDate]) : undefined
    const selected = report ? report.data.today : await this.getStats(selectedDate, queryDate || dauGroupDay(), { deferred })
    if (!selected) return false
    const rowLines = row => [...this.toDauMsg(row), ...(row.group_count_note ? [row.group_count_note] : [])]
    const msg = [selectedDate, ...rowLines(selected), '']
    const button = this.getButton(e.user_id, e.message_type === 'group', queryDate, pro, days)
    if (queryDate) return [msg.join('\n'), button]

    const history = report ? report.data.trend.filter(row => row.recorded) : await this.recentStats(selectedDate, 30, deferred)
    const groupYesterday = dauGroupDay(-1)
    const yesterdayDau = report ? report.data.yesterday : groupYesterday === this.yesterday
      ? history.find(row => row.time === this.yesterday) : await this.getStats(this.yesterday, groupYesterday, { deferred })
    if (selectedDate !== this.today) throw new Error('DAU 查询期间日期已切换')
    if (yesterdayDau) msg.push(this.yesterday, ...rowLines(yesterdayDau), '')
    const sampleDays = history.length
    const complete = history.filter(row => row.group_count_basis === 'official')
    const totalDAU = report ? { ...report.data.average } : {}
    if (!report) for (const key of Object.keys(dauAttr)) {
      const groupMetric = key === 'group_increase_count' || key === 'group_decrease_count'
      const rows = groupMetric && complete.length ? complete : history
      const values = rows.map(row => row[key]).filter(Number.isFinite)
      totalDAU[key] = values.length ? Math.floor(values.reduce((sum, value) => sum + value, 0) / values.length) : null
    }
    totalDAU.days = numToChinese[sampleDays] || sampleDays
    msg.push(`最近${totalDAU.days}天平均`, ...this.toDauMsg(totalDAU))
    if (complete.length < sampleDays) {
      totalDAU.group_count_note = complete.length ? `群变动平均仅使用 ${complete.length} 天完整的新口径记录` : '群变动平均含旧口径或不完整日期'
      msg.push(totalDAU.group_count_note)
    }
    if (!pro) return [msg.join('\n'), button]

    const display = row => {
      const values = Object.fromEntries(Object.keys(dauAttr).map(key => [key, Number.isFinite(row?.[key]) ? String(row[key]) : '—']))
      for (const kind of ['user', 'group']) {
        values[`${kind}_count`] += `（全量 ${values[`${kind}_full_count`]} / 非全量 ${values[`${kind}_at_count`]}）`
      }
      return { ...row, ...values }
    }
    const view = {
      totalDAU: display(totalDAU), yesterdayDau: display(yesterdayDau), todayDAU: display(selected),
      monthly: sampleDays ? `${history[0].time.slice(5)} - ${history.at(-1).time.slice(5)}` : '',
      nickname: e.bot.nickname, avatar: e.bot.avatar,
      tplFile: `${_path}/plugins/QQBot-Plugin/resources/html/DAU/DAU.html`,
      pluResPath: `${_path}/plugins/QQBot-Plugin/resources/`
    }
    // Fall back before handing anything to the message transport.
    let img
    try {
      if (report) Object.assign(view, createDauProView(report, more, summaryOnly))
      img = await puppeteer.screenshot('DAU', view)
    } catch {}
    if (!img) globalThis.Bot?.makeLog?.('info', 'DAU 图片渲染失败，改用文本统计', e.self_id)
    return [img || view.text || msg.join('\n'), button]
  }

  async recentStats (today = this.today, days = 30, deferred) {
    const directory = join(_path, 'data', 'QQBotDAU', this.storagePath)
    const dates = this._recentDays(today, days), first = dates[0]
    this._checkArchiveRead(first, moment(today).subtract(1, 'day').format('YYYY-MM-DD'))
    // A rename can retire a pending day while readFile still holds the old
    // file (or its ENOENT). Capture pending rows before the first async read.
    const pending = new Map(this._pendingArchives)
    const lastMonth = today.slice(0, 7)
    const rows = new Map()
    const add = (row, date) => {
      if (date >= first && date < today) rows.set(date, { ...this.archivedMetrics(row), time: date })
    }
    // TRSS 的 Day.js 兼容层返回新对象，Moment 则返回修改后的自身。
    for (let month = moment(first).startOf('month'); month.format('YYYY-MM') <= lastMonth; month = month.add(1, 'month')) {
      const key = month.format('YYYY-MM')
      let content
      try { content = await fs.promises.readFile(join(directory, `${key}.json`), 'utf8') } catch (error) {
        if (error.code !== 'ENOENT') throw error
        continue
      }
      this._parseArchiveMonth(content, key).forEach(add)
    }
    pending.forEach((row, date) => {
      if (date >= first && date < today) this._validateArchiveRows([row], date.slice(0, 7))
      add(row, date)
    })
    deferred ??= await this._deferredSnapshot(dates)
    const stats = await Promise.all(dates.map(async date => {
      const row = await this.withOutboundReceipts(date, rows.get(date), { early: deferred?.get(date) })
      const stats = await this.robotGroups?.stats(date, row) ?? row
      if (stats) return { ...stats, time: date }
    }))
    return stats.filter(Boolean)
  }

  getCallStatsMsg (e) {
    if (this._queryUnavailable) throw new Error('DAU 初始化尚未完成')
    const arr = _.toPairs(this.call_stats).sort((a, b) => b[1] - a[1])
    const msg = [this.today, '数据可能不准确,请自行识别']
    for (let i = 0; i < 10; i++) {
      if (!arr[i]) break
      const s = arr[i]
      msg.push(`${i + 1}: ${s[0]}\t\t${s[1]}次`)
    }
     return [msg.join('\n'), this.getButton(e.user_id, e.message_type === 'group')]
  }

  async callStat (arr, isall = false) {
    const group = []
    const color = []
    let all = 0
    const colorArr = ['#FFD700', '#73a9c6', '#d56565', '#70b2b4', '#1E90FF', '#bd9a5a', '#739970', '#7a6da7', '#597ea0', '#FC0AD3', '#989598']
    const AllNum = arr.reduce((acc, cur) => {
      if (typeof cur[1] === 'number') return acc + cur[1]
      return acc
    }, 0)

    for (let i = 0; i < 10; i++) {
      if (!arr[i]) break
      const s = arr[i]
      const percent = AllNum ? Number((s[1] / AllNum * 100).toFixed(0)) : 0
      if (percent < 1) continue
      group.push({
        name: s[0],
        num: s[1],
        percent: percent + '%'
      })
      all += s[1]
    }

    if (all !== AllNum) {
      group.push({
        name: '其他',
        num: AllNum - all,
        percent: ((AllNum - all) / AllNum * 100).toFixed(0) + '%'
      })
    }
    group.sort((a, b) => b.num - a.num)
    for (const i in group) {
      group[i].color = colorArr[i]
      color.push(colorArr[i])
    }
    if (isall) {
      return {
        group,
        color: JSON.stringify(color),
        group_by: JSON.stringify(group)
      }
    }
    // Use unrounded shares to keep the SVG ring closed even when the
    // displayed percentages add up to 99 or 101.
    let offset = 0
    const slices = group.map(item => {
      const share = item.num / AllNum * 100
      const slice = { ...item, offset: -offset, share, percent: item.percent === '0%' && share > 0 ? '<1%' : item.percent }
      offset += share
      return slice
    })
    const total = AllNum.toLocaleString('zh-CN')
    const renderdata = {
      group: slices, total,
      shortTotal: total.length > 8 ? AllNum.toLocaleString('zh-CN', { notation: 'compact', maximumFractionDigits: 2 }) : '',
      tplFile: `${_path}/plugins/QQBot-Plugin/resources/html/Stat/Stat.html`,
      pluResPath: `${_path}/plugins/QQBot-Plugin/resources/`
    }

    let img = await puppeteer.screenshot('DAU', renderdata)
    if (!img) return false
    return img
  }

  async getUserStatsMsg (e) {
    await this.ensureCurrentDay()
    const date = this.today, prior = this.yesterday
    const activity = { compareUsers: true, deferred: await this._deferredSnapshot([prior, date]) }
    const groups = await this.getStats(date, dauGroupDay(), activity)
    let today = activity.members.user
    let yesterday = this.dauDB === 'level' ? Object.keys(this.yestoday_user_data.user)
      : this.accountScope ? await this.db.members(`active_user:${prior}`) : await this.legacyActiveIds('user', prior)
    const earlyYesterday = activity.deferred?.get(prior)
    // Check native detail before merging late users. They can fill an apparent
    // gap in the archived total without identifying the missing native users.
    const archive = this.getArchivedStats(prior)
    const previous = (await this.withDeferredDau(prior, archive, { early: earlyYesterday, members: { user: yesterday } }))?.user_count
    if (date !== this.today) throw new Error('DAU 查询期间日期已切换')
    const base = archive?.early_dau?.base
    const native = base && Object.hasOwn(base, 'user_count') ? base.user_count : archive?.user_count
    const nativeComplete = archive?.activity_count_basis !== 'deferred' && native === new Set(yesterday.map(this._dailyUserId)).size
    today = [...new Set([...today, ...(activity.early?.members.user || [])].map(this._dailyUserId))]
    yesterday = [...new Set([...yesterday, ...(earlyYesterday?.members.user || [])].map(this._dailyUserId))]
    const complete = groups?.user_count === today.length && nativeComplete && previous === yesterday.length
    const returning = complete ? _.intersection(today, yesterday).length : null
    const msg = [
      '当前数据:',
      '当前用户量: ' + (e.bot?.fl?.size ?? '未知'),
      `今日活跃用户(全量/非全量): ${groups?.user_full_count ?? '未知'}/${groups?.user_at_count ?? '未知'}`,
      '当前群聊量: ' + (e.bot?.gl?.size ?? '未知'),
      `今日活跃群聊(全量/非全量): ${groups?.group_full_count ?? '未知'}/${groups?.group_at_count ?? '未知'}`,
      '',
      '今日数据:',
      `今日活跃用户: ${groups?.user_count ?? '未知'}`,
      `今日活跃群聊: ${groups?.group_count ?? '未知'}`,
      `新增群数: ${groups?.group_increase_count ?? '—'}`,
      `减少群数: ${groups?.group_decrease_count ?? '—'}`,
      ...(groups?.group_count_note ? [groups.group_count_note] : []),
      '',
      '相较昨日:',
      `相同用户: ${returning ?? '—'}`,
      `减少用户: ${complete ? yesterday.length - returning : '—'}`
    ]
     return [msg.join('\r'), this.getButton(e.user_id, e.message_type === 'group')]
  }

  getButton (user_id, restricted = true, date = '', pro = false, days) {
    const permission = restricted ? { permission: user_id } : {}
    const suffix = date ? ` ${date}` : ''
    const rows = [[
      { text: 'dau', callback: `#QQBotdau${suffix}`, ...permission },
      { text: 'daupro', callback: `#QQBotdaupro${suffix}`, ...permission }
    ], [
      { text: '调用统计', callback: '#QQBot调用统计', ...permission },
      { text: '用户统计', callback: '#QQBot用户统计', ...permission }
    ]]
    if (pro && !date) {
      const option = (text, command = text) => ({ text, callback: `#QQBotDAUPro ${command}`, ...permission })
      rows.push([option('近7天'), option('近14天')], [option('近30天'), option('更多信息', days ? `近${days}天 更多信息` : '更多信息')])
    }
    return segment.button(...rows)
  }

  setScheduleJob () {
    return schedule.scheduleJob('0 0 0 * * ?', async () => {
      try {
        await this.ensureCurrentDay()
      } catch (error) {
        logger.error('清除DAU数据出错,self_id: ' + this.self_id, error)
      }
    })
  }

  /**
   * 月度统计
   * @param {object} dat
   * @returns
   */
  monthlyDau (data) {
    const convertChart = (type, day, prefix = '') => {
      let chartData = []
      for (const i of type) {
        chartData.push({
          time: day.time,
          [`${prefix}name`]: dauAttr[`${i}_count`],
          [`${prefix}count`]: day[`${i}_count`] ?? null
        })
      }
      return chartData
    }
    let coldata = []
    let linedata = []
    data.forEach(day => {
      coldata.push(convertChart(['user', 'group'], day))
      linedata.push(convertChart(['receive_msg', 'send_msg'], day, 'line'))
    })

    return { coldata: [[], coldata.flat()], linedata: [linedata.flat(), []], time: coldata[0][0].time.slice(5) + ' - ' + coldata.pop()[0].time.slice(5) }
  }

  _mergeDailyUsers (entries, stats, kind) {
    if (!entries) return
    const names = Object.keys(entries)
    let duplicates = 0
    for (const name of names) {
      const id = this._dailyUserId(name)
      if (id === name) continue
      if (Object.hasOwn(entries, id)) duplicates++
      entries[id] = (entries[id] || 0) + entries[name]
      delete entries[name]
    }
    // Only adjust totals backed by complete pre-upgrade detail maps.
    const field = `${kind}_count`
    if (duplicates && stats?.[field] === names.length) stats[field] -= duplicates
  }

  async initData (today = this.today, yesterday = this.yesterday) {
    const next = {}
    let createDailyStats = false
    if (this.dauDB === 'redis' && this.accountScope) await this.db.normalizeActiveUsers(today)
    if (this.dauDB === 'redis' && this.accountScope) next._legacyStats = await this.getDB('legacy_stats', today)
    if (this.dauDB === 'redis' && this._sharedReceipts) next._missingMetrics = await this.getDB('missing_metrics', today)
    if (this.dauDB == 'level') {
      // 用户和群统计
      const normalizeDailyData = data => ({
        ...(data && typeof data === 'object' ? data : {}),
        user: data?.user && typeof data.user === 'object' ? data.user : {},
        group: data?.group && typeof data.group === 'object' ? data.group : {},
        user_full: data?.user_full && typeof data.user_full === 'object' ? data.user_full : {},
        user_at: data?.user_at && typeof data.user_at === 'object' ? data.user_at : {},
        group_full: data?.group_full && typeof data.group_full === 'object' ? data.group_full : {},
        group_at: data?.group_at && typeof data.group_at === 'object' ? data.group_at : {},
        user_scope_available: data == null || (data.user_scope_available ?? (Object.hasOwn(data, 'user_full') && Object.hasOwn(data, 'user_at'))),
        group_scope_available: data == null || (data.group_scope_available ?? (Object.hasOwn(data, 'group_full') && Object.hasOwn(data, 'group_at')))
      })
      const activity = await this.getDB('user_group_stats', today)
      next._hasDailyActivity = activity != null
      next.today_user_data = normalizeDailyData(activity)
      next.yestoday_user_data = normalizeDailyData(await this.getDB('user_group_stats', yesterday))

      // DAU统计
      const saved = await this.getDB('dau_stats', today)
      createDailyStats = saved == null
      next.stats = saved || this._emptyStats()
      if (this.accountScope && !saved) next.stats.activity_count_basis = 'openid'
      for (const key of _.keys(dauAttr)) if (typeof next.stats[key] !== 'number') next.stats[key] = null
      for (const kind of ['user', 'user_full', 'user_at']) {
        this._mergeDailyUsers(next.today_user_data[kind], next.stats, kind)
        this._mergeDailyUsers(next.yestoday_user_data[kind])
      }
      for (const kind of ['user', 'group']) {
        if (saved && !next.today_user_data[`${kind}_scope_available`]) {
          next.stats[`${kind}_full_count`] = next.stats[`${kind}_at_count`] = null
        }
      }

      // 保留旧的 all_* key，但不再把历史明细加载到内存。
      // 当前统计使用实时好友/群列表和 user_group_stats，避免大对象常驻及整对象写回。
      next.all_user = { total: 0 }
      next.all_group = { total: 0 }
      next.all_group_member = {}
    }
    for (const key of ['group_decrease', 'group_increase', 'friend_add', 'friend_delete', 'call_stats']) {
      if (this.dauDB === 'redis' && key.startsWith('friend_')) await this.db.retainFriendMap(key, today)
      const detail = await this.getDB(key, today)
      next[key] = detail || {}
      if (key.startsWith('friend_') && detail) this._mergeDailyUsers(detail)
      if (next.stats && key.startsWith('friend_') && detail && (!this._sharedReceipts || next.stats[`${key}_count`] != null)) {
        next.stats[`${key}_count`] = Object.keys(detail).length
      }
    }
    // A day we opened and measured as zero must survive a restart even if
    // no native message ever triggered a daily write. Skip days spent offline.
    if (createDailyStats && this.db.db) await this.db.db.put(`dau_stats:${today}`, next.stats, { sync: true })
    Object.assign(this, next, { today, yesterday })
    // 同一次调用的多包回复可能跨过午夜，仍使用原来的五分钟去重窗口。
    this.message_id_cache ||= new Map()
    this._verifyDailyWrite = null
  }

  toDauMsg (data, num = 0) {
    const msg = []
    _.each(dauAttr, (v, k) => {
      const value = data?.[k]
      msg.push(`${v}：${Number.isFinite(value) ? value : '—'}`)
    })
    return num ? _.take(msg, num) : msg
  }

  getReceiveMsgScope (data = {}) {
    const event = data.raw
    const type = event?._qqbotOriginalEvent?.t || event?._qqbotRawEvent || event?.raw?._qqbotRawEvent
    return (type ? type === 'GROUP_MESSAGE_CREATE' : event?._qqbotFullMessageCreate === true) ? 'full' : 'at'
  }

  ensureReceiveScopeStats (target) {
    if (!target) return
    if (typeof target.receive_msg_full_count !== 'number') target.receive_msg_full_count = 0
    if (typeof target.receive_msg_at_count !== 'number') target.receive_msg_at_count = 0
  }

  getReceiveScopeCounts (items = {}) {
    const values = Object.entries(items || {}).filter(([key, item]) => key !== 'total' && item && typeof item === 'object')
    return {
      full: values.filter(([, item]) => Number(item.receive_msg_full_count) > 0).length,
      at: values.filter(([, item]) => Number(item.receive_msg_at_count) > 0).length
    }
  }

  /**
   * @param {'send_msg'|'receive_msg'|'group_increase'|'group_decrease'|'friend_add'|'friend_delete'} type
   */
  async setDau (type, data, receipt) {
    if (this.dauDB && this.closed && (type === 'group_increase' || type === 'group_decrease')) throw new Error('DAU 已关闭，群变动待重放')
    const levelInbound = type === 'receive_msg' && this.dauDB === 'level' && this.deferredStore
    if (levelInbound && this._archiveClosing) throw new Error('DAU 已关闭，上行统计待重放')
    if (!this.dauDB || this._archiveClosing) return
    if (this.deferredStore && (type === 'friend_add' || type === 'friend_delete')) return this.deferInbound(type, data)
    if (type === 'receive_msg' && this.dauDB === 'redis' && this.deferredStore) return this.recordRedisMessage(data)
    const groupChange = type === 'group_increase' || type === 'group_decrease'
    if (!groupChange) {
      await this.ensureCurrentDay()
      while (this._dayRollover) await this._dayRollover
      if (levelInbound && this._archiveClosing) throw new Error('DAU 已关闭，上行统计待重放')
      if (this._archiveClosing) return
    }
    const pending = this._pendingDailyWrites ||= new Set()
    const write = groupChange ? this.robotGroups?.record(type, data.raw) : this._writeDailyDau(type, data, receipt)
    pending.add(write)
    try {
      await write
      if (type === 'send_msg' && receipt) return true
    } finally { pending.delete(write) }
  }

  _outboundKeys ({ decision_time: time, type, target_id: target, message_id: id }) {
    const date = moment(time).format('YYYY-MM-DD')
    return { date, key: `outbound_receipts:${date}`, marker: `outbound_message:${JSON.stringify([type, target, id])}` }
  }

  async _levelOutboundOps ({ date, key, marker }) {
    if (await this._readReceipt(marker)) return []
    const count = await this._readReceipt(key)
    return [{ type: 'put', key: marker, value: date }, { type: 'put', key, value: (count || 0) + 1 }]
  }

  async _readReceipt (key) {
    if (!this._sharedReceipts || this.dauDB === 'level') return this._readDauArchiveValue(key)
    try { return await this._receiptDb.db.get(key) } catch (error) {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    }
  }

  _redisOutboundReceipt ({ date, key, marker }) {
    if (this._sharedReceipts) return this._receiptDb.withExpiryWrite(async () => {
      const ops = await this._levelOutboundOps({ date, key, marker })
      if (!ops.length) return false
      await this._receiptDb.db.batch(ops, { sync: true })
      return true
    })
    const prefix = dauRedisPrefix(this.self_id, this.accountScope)
    const writer = this._redisWriter ||= new DauRedisWriter(redis, this.self_id)
    return writer.run(`if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
        redis.call('INCR', KEYS[2]); redis.call('SET', KEYS[1], ARGV[1]); return 1`,
      { keys: [prefix + marker, prefix + key], arguments: [date] })
  }

  async recordOutboundReceipt (receipt) {
    if (!this._initialized || this.closed || !this.dauDB) return false
    // 已归档的日期也可按正式消息 ID 补记，查询时只合并快照以外的增量。
    const keys = this._outboundKeys(receipt)
    const write = this.dauDB === 'redis'
      ? this._redisOutboundReceipt(keys)
      : this.db.withExpiryWrite(async () => {
          await this._verifyDailyWrite?.()
          const ops = await this._levelOutboundOps(keys)
          if (ops.length) await this.db.db.batch(ops, { sync: true })
        })
    const pending = this._pendingDailyWrites ||= new Set()
    pending.add(write)
    try { await write; return true } finally { pending.delete(write) }
  }

  _dailyUserId (id) {
    return typeof id === 'string' && /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id
  }

  _dailyIdentities (type, data, original = false) {
    const event = data.raw
    const prefix = this.self_id + this.sep
    const idOf = value => {
      let id = String(value ?? '').trim()
      if (!/^[a-f\d]{32}$/i.test(id) && id.startsWith(prefix)) id = id.slice(prefix.length)
      return isKnownQQBotOpenid(id) ? id : ''
    }
    const raw = event?._qqbotOriginalEvent?.d || event?.raw
    const author = raw?.author || event?.author
    const user = type === 'receive_msg' && event
      ? [author?.member_openid, author?.user_openid, author?.id, event.qqbot_identity?.user_openid,
          getQQBotMessageUserOpenid(raw || {}), getQQBotMessageUserOpenid(event)].find(isKnownQQBotOpenid)
      : (type.startsWith('friend_') && raw?.openid) || data.user_id
    const userId = idOf(user)
    return [!original && /^[a-f\d]{32}$/i.test(userId) ? userId.toUpperCase() : userId, idOf(raw?.group_openid || event?.group_openid || data.group_openid || data.group_id)]
  }

  _inboundRow (type, data) {
    const event = data.raw || {}, frame = event._qqbotOriginalEvent
    const [originalUser, group] = this._dailyIdentities(type, data, true)
    const user = this._dailyUserId(originalUser)
    const scope = this.getReceiveMsgScope(data), memberships = []
    if (type === 'receive_msg') {
      for (const [kind, id] of [['user', user], ['group', group]]) if (id) memberships.push([kind, id], [`${kind}_${scope}`, id])
    } else if (user) memberships.push([type, user])
    const id = event._qqbotInboundDelivery?.friendNoticeEventId || frame?.id || frame?.d?.id || data.message_id || event.notice_id || event._qqbotInboundDelivery?.businessKey || randomUUID()
    const timestamp = frame?.d?.timestamp || event._rawTimestamp || event.raw?.timestamp || event.timestamp || event.time
    const number = Number(timestamp)
    const eventTime = number > 0 ? (number < 1e11 ? number * 1000 : number) : Date.parse(timestamp)
    const officialTime = Number.isFinite(eventTime) ? eventTime : undefined
    const time = type.startsWith('friend_') ? officialTime ?? event._qqbotReceivedAt : event._qqbotReceivedAt || officialTime
    const day = moment(time).format('YYYY-MM-DD'), metric = type === 'receive_msg' ? `receive_msg_${scope}` : type
    const legacy = !group && type === 'receive_msg' && originalUser !== user ? { originalUser } : {}
    const stamp = type === 'receive_msg' ? { receivedAt: time == null ? Date.now() : Number(time) || Date.parse(time) } : {}
    return { day, metric, identity: [group || user, id], memberships, ...stamp, ...legacy }
  }

  _messageReceipt (data) {
    const inbound = data.raw?._qqbotInboundDelivery
    // A second poke envelope has its own history ID. Never substitute that
    // ID for the first envelope's persisted Redis/Level accounting identity.
    if (inbound?.pokeDauRow) return { ...inbound.pokeDauRow, delivery: inbound.statisticsKey, resumingDau: inbound.resumingDau }
    const row = this._inboundRow('receive_msg', data)
    if (!inbound?.statisticsKey) return row
    row.delivery = inbound.statisticsKey
    if (!inbound.resumingDau) return row
    row.resumingDau = true
    if (inbound.dauHistoryId) row.historyId = inbound.dauHistoryId
    else if (inbound.historyRequired) {
      // The history path waits for reconciliation, leaving priority dispatch
      // bounded. Both passes serialize on the same business receipt.
      inbound.reconcileDauHistory = historyId => this._reconcileInboundRow(row, historyId)
    }
    return row
  }

  async _reconcileInboundRow (row, historyId) {
    // A late history callback needs the same native Level check as a live
    // replay. During startup keep it pending until selection has completed.
    if (this.dauDB === 'level' || this._sharedReceipts ||
        (!this._initialized && await this.deferredStore.read(this._levelHistoryKey))) {
      return this.stageLevelMessage({ ...row, historyId })
    }
    return this.deferredStore.stageRedisInbound(this.accountScope, { ...row, historyId })
  }

  async recoverInboundHistory ({ scope, type, keys }, historyId) {
    if (!historyId || !this.deferredStore || !['level', 'redis'].includes(this.dauDB) || scope !== this.accountScope) return
    const metric = type === 'GROUP_MESSAGE_CREATE' ? 'receive_msg_full' : 'receive_msg_at'
    // Reuse the original day, target and memberships. Rebuilding a row from
    // the new envelope could count a filtered or already settled message.
    for (const delivery of keys) {
      const row = await this.deferredStore.inboundHistoryRow(scope, this.dauDB, metric, delivery, historyId)
      if (row) return this._reconcileInboundRow(row, historyId)
    }
  }

  deferInbound (type, data, fallback) {
    if (this.dauDB === 'redis' && type === 'receive_msg') return this.recordRedisMessage(data, () => {}, fallback)
    if (this.dauDB === 'level' && type === 'receive_msg') {
      const row = this._messageReceipt(data)
      return this.stageLevelMessage(row).catch(error => {
        if (!fallback) throw error
        // The Level audit backup restores just one event identity. Keep the
        // verified original ID so both native and deferred receipts survive.
        const identity = row.historyId ? [row.identity[0], row.historyId] : row.identity
        return fallback({ ...row, identity, self_id: this.self_id, account_scope: this.accountScope, level_pending: true })
      })
    }
    const { day, metric, identity, memberships } = this._inboundRow(type, data)
    if (type.startsWith('friend_') && !memberships.length) return Promise.resolve()
    return this.deferredStore.recordDeferredDau(this.accountScope, day, metric, identity, memberships).catch(error => {
      if (!fallback) throw error
      return fallback({ self_id: this.self_id, account_scope: this.accountScope, day, metric, memberships, identity })
    })
  }

  async stageLevelMessage (row) {
    const key = await this.deferredStore.stageLevelInbound(this.accountScope, row)
    if (this._levelInboundReady && !this.closed) await this._commitLevelInbound(key)
  }

  _commitLevelInbound (key) {
    const apply = async row => {
      if (this._receiptDb && await this._hasLevelReceipt(row, row.delivery)) return
      // An earlier cold Level delivery can precede a Redis Resume. Let the
      // Redis journal restore its day, preserving any existing Redis receipt.
      if (this.dauDB === 'redis') return this.deferredStore.stageRedisInbound(this.accountScope, { ...row, redis_pending: true }, { fromLevel: true })
      await this.deferredStore.recordDeferredDau(this.accountScope, row.day, row.metric, row.identity, row.memberships, row.delivery, row.level_pending)
    }
    return (this._receiptDb || this._scopeDb).withExpiryWrite(() => this.deferredStore.commitLevelInbound(key,
      row => this.deferredStore.withInboundHistory(this.accountScope, row, apply)))
  }

  async _hasLevelReceipt (row, delivery) {
    if (delivery && await this._readReceipt(`received:${delivery}`)) return true
    const received = delivery && await this.deferredStore?.levelInboundReceiptDay(this.accountScope, delivery)
    const original = delivery && row?.historyId && { ...row, identity: [row.identity[0], row.historyId] }
    const nativeDay = original && await this._levelIdDay(original)
    if (delivery && row && !received && this.accountScope && (this.dauDB === 'level' || original || row.level_pending)) {
      // The replay can still belong to the Redis journal after a switch.
      // Correct that binding before acknowledging a late backup or history.
      if (await this.deferredStore.reconcileRedisReceipt(this.accountScope, row, nativeDay)) return true
    }
    if (original) {
      if (nativeDay && !received) {
        await this._receiptDb.db.put(`received:${delivery}`, nativeDay, { sync: true })
        return true
      }
      const pendingBackup = this.dauDB === 'redis' && Boolean(received)
      if (await this.deferredStore.bindLevelHistory(this.accountScope, original, delivery, nativeDay, pendingBackup)) return true
    }
    if (received) {
      if (row?.level_pending && row.day < received) await this.deferredStore.restoreLevelInbound(this.accountScope, row)
      return true
    }
    // A pre-upgrade delivery may only have an ID receipt, even if this
    // replay now carries a business statistics key.
    if (!row || row.historyId === row.identity[1]) return false
    const day = await this._levelIdDay(row)
    if (day && delivery) await this._receiptDb.db.put(`received:${delivery}`, day, { sync: true })
    return Boolean(day)
  }

  async _levelIdDay (row) {
    // Redis backups keep the exact receipt spelling. Level indexes private
    // receipts by canonical OpenID, while group targets remain case-sensitive.
    const [target, id] = row.identity
    const user = /^[a-f\d]{32}$/i.test(target) && !row.memberships.some(([kind]) => kind.startsWith('group'))
    const suffix = JSON.stringify([row.metric, user ? [this._dailyUserId(target), id] : row.identity])
    let day = await this._readReceipt(`received-id:${suffix}`)
    if (!day && user) {
      const old = await this._privateLevelReceipt(suffix)
      if (old) day = await this._readReceipt(`received-id:${JSON.stringify([row.metric, old])}`)
    }
    return day
  }

  async _privateLevelReceipt (suffix) {
    if (!this._privateReceiptsIndexed) {
      const marker = 'received-private-index:v1'
      if (!await this._readReceipt(marker)) {
        await this.deferredStore.indexPrivateReceipts(this._receiptDb.db, 'received-id:', 'received-private:')
        await this._receiptDb.db.put(marker, true, { sync: true })
      }
      this._privateReceiptsIndexed = true
    }
    return this._readReceipt(`received-private:${suffix}`)
  }

  async recordRedisMessage (data, attempt = work => work(), fallback) {
    const row = this._messageReceipt(data)
    let entry
    try {
      // A resuming delivery may immediately change the deferred total during
      // Redis staging. Queue it until native receipts can be checked first.
      if (!this._levelInboundReady && !this._initialized && row.resumingDau &&
          await this.deferredStore.read?.(this._levelHistoryKey)) return await this.stageLevelMessage(row)
      // Serialize verified history with legacy backups even if the original
      // Level receipt settles the replay before it reaches Redis staging.
      if (this._sharedReceipts && row.historyId) return await this.stageLevelMessage(row)
      if (this._sharedReceipts && await this._hasLevelReceipt(row, row.delivery)) return
      entry = await this.deferredStore.stageRedisInbound(this.accountScope, row)
    } catch (error) {
      if (!fallback) throw error
      return fallback({ ...row, self_id: this.self_id, account_scope: this.accountScope, redis_pending: true,
        identity: row.originalUser ? [row.originalUser, row.identity[1]] : row.identity })
    }
    if (entry) return attempt(() => this._commitRedisInbound(entry))
  }

  async _commitRedisInbound ([key, row], { archiving = false } = {}) {
    if (archiving) {
      // An archive pass cannot await its own init or rollover. Only settle
      // dates being sealed, without changing the captured native counters.
      if (!this._pendingArchives.has(row.day) &&
          !(row.day >= this._archiveDayMarker && row.day < this._recoverArchivesUntil)) return
    } else {
      if (this._initializing) await this._initializing
      await this.ensureCurrentDay()
      while (this._dayRollover) await this._dayRollover
      if (this.closed) return
    }
    const { day, metric, identity, memberships } = row
    const prefix = dauRedisPrefix(this.self_id, this.accountScope)
    const keys = [`inbound_receipts:${day}`, `receive_msg_count:${day}`, `${metric}_count:${day}`,
      ...memberships.map(([kind]) => `active_${kind}:${day}`)].map(key => prefix + key)
    // A lost acknowledgement can span midnight. The first committed choice owns
    // this event: either native counters before archive, or the late-day journal.
    const field = JSON.stringify([metric, identity])
    const writer = this._redisWriter ||= new DauRedisWriter(redis, this.self_id)
    const apply = () => writer.run(`local prior = redis.call('HGET', KEYS[1], ARGV[1])
        if prior then return prior end
        if ARGV[2] == 'native' then
          for i=2,3 do
            local n = redis.call('GET', KEYS[i])
            if n and ((n ~= '0' and not string.match(n, '^[1-9]%d*$')) or tonumber(n) >= 9007199254740991) then return redis.error_reply('invalid DAU count') end
          end
          for i=4,#KEYS do
            local t = redis.call('TYPE', KEYS[i]).ok
            if t ~= 'none' and t ~= 'set' then return redis.error_reply('invalid DAU member set') end
          end
          redis.call('INCR', KEYS[2]); redis.call('INCR', KEYS[3])
          for i=4,#KEYS do redis.call('SADD', KEYS[i], ARGV[i-1]) end
        end
        redis.call('HSET', KEYS[1], ARGV[1], ARGV[2]); return ARGV[2]`,
      // A pre-upgrade pending row must keep its original receipt key even
      // when the member that enters today's active set uses a legacy spelling.
      { keys, arguments: [field, !archiving && day === this.today ? 'native' : 'deferred',
        ...memberships.map(([kind, id]) => kind.startsWith('user') ? this._dailyUserId(id) : id)] })
    const pending = this._pendingDailyWrites ||= new Set()
    const applyOnce = async () => this._sharedReceipts && await this._hasLevelReceipt(row, row.delivery) ? 'native' : apply()
    const work = this.deferredStore.commitRedisInbound(this.accountScope, [key, row], applyOnce, () => writer.release(keys[0], field))
    pending.add(work)
    try { await work } finally { pending.delete(work) }
  }

  recoverRedisInbound () {
    if (this.closed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.resolve()
    return this._redisInboundRecovery ||= this._scanRedisInbound().finally(() => { this._redisInboundRecovery = null })
  }

  async _scanRedisInbound ({ archiving = false } = {}) {
    let failure, cursor
    do {
      const keys = await this.deferredStore.pendingRedisInboundKeys(this.accountScope, cursor, 128)
      for (const key of keys) {
        if (this.closed && !archiving) return
        try {
          const row = await this.deferredStore.redisInboundRow(this.accountScope, key)
          if (!row) continue
          if (this.dauDB === 'level') await this._commitLevelInbound(key)
          else await this._commitRedisInbound([key, row], { archiving })
        } catch (error) {
          // A missing driver capability affects every row. Keep the journal
          // untouched and try the driver once on the next recovery pass.
          if (error.code === 'DAU_UNSUPPORTED') throw error
          failure ||= error
        }
      }
      cursor = keys.length === 128 ? keys.at(-1) : undefined
    } while (cursor)
    if (failure) throw failure
  }

  async _writeDailyDau (type, data, receipt) {
    const [user_id, group_id] = this._dailyIdentities(type, data)
    if (type.startsWith('friend_') && !user_id) return
    // 同日成功也可能在超时后被补记。所有正式回执按发送日入账，调用明细仍按处理日去重。
    const outbound = type === 'send_msg' && receipt && this._outboundKeys(receipt)
    if (this.dauDB === 'level') {
      return this.db.withExpiryWrite(() => this._writeLevelDailyDau(type, data, user_id, group_id, outbound))
    }
    switch (type) {
      case 'send_msg':
        if (outbound) {
          if (!await this._redisOutboundReceipt(outbound)) return
        } else {
          try { await this.db.increment(['send_msg_count']) } catch (error) { logDauRedisError(this.self_id, error) }
        }
        await this.setLogFnc(user_id, group_id, data.logFnc, data.message_id, data._qqbotInteractionEventId)
        break
      case 'receive_msg': {
        const scope = this.getReceiveMsgScope(data)
        const memberships = []
        if (this.accountScope) {
          for (const [kind, id] of [['user', user_id], ['group', group_id]]) {
            if (id) memberships.push([`active_${kind}`, id], [`active_${kind}_${scope}`, id])
          }
        }
        await this.db.increment(['receive_msg_count', `receive_msg_${scope}_count`], memberships)
        break
      }
      case 'friend_add':
      case 'friend_delete':
        this[type][user_id] = (this[type][user_id] || 0) + 1
        await this.db.set(`${type}:${this.today}`, this[type])
        break
    }
  }

  async _writeLevelDailyDau (type, data, user, group, outbound) {
    await this._verifyDailyWrite?.()
    const delivery = type === 'receive_msg' && data.raw?._qqbotInboundDelivery?.statisticsKey
    const row = type === 'receive_msg' && this.deferredStore && this._messageReceipt(data)
    const marker = delivery ? `received:${delivery}` : row && `received-id:${JSON.stringify([row.metric, row.identity])}`
    if (marker) {
      const received = () => this._hasLevelReceipt(row, delivery)
      if (await (row?.historyId ? this.deferredStore.withInboundHistory(this.accountScope, row, received) : received())) return
    }
    if (row) {
      const savedDay = await this.deferredStore.inboundDauDay(this.accountScope, row, false)
      // An early receipt or a message waiting in the framework queue at
      // rollover belongs to its original day, even after that day's archive.
      // Keep replays in the journal too. A still-pending fallback may prove
      // an earlier day after this runtime has already become ready.
      if (savedDay || row.day !== this.today || (delivery && data.raw._qqbotInboundDelivery.resumingDau)) {
        return this.deferredStore.recordDeferredDau(this.accountScope, savedDay || row.day, row.metric, row.identity, row.memberships, delivery)
      }
    }
    const stats = { ...this.stats }
    const increment = key => { if (stats[key] != null) stats[key]++ }
    const friend = type === 'friend_add' || type === 'friend_delete'
    if (!outbound && (!friend || !Object.hasOwn(this[type], user))) increment(`${type}_count`)
    const changes = []
    let field, detail, call
    switch (type) {
      case 'receive_msg': {
        const scope = this.getReceiveMsgScope(data)
        increment(`receive_msg_${scope}_count`)
        for (const [kind, id] of [['user', user], ['group', group]]) {
          if (!id) continue
          for (const name of [kind, `${kind}_${scope}`]) {
            const entries = this.today_user_data[name], exists = Object.hasOwn(entries, id)
            if (!exists) increment(`${name}_count`)
            changes.push([name, id, exists ? entries[id] + 1 : 1])
          }
        }
        break
      }
      case 'send_msg':
        call = this._newCall(user, group, data.logFnc, data.message_id, data._qqbotInteractionEventId)
        if (call) {
          field = 'call_stats'
          detail = { ...this[field], [call.name]: (Number(this[field][call.name]) || 0) + 1 }
        }
        break
      case 'friend_add':
      case 'friend_delete':
        field = type
        detail = { ...this[field], [user]: (Number(this[field][user]) || 0) + 1 }
        break
      default: return
    }
    // The archive owns the lifetime of totals. Only details expire.
    const ops = outbound ? await this._levelOutboundOps(outbound) : [{ type: 'put', key: `dau_stats:${this.today}`, value: stats }]
    if (!ops.length) return
    if (marker) ops.push({ type: 'put', key: marker, value: this.today })
    if (field || changes.length) {
      const expiredTime = moment(this.today).add(1, 'day').format('YYYY-MM-DD')
      if (field) ops.push({ type: 'put', key: `${field}:${this.today}`, value: { ...detail, expiredTime } })
      else if (!this._hasDailyActivity) {
        // Keep the first event inline. This bounded base also preserves the
        // legacy scope flags. Later writes never clone or serialize the maps.
        const base = { ...this.today_user_data, expiredTime }
        for (const [name, id, count] of changes) base[name] = { [id]: count }
        ops.push({ type: 'put', key: `user_group_stats:${this.today}`, value: base })
      } else {
        for (const [name, id, count] of changes) {
          ops.push({ type: 'put', key: `user_group_stats:${this.today}:${name}:${id}`, value: { count, expiredTime } })
        }
      }
    }
    const publish = () => {
      this.stats = stats
      if (field) this[field] = detail
      if (changes.length) {
        this._hasDailyActivity = true
        for (const [name, id, count] of changes) this._setDailyCount(this.today_user_data[name], id, count)
      }
      if (call) this.message_id_cache.set(call.key, call.at)
    }
    try { await this.db.db.batch(ops, { sync: true }) } catch (error) {
      // Read back an uncertain commit before deriving the next snapshot.
      this._verifyDailyWrite = async () => {
        const saved = await Promise.all(ops.map(op => this._readDauArchiveValue(op.key)))
        const committed = ops.every((op, i) => JSON.stringify(saved[i]) === JSON.stringify(op.value))
        if (committed) publish()
        this._verifyDailyWrite = null
        return committed
      }
      if (!await this._verifyDailyWrite()) throw error
      return
    }
    publish()
  }

  close () {
    if (this._archiveClosing) {
      if (this._closing) return this._closing
      if (this._maintenanceClosing && this._closeFailure) return Promise.reject(this._closeFailure)
      return Promise.resolve()
    }
    this._archiveClosing = true
    try { this.job?.cancel() } catch (error) { this._closeFailure = error }
    if (this._redisInboundTimer) clearInterval(this._redisInboundTimer)
    clearTimeout(this._archiveRetry)
    this._closing = (async () => {
      const failed = error => { this._closeFailure ||= error }
      await this._initializing?.catch(failed)
      await this._dayRollover?.catch(failed)
      await this._redisInboundRecovery?.catch(failed)
      for (const result of await Promise.allSettled(this._pendingDailyWrites || [])) {
        if (result.status === 'rejected') failed(result.reason)
      }
      if (this._maintenanceClosing && this._verifyDailyWrite) {
        try { if (!await this._verifyDailyWrite()) failed(Error('DAU 当日计数未保存')) } catch (error) { failed(error) }
      }
      if (this.db && (this._pendingArchives.size || this._archiveWrite || this._archiveJournal || this._recoverArchivesUntil)) {
        if (!await this._flushDayArchives() || this._pendingArchives.size || this._archiveJournal || this._recoverArchivesUntil) {
          failed(Error('DAU 归档未完成'))
        }
      }
      await this._redisWriter?.close().catch(failed)
      this._redisWriter = null
      await (this._scopeDb || this.db)?.close?.()
      if (this._maintenanceClosing && this._closeFailure) throw this._closeFailure
    })().catch(error => {
      this._closeFailure = error
      throw error
    }).finally(() => { this._initialized = false; this._closing = null })
    return this._closing
  }

  _newCall (user_id, group_id, logFnc, message_id, interactionId) {
    if (!logFnc) return
    const logReg = /\[.*?\[(.*?\))\]/
    if (logReg.test(logFnc)) logFnc = `[${logFnc.match(logReg)[1]}]`

    // 服务端按钮的 message_id 指向原命令，每次点击由独立事件标识。
    const cacheKey = interactionId ? `interaction:${interactionId}`
      : message_id ? `message:${message_id}` : `fallback:${user_id || ''}:${group_id || ''}:${logFnc}`
    const now = Date.now()
    const cachedAt = this.message_id_cache.get(cacheKey)
    if (cachedAt && now - cachedAt < 5 * 60 * 1000) return
    if (this.message_id_cache.size >= 10000) {
      for (const [id, time] of this.message_id_cache) {
        if (now - time >= 5 * 60 * 1000 || this.message_id_cache.size > 9000) this.message_id_cache.delete(id)
      }
    }
    return { name: logFnc, key: cacheKey, at: now }
  }

  async setLogFnc (user_id, group_id, logFnc, message_id, interactionId) {
    const call = this._newCall(user_id, group_id, logFnc, message_id, interactionId)
    if (!call) return
    this.message_id_cache.set(call.key, call.at)
    if (!this.call_stats[call.name]) this.call_stats[call.name] = 0
    this.call_stats[call.name]++
    await this.setDB('call_stats', this.call_stats, 2)
  }

  _setDailyCount (entries, id, count) {
    Object.defineProperty(entries, id, { value: count, enumerable: true, writable: true, configurable: true })
  }

  _dailyMemberRange (date) {
    return { gte: `user_group_stats:${date}:`, lt: `user_group_stats:${date};` }
  }

  async * _dailyMemberRows (date) {
    const db = this.db.db, range = this._dailyMemberRange(date)
    if (db.iterator) yield * db.iterator(range)
    else for await (const key of db.keys(range)) yield [key, await db.get(key)]
  }

  async _readDailyActivity (date, base) {
    const offset = this._dailyMemberRange(date).gte.length
    let merged = false
    for await (const [key, value] of this._dailyMemberRows(date)) {
      if (!merged) {
        // Every incremental batch already committed canonical totals. Merge
        // aliases in its legacy base before overlaying absolute counts. With
        // no such batch initData still needs the original names to fix totals.
        for (const kind of ['user', 'user_full', 'user_at']) this._mergeDailyUsers(base[kind])
        merged = true
      }
      const split = key.indexOf(':', offset), kind = key.slice(offset, split)
      if (split < 0 || !/^(user|group)(_full|_at)?$/.test(kind) || !Number.isSafeInteger(value?.count) || value.count < 1) {
        throw new Error('DAU 活跃明细无效')
      }
      this._setDailyCount(base[kind] ||= {}, key.slice(split + 1), value.count)
    }
    return base
  }

  async getDB (key, date = this.today) {
    const value = await this._readDauArchiveValue(`${key}${date ? `:${date}` : ''}`)
    if (this.dauDB !== 'level') return value
    let data = value?.__originalValue ?? value
    if (data?.expiredTime) {
      data = { ...data }
      delete data.expiredTime
    }
    if (key === 'user_group_stats' && data) return this._readDailyActivity(date, data)
    return data
  }

  /**
   * 计算过期时间存入level
   * @param {string} key
   * @param {*} data
   */
  async setDB (key, data, time = 1, date = this.today) {
    await this.db.set(`${key}${time ? `:${date}` : ''}`, data, time)
  }
}
