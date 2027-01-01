import { fileURLToPath } from 'node:url'
import { mkdir } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { fillMissing } from './configMigration.js'
import { wsDefaults } from './wsSettings.js'
import { hasExistingLevel } from './levelDirectory.js'
export { wsDefaults } from './wsSettings.js'

const sessionClearKey = scope => `session-clear:${scope}`
const sessionScope = (id, appid) => {
  if (!id || !appid || String(appid).includes(':')) throw new Error('缺少当前 AppID，无法清除 Session')
  return `${id}:${appid}`
}
const clearWhenDisabled = 'when-session-saving-disabled'
const globalSessionClearKey = 'session-clear-all'
const sessionDeleteKey = key => `session-delete:${key}`
const skipArchivePrefix = 'replay-skip:'

function skipArchive (key, sessionID, rows) {
  const scope = `${skipArchivePrefix}${key}:${createHash('sha256').update(sessionID).digest('hex')}:`
  const ops = []
  for (const row of rows) {
    const prev = ops.at(-1)?.value
    if (prev && prev.end + 1 === row.seq && prev.event === row.event && prev.reason === row.reason &&
        prev.count === row.count && prev.first === row.first && prev.last === row.last && prev.high === row.high && prev.at === row.at) {
      prev.end = row.seq
    } else {
      const { seq, event, reason, count, first, last, high, at } = row
      ops.push({ type: 'put', key: `${scope}${seq}`, value: { seq, end: seq, event, reason, count, first, last, high, at } })
    }
  }
  return ops
}
const inboundDayKey = (scope, metric, identity) => `inbound-day:${encodeURIComponent(scope)}:${JSON.stringify([metric, identity])}`
const redisInboundKey = (scope, day, metric, identity) => `redis-in:${encodeURIComponent(scope)}:${JSON.stringify([day, metric, identity])}`
const inboundReceiptKey = (scope, day, metric, identity) => `early-dau:${scope}:${day}:${JSON.stringify([metric, identity])}`
const levelReceiptKey = (scope, delivery) => `level-received:${encodeURIComponent(scope)}:${JSON.stringify(delivery)}`
const levelInboundKey = (scope, id) => `level-in:${encodeURIComponent(scope)}:${JSON.stringify(id)}`
const redisDeliveryKey = (scope, metric, delivery) => `redis-delivery:${encodeURIComponent(scope)}:${JSON.stringify([metric, delivery])}`
const inboundHistoryKey = (scope, backend, metric, delivery) => `inbound-history:${backend}:${encodeURIComponent(scope)}:${JSON.stringify([metric, delivery])}`

// Only private deliveries use the user as receipt target. Group IDs, even
// 32-digit hex IDs, and the message ID are always case-sensitive.
function privateInboundUser ([target], memberships) {
  return typeof target === 'string' && /^[a-f\d]{32}$/i.test(target) &&
    memberships?.some(([kind, id]) => kind === 'user' && id.toUpperCase() === target.toUpperCase()) &&
    !memberships.some(([kind]) => kind.startsWith('group'))
}

// No timers, credential copies, YAML writes, or database opens on import.
export class WsStore {
  constructor (openDb = async name => {
    const { Level } = await import('level')
    const path = fileURLToPath(new URL(`../db/${name}`, import.meta.url))
    hasExistingLevel(path)
    await mkdir(path, { recursive: true, mode: 0o700 })
    const db = new Level(path, { valueEncoding: 'json' })
    try { await db.open(); return db } catch (error) { await db.close().catch(() => {}); throw error }
  }) {
    this.openDb = openDb
    this.databases = new Map()
    this.accounts = new Map()
    this.unverifiedAccounts = new Set()
    this.loading = new Map()
    this.queues = new Map()
    this.inboundDayIndexes = new Map()
    this.privateDayIndexes = new Map()
    // Process-local fence only; settings and persistence switches never change.
    this.sessionCacheCleared = false
    this.sessionCacheClearCommitted = false
    this.checkedGlobalSessionClear = false
    this.sessionClearListeners = new Set()
    this.accountSessionClears = new Map()
    this.accountSessionGenerations = new Map()
    this.checkedLegacySessionClears = new Set()
    this.checkedSessionScopes = new Set()
    this.checkedSessionDeletes = new Set()
  }

  async db (name = 'wsConfig') {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('WS 存储已关闭')
    if (!this.databases.has(name)) {
      const opening = this.openDb(name).catch(error => { this.databases.delete(name); throw error })
      this.databases.set(name, opening)
    }
    return this.databases.get(name)
  }

  async read (key, name) {
    try { return (await (await this.db(name)).get(key)) ?? null } catch (error) {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
      return null
    }
  }

  serial (key, operation) {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.reject(Error('WS 存储已关闭'))
    const previous = this.queues.get(key) || Promise.resolve()
    const next = previous.catch(() => {}).then(operation)
    this.queues.set(key, next)
    next.finally(() => { if (this.queues.get(key) === next) this.queues.delete(key) }).catch(() => {})
    return next
  }

  useSettings (backend) { this.settingsBackend = backend }

