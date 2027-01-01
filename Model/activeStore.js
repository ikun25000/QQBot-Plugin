import fs from 'node:fs'
import { join } from 'node:path'
import { pluginPath } from './common.js'
import { isKnownQQBotOpenid } from './messageIdentity.js'
import { openHistoryFallbackDb } from './historyFallbackDb.js'
import { hasExistingLevel } from './levelDirectory.js'
import { migrateActive, exportLegacyActiveRows, buildActivePages } from './activeMigration.js'
import { importActiveMembers } from './legacyActive.js'

const LEVEL_DATA_DIR = join(pluginPath, 'db', 'active')
const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotActive')
const ACTIVITY_IMPORTED = join(JSON_DATA_DIR, 'active-imported.json')
const KNOWN_USER_CACHE_LIMIT = 20000
const PAGE_SIZE = 32
const CLEANUP_BATCH = 256
const ROLLBACK_TTL = 5 * 60 * 1000
const userIdentity = id => typeof id === 'string' && /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id

function encodeKeyPart (value) {
  return encodeURIComponent(String(value || ''))
}

// An alias must remain recognizable even after its @ arrives. Pack full IDs
// into small pages. The hash only routes lookups, never establishes equality.
// Values are 0 (full), 1 (@), or the encoded ID of a parent.
function pageHash (id) {
  let hash = 2166136261
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619)
  return (hash >>> 0).toString(4).padStart(16, '0')
}

function pagePrefix (owner) {
  // Keep scoped and unscoped ranges disjoint, including during reclamation.
  return `activeIds:${owner.split(':').length}:${owner}:`
}

class EvidencePages {
  constructor (store, db, prefix) {
    this.store = store
    this.db = db
    this.prefix = prefix
    this.pages = new Map()
    this.dirty = new Map()
  }

  async _page (id) {
    const hash = pageHash(id)
    for (let depth = 0; ; depth++) {
      // Even a complete hash collision can never make an unbounded page.
      const path = depth > hash.length ? `${hash}:${id}` : hash.slice(0, depth)
      const key = this.prefix + path
      if (this.store._branches.has(key)) continue
      if (!this.pages.has(key)) this.pages.set(key, this.store._readEvidence(key, this.db))
      const page = await this.pages.get(key)
      if (page !== true) return { key, page }
      const branches = this.store._branches
      if (branches.size >= KNOWN_USER_CACHE_LIMIT) branches.delete(branches.values().next().value)
      branches.add(key)
    }
  }

  async get (id) {
    const found = await this._page(id)
    const page = this.dirty.get(found.key) || found.page
    if (page && Object.hasOwn(page, id)) return page[id]
  }

  async set (id, value) {
    const { key, page } = await this._page(id)
    // Split only at commit, so all writes to a shared page use one snapshot.
    if (!this.dirty.has(key)) this.dirty.set(key, Object.assign(Object.create(null), page))
    this.dirty.get(key)[id] = value
  }

  append (ops) {
    const add = (key, page) => {
      if (Object.keys(page).length <= PAGE_SIZE) {
        ops.push({ type: 'put', key, value: page })
        return
      }
      ops.push({ type: 'put', key, value: true })
      const depth = key.length - this.prefix.length, children = new Map()
      for (const [id, value] of Object.entries(page)) {
        const child = key + (pageHash(id)[depth] ?? `:${id}`)
        if (!children.has(child)) children.set(child, Object.create(null))
        children.get(child)[id] = value
      }
      for (const [child, entries] of children) add(child, entries)
    }
    for (const [key, page] of this.dirty) add(key, page)
  }
}

class ActiveStore {
  constructor () {
    this.type = 'level'
    this._db = null
    this._ready = false
    this._stats = new Map()
    this._knownUsers = new Set()
    this._branches = new Set()
    this._json = { users: {}, stats: {} }
    this._queues = new Map()
    this._versions = new Map()
    this._nextVersion = 0
    this._writeQueue = Promise.resolve()
    this._saveTimer = null
    this._jsonDirty = false
    this._writeSeq = 0
  }

