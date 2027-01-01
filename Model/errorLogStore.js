import { mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { errorAccountScope, normalizeError } from './errorLog.js'
import { hasExistingLevel } from './levelDirectory.js'
import { productionScope } from './legacyScope.js'
import { getMany, legacyMigrationCheckpoint } from './dataMigration.js'

export const ERROR_RETENTION_DAYS = 365
export const ERROR_ACCOUNT_LIMIT = 50000
export const MAX_ERROR_ACCOUNT_LIMIT = 500000
const PRUNE_BATCH = 1024
const validLimit = limit => Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_ERROR_ACCOUNT_LIMIT
const limitKey = scope => `retention:${scope}`
const DAY = 86400000
const range = prefix => ({ gte: prefix, lt: `${prefix}\uffff` })
const accountId = id => /^\d{5,20}$/.test(String(id))
const DB_PATH = fileURLToPath(new URL('../db/errorLog', import.meta.url))
const yieldLoop = () => new Promise(resolve => setImmediate(resolve))
const legacyKey = scope => `meta:legacy-errors:${scope}`
const noArchive = () => ({ status: 'completed', processed: 0, verified: 0, conflicts: 0 })

// Level can return a short vector before reaching EOF. Never load log bodies
// or keep the entire deletion range in memory, even for an exact preview.
async function * logKeys (db, prefix, limit, reverse = false) {
  const options = { ...range(prefix), limit, reverse, fillCache: false }
  const cursor = db.keys ? db.keys(options) : db.iterator(options)
  try {
    while (limit > 0) {
      if (cursor.nextv) {
        const rows = await cursor.nextv(Math.min(limit, PRUNE_BATCH))
        if (!rows.length) break
        for (const row of rows) yield db.keys ? row : row[0]
        limit -= rows.length
      } else {
        const row = await cursor.next()
        if (!row) break
        yield db.keys ? row : row[0]
        limit--
      }
    }
  } finally { await cursor.close() }
}

function keyTime (key) {
  const id = key.slice(-24)
  if (!/^\d{13}:\d{10}$/.test(id)) throw Error('错误日志时间索引无效，已停止清理。')
  return Number(id.slice(0, 13))
}

// Importing this module does not open a DB, install a timer, or copy credentials.
export class ErrorLogStore {
  constructor ({ openDb, exists, now = Date.now, retentionDays = ERROR_RETENTION_DAYS, limit = ERROR_ACCOUNT_LIMIT, flushDelay = 100, batchSize = 100, queueLimit = 2000 } = {}) {
    this.exists = exists || (openDb ? () => true : () => existsSync(DB_PATH))
    this.openDb = openDb || (async () => {
      const { Level } = await import('level')
      const path = DB_PATH
      hasExistingLevel(path)
      await mkdir(path, { recursive: true, mode: 0o700 })
      const db = new Level(path, { valueEncoding: 'json' })
      try { await db.open(); return db } catch (error) { await db.close().catch(() => {}); throw error }
    })
    Object.assign(this, { now, retentionDays, limit, flushDelay, batchSize, queueLimit })
    this.queue = Promise.resolve()
    this.pending = 0
    this.lastId = ''
    this.buffer = []
    this.revision = 0
    this.accountRevisions = new Map()
    this.changingLimits = new Set()
    this.generation = 0
  }

  async db () {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('错误日志存储已关闭')
    if (!this.opening) this.opening = this.openDb().then(async db => {
      try { this.lastId = await this.readValue(db, 'meta:lastId') || '' } catch (error) {
        await db.close().catch(() => {})
        throw error
      }
      this.ensureMaintenance()
      return db
    }).catch(error => { this.opening = null; throw error })
    return this.opening
  }

  serial (operation) {
    const work = this.queue.catch(() => {}).then(operation)
    this.queue = work.then(() => undefined, () => undefined)
    return work
  }

  async readMeta (db, scope) {
    return await this.readValue(db, `account:${scope}`) || { count: 0, first: 0, last: 0 }
  }

  async readLimit (db, scope) {
    const setting = await this.readValue(db, limitKey(scope))
    if (setting === undefined) return { limit: this.limit, version: '' }
    if (!validLimit(setting?.limit) || !setting.version) throw Error('错误日志条数配置异常，已停止清理。')
    return setting
  }

  async * accounts (db, selfId, accountScope) {
    if (selfId || accountScope) {
      const scope = errorAccountScope(selfId, accountScope)
      if (!scope) return
      const meta = await this.readMeta(db, scope)
      if (meta.count && meta.account_scope === scope) yield meta
      return
    }
    for await (const [key, meta] of db.iterator(range('account:'))) {
      const scope = errorAccountScope(meta.self_id, meta.account_scope)
      if (scope && key === `account:${scope}`) yield meta
    }
  }

  async readValue (db, key) {
    try { return await db.get(key) } catch (error) {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    }
  }

  // Called by the migration scheduler only after the unscoped archive has
  // been bound to one production AppID. Queries never fall back to bare IDs.
  async legacyProgress (scope) {
    if (!this.opening && !this.exists()) return noArchive()
    const db = await this.db(), saved = await this.readValue(db, legacyKey(scope))
    if (saved) return saved
    const [id] = JSON.parse(scope)
    for await (const _ of db.iterator({ ...range(`error:${id}:`), limit: 1, fillCache: false })) return undefined
    return noArchive()
  }

  async migrateLegacy (id, scope) {
    if (!accountId(id) || !productionScope(id, scope) || !errorAccountScope(id, scope)) throw Error('旧版错误日志归属不符')
    const db = await this.db(), prefix = `error:${id}:`, marker = legacyKey(scope)
    // Seek newest first. Current rows have priority even when the account is
    // near its cap. Never hold a reader, a write queue or a snapshot on pause.
    for (;;) {
      const state = await this.serial(async () => {
        const saved = await this.readValue(db, marker)
        if (saved?.status === 'completed') return saved
        const original = await this.readMeta(db, id)
        if (original.account_scope || (original.self_id != null && String(original.self_id) !== id)) throw Error('旧版错误日志账号标记冲突')
        const next = saved || { status: 'running', processed: 0, conflicts: 0, imported: 0, excluded: 0, total: original.count || 0 }
        const rows = [], bound = next.cursor ? { lt: next.cursor } : {}
        for await (const row of db.iterator({ ...range(prefix), ...bound, reverse: true, limit: 64, fillCache: false })) rows.push(row)
        const meta = { ...await this.readMeta(db, scope), self_id: id, account_scope: scope }
        const { limit } = await this.readLimit(db, scope)
        const targets = rows.map(([key]) => `error:${scope}:${key.slice(prefix.length)}`)
        const previous = db.getMany ? await db.getMany(targets) : await Promise.all(targets.map(key => this.readValue(db, key)))
        const ops = [], cutoff = this.now() - this.retentionDays * DAY, secrets = this.legacySecrets?.(id)
        let latest = this.lastId
        for (const [i, [key, row]] of rows.entries()) {
          const token = key.slice(prefix.length), time = Number(token.slice(0, 13))
          next.cursor = key
          next.processed++
          if (!/^\d{13}:\d{10}$/.test(token) || row?.id !== token || String(row.self_id) !== id || row.account_scope ||
              time !== Number(row.time) || previous[i] !== undefined) { next.conflicts++; continue }
          if (time < cutoff || meta.count >= limit) { next.excluded++; continue }
          const item = normalizeError(id, row, { ...row, account_scope: scope, time }, secrets)
          ops.push({ type: 'put', key: `error:${scope}:${token}`, value: { ...item, id: token } })
          if (token > latest) latest = token
          meta.count++
          meta.first = Math.min(meta.first || time, time)
          meta.last = Math.max(meta.last || time, time)
          next.imported++
        }
        next.verified = next.processed
        if (rows.length < 64) { next.status = 'completed'; next.total = next.processed; delete next.cursor }
        if (ops.length) ops.push({ type: 'put', key: `account:${scope}`, value: meta })
        if (latest > this.lastId) ops.push({ type: 'put', key: 'meta:lastId', value: latest })
        ops.push({ type: 'put', key: marker, value: next })
        // The marker and rows advance together even on a lost acknowledgement.
        this.lastId = latest
        try {
          await db.batch(ops, { sync: true })
          const values = await getMany(db, ops.map(op => op.key))
          if (values.some((value, i) => JSON.stringify(value) !== JSON.stringify(ops[i].value))) throw Error('旧版错误日志回读不一致')
        } finally { if (ops.length > 1) this.markChanged(scope) }
        return next
      })
      if (state.status === 'completed') return state
      await legacyMigrationCheckpoint(`legacy-errors:${scope}`, { ...state, current: state.processed, stage: 'copy' })
    }
  }

  revisionFor (selfId = '', accountScope = '') { return selfId ? this.accountRevisions.get(accountScope) || 0 : this.revision }
  markChanged (scope) { this.revision++; this.accountRevisions.set(scope, (this.accountRevisions.get(scope) || 0) + 1) }

  assertRevision ({ selfId = '', accountScope, revision } = {}) {
    if (revision !== undefined && revision !== this.revisionFor(selfId, accountScope)) throw Object.assign(new Error('留存记录发生清理，查询已过期，请重新查询。'), { code: 'QQBOT_ERROR_QUERY_STALE' })
  }

  async checkQuery (query) { await this.flush(); this.assertRevision(query) }

  needsPrune (meta, limit) {
    return meta.count > limit || (meta.count > 0 && meta.first < this.now() - this.retentionDays * DAY)
  }

  // One writer turn per batch. The persisted cap is the durable target and
  // count/first are the restart cursor, advanced atomically with every delete.
  async prune (db, id, meta, limit, checkCurrent, setting) {
    if (limit === undefined) limit = (await this.readLimit(db, id)).limit
    if (!this.needsPrune(meta, limit)) return meta
    const prefix = `error:${id}:`, cutoff = this.now() - this.retentionDays * DAY
    const remove = []
    let first = 0
    const count = meta.first < cutoff ? PRUNE_BATCH : Math.min(PRUNE_BATCH, meta.count - limit)
    for await (const key of logKeys(db, prefix, count + 1)) {
      const time = keyTime(key)
      if (remove.length === count || (time >= cutoff && meta.count - remove.length <= limit)) { first = time; break }
      remove.push({ type: 'del', key })
    }
    const remaining = meta.count - remove.length
    if (!remove.length || remaining < 0 || Boolean(remaining) !== Boolean(first)) throw Error('错误日志条数与索引不一致，已停止清理。')
    const next = { ...meta, count: remaining, first, last: first ? meta.last : 0 }
    await this.commitDeletion(db, id, remove, next, checkCurrent, setting)
    return next
  }

  async finishPrune (scope, generation, stats) {
    for (;;) {
      const more = await this.serial(async () => {
        if (generation !== this.generation) throw Error('错误日志数据库已关闭。')
        const db = await this.db(), meta = await this.readMeta(db, scope)
        const { limit } = await this.readLimit(db, scope)
        const next = await this.prune(db, scope, meta, limit)
        if (stats) stats.removed += meta.count - next.count
        return this.needsPrune(next, limit)
      })
      if (!more) return
      await yieldLoop()
    }
  }

  async commitDeletion (db, id, remove, meta, checkCurrent, setting) {
    const ops = [...remove, { type: 'put', key: `account:${id}`, value: meta }]
    if (setting) ops.push({ type: 'put', key: limitKey(id), value: setting })
    checkCurrent?.()
    try {
      await db.batch(ops, { sync: true })
    } catch (error) {
      // The records and metadata are committed by the same atomic batch.
      const remaining = await this.readValue(db, remove[0].key).catch(cause => {
        this.markChanged(id)
        throw Object.assign(new Error('无法核实错误日志删除是否已提交'), { cause })
      })
      if (remaining !== undefined) throw error
    }
    this.markChanged(id)
  }

  async setLimit (selfId, scope, limit, { preview, checkCurrent } = {}) {
    if (!accountId(selfId) || !errorAccountScope(selfId, scope)) throw Error('错误日志账号环境无效。')
    if (!validLimit(limit)) throw Error(`留存条数须为1至${MAX_ERROR_ACCOUNT_LIMIT}的整数。`)
    if (this.changingLimits.has(scope)) throw Error('正在调整留存条数，请稍后重新预览。')
    this.changingLimits.add(scope)
    const generation = this.generation
    try {
      checkCurrent?.()
      if (!preview) await this.snapshot(selfId, scope)
      this.drain()
      const result = await this.serial(async () => {
        checkCurrent?.()
        if (generation !== this.generation) throw Error('错误日志数据库已关闭。')
        const db = await this.db()
        const saved = await this.readLimit(db, scope), meta = await this.readMeta(db, scope)
        const revision = this.revisionFor(selfId, scope), remove = Math.max(0, meta.count - limit)
        if (remove && (await this.readValue(db, legacyKey(scope)))?.status === 'running') throw Error('旧版错误日志正在补迁移，请在完成后重新设置。')
        // A new insert may change the range even without a revision bump,
        // including inserts with exactly the same millisecond timestamp.
        if (this.needsPrune(meta, saved.limit) || (preview && (preview.scope !== scope || preview.limit !== limit ||
          preview.version !== saved.version || preview.revision !== revision || preview.remove !== remove ||
          preview.first !== meta.first || preview.last !== meta.last || !remove))) throw Error('错误日志或留存设置已变更，请重新预览。')
        if (remove && !preview) {
          return { scope, limit, remove, first: meta.first, last: meta.last, revision, version: saved.version, previous: saved.limit }
        }
        const setting = { limit, version: randomUUID() }
        if (remove) {
          const next = await this.prune(db, scope, meta, limit, checkCurrent, setting)
          return { saved: true, limit, remove, more: next.count > limit }
        }
        checkCurrent?.()
        try { await db.batch([{ type: 'put', key: limitKey(scope), value: setting }], { sync: true }) }
        catch (error) { if ((await this.readValue(db, limitKey(scope)))?.version !== setting.version) throw error }
        return { saved: true, limit, remove }
      })
      if (!result.saved) {
        // Seek from the closer end of the index without holding the writer.
        const reverse = result.remove > limit + 1, steps = reverse ? limit + 1 : result.remove
        let visited = 0
        const db = await this.db()
        for await (const key of logKeys(db, `error:${scope}:`, steps, reverse)) {
          if (++visited === steps) result.through = keyTime(key)
          if (visited % PRUNE_BATCH === 0) { await yieldLoop(); checkCurrent?.() }
        }
        checkCurrent?.()
        if (visited !== steps || result.revision !== this.revisionFor(selfId, scope) ||
            (await this.readMeta(db, scope)).count !== limit + result.remove) throw Error('错误日志已变更，请重新预览。')
      } else if (result.more) {
        try { await this.finishPrune(scope, generation) } catch (cause) {
          throw new Error('留存条数已保存，清理尚未完成，将在下次维护时继续。', { cause })
        }
      }
      return result.saved ? { saved: true, limit, remove: result.remove } : result
    } finally { this.changingLimits.delete(scope) }
  }

  append (input) {
    if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.resolve(false)
    if (!accountId(input.self_id)) return Promise.resolve(false)
    if (this.pending >= this.queueLimit) return Promise.reject(new Error('错误日志写入队列已满'))
    // Rebuild from a whitelist even if a caller supplies a raw error/config.
    const item = normalizeError(input.self_id, input, { ...input, time: this.now() })
    if (!item.account_scope) return Promise.resolve(false)
    this.pending++
    const work = new Promise((resolve, reject) => { this.buffer.push({ item, resolve, reject }) })
    if (this.buffer.length >= this.batchSize || this.flushDelay <= 0) this.drain()
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.drain(), this.flushDelay)
    return work
  }

  drain () {
    clearTimeout(this.flushTimer); this.flushTimer = null
    if (!this.buffer.length) return this.queue
    const entries = this.buffer.splice(0)
    return this.serial(async () => {
      for (let offset = 0; offset < entries.length; offset += this.batchSize) {
        const batch = entries.slice(offset, offset + this.batchSize)
        try {
          await this.writeBatch(batch.map(entry => entry.item))
          for (const entry of batch) entry.resolve(true)
        } catch (error) {
          if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.active) this._maintenanceFailure = error
          for (const entry of batch) entry.reject(error)
        }
        finally { this.pending -= batch.length }
      }
    })
  }

  async writeBatch (items) {
    const db = await this.db(), metas = new Map(), operations = []
    let lastId = this.lastId
    for (const item of items) {
      const previousTime = Number(lastId.split(':')[0]) || 0
      const time = Math.max(item.time, previousTime)
      const suffix = time === previousTime ? Number(lastId.split(':')[1]) + 1 : 0
      lastId = `${String(time).padStart(13, '0')}:${String(suffix).padStart(10, '0')}`
      item.time = time
      const id = item.account_scope
      const old = metas.get(id) || await this.readMeta(db, id)
      metas.set(id, { self_id: item.self_id, account_scope: id, count: old.count + 1, first: old.first || time, last: time })
      operations.push({ type: 'put', key: `error:${id}:${lastId}`, value: { ...item, id: lastId } })
    }
    for (const [id, meta] of metas) operations.push({ type: 'put', key: `account:${id}`, value: meta })
    operations.push({ type: 'put', key: 'meta:lastId', value: lastId })
    // Do not reuse IDs even if both the write acknowledgement and read-back fail.
    this.lastId = lastId
    await db.batch(operations).catch(async error => {
      if (await this.readValue(db, 'meta:lastId').catch(() => undefined) !== lastId) throw error
    })
    for (const [id, meta] of metas) await this.prune(db, id, meta)
  }

  async snapshot (selfId = '', accountScope = '') {
    const generation = this.generation
    await this.flush()
    if (!this.opening && !this.exists()) return { token: randomUUID(), endId: '', end: this.now(), accounts: [], limit: this.limit, revision: this.revisionFor(selfId, accountScope) }
    for (;;) {
      const result = await this.serial(async () => {
        if (generation !== this.generation) throw Error('错误日志数据库已关闭。')
        const db = await this.db(), accounts = [], scope = errorAccountScope(selfId, accountScope)
        const limit = scope ? (await this.readLimit(db, scope)).limit : this.limit
        for await (const meta of this.accounts(db, selfId, accountScope)) {
          const cap = scope ? limit : (await this.readLimit(db, meta.account_scope)).limit
          if (this.needsPrune(meta, cap)) return { prune: meta.account_scope }
          accounts.push(meta)
        }
        // IDs remain monotonic even when the wall clock moves backwards.
        const end = accounts.reduce((time, meta) => Math.max(time, meta.last || 0), this.now())
        return { token: randomUUID(), endId: this.lastId, end, accounts, limit, revision: this.revisionFor(selfId, accountScope) }
      })
      if (!result.prune) return result
      await this.finishPrune(result.prune, generation)
    }
  }

  async cleanup () {
    if (!this.opening && !this.buffer.length && !this.exists()) return
    const generation = this.generation
    await this.flush()
    const stats = this.cleanupStats = { started: Date.now(), removed: 0 }
    try {
      // Release the account iterator before trimming. Each writer turn reads
      // fresh metadata so concurrent appends cannot be overwritten.
      const scopes = await this.serial(async () => {
        if (generation !== this.generation) return []
        const db = await this.db(), scopes = []
        for await (const [key] of db.iterator(range('account:'))) scopes.push(key.slice('account:'.length))
        return scopes
      })
      for (const scope of scopes) await this.finishPrune(scope, generation, stats)
    } catch (error) { stats.failed = true; throw error } finally { stats.lastAt = Date.now() }
  }

  startMaintenance (onFailure = () => {}) {
    this.maintenanceFailure = onFailure
    if (this.opening || this.exists()) { this.ensureMaintenance(); void this.cleanup().catch(onFailure) }
  }

  ensureMaintenance () {
    if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return
    if (!this.maintenanceFailure || this.maintenanceTimer) return
    this.maintenanceTimer = setInterval(() => { void this.cleanup().catch(this.maintenanceFailure) }, 3600000)
    this.maintenanceTimer.unref?.()
  }

  async * records ({ selfId = '', accountScope = '', start = 0, end, endId, beforeId = '', revision } = {}, keysOnly = false) {
    const query = { selfId, accountScope, revision }
    await this.checkQuery(query)
    // Only an omitted boundary allows a live query. An empty snapshot stays empty.
    if (endId === '') return
    if (!this.opening && !this.exists()) return
    const { accounts } = await this.snapshot(selfId, accountScope)
    this.assertRevision(query)
    const db = await this.db(), heads = [], iterators = []
    end ??= Math.max(this.now(), Number(this.lastId.split(':')[0]) || 0)
    try {
      for (const meta of accounts) {
        if (!meta.count) continue
        const prefix = `error:${meta.account_scope}:`
        const ceiling = `${String(end).padStart(13, '0')}:\uffff`
        const upper = endId && endId < ceiling ? endId : ceiling
        const options = { gte: `${prefix}${String(Math.ceil(Math.max(start, this.now() - this.retentionDays * DAY))).padStart(13, '0')}:`, lte: `${prefix}${upper}`, reverse: true }
        if (beforeId && beforeId <= upper) { options.lt = `${prefix}${beforeId}`; delete options.lte }
        const nativeKeys = keysOnly && typeof db.keys === 'function'
        const iterator = nativeKeys ? db.keys(options) : db.iterator(options)
        iterators.push(iterator)
        const next = await iterator.next()
        const item = next => nativeKeys ? { self_id: meta.self_id, account_scope: meta.account_scope, id: next.slice(prefix.length) } : next[1]
        if (next) heads.push({ iterator, item: item(next), map: item })
      }
      let visited = 0
      while (heads.length) {
        heads.sort((a, b) => b.item.id.localeCompare(a.item.id))
        const head = heads[0]
        yield head.item
        const next = await head.iterator.next()
        if (next) head.item = head.map(next)
        else heads.shift()
        if (++visited % 500 === 0) { await yieldLoop(); this.assertRevision(query) }
      }
    } finally { await Promise.all(iterators.map(iterator => iterator.close())); await this.checkQuery(query) }
  }

  async listPage (query, session, page, size = 15) {
    await this.flush()
    if (session.revision === undefined && query.revision === undefined) await this.snapshot(query.selfId, query.accountScope)
    session.revision ??= this.revisionFor(query.selfId, query.accountScope)
    query = { ...query, revision: query.revision ?? session.revision }
    this.assertRevision(query)
    const offset = (page - 1) * size
    session.cursors ||= new Map([[1, '']])
    const references = []
    // A frozen, unfiltered account snapshot already has the exact total.
    // Read a distant page from the older end if that is closer. Appends can
    // only follow the snapshot, and backfills/deletes invalidate its revision.
    const account = session.accounts?.length === 1 && session.accounts[0]
    const fullAccount = account && query.selfId && query.accountScope === account.account_scope &&
      query.selfId === account.self_id && query.endId && query.endId === session.endId && query.end === session.end &&
      !query.beforeId && account.first >= Math.max(query.start || 0, this.now() - this.retentionDays * DAY)
    if (fullAccount) session.total = account.count
    if (fullAccount && !session.cursors.has(page) && session.total - offset < offset) {
      const prefix = `error:${query.accountScope}:`, steps = session.total - offset
      let visited = 0
      if (steps > 0) {
        for await (const key of logKeys(await this.db(), prefix, steps)) {
          if (++visited > steps - size) references.push({ account_scope: query.accountScope, id: key.slice(prefix.length) })
          if (visited % PRUNE_BATCH === 0) { await yieldLoop(); this.assertRevision(query) }
        }
        references.reverse()
      }
    } else if (session.total === undefined || !session.cursors.has(page)) {
      let count = 0, previous = ''
      for await (const item of this.records(query, true)) {
        if (count === offset) session.cursors.set(page, previous)
        if (count >= offset && references.length < size) references.push(item)
        previous = item.id; count++
        if (fullAccount && references.length === size) break
      }
      if (!fullAccount) session.total = count
    } else {
      for await (const item of this.records({ ...query, beforeId: session.cursors.get(page) }, true)) {
        references.push(item)
        if (references.length >= size) break
      }
    }
    if (references.length) session.cursors.set(page + 1, references.at(-1).id)
    // Bounded cursor cache, never retain full history bodies in a query session.
    while (session.cursors.size > 200) session.cursors.delete([...session.cursors.keys()].find(key => key !== 1 && key !== page && key !== page + 1))
    const db = references.length ? await this.db() : null, list = []
    for (const item of references) {
      const value = await this.readValue(db, `error:${item.account_scope}:${item.id}`)
      if (value) list.push(value)
    }
    await this.checkQuery(query)
    return { total: session.total, list }
  }

  deleteThrough (selfId, endId, accountScope, checkCurrent, revision) {
    const scope = errorAccountScope(selfId, accountScope)
    if (!accountId(selfId) || !scope || !/^\d{13}:\d{10}$/.test(endId)) return Promise.resolve(0)
    this.drain()
    return this.serial(async () => {
      checkCurrent?.()
      const db = await this.db(), prefix = `error:${scope}:`
      if ((await this.readValue(db, legacyKey(scope)))?.status === 'running') throw Error('旧版错误日志正在补迁移，请在完成后重新预览删除。')
      // Imported records can precede the preview's endId. Recheck inside
      // the writer queue so a completed backfill cannot expand a deletion.
      if (revision !== undefined && revision !== this.revisionFor(selfId, scope)) throw Error('错误日志已变更，请重新预览删除。')
      const remove = []
      for await (const [key] of db.iterator({ gte: prefix, lte: `${prefix}${endId}` })) {
        remove.push({ type: 'del', key })
      }
      if (!remove.length) return 0
      // One atomic batch prevents a failed deletion from corrupting the count.
      const meta = await this.readMeta(db, scope)
      const first = await db.iterator({ gt: `${prefix}${endId}`, lt: `${prefix}\uffff`, limit: 1 }).all()
      await this.commitDeletion(db, scope, remove, { ...meta, count: Math.max(0, meta.count - remove.length), first: first[0]?.[1]?.time || 0, last: first.length ? meta.last : 0 }, checkCurrent)
      return remove.length
    })
  }

  async close () {
    this.generation++
    clearInterval(this.maintenanceTimer)
    this.maintenanceTimer = null
    await this.flush()
    if (this._maintenanceClosing) this._maintenanceClosed = true
    if (this.opening) await (await this.opening).close()
    this.opening = null
  }

  async flush () {
    await this.drain()
    await this.queue
    if (this._maintenanceFailure) throw this._maintenanceFailure
  }
}

export const errorLogStore = new ErrorLogStore()