  async loadAccount (id, legacy = {}) {
    id = String(id)
    if (this.accounts.has(id)) {
      if (this.unverifiedAccounts.has(id)) return this.serial(`account:${id}`, () => this._reconcileAccount(id))
      return this.accounts.get(id)
    }
    if (!this.loading.has(id)) {
      const loading = this.serial(`account:${id}`, async () => {
        const stored = await this.read(`account:${id}`)
        if (this.settingsBackend) {
          if (stored && (typeof stored !== 'object' || Array.isArray(stored))) throw new Error('WS账号运行数据损坏')
          await this.settingsBackend.migrate(id, stored, legacy)
          const record = { ...stored, settingsStorage: 'yaml-v1', notificationMigrationVersion: 1,
            selfOpenid: stored?.selfOpenid || String(legacy.selfOpenid || '') }
          delete record.settings
          // YAML has committed before the old Level settings are removed.
          if (JSON.stringify(record) !== JSON.stringify(stored)) await (await this.db()).put(`account:${id}`, record, { sync: true })
          this.accounts.set(id, record)
          return record
        }
        if (stored && (typeof stored !== 'object' || Array.isArray(stored) || !stored.settings ||
            typeof stored.settings.sandbox !== 'boolean' || typeof stored.settings.sessionSave !== 'boolean')) {
          throw new Error('WS账号配置损坏，拒绝使用默认环境覆盖')
        }
        const defaults = wsDefaults()
        const oldOffline = {}
        fillMissing(oldOffline, stored?.settings?.offline, legacy.offline)
        const legacyNotify = typeof oldOffline.notify === 'boolean' ? oldOffline.notify : undefined
        const shouldImportLegacyNotify = typeof legacyNotify === 'boolean' && (!stored || stored.notificationMigrationVersion !== 1)
        const offline = {}
        fillMissing(offline, stored?.settings?.offline, legacy.offline, defaults.offline)
        const record = {
          ...stored,
          notificationMigrationVersion: 1,
          settings: {
            ...defaults, ...stored?.settings,
            offline,
            notifications: {
              ...defaults.notifications,
              ...(shouldImportLegacyNotify ? { enabled: legacyNotify, offline: legacyNotify } : {}),
              ...stored?.settings?.notifications
            }
          },
          selfOpenid: stored?.selfOpenid || String(legacy.selfOpenid || '')
        }
        delete record.settings.offline.notify
        // Also commit upgrades to existing records BEFORE exposing them as
        // migrated; the YAML serializer only trusts this committed cache.
        if (JSON.stringify(record) !== JSON.stringify(stored)) await (await this.db()).put(`account:${id}`, record, { sync: true })
        this.accounts.set(id, record)
        return record
      }).finally(() => this.loading.delete(id))
      this.loading.set(id, loading)
    }
    return this.loading.get(id)
  }

  settings (id) { return this.settingsBackend ? this.settingsBackend.read(String(id)) : structuredClone(this.accounts.get(String(id))?.settings || wsDefaults()) }
  sessionSaving (id) { return this.settingsBackend?.sessionSaving?.(String(id)) ?? this.settings(id).sessionSave }
  selfOpenid (id, scope) {
    if (this.unverifiedAccounts.has(String(id))) return ''
    const record = this.accounts.get(String(id))
    return (scope ? record?.selfOpenidScopes?.[scope] : record?.selfOpenid) || ''
  }

  async _reconcileAccount (id) {
    if (this.unverifiedAccounts.has(id)) {
      const saved = await this.read(`account:${id}`)
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('WS账号写入结果暂时无法核实')
      this.accounts.set(id, saved)
      this.unverifiedAccounts.delete(id)
    }
    return this.accounts.get(id)
  }

  async update (id, change, checkCurrent) {
    id = String(id)
    await this.loadAccount(id)
    return this.serial(`account:${id}`, async () => {
      const previous = await this._reconcileAccount(id)
      checkCurrent?.()
      const record = structuredClone(previous)
      const previousSettings = this.settingsBackend ? this.settings(id) : null
      if (this.settingsBackend) record.settings = structuredClone(previousSettings)
      await change(record)
      checkCurrent?.()
      if (this.settingsBackend) {
        if (JSON.stringify(record.settings) !== JSON.stringify(previousSettings)) await this.settingsBackend.write(id, record.settings, previousSettings, checkCurrent)
        delete record.settings
      }
      if (JSON.stringify(record) !== JSON.stringify(previous)) {
        const db = await this.db()
        checkCurrent?.()
        const key = `account:${id}`
        await db.put(key, record, { sync: true }).catch(async error => {
          this.unverifiedAccounts.add(id)
          const saved = await this._reconcileAccount(id).catch(() => null)
          if (JSON.stringify(saved) !== JSON.stringify(record)) throw error
        })
        this.accounts.set(id, record)
      }
      return this.settings(id)
    })
  }

  async saveSession (key, value, skips) {
    const [id, appid] = key.split(':')
    const scope = sessionScope(id, appid)
    const generation = this.accountSessionGenerations.get(scope)
    if (value && !this.sessionCacheCleared && !this.checkedSessionScopes.has(scope)) await this.waitForAccountSessionClear(id, appid)
    // One queue for Session mutations lets the global clear run AFTER every
    // already-started write, without racing per-account queues.
    return this.serial('sessions', async () => {
      const fenced = () => this.sessionCacheCleared || generation !== this.accountSessionGenerations.get(scope)
      if (!value) {
        this.checkedSessionDeletes.delete(key)
        await this._persistClearIntent(sessionDeleteKey(key), true)
        return this._finishSessionDelete(key)
      }
      if (fenced()) return false
      await this._recoverGlobalSessionClear()
      await this._recoverSessionDelete(key)
      const db = await this.db('wsSession')
      if (fenced()) return false
      if (this.accountSessionClears.has(scope)) throw new Error('当前 AppID 的持久化 Session 尚未清除')
      if (skips?.length) {
        const archive = skipArchive(key, value.sessionID, skips)
        try {
          await db.batch([{ type: 'put', key, value }, ...archive], { sync: true })
        } catch (error) {
          // A rejected write can still have committed. Read the witness of
          // this atomic batch under the same queue before releasing any seq.
          const witness = await this.read(archive[0].key, 'wsSession')
          if (!witness) throw Object.assign(new Error('跳过记录未写入，保留原进度', { cause: error }), { code: 'QQBOT_SKIP_NOT_WRITTEN' })
          // Keep the reservation until a sync write succeeds. Readback alone
          // does not establish durability after a storage error.
          throw error
        }
      } else await db.put(key, value, { sync: true })
    })
  }