  _groupKey (selfId, groupOpenid, scope) {
    const parts = scope ? [selfId, scope, groupOpenid] : [selfId, groupOpenid]
    return parts.map(encodeKeyPart).join(':')
  }

  _userKey (groupKey, type, userOpenid) {
    return `user:${groupKey}:${type}:${encodeKeyPart(userOpenid)}`
  }

  _statsKey (groupKey) {
    return `stats:${groupKey}`
  }

  _emptyStats () {
    return { user: 0, activeat: 0, activenoat: 0 }
  }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init () {
    if (this._maintenanceClosing || this._sealed) throw Error('活跃度存储已关闭')
    if (this._ready) return
    this.type = 'level'
    this._stats.clear()
    this._knownUsers.clear()
    this._branches.clear()
    this._versions.clear()
    this._json = { users: {}, stats: {} }
    this._jsonDirty = false
    const marker = join(LEVEL_DATA_DIR, 'CURRENT')
    const sqlite = join(JSON_DATA_DIR, 'active.sqlite')
    if (fs.existsSync(ACTIVITY_IMPORTED) || fs.existsSync(sqlite)) return this._openActivityRows(sqlite)
    const existing = hasExistingLevel(LEVEL_DATA_DIR)
    if (!existing) {
      try {
        const value = JSON.parse(fs.readFileSync(this._jsonPath(), 'utf8'))
        const isMap = value => value && typeof value === 'object' && !Array.isArray(value)
        if (!isMap(value) || ['users', 'stats'].some(key => Object.hasOwn(value, key) && !isMap(value[key]))) {
          throw new Error('活跃统计 JSON 格式无效')
        }
        return this._openActivityRows(sqlite, value)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    let opened = false
    try {
      const { default: Level } = await import('./level.js')
      fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
      this._db = new Level(LEVEL_DATA_DIR)
      await this._db.open({ cleanup: false })
      opened = true
      await this._upgradeEvidence(this._db.db)
      for await (const [key, value] of this._db.db.iterator({ gte: 'stats:', lt: 'stats:\uffff' })) {
        this._stats.set(String(key).slice(6), this._normalizeStats(value))
      }
    } catch (err) {
      if (this._db) { try { await this._db.close() } catch {}; this._db = null }
      if (opened || existing || fs.existsSync(marker) || ['QQBOT_LEVEL_INCOMPLETE', 'EACCES', 'EPERM', 'EIO'].includes(err.code)) throw err
      logger.error('[QQBot-Plugin] activeStore LevelDB init failed, fallback to json:', err.message)
      this.type = 'json'
      fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
      // A restart after SQLite file creation must be able to distinguish a
      // genuinely empty source from an incomplete restoration of legacy JSON.
      try { await fs.promises.writeFile(this._jsonPath(), '{}', { flag: 'wx', mode: 0o600, flush: true }) } catch (error) { if (error.code !== 'EEXIST') throw error }
      return this._openActivityRows(sqlite)
    }
    this._ready = true
  }

  _jsonPath () {
    return join(JSON_DATA_DIR, 'active.json')
  }

  async migrateLegacy (selfId, scope) {
    await this.flush()
    return importActiveMembers(this, selfId, scope)
  }

  async _openActivityRows (path, legacy) {
    const backing = openHistoryFallbackDb(path, { marker: ACTIVITY_IMPORTED, imported: 'meta:activeImported', done: true })
    const db = backing.db
    try {
      if (!await db.get('meta:activeImported')) {
        if (!legacy) {
          legacy = JSON.parse(fs.readFileSync(this._jsonPath(), 'utf8'))
        }
        if (![legacy, legacy.users ?? {}, legacy.stats ?? {}].every(value => value && typeof value === 'object' && !Array.isArray(value))) throw new Error('活跃统计 JSON 格式无效')
        function * rows () {
          for (const key in legacy.users) yield { type: 'put', key: /^(user|evidence|activeIds):/.test(key) ? key : `user:${key}`, value: legacy.users[key] }
          for (const key in legacy.stats) yield { type: 'put', key: `stats:${key}`, value: legacy.stats[key] }
          yield { type: 'put', key: 'meta:activeImported', value: true }
        }
        await db.batch(rows())
      }
      backing.confirmImport()
      await this._upgradeEvidence(db)
      for await (const [key, value] of db.iterator({ gte: 'stats:', lt: 'stats:\uffff' })) this._stats.set(key.slice(6), this._normalizeStats(value))
    } catch (error) { await backing.close(); throw error }
    this._db = backing
    this.type = 'sqlite'
    this._ready = true
  }

  async * exportLegacyRows (db = this._db?.db) {
    if (!db) throw new Error('活跃统计存储尚未打开')
    yield * exportLegacyActiveRows(db)
  }

  async _upgradeUsers (db, job) {
    const marker = 'meta:activeUserCase:v1'
    if (!job && await this._readEvidence(marker, db)) return
    // Read only keys on first open. A committed user batch removes its old
    // membership, so an interrupted upgrade can resume without subtracting twice.
    const keys = job ? job.rows('user:', true) : db.keys({ gte: 'user:', lt: 'user:\uffff' })
    for await (const key of keys) {
      const match = /^user:(.+):all:([a-f\d]{32})$/i.exec(key)
      if (!match) continue
      const [, group, old] = match, user = userIdentity(old)
      if (user === old) continue
      const stats = this._normalizeStats(await this._readEvidence(this._statsKey(group), db)), ops = []
      const has = async key => {
        const value = await this._readEvidence(key, db)
        return value === true || value?.__originalValue === true
      }
      for (const type of ['all', 'activeat', 'activenoat']) {
        const source = this._userKey(group, type, old), target = this._userKey(group, type, user)
        const [before, current] = await Promise.all([has(source), has(target)])
        const keep = before || current
        if (type === 'activenoat') {
          const from = `evidence:${group}:${old}`, to = `evidence:${group}:${user}`
          const [oldCount, count] = await Promise.all([this._readEvidence(from, db), this._readEvidence(to, db)])
          // Keep the distinction between cumulative membership and counted
          // messages until both spellings' pages and aliases have been joined.
          const permanent = (before && !oldCount) || (current && !count)
          if (oldCount) ops.push({ type: 'del', key: from })
          if (permanent && count) ops.push({ type: 'del', key: to })
          if (!permanent && oldCount) ops.push({ type: 'put', key: to, value: oldCount + (count || 0) })
          if (oldCount || count) ops.push({ type: 'put', key: `activeRecount:${group}:${user}`, value: true })
        }
        if (before) ops.push({ type: 'del', key: source })
        if (keep !== current) ops.push(keep ? { type: 'put', key: target, value: true } : { type: 'del', key: target })
        const field = type === 'all' ? 'user' : type
        stats[field] = Math.max(0, stats[field] + Number(keep) - Number(before) - Number(current))
      }
      ops.push({ type: 'put', key: this._statsKey(group), value: stats })
      if (job) await job.commit(key, 1, ops)
      else await db.batch(ops, { sync: true })
      this._stats.set(group, stats)
    }
    if (!job) await db.put(marker, true, { sync: true })
  }

  async _upgradeEvidence (db) {
    const run = async job => {
      await this._upgradeUsers(db, job)
      await this._mergeLegacyPages(db, job, 'activeIds:')
      await this._mergeLegacyPages(db, job, 'evidence:')
      await job?.verifyAliases(userIdentity, pagePrefix, pageHash, async ({ owner, id, value }) => {
        const pages = new EvidencePages(this, db, pagePrefix(owner)), ops = []
        await this._joinAliases(pages, typeof value === 'string' ? [value, id] : [id], value === 1)
        pages.append(ops)
        ops.push({ type: 'put', key: `activeRecount:${owner}`, value: true })
        await db.batch(ops, { sync: true })
      })
      await this._recountEvidence(db, job)
    }
    if (typeof migrateActive === 'function') await migrateActive(db, run)
    else if (!await this._readEvidence('meta:activePages:v1', db)) {
      await run()
      await db.put('meta:activePages:v1', true, { sync: true })
    }
    for await (const key of db.keys({ gte: 'prune:', lt: 'prune:\uffff' })) await this._prunePages(db, key.slice(6))
  }

  async _mergeLegacyPages (db, job, prefix) {
    const owners = new Map()
    let ops = [], entries = 0, built
    const flush = async () => {
      if (!ops.length) return
      const cursor = ops.at(-1).key, count = ops.length
      for (const [owner, pages] of owners) {
        pages.append(ops)
        ops.push({ type: 'put', key: `activeRecount:${owner}`, value: true })
      }
      if (job) await job.commit(cursor, count, ops)
      else await db.batch(ops, { sync: true })
      ops = []
      entries = 0
      owners.clear()
    }
    const rows = job ? job.rows(prefix) : db.iterator({ gte: prefix, lt: `${prefix}\uffff` })
    for await (const [key, row] of rows) {
      let source, aliases
      if (prefix === 'activeIds:') {
        const [, depth, ...parts] = key.split(':')
        source = parts.slice(0, Number(depth)).join(':')
        if (parts[depth - 1] === userIdentity(parts[depth - 1])) continue
        aliases = row === true ? [] : Object.entries(row)
      } else {
        if (typeof row === 'number') {
          const owner = key.slice(prefix.length), user = owner.slice(owner.lastIndexOf(':') + 1)
          if (job && row >= 4096 && user === userIdentity(user) && typeof buildActivePages === 'function') {
            await flush()
            if (await buildActivePages(db, owner, pagePrefix(owner), pageHash, PAGE_SIZE)) {
              built = owner
              owners.set(owner, new EvidencePages(this, db, pagePrefix(owner)))
            }
          }
          continue
        }
        if (!row || !(typeof row.at === 'boolean' || typeof row.parent === 'string' && row.parent)) throw new Error('活跃证据格式无效')
        const split = key.lastIndexOf(':')
        source = key.slice(prefix.length, split)
        aliases = [[key.slice(split + 1), row.parent || Number(row.at)]]
      }
      const pos = source.lastIndexOf(':') + 1
      const owner = source.slice(0, pos) + userIdentity(source.slice(pos))
      if (source === built) {
        ops.push({ type: 'del', key })
        if (ops.length >= CLEANUP_BATCH) await flush()
        continue
      }
      if (!owners.has(owner)) owners.set(owner, new EvidencePages(this, db, pagePrefix(owner)))
      for (const [id, value] of aliases) {
        // Treat an edge as one observation. Its parent may be in a later
        // chunk, or already connected to a paged @ under a different alias.
        await this._joinAliases(owners.get(owner), typeof value === 'string' ? [value, id] : [id], value === 1)
      }
      ops.push({ type: 'del', key })
      entries += aliases.length
      if (entries >= CLEANUP_BATCH || ops.length >= CLEANUP_BATCH) await flush()
    }
    await flush()
  }

  async _recountEvidence (db, job) {
    const prefix = 'activeRecount:'
    const keys = job ? job.rows(prefix, true) : db.keys({ gte: prefix, lt: `${prefix}\uffff` })
    const totals = new Map()
    let ops = [], cursor, size = 0
    const flush = async () => {
      if (!size) return
      for (const [group, value] of totals) ops.push({ type: 'put', key: this._statsKey(group), value })
      if (job) await job.commit(cursor, size, ops)
      else await db.batch(ops, { sync: true })
      for (const [group, value] of totals) this._stats.set(group, value)
      totals.clear()
      ops = []
      size = 0
    }
    for await (const key of keys) {
      const owner = key.slice(prefix.length), split = owner.lastIndexOf(':')
      const group = owner.slice(0, split), user = owner.slice(split + 1)
      const pages = pagePrefix(owner), countKey = `evidence:${owner}`
      const member = type => `user:${group}:${type}:${user}`
      const fields = [countKey, member('all'), member('activeat'), member('activenoat'), pages]
      const [count, all, at, noAt, root] = db.getMany ? await db.getMany(fields) : await Promise.all(fields.map(k => this._readEvidence(k, db)))
      const present = value => value === true || value?.__originalValue === true
      const permanent = present(noAt) && !count
      ops.push({ type: 'del', key })
      let full = 0, mention = false
      if (permanent) ops.push({ type: 'put', key: `prune:${pages}`, value: true })
      else {
        const rows = root === true ? db.iterator({ gt: pages, lt: `${pages}\uffff` }) : [[pages, root || {}]]
        for await (const [, page] of rows) {
          if (page === true) continue
          for (const value of Object.values(page)) {
            if (value === 0) full++
            if (value === 1) mention = true
          }
        }
        if (full !== (count || 0)) ops.push(full ? { type: 'put', key: countKey, value: full } : { type: 'del', key: countKey })
      }
      // Apply deltas only. Some historic totals include users without IDs.
      const changes = [
        ['all', all, present(all) || mention || full > 0],
        ['activeat', at, present(at) || mention],
        ['activenoat', noAt, permanent || full > 0]
      ]
      for (const [type, previous, next] of changes) {
        if (present(previous) === next) continue
        if (!totals.has(group)) totals.set(group, this._normalizeStats(await this._readEvidence(this._statsKey(group), db)))
        const stats = totals.get(group)
        const field = type === 'all' ? 'user' : type
        stats[field] = Math.max(0, stats[field] + (next ? 1 : -1))
        ops.push(next ? { type: 'put', key: member(type), value: true } : { type: 'del', key: member(type) })
      }
      cursor = key
      size++
      if (ops.length >= CLEANUP_BATCH) await flush()
    }
    await flush()
  }

  async _prunePages (db, prefix) {
    // The permanent membership and the marker commit before the first delete.
    // No page in this range can ever affect classification again.
    let ops = []
    for await (const key of db.keys({ gte: prefix, lt: `${prefix}\uffff` })) {
      ops.push({ type: 'del', key })
      if (ops.length >= CLEANUP_BATCH) {
        await db.batch(ops)
        ops = []
      }
    }
    ops.push({ type: 'del', key: `prune:${prefix}` })
    await db.batch(ops)
  }

  _normalizeStats (value) {
    return {
      user: Math.max(0, Number(value?.user) || 0),
      activeat: Math.max(0, Number(value?.activeat) || 0),
      activenoat: Math.max(0, Number(value?.activenoat) || 0)
    }
  }

  async _hasUserKey (key) {
    const knownKey = String(key).startsWith('user:') ? String(key).slice(5) : String(key)
    if (this._knownUsers.has(knownKey)) return true
    if (this._db) {
      try {
        const value = await this._db.db.get(key)
        const exists = value === true || value?.__originalValue === true
        if (exists === true) this._rememberKnownUser(knownKey)
        return exists === true
      } catch (err) {
        if (err?.notFound || err?.code === 'LEVEL_NOT_FOUND') return false
        throw err
      }
    }
    return this._json.users[key] === true || this._json.users[knownKey] === true
  }

  _rememberKnownUser (key) {
    this._knownUsers.delete(key)
    this._knownUsers.add(key)
    while (this._knownUsers.size > KNOWN_USER_CACHE_LIMIT) this._knownUsers.delete(this._knownUsers.keys().next().value)
  }

  async _readEvidence (key, db = this._db?.db) {
    if (!db) return this._json.users[key]
    try { return await db.get(key) } catch (error) {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    }
  }

  async _persist (groupKey, stats, newKeys, deletedKeys = [], evidence = []) {
    if (this._db) {
      const db = this._db.db, statsKey = this._statsKey(groupKey)
      await db.batch([
        ...newKeys.map(key => ({ type: 'put', key, value: true })),
        ...deletedKeys.map(key => ({ type: 'del', key })),
        ...evidence,
        ...(newKeys.length || deletedKeys.length ? [{ type: 'put', key: statsKey, value: stats }] : [])
      ]).catch(async error => {
        this._stats.delete(groupKey)
        for (const key of [...newKeys, ...deletedKeys]) this._knownUsers.delete(key.slice(5))
        const saved = await this._getStats(groupKey)
        if (Object.keys(stats).some(field => stats[field] !== saved[field])) throw error
        const present = await Promise.all(newKeys.map(key => this._hasUserKey(key)))
        const absent = await Promise.all(deletedKeys.map(key => this._hasUserKey(key)))
        if (present.includes(false) || absent.includes(true)) throw error
        const savedEvidence = await Promise.all(evidence.map(op => this._readEvidence(op.key)))
        if (evidence.some((op, index) => JSON.stringify(savedEvidence[index]) !== JSON.stringify(op.value))) throw error
      })
      for (const key of deletedKeys) this._knownUsers.delete(key.slice(5))
      return
    }
    for (const key of newKeys) this._json.users[key] = true
    for (const op of evidence) {
      if (op.type === 'put') this._json.users[op.key] = op.value
      else delete this._json.users[op.key]
    }
    for (const key of deletedKeys) {
      delete this._json.users[key]
      delete this._json.users[key.slice(5)]
    }
    this._json.stats[groupKey] = stats
    this._jsonDirty = true
    this._scheduleSave()
  }

  _scheduleSave (delay = 1000) {
    if (this._maintenanceClosing || this._sealed) return
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._flushJson().catch(err => {
        logger.error('[QQBot-Plugin] activeStore JSON save error:', err.message)
        if (this._ready) this._scheduleSave(5000)
      })
    }, delay)
    this._saveTimer.unref?.()
  }