  reconcileClearedSkips (key, sessionID, rows) {
    // A clear never deletes the permanent audit. The first key witnesses the
    // whole atomic batch. Repeat only the audit sync after a lost write ACK.
    return this.serial('sessions', async () => {
      const archive = skipArchive(key, sessionID, rows)
      const witness = await this.read(archive[0].key, 'wsSession')
      if (!witness) return false
      if (Object.entries(archive[0].value).some(([field, value]) => witness[field] !== value)) throw Error('跳过审计与待确认记录不匹配')
      await (await this.db('wsSession')).batch(archive, { sync: true })
      return true
    })
  }

  async _finishSessionDelete (key) {
    await this._deleteKey(key, 'wsSession')
    await this._deleteKey(sessionDeleteKey(key))
    this.checkedSessionDeletes.add(key)
  }

  async _recoverSessionDelete (key) {
    if (this.checkedSessionDeletes.has(key)) return
    if (await this.read(sessionDeleteKey(key)) === true) await this._finishSessionDelete(key)
    else this.checkedSessionDeletes.add(key)
  }

  async loadSession (key) {
    if (this.sessionCacheCleared) return null
    const [id, appid] = key.split(':')
    const scope = sessionScope(id, appid), generation = this.accountSessionGenerations.get(scope)
    if (!this.checkedGlobalSessionClear) await this.serial('sessions', () => this._recoverGlobalSessionClear())
    await this.waitForAccountSessionClear(id, appid)
    if (this.sessionCacheCleared || generation !== this.accountSessionGenerations.get(scope)) return null
    await this.serial('sessions', () => this._recoverSessionDelete(key))
    const value = await this.read(key, 'wsSession')
    return this.sessionCacheCleared || generation !== this.accountSessionGenerations.get(scope) ? null : value
  }

  async businessState (key) { return await this.read(`business:${key}`) ?? {} }

  async _indexInboundDays (scope) {
    const marker = `inbound-day-index:${encodeURIComponent(scope)}`
    if (await this.read(marker)) return
    const db = await this.db()
    // Older installations kept the original local receipt day only in the
    // pending/finished key. Index those keys without loading gateway payloads.
    for (const pending of [true, false]) {
      const prefix = pending ? `redis-in:${encodeURIComponent(scope)}:` : `early-dau:${scope}:`
      let ops = []
      for await (const key of db.keys({ gte: prefix, lt: `${prefix}\uffff` })) {
        const suffix = key.slice(prefix.length)
        if (!pending && !/^\d{4}-\d{2}-\d{2}:\["receive_msg_/.test(suffix)) continue
        let day, metric, identity
        try {
          if (pending) [day, metric, identity] = JSON.parse(suffix)
          else { day = suffix.slice(0, 10); [metric, identity] = JSON.parse(suffix.slice(11)) }
        } catch { continue }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !['receive_msg_full', 'receive_msg_at'].includes(metric) || !Array.isArray(identity)) continue
        ops.push({ type: 'put', key: inboundDayKey(scope, metric, identity), value: { day } })
        if (ops.length === 256) { await db.batch(ops, { sync: true }); ops = [] }
      }
      if (ops.length) await db.batch(ops, { sync: true })
    }
    await db.put(marker, true, { sync: true })
  }

  async indexPrivateReceipts (db, prefix, aliasPrefix) {
    // V1 indexed only exact spellings. Build a separate lookup so a hex group
    // ID never follows a private alias. Only keys are needed, even on upgrade.
    let ops = []
    for await (const key of db.keys({ gte: prefix, lt: `${prefix}\uffff` })) {
      let metric, identity
      try { [metric, identity] = JSON.parse(key.slice(prefix.length)) } catch { continue }
      if (!Array.isArray(identity) || identity.length !== 2 || typeof identity[0] !== 'string' || !/^[a-f\d]{32}$/i.test(identity[0])) continue
      const user = identity[0].toUpperCase()
      if (user === identity[0]) continue
      ops.push({ type: 'put', key: aliasPrefix + JSON.stringify([metric, [user, identity[1]]]), value: identity })
      if (ops.length === 256) { await db.batch(ops, { sync: true }); ops = [] }
    }
    if (ops.length) await db.batch(ops, { sync: true })
  }

  async _indexPrivateDays (scope) {
    const marker = `private-day-index:${encodeURIComponent(scope)}`
    if (await this.read(marker)) return
    const db = await this.db()
    await this.indexPrivateReceipts(db, `inbound-day:${encodeURIComponent(scope)}:`, `private-day:${encodeURIComponent(scope)}:`)
    await db.put(marker, true, { sync: true })
  }

  async _inboundDauIdentity (scope, { day, metric, identity, memberships }, reserve = true, backup = false) {
    if (!this.inboundDayIndexes.has(scope)) this.inboundDayIndexes.set(scope, this._indexInboundDays(scope).catch(error => {
      this.inboundDayIndexes.delete(scope)
      throw error
    }))
    await this.inboundDayIndexes.get(scope)
    const [target, message] = identity
    const privateUser = privateInboundUser(identity, memberships)
    const canonical = privateUser ? [target.toUpperCase(), message] : identity
    if (privateUser) {
      if (!this.privateDayIndexes.has(scope)) this.privateDayIndexes.set(scope, this._indexPrivateDays(scope).catch(error => {
        this.privateDayIndexes.delete(scope)
        throw error
      }))
      await this.privateDayIndexes.get(scope)
    }
    const key = inboundDayKey(scope, metric, canonical)
    return this.serial(key, async () => {
      let saved = await this.read(key), exact = canonical
      if (privateUser) {
        // Preserve the exact old receipt, including a Redis HGET after lost acknowledgement.
        const old = await this.read(`private-day:${encodeURIComponent(scope)}:${JSON.stringify([metric, canonical])}`)
        if (old && (!saved || !await this._hasInboundWrite(scope, saved.day ?? saved, metric, saved.identity || canonical))) {
          const legacy = await this.read(inboundDayKey(scope, metric, old))
          // A canonical day reservation alone must not mask an older write.
          if (legacy && (!saved || await this._hasInboundWrite(scope, legacy.day ?? legacy, metric, legacy.identity || old))) {
            saved = legacy
            exact = old
          }
        }
      }
      if (saved) {
        const prior = saved.day ?? saved
        exact = saved.identity || exact
        // A failed batch can leave only a day reservation. Never displace an
        // actual receipt or an outstanding Redis write (possibly applied).
        if (!backup || day >= prior || await this._hasInboundWrite(scope, prior, metric, exact)) return { day: prior, identity: exact }
        await (await this.db()).put(inboundDayKey(scope, metric, exact), { day }, { sync: true })
        return { day, identity: exact }
      }
      if (!reserve) return { day: null, identity: canonical }
      await (await this.db()).put(key, { day }, { sync: true })
      return { day, identity: canonical }
    })
  }

  async inboundDauDay (scope, row, reserve = true) {
    return (await this._inboundDauIdentity(scope, row, reserve)).day
  }

  async levelInboundReceiptDay (scope, delivery) {
    const saved = await this.read(levelReceiptKey(scope, delivery))
    return saved?.day ?? saved
  }

  inboundHistoryRow (scope, backend, metric, delivery, historyId) {
    // Use one lock for both backends. A restart can select a new
    // backend between saving history and restoring the matching backup.
    const key = inboundHistoryKey(scope, backend, metric, delivery)
    return this.serial(inboundHistoryKey(scope, 'level', metric, delivery), async () => {
      // Read pending first. Level removes it only after committing the receipt.
      const level = await this.read(levelInboundKey(scope, delivery)) || await this.read(levelReceiptKey(scope, delivery))
      if (level?.metric === metric) return { ...level, delivery, resumingDau: true }
      const redis = await this.read(redisDeliveryKey(scope, metric, delivery))
      if (redis?.metric === metric) return { ...redis, delivery, resumingDau: true }
      // History may recover before the audit backup. Keep only the verified
      // link. Neither this nor a bare day reservation proves a count.
      if (level || (redis && (redis.metric || await this._hasInboundWrite(scope, redis.day, metric, redis.identity)))) return
      if (historyId && await this.read(key) !== historyId) await (await this.db()).put(key, historyId, { sync: true })
    })
  }

  _withBackupHistory (scope, row, stage) {
    if (!row.delivery || row.historyId) return stage(row)
    const key = inboundHistoryKey(scope, 'level', row.metric, row.delivery)
    // Serialize lookup through staging so a racing history retry sees either
    // the pending row or its receipt if it didn't supply the link first.
    return this.serial(key, async () => {
      const historyId = await this.read(key) || await this.read(inboundHistoryKey(scope, 'redis', row.metric, row.delivery))
      return stage(historyId ? { ...row, historyId } : row)
    })
  }

  async bindLevelHistory (scope, row, delivery, nativeDay, pendingBackup) {
    // After switching to Redis a legacy backup can already be in its durable
    // queue. Keep that write intact, just as for a Redis-owned replay.
    const original = nativeDay ? { day: nativeDay, identity: row.identity } : await this._historyWrite(scope, row, pendingBackup)
    if (!original) return false
    const business = levelReceiptKey(scope, delivery), prior = await this.read(business)
    if (!prior) await (await this.db()).put(business, original, { sync: true })
    else if (prior.metric === row.metric && original.day <= prior.day) await this._rebindDeferredInbound(scope, business, prior, original)
    return true
  }

  stageLevelInbound (scope, row) {
    if (row.level_pending) return this._withBackupHistory(scope, row, backup => this._stageLevelInbound(scope, backup))
    return this._stageLevelInbound(scope, row)
  }

  async _stageLevelInbound (scope, row) {
    // Keep the first local date across repeated cold starts. A reservation in
    // inbound-day would incorrectly assert that the deferred journal owns it.
    const key = levelInboundKey(scope, row.delivery || [row.metric, row.identity])
    return this.serial(key, async () => {
      const pending = await this.read(key)
      if (!pending || (row.level_pending && row.day < pending.day)) await (await this.db()).put(key, row, { sync: true })
      else if (row.historyId && !pending.historyId) await (await this.db()).put(key, { ...pending, historyId: row.historyId }, { sync: true })
      return key
    })
  }

  async * pendingLegacyLevelInboundKeys (scope) {
    // Array keys are [metric, identity]. New business keys are JSON strings
    // and sort first in a full Level scan. Stream just the legacy subrange.
    const prefix = `level-in:${encodeURIComponent(scope)}:[`
    yield * (await this.db()).keys({ gte: prefix, lt: `${prefix}\uffff` })
  }

  async * pendingLevelInboundKeys (scope) {
    const prefix = `level-in:${encodeURIComponent(scope)}:`
    yield * (await this.db()).keys({ gte: prefix, lt: `${prefix}\uffff` })
  }

  commitLevelInbound (key, apply) {
    return this.serial(key, async () => {
      const row = await this.read(key)
      if (!row) return
      await apply(row)
      await this._deleteKey(key)
    })
  }

  async _hasInboundWrite (scope, day, metric, identity) {
    // Pending is deleted only after the receipt commits. Check it first so
    // a simultaneous recovery cannot slip through between the two reads.
    return await this.read(redisInboundKey(scope, day, metric, identity)) || await this.read(inboundReceiptKey(scope, day, metric, identity))
  }

  async _historyWrite (scope, row, includeRedisPending) {
    const identity = [row.identity[0], row.historyId]
    const old = await this._inboundDauIdentity(scope, { ...row, identity }, false)
    if (!old.day) return
    const pending = redisInboundKey(scope, old.day, row.metric, old.identity)
    // Recovery deletes the pending row only after committing the receipt.
    if (includeRedisPending && await this.redisInboundRow(scope, pending)) return old
    if (await this.read(inboundReceiptKey(scope, old.day, row.metric, old.identity)) === true) return old
  }

  async reconcileRedisReceipt (scope, row, nativeDay) {
    const { metric, delivery, historyId } = row
    const business = redisDeliveryKey(scope, metric, delivery)
    const committed = saved => saved && this.read(inboundReceiptKey(scope, saved.day, metric, saved.identity))
    const saved = await this.read(business)
    // A bare reservation may be waiting for Lua. Do not acquire its business
    // lock from inside the pending write or treat it as a completed message.
    if (!saved?.metric || (!historyId && !row.level_pending)) return committed(saved)
    return this.serial(business, async () => {
      const prior = await this.read(business)
      if (!await committed(prior)) return false
      if (prior.metric !== metric) return true
      await this._correctRedisReplay(scope, business, prior, row, nativeDay)
      return true
    })
  }

  async _correctRedisReplay (scope, business, prior, row, nativeDay) {
    const old = nativeDay ? { day: nativeDay, identity: [row.identity[0], row.historyId] }
      : row.historyId && await this._historyWrite(scope, row, true)
    if (old && old.day <= prior.day) return this._rebindDeferredInbound(scope, business, prior, old, Boolean(nativeDay))
    if (row.level_pending || row.redis_pending) await this._restoreDeferredInbound(scope, business, prior, row)
  }

  stageRedisInbound (scope, row, { fromLevel = false } = {}) {
    // A Level handoff already owns the history alias and level-in locks.
    if (fromLevel) return this._bindRedisInbound(scope, row)
    const stage = entry => this.withInboundHistory(scope, entry, linked => this._bindRedisInbound(scope, linked))
    return row.redis_pending ? this._withBackupHistory(scope, row, stage) : stage(row)
  }

  withInboundHistory (scope, row, apply) {
    const historyId = row.delivery ? row.historyId : (row.redis_pending || row.level_pending) && row.identity[1]
    if (!historyId) return apply(row)
    // Keep the existing Redis alias across switches. Only verified history
    // supplies a delivery. An old backup can look it up but cannot create it.
    const isPrivate = privateInboundUser(row.identity, row.memberships)
    const target = isPrivate ? row.identity[0].toUpperCase() : row.identity[0]
    const alias = `redis-history:${encodeURIComponent(scope)}:${JSON.stringify([row.metric, target, historyId])}`
    return this.serial(alias, async () => {
      const delivery = await this.read(alias)
      if (!delivery && row.delivery) await (await this.db()).put(alias, row.delivery, { sync: true })
      if (row.delivery || !delivery) return apply(row)
      // Old aliases did not distinguish a hex group ID from a private user.
      // Check the target of the reversible count before moving it.
      const prior = await this.read(levelReceiptKey(scope, delivery)) || await this.read(redisDeliveryKey(scope, row.metric, delivery))
      if (prior?.metric && (prior.metric !== row.metric || privateInboundUser(prior.identity, prior.memberships) !== isPrivate ||
          (isPrivate ? prior.identity[0].toUpperCase() : prior.identity[0]) !== target)) return apply(row)
      return apply({ ...row, delivery })
    })
  }

  async _bindRedisInbound (scope, row) {
    if (!row.delivery) return this._stageRedisInbound(scope, { ...row, ...await this._inboundDauIdentity(scope, row, true, row.redis_pending) })
    const business = redisDeliveryKey(scope, row.metric, row.delivery)
    return this.serial(business, async () => {
      const saved = await this.read(business)
      // History can finish after a priority command has staged its replay.
      // Only the journal owns a reversible count, never a native Redis total.
      if (saved?.metric) return this._correctRedisReplay(scope, business, saved, row)
      // Old writers persisted the binding before redis-in. A crash between
      // those puts left a reservation, not proof of a Redis write. A pending
      // row may already have reached Redis, so never redirect it or a receipt.
      const earlierBackup = row.redis_pending && saved && row.day < saved.day
      let binding = saved
      if (saved && (row.historyId || earlierBackup) && !await this._hasInboundWrite(scope, saved.day, row.metric, saved.identity)) binding = null
      if (!binding && row.historyId) binding = await this._historyWrite(scope, row, true)
      if (!binding && saved && !earlierBackup) binding = saved
      binding ||= await this._inboundDauIdentity(scope, row, true, row.redis_pending)
      return this._stageRedisInbound(scope, { ...row, ...binding }, business, binding !== saved)
    })
  }

  async _stageRedisInbound (scope, row, business, bind) {
    const { day, metric, identity } = row
    const key = redisInboundKey(scope, day, metric, identity)
    return this.serial(key, async () => {
      const done = await this.read(inboundReceiptKey(scope, day, metric, identity))
      const previous = !done && await this.redisInboundRow(scope, key)
      // An unbound Resume may precede a first-day backup. Keep it movable
      // without decrementing native Redis counters or guessing set ownership.
      // Existing pending entries must still consult their original Lua receipt.
      if (business && row.resumingDau && !done && !previous) return this._recordDeferredInbound(scope, row, business)
      const db = await this.db()
      const ops = []
      if (bind) ops.push({ type: 'put', key: business, value: { day, identity } })
      if (!done && !previous) ops.push({ type: 'put', key, value: row })
      if (ops.length === 2) await db.batch(ops, { sync: true })
      else if (ops.length) await db.put(ops[0].key, ops[0].value, { sync: true })
      if (!done) return [key, previous || row]
    })
  }

  async pendingRedisInboundKeys (scope, after, limit) {
    const prefix = `redis-in:${encodeURIComponent(scope)}:`, keys = []
    const range = { ...(after ? { gt: after } : { gte: prefix }), lt: `${prefix}\uffff`, limit }
    for await (const key of (await this.db()).keys(range)) keys.push(key)
    return keys
  }

  async redisInboundRow (scope, key) {
    const row = await (await this.db()).get(key)
    if (row === undefined) return // A concurrent writer finished before this read.
    const { day, metric, identity, memberships } = row || {}
    const kinds = ['user', 'group', 'user_at', 'user_full', 'group_at', 'group_full']
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !['receive_msg_at', 'receive_msg_full'].includes(metric) ||
        !Array.isArray(identity) || identity.length !== 2 || !Array.isArray(memberships) ||
        memberships.some(pair => !Array.isArray(pair) || pair.length !== 2 || !kinds.includes(pair[0]) || typeof pair[1] !== 'string') ||
        key !== redisInboundKey(scope, day, metric, identity)) throw new Error('Redis 上行统计待办无效，已保留原记录')
    return row
  }