  _flushJson () {
    this._writeQueue = this._writeQueue.catch(() => {}).then(async () => {
      if (this._sealed) throw Error('活跃度存储已关闭')
      if (!this._jsonDirty) return
      const file = this._jsonPath()
      const tmp = `${file}.${process.pid}.${Date.now()}.${++this._writeSeq}.tmp`
      this._jsonDirty = false
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(this._json, null, 2), { encoding: 'utf8', flush: true })
        if (this._sealed) throw Error('活跃度存储已关闭')
        await fs.promises.rename(tmp, file)
      } catch (error) {
        this._jsonDirty = true
        try { await fs.promises.unlink(tmp) } catch {}
        throw error
      }
    })
    return this._writeQueue
  }

  async _getStats (groupKey) {
    if (this._stats.has(groupKey)) return this._normalizeStats(this._stats.get(groupKey))
    let value = null
    if (this._db) {
      try { value = await this._db.db.get(this._statsKey(groupKey)) } catch (error) {
        if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
      }
    }
    else value = this._json.stats[groupKey]
    // A concurrent cold read or record may have installed a newer baseline.
    if (this._stats.has(groupKey)) return this._normalizeStats(this._stats.get(groupKey))
    const stats = this._normalizeStats(value)
    this._stats.set(groupKey, stats)
    return { ...stats }
  }

  async _mergeMessageAliases (prefix, aliases, explicitAt) {
    const ids = [...new Set(aliases.filter(Boolean).map(encodeKeyPart))]
    const pages = new EvidencePages(this, this._db?.db, prefix)
    const { at, delta } = await this._joinAliases(pages, ids, explicitAt)
    const changes = []
    pages.append(changes)
    return { at, delta, changes }
  }

  async _joinAliases (pages, ids, explicitAt) {
    // Each message contributes at most one full-only observation. Aliases
    // point to a shared root so a later bridge can merge two earlier views.
    const roots = new Map()
    const reads = new Map()
    const read = id => {
      if (!reads.has(id)) reads.set(id, pages.get(id))
      return reads.get(id)
    }
    await Promise.all(ids.map(async id => {
      let row = await read(id)
      const visited = new Set()
      while (typeof row === 'string') {
        if (visited.has(id)) throw new Error('活跃消息别名存在循环引用')
        visited.add(id)
        id = row
        row = await read(id)
      }
      if (row !== undefined) roots.set(id, row)
    }))
    const root = ids.find(id => roots.has(id)) || roots.keys().next().value || ids[0]
    const oldFull = [...roots.values()].filter(row => row === 0).length
    const at = explicitAt || oldFull < roots.size
    for (const id of new Set([...roots.keys(), ...ids])) {
      const old = await read(id)
      // All @ components are terminal. A later bridge to any of their IDs
      // has the same effect, so they need no links to each other.
      const value = at ? 1 : id === root ? 0 : root
      if (old !== value) await pages.set(id, value)
    }
    return { at, delta: Number(!at) - oldFull }
  }

  async _recordMessage (groupKey, userOpenid, type, aliases, stats) {
    const all = this._userKey(groupKey, 'all', userOpenid)
    const at = this._userKey(groupKey, 'activeat', userOpenid)
    const noAt = this._userKey(groupKey, 'activenoat', userOpenid)
    const owner = `${groupKey}:${encodeKeyPart(userOpenid)}`
    const key = `evidence:${owner}`, prefix = pagePrefix(owner)
    const [hasAll, hasAt, hasNoAt, fullCount] = await Promise.all([this._hasUserKey(all), this._hasUserKey(at), this._hasUserKey(noAt), this._readEvidence(key)])
    // Old cumulative membership has no message ID. Keep that independent
    // evidence, even when a later identifiable full message acquires an @ pair.
    const hasIds = aliases.some(Boolean), isAt = type === 'activeat'
    const permanent = (hasNoAt && !fullCount) || (!isAt && !hasIds)
    const message = !permanent && hasIds ? await this._mergeMessageAliases(prefix, aliases, isAt) : { at: isAt, delta: 0, changes: [] }
    const prune = permanent && hasAll && (!hasNoAt || fullCount) && this._db?.db.keys
    if (prune) message.changes.push({ type: 'put', key: `prune:${prefix}`, value: true })
    const next = (fullCount || 0) + message.delta
    if (permanent && fullCount) message.changes.push({ type: 'del', key })
    else if (next !== (fullCount || 0)) message.changes.push(next ? { type: 'put', key, value: next } : { type: 'del', key })
    const needsAt = hasAt || message.at
    const needsNoAt = permanent || next > 0
    const puts = [], deletes = []
    if (!hasAll) { puts.push(all); stats.user++ }
    if (needsAt && !hasAt) { puts.push(at); stats.activeat++ }
    if (needsNoAt !== hasNoAt) {
      if (needsNoAt) { puts.push(noAt); stats.activenoat++ }
      else { deletes.push(noAt); stats.activenoat = Math.max(0, stats.activenoat - 1) }
    }
    if (puts.length || deletes.length || message.changes.length) await this._persist(groupKey, stats, puts, deletes, message.changes)
    for (const removed of deletes) this._knownUsers.delete(removed.slice(5))
    for (const added of puts) this._rememberKnownUser(added.slice(5))
    this._stats.set(groupKey, stats)
    if (prune) await this._prunePages(this._db.db, prefix)
    return { ...stats }
  }

  _rememberVersion (key, version) {
    const now = Date.now()
    for (const [oldest, value] of this._versions) {
      if (value.expires > now && this._versions.size < KNOWN_USER_CACHE_LIMIT) break
      this._versions.delete(oldest)
    }
    this._versions.set(key, { ...version, expires: now + ROLLBACK_TTL })
  }

  _record (selfId = '', groupOpenid = '', userOpenid = '', type = 'activeat', detailed = false, scope, aliases) {
    if (!selfId || !groupOpenid || !isKnownQQBotOpenid(userOpenid) || !['activeat', 'activenoat'].includes(type)) return Promise.resolve(null)
    userOpenid = userIdentity(userOpenid)
    const groupKey = this._groupKey(selfId, groupOpenid, scope)
    const previous = this._queues.get(groupKey) || Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      const stats = await this._getStats(groupKey)
      if (aliases) return this._recordMessage(groupKey, userOpenid, type, aliases, stats)
      const allKey = this._userKey(groupKey, 'all', userOpenid)
      const typeKey = this._userKey(groupKey, type, userOpenid)
      if (type === 'activenoat') {
        if (!detailed) return this._recordMessage(groupKey, userOpenid, type, [], stats)
        const before = stats[type]
        const token = ++this._nextVersion
        const alias = `provisional:${Date.now()}:${token}`
        const value = await this._recordMessage(groupKey, userOpenid, type, [alias], stats)
        this._rememberVersion(token, { typeKey, alias })
        return { stats: value, token, addedType: value[type] > before }
      }
      this._versions.delete(typeKey)
      const [hasAll, hasType] = await Promise.all([this._hasUserKey(allKey), this._hasUserKey(typeKey)])
      const newKeys = []
      if (!hasAll) {
        stats.user++
        newKeys.push(allKey)
      }
      if (!hasType) {
        stats[type]++
        newKeys.push(typeKey)
      }
      if (newKeys.length) await this._persist(groupKey, stats, newKeys)
      let token = 0
      if (detailed && !hasType) {
        token = ++this._nextVersion
        this._rememberVersion(typeKey, { token })
      }
      for (const key of newKeys) this._rememberKnownUser(key.slice(5))
      this._stats.set(groupKey, stats)
      return detailed ? { stats: { ...stats }, token, addedType: !hasType } : { ...stats }
    })
    this._queues.set(groupKey, pending)
    pending.finally(() => {
      if (this._queues.get(groupKey) === pending) this._queues.delete(groupKey)
    }).catch(() => {})
    return pending
  }

  record (selfId = '', groupOpenid = '', userOpenid = '', type = 'activeat', scope, aliases) {
    return this._record(selfId, groupOpenid, userOpenid, type, false, scope, aliases)
  }

  recordDetailed (selfId = '', groupOpenid = '', userOpenid = '', type = 'activeat', scope) {
    return this._record(selfId, groupOpenid, userOpenid, type, true, scope)
  }

  rollback (selfId = '', groupOpenid = '', userOpenid = '', type = 'activenoat', token = 0, scope) {
    if (!selfId || !groupOpenid || !isKnownQQBotOpenid(userOpenid) || !['activeat', 'activenoat'].includes(type) || !token) return Promise.resolve(null)
    userOpenid = userIdentity(userOpenid)
    const groupKey = this._groupKey(selfId, groupOpenid, scope)
    const previous = this._queues.get(groupKey) || Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      const typeKey = this._userKey(groupKey, type, userOpenid)
      const activeAtKey = this._userKey(groupKey, 'activeat', userOpenid)
      if (type === 'activenoat') {
        const version = this._versions.get(token)
        const stats = await this._getStats(groupKey)
        if (version?.typeKey !== typeKey || version.expires <= Date.now() || !await this._hasUserKey(activeAtKey)) return stats
        const value = await this._recordMessage(groupKey, userOpenid, 'activeat', [version.alias], stats)
        this._versions.delete(token)
        return value
      }
      const version = this._versions.get(typeKey)
      if (version?.expires <= Date.now()) this._versions.delete(typeKey)
      if (!version || version.expires <= Date.now() || version.token !== token || !await this._hasUserKey(typeKey) || !await this._hasUserKey(activeAtKey)) return { ...await this._getStats(groupKey) }
      const stats = await this._getStats(groupKey)
      stats[type] = Math.max(0, stats[type] - 1)
      await this._persist(groupKey, stats, [], [typeKey])
      this._knownUsers.delete(typeKey.slice(5))
      this._stats.set(groupKey, stats)
      this._versions.delete(typeKey)
      return { ...stats }
    })
    this._queues.set(groupKey, pending)
    pending.finally(() => {
      if (this._queues.get(groupKey) === pending) this._queues.delete(groupKey)
    }).catch(() => {})
    return pending
  }

  async get (selfId = '', groupOpenid = '', scope) {
    if (!selfId || !groupOpenid) return this._emptyStats()
    return { ...await this._getStats(this._groupKey(selfId, groupOpenid, scope)) }
  }

  async flush () {
    const results = await Promise.allSettled([...this._queues.values()])
    const failure = results.find(result => result.status === 'rejected')
    if (this._maintenanceClosing && failure) throw failure.reason
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = null
    if (this.type === 'json' && this._ready) await this._flushJson()
  }

  async close () {
    await this.flush()
    if (this._db) {
      try { await this._db.close() } catch (error) { if (this._maintenanceClosing) throw error }
      this._db = null
    }
    this._ready = false
    this._versions.clear()
  }

  peek (selfId = '', groupOpenid = '', scope) {
    if (!selfId || !groupOpenid) return this._emptyStats()
    return this._normalizeStats(this._stats.get(this._groupKey(selfId, groupOpenid, scope)))
  }
}

export default new ActiveStore()