  async pendingRedisInbound (scope, after, limit) {
    const keys = await this.pendingRedisInboundKeys(scope, after, limit)
    return Promise.all(keys.map(async key => [key, await this.redisInboundRow(scope, key)]))
  }

  async commitRedisInbound (scope, [key, row], apply, release) {
    await this.inboundDauDay(scope, row)
    return this.serial(key, async () => {
      // A live attempt and the recovery scan may both have read this entry.
      if (!await this.read(key)) return
      const { day, metric, identity, memberships } = row
      const receipt = inboundReceiptKey(scope, day, metric, identity)
      const db = await this.db()
      if (!await this.read(receipt)) {
        const mode = await apply()
        if (mode === 'native') await db.put(receipt, true, { sync: true })
        else if (mode === 'deferred') await this.recordDeferredDau(scope, day, metric, identity, memberships)
        else throw new Error('Redis 上行计数回执无效')
      }
      // The durable local receipt now covers retries. Only outstanding writes
      // need a Redis hash field, including across an uncertain local commit.
      await release()
      await db.del(key, { sync: true })
    })
  }

  deferredDau (scope, day, { summaryOnly = false } = {}) {
    const key = `early-dau:${scope}:${day}`
    return this.serial(key, async () => {
      const row = await this.read(key)
      if (!row) return
      if (summaryOnly) return row
      const members = {}, prefix = `${key}:member:`
      for await (const name of (await this.db()).keys({ gte: prefix, lt: `${prefix}\uffff` })) {
        const [kind, id] = JSON.parse(name.slice(prefix.length))
        const ids = members[kind] ||= []
        ids.push(id)
      }
      return { ...row, members }
    })
  }

  async _deferredDauOps (key, metric, memberships, delta) {
    const row = await this.read(key) || { revision: 0, messages: {} }
    row.memberRevisionBase ??= row.revision
    row.memberRevisions ||= {}
    row.revision++
    if (metric.startsWith('receive_msg_')) {
      row.messages[metric] = (row.messages[metric] || 0) + delta
      if (row.messages[metric] < 0) throw new Error('上行统计缺少待更正的计数')
    }
    const ops = [{ type: 'put', key, value: row }]
    for (const pair of memberships) {
      const member = `${key}:member:${JSON.stringify(pair)}`, prior = await this.read(member)
      // Legacy booleans prove membership but cannot tell how many messages
      // contributed. Never remove them when correcting a newer receipt.
      if (prior === true) continue
      const count = (prior ?? 0) + delta
      if (count < 0) throw new Error('上行统计缺少待更正的成员')
      if (!prior || !count) row.memberRevisions[pair[0]] = row.revision
      ops.push(count ? { type: 'put', key: member, value: count } : { type: 'del', key: member })
    }
    return ops
  }

  // Called under the same per-delivery lock as commitLevelInbound. Only an
  // earlier backup may displace a replay, never a normal late delivery.
  async restoreLevelInbound (scope, row) {
    const business = levelReceiptKey(scope, row.delivery)
    return this._restoreDeferredInbound(scope, business, await this.read(business), row)
  }

  // The old write may still be waiting for its Redis acknowledgement. Leave
  // its key and receipt untouched so recovery can ask Lua for the outcome.
  async _rebindDeferredInbound (scope, business, prior, original, nativeLevel = false) {
    const { day, metric, identity, memberships } = prior
    // Same-day replay can change its envelope too. Never subtract the one
    // receipt that furnished the evidence, including a private casing alias.
    if (day === original.day && identity[1] === original.identity[1]) return
    const later = `early-dau:${scope}:${day}`
    return this.serial(later, async () => {
      const receipt = inboundReceiptKey(scope, day, metric, identity)
      if (!await this.read(receipt)) throw new Error('上行统计缺少待更正的回执')
      const ops = await this._deferredDauOps(later, metric, memberships, -1)
      // A Level-native ID has no Redis journal entry. Mirror only the
      // verified receipt so another switch cannot replay the native count.
      if (nativeLevel) ops.push({ type: 'put', key: inboundReceiptKey(scope, original.day, metric, original.identity), value: true })
      ops.push({ type: 'del', key: receipt },
        { type: 'put', key: inboundDayKey(scope, metric, identity), value: original },
        { type: 'put', key: business, value: original })
      await (await this.db()).batch(ops, { sync: true })
    })
  }

  async _restoreDeferredInbound (scope, business, prior, { day, metric, identity, memberships }) {
    if (!prior?.day || prior.day <= day || prior.metric !== metric) return
    // A Redis backup retains the original private spelling for a possible
    // lost acknowledgement. Reuse an old exact receipt, otherwise canonicalize.
    if (privateInboundUser(identity, memberships)) {
      const original = await this._inboundDauIdentity(scope, { day, metric, identity, memberships }, false)
      identity = original.identity
    }
    const prefix = `early-dau:${scope}:`, first = prefix + day, later = prefix + prior.day
    // Acquire both dates in chronological order and publish both revisions,
    // membership counts and the new ownership in one crash-safe batch.
    return this.serial(first, () => this.serial(later, async () => {
      const ops = await this._deferredDauOps(later, metric, prior.memberships, -1)
      const receipt = `${first}:${JSON.stringify([metric, identity])}`
      const recorded = await this.read(receipt)
      if (!recorded) ops.push(...await this._deferredDauOps(first, metric, memberships, 1))
      ops.push({ type: 'del', key: `${later}:${JSON.stringify([metric, prior.identity])}` })
      for (const alias of [identity, prior.identity]) {
        ops.push({ type: 'put', key: inboundDayKey(scope, metric, alias), value: { day } },
          { type: 'put', key: `${first}:${JSON.stringify([metric, alias])}`, value: true })
      }
      ops.push({ type: 'put', key: business, value: recorded ? { day, identity } : { day, metric, identity, memberships } })
      await (await this.db()).batch(ops, { sync: true })
    }))
  }

  async recordDeferredDau (scope, day, type, identity, memberships, delivery, backup = false) {
    if (type.startsWith('receive_msg_')) {
      const resolved = await this._inboundDauIdentity(scope, { day, metric: type, identity, memberships }, true, backup)
      day = resolved.day
      identity = resolved.identity
    }
    return this._recordDeferredInbound(scope, { day, metric: type, identity, memberships }, delivery && levelReceiptKey(scope, delivery))
  }

  async _recordDeferredInbound (scope, { day, metric: type, identity, memberships }, business) {
    const key = `early-dau:${scope}:${day}`, receipt = inboundReceiptKey(scope, day, type, identity)
    return this.serial(key, async () => {
      // The gateway can assign a new event ID on Resume. Commit the stable
      // business key with the count, using the day resolved from old receipts.
      if (await this.read(receipt)) {
        if (business) await (await this.db()).put(business, { day, identity }, { sync: true })
        return
      }
      const db = await this.db()
      const ops = await this._deferredDauOps(key, type, memberships, 1)
      ops.push({ type: 'put', key: receipt, value: true })
      if (business) ops.push({ type: 'put', key: business, value: { day, metric: type, identity, memberships } })
      await db.batch(ops, { sync: true }).catch(async error => {
        if (!await this.read(receipt)) throw error
      })
    })
  }

  updateBusinessState (key, change, checkCurrent) {
    return this.serial(`business:${key}`, async () => {
      const value = await this.businessState(key)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('业务检测预算数据损坏')
      const db = await this.db()
      checkCurrent?.()
      await change(value)
      checkCurrent?.()
      await db.put(`business:${key}`, value, { sync: true })
      return value
    })
  }

  onSessionCacheClear (listener) {
    if (this.sessionCacheCleared) { listener(); return () => {} }
    this.sessionClearListeners.add(listener)
    return () => this.sessionClearListeners.delete(listener)
  }

  updateSessionSaving (id, appid, enabled, checkCurrent) {
    return this.update(id, async ({ settings }) => {
      if (enabled) {
        if (settings.sessionSave) await this.waitForAccountSessionClear(id, appid)
        else await this.prepareSessionEnable(id, appid, checkCurrent)
        delete settings.sessionClearToken
      } else {
        const token = randomUUID(), key = sessionClearKey(sessionScope(id, appid))
        await this.serial('sessions', async () => {
          checkCurrent?.()
          await this._recoverSessionClearIntents(String(id), { discardUncommittedLegacy: true })
          if (await this.read(key) !== true) await this._persistClearIntent(key, token, checkCurrent)
        })
        // Persist the token with the switch, so another AppID's disable can't commit it.
        settings.sessionClearToken = token
      }
      settings.sessionSave = enabled
    }, checkCurrent)
  }

  requestAccountSessionClear (id, appid, previous) {
    const key = sessionClearKey(sessionScope(id, appid))
    return this.serial('sessions', async () => {
      await this._recoverSessionClearIntents(String(id), { discardUncommittedLegacy: true, previous })
      // Reloading an explicitly edited YAML switch observes a write already on disk.
      await this._persistClearIntent(key, true)
    })
  }

  prepareSessionEnable (id, appid, checkCurrent, previous) {
    if (appid) return this.clearAccountSessions(id, appid, checkCurrent, { previous })
    return this.serial('sessions', () => this._recoverSessionClearIntents(String(id), { previous }))
  }

  _committedSessionClear (pending, settings) {
    return pending === true || (pending === clearWhenDisabled
      ? !settings.sessionSave && !settings.sessionClearToken
      : typeof pending === 'string' && pending === settings.sessionClearToken)
  }

  async _recoverSessionClearIntents (id, { discardUncommittedLegacy = false, previous } = {}) {
    await this._migrateLegacySessionClear(id, previous)
    const settings = previous ?? this.settings(id)
    if (settings.sessionSave && !settings.sessionClearToken && !discardUncommittedLegacy) return
    // Preserve evidence before changing the switch or replacing the token.
    const db = await this.db(), prefix = sessionClearKey(`${id}:`)
    for await (const key of db.keys({ gte: prefix, lt: `${prefix}\uffff` })) {
      if (!key.startsWith(prefix)) continue
      const pending = await this.read(key)
      if (pending !== true && this._committedSessionClear(pending, settings)) await this._persistClearIntent(key, true)
      else if (pending === clearWhenDisabled && discardUncommittedLegacy) await db.del(key, { sync: true })
    }
  }

  async _persistClearIntent (key, value, beforeWrite) {
    // Keep the intent independently of the snapshot database, so a failed
    // open/delete cannot leave an old Session eligible after a restart.
    const db = await this.db()
    beforeWrite?.()
    await db.put(key, value, { sync: true }).catch(async error => {
      if (await this.read(key) !== value) throw error
    })
  }

  clearAccountSessions (id, appid, checkCurrent, { recovery = false, previous } = {}) {
    const scope = sessionScope(id, appid), key = sessionClearKey(scope)
    const fence = () => this.accountSessionGenerations.set(scope, (this.accountSessionGenerations.get(scope) || 0) + 1)
    const clear = async beforeWrite => {
      await this._recoverSessionClearIntents(String(id), { previous })
      await this._persistClearIntent(key, true, beforeWrite)
      const count = await this.deleteSessionRows(`${scope}:`)
      await this._deleteKey(key)
      return count
    }
    // A queued enable may lose its original event before any new clear is committed.
    // Keep that check independent of already-committed recovery work.
    if (checkCurrent) return this.serial('sessions', () => {
      checkCurrent()
      return clear(() => { checkCurrent(); fence() })
    })
    let operation = this.accountSessionClears.get(scope)
    if (!operation) {
      operation = {}
      this.accountSessionClears.set(scope, operation)
      if (!recovery) fence()
    }
    return operation.task ||= this.serial('sessions', () => clear()).then(count => {
      this.accountSessionClears.delete(scope)
      return count
    }).finally(() => { operation.task = undefined })
  }

  async waitForAccountSessionClear (id, appid) {
    id = String(id)
    const scope = sessionScope(id, appid)
    if (this.accountSessionClears.has(scope)) return this.clearAccountSessions(id, appid)
    const generation = this.accountSessionGenerations.get(scope)
    if (!this.checkedLegacySessionClears.has(id)) await this.serial('sessions', () => this._migrateLegacySessionClear(id))
    const pending = await this.read(sessionClearKey(scope))
    const shouldClear = this._committedSessionClear(pending, this.settings(id))
    if (this.accountSessionClears.has(scope) || (shouldClear && generation === this.accountSessionGenerations.get(scope))) {
      await this.clearAccountSessions(id, appid, undefined, { recovery: true })
    }
    this.checkedSessionScopes.add(scope)
  }

  async _migrateLegacySessionClear (id, previous) {
    if (this.checkedLegacySessionClears.has(id)) return
    const legacyKey = sessionClearKey(id), pending = await this.read(legacyKey)
    if (pending === true || pending === clearWhenDisabled) {
      const intent = this._committedSessionClear(pending, previous ?? this.settings(id)) ? true : pending
      // Translate the old account-wide intent before completing a scoped purge.
      // Leave other AppID snapshots on disk until their own recovery runs.
      const db = await this.db('wsSession'), prefix = `${id}:`
      const scopes = new Set()
      for await (const key of db.keys({ gte: prefix, lt: `${prefix}\uffff` })) {
        const [selfId, appid, environment] = key.split(':')
        if (selfId === id && appid && ['production', 'sandbox'].includes(environment)) scopes.add(sessionScope(id, appid))
      }
      for (const scope of scopes) {
        const key = sessionClearKey(scope)
        if (await this.read(key) !== true) await this._persistClearIntent(key, intent)
      }
      await this._deleteKey(legacyKey)
    }
    this.checkedLegacySessionClears.add(id)
  }

  async deleteSessionRows (prefix = '') {
    const db = await this.db('wsSession')
    let deleted = 0, batch = []
    const options = prefix ? { gte: prefix, lt: `${prefix}\uffff` } : undefined
    const commit = async () => {
      await db.batch(batch, { sync: true }).catch(async error => {
        const keys = new Set(batch.map(operation => operation.key))
        for await (const key of db.keys(options)) if (keys.has(key)) throw error
      })
      deleted += batch.length
      batch = []
    }
    for await (const key of db.keys(options)) {
      if (!key.startsWith(prefix) || key.startsWith(skipArchivePrefix)) continue
      batch.push({ type: 'del', key })
      if (batch.length >= 500) await commit()
    }
    if (batch.length) await commit()
    return deleted
  }

  async _deleteKey (key, name) {
    const db = await this.db(name)
    await db.del(key, { sync: true }).catch(async error => {
      if (await this.read(key, name) != null) throw error
    })
  }

  clearAllSessions (checkCurrent) {
    // Fence synchronously before awaiting I/O: pending checkpoints, shutdown
    // flushes, restores and newly created controllers cannot revive old data.
    // Saving resumes only with a fresh store after the next process restart.
    const fence = () => {
      this.sessionCacheCleared = true
      for (const listener of this.sessionClearListeners) listener()
      this.sessionClearListeners.clear()
    }
    if (!checkCurrent) fence()
    return this.serial('sessions', async () => {
      await this._persistClearIntent(globalSessionClearKey, true, checkCurrent && (() => {
        checkCurrent()
        fence()
      }))
      // After a restart the durable intent fences old snapshots even if deletion is interrupted.
      this.sessionCacheClearCommitted = true
      return this._finishGlobalSessionClear()
    })
  }

  async _finishGlobalSessionClear () {
    const count = await this.deleteSessionRows()
    await this._deleteKey(globalSessionClearKey)
    return count
  }

  async _recoverGlobalSessionClear () {
    if (this.checkedGlobalSessionClear) return
    if (await this.read(globalSessionClearKey) === true) await this._finishGlobalSessionClear()
    this.checkedGlobalSessionClear = true
  }

  async close () {
    while (this.queues.size) {
      const results = await Promise.allSettled([...this.queues.values()])
      const failed = results.find(result => result.status === 'rejected')
      if (this._maintenanceClosing && failed) throw failed.reason
    }
    if (this._maintenanceClosing) this._maintenanceClosed = true
    await Promise.all([...this.databases.values()].map(async db => (await db).close()))
    this.databases.clear()
  }
}

export const wsStore = new WsStore()
