import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pluginPath } from './common.js'
import { hasQQBotMessageId } from './passiveReplies.js'
import { importInvites } from './legacyCommunity.js'

const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotInvite')
const JSON_USER_DB = join(JSON_DATA_DIR, 'invite-users.sqlite')
const JSON_USER_IMPORTED = join(JSON_DATA_DIR, 'invite-users-imported.json')
const LEVEL_DATA_DIR = join(pluginPath, 'db', 'invite')
const AT_LOOKUP_CACHE_LIMIT = 1024
const yieldRecall = () => new Promise(resolve => setTimeout(resolve, 0))
const LEVEL_MIGRATION = 'meta:invite-json-migration'
const JSON_FALLBACK = join(JSON_DATA_DIR, 'level-fallback')
const LEVEL_SELECTED = join(JSON_DATA_DIR, 'level-selected')
const canonicalOpenid = id => typeof id === 'string' && /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : ''
const c2cId = id => canonicalOpenid(id) || id
const isVirtualId = value => (typeof value === 'string' && /^\d+$/.test(value)) || (Number.isSafeInteger(value) && value >= 0)
const invitePrefix = (selfId, scope) => `${scope ? encodeURIComponent(scope) : selfId}:`
const emptyInvite = () => ({ number: 0, kick: 0, otherkick: 0, time: '', kicktime: '', otherkicktime: '', groups: {}, kickGroups: {}, otherkickGroups: {} })

function compareGroupInviteEvents (event, previous) {
  if (!event || !previous || event.scope !== previous.scope || event.stream !== previous.stream) return null
  return event.seq - previous.seq
}

function friendEventOrder (event, previous) {
  if (!event?.stream || !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(previous?.seq)) return null
  return compareGroupInviteEvents(event, previous)
}

function friendReplay (row, event) {
  if (!event?.stream || !row) return false
  const covered = previous => (friendEventOrder(event, previous) ?? 1) <= 0
  return covered(row.friendGatewayEvent) || row.friendGatewayHeads?.some(head => covered(head.friendGatewayEvent))
}

function groupInviteCheckpoint (event) {
  return event ? { membership_event: { scope: event.scope, stream: event.stream, seq: event.seq } } : {}
}

class InviteStore {
  constructor () {
    this.type = 'json'
    this._data = {}
    this._c2c = {}
    this._forcedAliases = new Map()
    this._friendListVersions = new WeakMap()
    this._friendListSerial = 0
    this._atId = {}
    this._atIdReverse = new Map()
    this._recallRuns = {}
    this._groupInviters = {}
    this._db = null
    this._c2cSaveTimer = null
    this._atIdSaveTimer = null
    this._writeQueue = Promise.resolve()
    this._c2cWriteQueue = Promise.resolve()
    this._atIdWriteQueue = Promise.resolve()
    this._recallRunsWriteQueue = Promise.resolve()
    this._recallRunsMutations = Promise.resolve()
    this._unverifiedRecallRuns = new Map()
    this._unstartedRecallRuns = new Map()
    this._wakeupSettlements = new Map()
    this._pendingRecallCheckpoints = new Map()
    this._recallCheckpointTimer = null
    this._recallTasks = new Map()
    this._stoppingRecallTasks = false
    this._groupInvitersWriteQueue = Promise.resolve()
    this._pendingWrites = new Set()
    this._switchMutations = null
    this.selectionUnverified = false
    this._groupInviteChanges = new Map()
    this._groupInviteWrite = null
    this._userRows = new Map()
    this._recallDeleting = new Map()
    this._unverifiedRecallDeletes = new Map()
    this._recallDeleteJobs = new Set()
    this._userRowsTimer = null
    this._userRowsWrite = null
    this._userRowsFailures = 0
    this._jsonUserDb = null
    this._writeSeq = 0
    this._ready = false
  }

  _dataJsonPath () { return join(JSON_DATA_DIR, 'invite.json') }
  _c2cJsonPath () { return join(JSON_DATA_DIR, 'c2c_openids.json') }
  _atIdJsonPath () { return join(JSON_DATA_DIR, 'at_id.json') }
  _recallRunsJsonPath () { return join(JSON_DATA_DIR, 'recall_runs.json') }
  _groupInvitersJsonPath () { return join(JSON_DATA_DIR, 'group_inviters.json') }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init (type = 'json', { switching = false } = {}) {
    if (this._maintenanceClosing || this._sealed) throw Error('邀请召回存储已关闭')
    if (type !== 'json' && type !== 'level') throw new Error('inviteDB 仅支持 json 或 level')
    if (this._ready && (!switching || this.type === type)) return
    if (this._ready) await this.close()

    this.type = type
    this._data = {}
    this._c2c = {}
    this._atId = {}
    this._atIdReverse.clear()
    this._recallRuns = {}
    this._groupInviters = {}

    const marker = join(LEVEL_DATA_DIR, 'CURRENT')
    const hasJson = [this._dataJsonPath(), this._c2cJsonPath(), this._atIdJsonPath(), this._recallRunsJsonPath(), this._groupInvitersJsonPath(), JSON_USER_DB, JSON_USER_IMPORTED].some(path => fs.existsSync(path))
    let priorFallback, selectedLevel
    if (!switching) {
      priorFallback = this._readSelector(JSON_FALLBACK)
      if (priorFallback !== undefined && priorFallback !== true) throw new Error('召回 JSON 存储标记无效')
      if (priorFallback) {
        if (!fs.existsSync(this._dataJsonPath())) throw new Error('召回正在使用 JSON 回退存储，但原数据不可用')
        this.type = 'json'
      } else {
        selectedLevel = this._readSelector(LEVEL_SELECTED)
        if (selectedLevel !== undefined && selectedLevel !== true && selectedLevel !== 'level') throw new Error('召回 LevelDB 存储标记无效')
        if (selectedLevel && !fs.existsSync(marker)) throw new Error('已选用的召回 LevelDB 不可用')
        if (fs.existsSync(marker)) this.type = 'level'
        else if (hasJson) this.type = 'json'
      }
    }
    if (this.type === 'level') {
      const existed = fs.existsSync(marker)
      let opened = false
      try {
        const { default: Level } = await import('./level.js')
        fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
        this._db = new Level(LEVEL_DATA_DIR)
        await this._db.open({ cleanup: false })
        opened = true
        if (!switching && (hasJson || existed)) {
          let migration, hasLevel = false
          const db = this._db.db
          for await (const [, value] of db.iterator({ gte: LEVEL_MIGRATION, lte: LEVEL_MIGRATION })) migration = value
          if (migration !== undefined && migration !== 'pending' && migration !== 'done') throw new Error('召回迁移状态无效')
          if (migration === 'pending' && (!hasJson || selectedLevel === 'level')) throw new Error('召回迁移尚未完成，无法核实已选存储')
          if (hasJson) {
            for await (const [key] of db.iterator()) { if (key !== LEVEL_MIGRATION) { hasLevel = true; break } }
            if (migration === 'pending' || (!selectedLevel && !migration && !hasLevel)) {
              await this._db.close()
              this._db = null
              this.type = 'json'
            } else if (selectedLevel !== 'level') {
              // Older releases left both the boolean selector and the completed
              // import marker in place after a subsequent switch back to JSON.
              throw new Error('旧版 JSON 与 LevelDB 召回数据同时存在，无法核实最后使用的存储。请备份并核对最后使用的库；确认 JSON 后可将 true 写入 data/QQBotInvite/level-fallback，确认 LevelDB 后可将 JSON 字符串 "level" 写入 data/QQBotInvite/level-selected，再重启。')
            }
          }
        }
        if (this._db) {
          await this._loadLevelData()
          if (!switching && selectedLevel !== 'level') {
            fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
            await this._writeJsonAtomic(LEVEL_SELECTED, 'level', '_writeQueue', true)
          }
        }
      } catch (err) {
        if (this._db) { try { await this._db.close() } catch {} this._db = null }
        if (switching || opened || existed || fs.existsSync(marker) || ['QQBOT_LEVEL_INCOMPLETE', 'EACCES', 'EPERM', 'EIO'].includes(err.code) || /lock|corrupt|permission denied/i.test(err.message)) throw err
        logger.error('[QQBot-Plugin] inviteStore LevelDB init failed, fallback to json:', err.message)
        this.type = 'json'
      }
    }

    if (this.type === 'json') {
      fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
      this._loadJson(this._dataJsonPath(), '_data')
      this._loadJson(this._recallRunsJsonPath(), '_recallRuns')
      this._loadJson(this._groupInvitersJsonPath(), '_groupInviters')
      const expected = this._readSelector(JSON_USER_IMPORTED)
      if (expected !== undefined) {
        if (typeof expected !== 'string' || !expected) throw new Error('召回用户库标记 invite-users-imported.json 无效')
        // Opening SQLite would create a missing file and allow a stale JSON import.
        if (!fs.existsSync(JSON_USER_DB) || !fs.statSync(JSON_USER_DB).size) throw new Error('召回用户库 invite-users.sqlite 缺失或为空，请恢复同一备份的完整 data/QQBotInvite 目录')
      }
      try {
        const imported = await this._loadJsonUserRows(expected)
        if (imported && expected === undefined) await this._writeJsonAtomic(JSON_USER_IMPORTED, imported, '_writeQueue', true)
      } catch (error) {
        if (this._jsonUserDb) { await this._jsonUserDb.close().catch(() => {}); this._jsonUserDb = null }
        if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' || expected !== undefined || fs.existsSync(JSON_USER_DB)) throw error
        this._loadJson(this._c2cJsonPath(), '_c2c')
        this._loadJson(this._atIdJsonPath(), '_atId')
      }
      if (!switching && !priorFallback) {
        // Write the source before the marker, including on Node without SQLite.
        try {
          if (!fs.existsSync(this._dataJsonPath())) await this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true)
          await this.preserveJsonSelection()
        } catch (error) { await this._closeHandles(); throw error }
      }
    }

    this._unverifiedRecallDeletes.clear()
    try {
      await this._normalizeInviteRows()
      await this._normalizeC2cRows()
    } catch (error) { await this._closeHandles(); throw error }
    this._ready = true
  }

  _userDb () { return this._jsonUserDb?.db || this._db?.db }

  migrateLegacy (selfId, scope, runtime) {
    return importInvites(this, selfId, scope, runtime)
  }

  async _writeLegacyInvites (table, owner, keys, write) {
    while (this._storageSwitch || this._legacyWrite) await (this._storageSwitch || this._legacyWrite)
    this.checkSelection()
    const { promise, resolve } = Promise.withResolvers()
    this._legacyWrite = promise
    // Group events touch a shared inviter map and multiple ranking rows.
    // Contacts can be fenced individually, leaving unrelated lookups immediate.
    const contacts = table === 'c2c' || table === 'atid'
    this._legacyTable = contacts ? table : 'invite'
    if (contacts) this._legacyContacts = { owner, keys: new Set(keys) }
    try {
      if (contacts) {
        await this.flushUserRows()
        if (table === 'c2c') await this.reconcileRecallDeletions()
      } else await this.flushGroupInviteWrites()
      return await write()
    } finally {
      this._legacyWrite = this._legacyTable = this._legacyContacts = null
      resolve()
    }
  }

  _copyingContact (table, owner, key) {
    return this._legacyTable === table && this._legacyContacts.owner === owner && this._legacyContacts.keys.has(key)
  }

  _readSelector (file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async commitLevelSwitch (checkCurrent) {
    await this._writeJsonAtomic(LEVEL_SELECTED, 'level', '_writeQueue', true, checkCurrent)
    checkCurrent?.()
    try { await fs.promises.unlink(JSON_FALLBACK) } catch (error) {
      if (error.code === 'ENOENT') return
      // Unlink may already have committed. Confirm the on-disk selector before
      // treating the JSON source as authoritative again.
      try { await fs.promises.stat(JSON_FALLBACK) } catch (readError) {
        if (readError.code === 'ENOENT') return
        throw Object.assign(new Error('召回存储切换结果待核实，请重新切换', { cause: readError }), { code: 'QQBOT_RECALL_BACKEND_UNCONFIRMED' })
      }
      throw error
    }
  }

  async preserveJsonSelection (checkCurrent) {
    if (!fs.existsSync(this._dataJsonPath())) throw new Error('召回 JSON 源存储不可用，无法安全切换')
    let attempted = false
    await this._writeJsonAtomic(JSON_FALLBACK, true, '_writeQueue', true, () => {
      checkCurrent?.()
      attempted = true
    }, error => {
      if (!attempted) throw error
      try { return this._readSelector(JSON_FALLBACK) === true } catch (cause) {
        throw Object.assign(new Error('召回存储切换结果待核实，请重新切换', { cause }), { code: 'QQBOT_RECALL_BACKEND_UNCONFIRMED' })
      }
    })
  }

  async _loadJsonUserRows (expected) {
    const { openHistoryFallbackDb } = await import('./historyFallbackDb.js')
    this._jsonUserDb = openHistoryFallbackDb(JSON_USER_DB)
    const db = this._userDb()
    const imported = await db.get('meta:imported')
    let importId = await db.get('meta:import-id')
    if (expected !== undefined && (imported !== 1 || importId !== expected)) {
      throw new Error('召回用户库 invite-users.sqlite 未完成导入或与标记不匹配，请恢复同一备份的完整 data/QQBotInvite 目录')
    }
    if (!imported) {
      const { readLegacyHistoryJson } = await import('./legacyHistoryJson.js')
      const sources = [['c2c', this._c2cJsonPath()], ['atid', this._atIdJsonPath()]]
      const marker = 'meta:importing'
      const saved = await db.get(marker)
      if (saved !== undefined && (!Array.isArray(saved) || saved.some(table => table !== 'c2c' && table !== 'atid'))) throw new Error('召回迁移状态无效')
      const required = new Set(saved)
      let missing
      for (const [table, file] of sources) {
        try {
          fs.statSync(file)
          required.add(table)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          // Older builds could leave partial rows without an import marker.
          const prefix = `row:${table}:`
          for await (const _ of db.keys({ gte: prefix, lt: `${prefix}\uffff`, limit: 1 })) required.add(table)
          if (required.has(table)) missing = error
        }
      }
      // Remember newly discovered sources even if a different source is still missing.
      await db.put(marker, [...required])
      if (missing) throw missing
      for (const [table, file] of sources) {
        if (!required.has(table)) continue
        // An interrupted import can contain rows no longer in the repaired source.
        const prefix = `row:${table}:`
        let pending = []
        for await (const key of db.keys({ gte: prefix, lt: `${prefix}\uffff` })) {
          pending.push({ type: 'del', key })
          if (pending.length === 128) { await db.batch(pending); pending = [] }
        }
        if (pending.length) { await db.batch(pending); pending = [] }
        for await (const { table: id, key, row } of readLegacyHistoryJson(file, { flatTables: true })) {
          const valid = table === 'c2c' ? row && typeof row === 'object' && !Array.isArray(row)
            : typeof row === 'string' || Number.isSafeInteger(row) || (row && isVirtualId(row.id) && Number.isSafeInteger(row.version) && row.version > 0)
          if (!valid) throw new Error('召回旧 JSON 包含无法识别的用户记录，已停止导入')
          pending.push({ type: 'put', key: `row:${table}:${id}:${key}`, value: row })
          if (pending.length >= 128) { await db.batch(pending); pending = [] }
        }
        if (pending.length) await db.batch(pending)
      }
      importId = randomUUID()
      await db.batch([{ type: 'put', key: 'meta:imported', value: 1 }, { type: 'put', key: 'meta:import-id', value: importId }, { type: 'del', key: marker }])
    } else if (!importId) {
      // Adopt a completed legacy database without touching its original JSON sources.
      importId = randomUUID()
      await db.put('meta:import-id', importId)
    }
    for await (const [key, value] of db.iterator({ gte: 'row:', lt: 'row:\uffff' })) {
      const entry = /^row:(c2c|atid):([^:]+):(.+)$/.exec(key)
      if (!entry) continue
      const table = entry[1] === 'c2c' ? this._c2c : this._atId
      ;(table[entry[2]] ||= {})[entry[3]] = value
    }
    return importId
  }

  _loadJson (file, field) {
    try {
      const raw = fs.readFileSync(file, 'utf-8')
      const data = JSON.parse(raw)
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SyntaxError('召回数据格式无效')
      this[field] = data
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`召回 JSON 格式无效：${file}`, { cause: error })
      if (error.code !== 'ENOENT') throw error
    }
  }

  async _loadLevelData () {
    const legacy = []
    for await (const [key, value] of this._db.db.iterator()) {
      const name = String(key)
      if (name === LEVEL_MIGRATION) continue
      const entry = /^row:(c2c|atid):([^:]+):(.+)$/.exec(name)
      if (entry) {
        const table = entry[1] === 'c2c' ? this._c2c : this._atId
        ;(table[entry[2]] ||= {})[entry[3]] = value
      } else if (name.startsWith('__c2c__')) {
        const selfId = name.slice('__c2c__'.length)
        if (selfId) { Object.assign(this._c2c[selfId] ||= {}, value); legacy.push([name, 'c2c', selfId]) }
      } else if (name.startsWith('__at_id__')) {
        const selfId = name.slice('__at_id__'.length)
        if (selfId) { Object.assign(this._atId[selfId] ||= {}, value); legacy.push([name, 'atid', selfId]) }
      } else if (name.startsWith('__recall_runs__')) {
        const selfId = name.slice('__recall_runs__'.length)
        if (selfId) this._recallRuns[selfId] = Array.isArray(value) ? value : []
      } else if (name.startsWith('__group_inviters__')) {
        const selfId = name.slice('__group_inviters__'.length)
        if (selfId) this._groupInviters[selfId] = value && typeof value === 'object' ? value : {}
      } else if (value && typeof value === 'object') {
        this._data[name] = value
      }
    }
    if (this._db.db.batch) for (const [key, table, selfId] of legacy) {
      await this._writeUserRows(table, selfId, table === 'c2c' ? this._c2c[selfId] : this._atId[selfId])
      await this._db.db.batch([{ type: 'del', key }])
    }
  }

  _scheduleC2cSave () {
    if (this._maintenanceClosing || this._sealed) return
    if (this.type === 'level' && this._db) return
    if (this._c2cSaveTimer) clearTimeout(this._c2cSaveTimer)
    this._c2cSaveTimer = setTimeout(() => {
      this._c2cSaveTimer = null
      this._trackWrite(this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true))
    }, 1000)
  }

  _scheduleAtIdSave () {
    if (this._maintenanceClosing || this._sealed) return
    if (this.type === 'level' && this._db) return
    if (this._atIdSaveTimer) clearTimeout(this._atIdSaveTimer)
    this._atIdSaveTimer = setTimeout(() => {
      this._atIdSaveTimer = null
      this._trackWrite(this._writeJsonAtomic(this._atIdJsonPath(), this._atId, '_atIdWriteQueue', true))
    }, 1000)
  }

  _writeJsonAtomic (file, data, queueKey, required = false, beforeCommit, onError) {
    const write = this[queueKey]
      .catch(() => {})
      .then(async () => {
        if (this._sealed) throw Error('邀请召回存储已关闭')
        const tmp = `${file}.${process.pid}.${Date.now()}.${++this._writeSeq}.tmp`
        try {
          if (file === this._c2cJsonPath()) await this.reconcileRecallDeletions()
          const value = typeof data === 'function' ? data() : data
          await fs.promises.writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', flush: required })
          if (this._sealed) throw Error('邀请召回存储已关闭')
          beforeCommit?.()
          await fs.promises.rename(tmp, file)
        } catch (err) {
          try { await fs.promises.unlink(tmp) } catch {}
          if (onError && await onError(err)) return
          if (required) throw err
          logger.error('[QQBot-Plugin] inviteStore JSON save error:', err)
        }
      })
    this[queueKey] = write
    return write
  }

  async _writeUserRows (table, selfId, users) {
    let batch = []
    for (const openid in users) {
      batch.push({ type: 'put', key: `row:${table}:${selfId}:${openid}`, value: users[openid] })
      if (batch.length >= 128) { await this._userDb().batch(batch); batch = [] }
    }
    if (batch.length) await this._userDb().batch(batch)
  }

  _markUserRow (table, selfId, userOpenid, durable = false) {
    const key = `row:${table}:${selfId}:${userOpenid}`
    if (this._unverifiedRecallDeletes.has(key)) return Promise.reject(new Error('召回名单删除结果待核实'))
    const previous = this._userRows.get(key)
    if (this._userRows.size >= 8192 && !previous) {
      return Promise.reject(new Error('用户资料待写队列已满'))
    }
    this._recallDeleting.delete(key)
    this._userRows.set(key, { table, selfId, userOpenid, durable: durable || previous?.durable })
    this._scheduleUserRows()
  }

  _scheduleUserRows () {
    if (this._maintenanceClosing || this._sealed) return
    if (this._userRowsTimer || this._userRowsWrite) return
    const delay = this._userRowsFailures ? Math.min(30000, 250 * 2 ** Math.min(this._userRowsFailures - 1, 7)) : 100
    this._userRowsTimer = setTimeout(() => {
      this._userRowsTimer = null
      this._trackWrite(this._flushUserRows())
    }, delay)
    this._userRowsTimer.unref?.()
  }

  async _flushUserRows () {
    if (this._userRowsWrite) return this._userRowsWrite
    this._userRowsWrite = (async () => {
      while (this._userRows.size) {
        const batch = [], selected = []
        for (const [key, entry] of this._userRows) {
          const { table, selfId, userOpenid } = entry
          const value = (table === 'c2c' ? this._c2c : this._atId)[selfId]?.[userOpenid]
          batch.push(value ? { type: 'put', key, value } : { type: 'del', key })
          selected.push([key, entry])
          if (batch.length === 128) break
        }
        try { await this._userDb().batch(batch, selected.some(([, entry]) => entry.durable) ? { sync: true } : undefined) } catch (error) {
          this._userRowsFailures++
          for (const [key, entry] of selected) if (!entry.durable && this._userRows.get(key) === entry && (entry.attempt = (entry.attempt || 0) + 1) >= 3) this._userRows.delete(key)
          throw error
        }
        this._userRowsFailures = 0
        for (const [key, entry] of selected) if (this._userRows.get(key) === entry) this._userRows.delete(key)
      }
    })()
    try { await this._userRowsWrite } finally { this._userRowsWrite = null; if (this._userRows.size) this._scheduleUserRows() }
  }

  async _saveUserRow (table, selfId, userOpenid, durable = false) {
    if (this._userDb()) {
      await this._markUserRow(table, selfId, userOpenid, durable)
    } else if (table === 'c2c') this._scheduleC2cSave()
    else this._scheduleAtIdSave()
  }

  _saveC2cData (selfId, userOpenid, durable) { return this._saveUserRow('c2c', selfId, userOpenid, durable) }
  _saveAtIdData (selfId, userOpenid, durable) { return this._saveUserRow('atid', selfId, userOpenid, durable) }

  _saveUserMutation (table, selfId, userOpenid, switching) {
    const saved = table === 'c2c' ? this._saveC2cData(selfId, userOpenid, switching) : this._saveAtIdData(selfId, userOpenid, switching)
    if (switching) return saved
    this._trackWrite(saved)
  }

  async _persistFriendRow (selfId, userOpenid) {
    if (!this._ready) throw new Error('召回存储不可用')
    if (this._userDb()) {
      await this._markUserRow('c2c', selfId, userOpenid, true)
      await this.flushUserRows()
    } else {
      await this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true)
    }
  }

  _persistRecallRuns (selfId, runs, beforeCommit) {
    if (this.type === 'level' && this._db) {
      beforeCommit?.()
      return this._db.db.put(`__recall_runs__${selfId}`, runs, { sync: true })
    }
    return this._writeJsonAtomic(this._recallRunsJsonPath(), { ...this._recallRuns, [selfId]: runs }, '_recallRunsWriteQueue', true, beforeCommit)
  }

  _changeRecallRuns (selfId, change, checkCurrent, scope) {
    const task = this._recallRunsMutations.then(async () => {
      this.checkSelection()
      if (this.type === 'level' && this._db) await this._reconcileRecallRuns(selfId)
      else await this._reconcileRecallRunWrites()
      checkCurrent?.()
      if (!this._ready) throw new Error('召回存储不可用')
      const previous = this.getRecallRuns(selfId)
      const { runs, result, reservation, prepared } = await change(previous)
      if (runs === previous) return result
      // Keep the last durable proof until the matching occupancy has been
      // settled, including when the history limit evicts the oldest result.
      let scanned = 0
      for (const old of previous) {
        if (!old.account_scope || !old.id || runs.some(run => run.id === old.id && run.account_scope === old.account_scope)) continue
        for (const rows of [old.successes, old.failures, old.not_dispatched_targets]) {
          for (const row of rows || []) {
            if (++scanned % 256 === 0) { await yieldRecall(); checkCurrent?.() }
            const target = rows === old.not_dispatched_targets ? row : row?.openid
            if (target) await this.reconcileForcedWakeup(selfId, old.account_scope, target, old.id)
          }
        }
      }
      // A lost acknowledgement of the running snapshot must not spend the
      // parent's claims. Only the final write authorizes dispatch.
      const stages = reservation ? [reservation, prepared, runs] : [runs]
      for (const stage of stages) {
        let attempted = false
        const beforeCommit = () => { checkCurrent?.(); attempted = true }
        try {
          await this._persistRecallRuns(selfId, stage, beforeCommit)
        } catch (error) {
          if (!attempted) throw error
          this._unverifiedRecallRuns.set(selfId, scope)
          let saved
          try { saved = await this._reconcileRecallRuns(selfId) } catch (readError) {
            // Neither write can have started a request while we hold the queue.
            if (reservation) {
              try {
                await this._persistRecallRuns(selfId, previous)
                this._unverifiedRecallRuns.delete(selfId)
              } catch {
                this._unstartedRecallRuns.set(selfId, { previous, runs: stage })
              }
            }
            throw readError
          }
          if (JSON.stringify(saved) !== JSON.stringify(stage)) throw error
        }
      }
      this._recallRuns[selfId] = runs
      return result
    })
    this._recallRunsMutations = task.catch(() => {})
    return task
  }

  async _reconcileRecallRuns (selfId) {
    if (!this._unverifiedRecallRuns.has(selfId)) return
    let saved
    try {
      saved = this.type === 'level' && this._db ? await this._db.db.get(`__recall_runs__${selfId}`) :
        (await this._readRecallJson(this._recallRunsJsonPath()))[selfId]
    } catch (error) {
      if (error.code !== 'LEVEL_NOT_FOUND' && !error.notFound) throw error
    }
    if (saved !== undefined && !Array.isArray(saved)) throw new Error('召回结果格式无效，无法核实写入')
    const unstarted = this._unstartedRecallRuns.get(selfId)
    if (unstarted && JSON.stringify(saved) === JSON.stringify(unstarted.runs)) {
      saved = unstarted.previous
      await this._persistRecallRuns(selfId, saved)
    }
    this._unstartedRecallRuns.delete(selfId)
    this._recallRuns[selfId] = saved || []
    this._unverifiedRecallRuns.delete(selfId)
    return saved
  }

  async _readRecallJson (file) {
    const data = JSON.parse(await fs.promises.readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '{}'
      throw error
    }))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('召回 JSON 数据格式无效')
    return data
  }

  async _reconcileRecallRunWrites () {
    for (const selfId of this._unverifiedRecallRuns.keys()) await this._reconcileRecallRuns(selfId)
  }

  _trackWrite (promise) {
    const tracked = Promise.resolve(promise)
      .catch(err => {
        logger.error('[QQBot-Plugin] inviteStore save error:', err.message)
        return false
      })
      .finally(() => this._pendingWrites.delete(tracked))
    this._pendingWrites.add(tracked)
    return tracked
  }

  async withStorageSwitch (work) {
    if (this._maintenanceClosing || this._sealed) throw Error('邀请召回存储已关闭')
    while (this._legacyWrite) await this._legacyWrite
    if (this._relationWrites) return '好友关系正在保存，请稍后切换存储'
    if (this.switching) return '召回存储正在切换，请稍后再试'
    if (this._recallDeleteJobs.size) return '正在清理召回列表，请稍后切换存储'
    if (this._recallTasks.size) return '仍有召回任务在执行，请稍后切换存储'
    const switching = this._runStorageSwitch(work)
    this._storageSwitch = switching
    try { return await switching } finally {
      if (this._storageSwitch === switching) this._storageSwitch = null
    }
  }

  async _runStorageSwitch (work) {
    this.storageGeneration = (this.storageGeneration || 0) + 1
    this.switching = true
    const deferred = this._switchMutations = []
    let failure, result
    try {
      // Stop admitting writes to the source, then drain writes that were
      // admitted before the switch, before its migration snapshot is taken.
      await this._drainRecallRunWrites()
      await this.reconcileRecallDeletions()
      result = await work()
    } catch (error) {
      failure = error
    } finally {
      try {
        // Apply queued mutations in arrival order and flush each bounded batch.
        while (deferred.length) {
          const waiting = deferred.splice(0)
          for (let i = 0; i < waiting.length; i += 128) {
            const batch = waiting.slice(i, i + 128)
            this._switchMutations = null
            const writes = batch.map(({ apply }) => apply())
            this._switchMutations = deferred
            const results = await Promise.allSettled([
              ...writes,
              ...(this._ready && !this.selectionUnverified ? [this._flushSwitchedData()] : [])
            ])
            const flush = results[writes.length]
            const flushFailure = flush?.status === 'rejected' ? flush : null
            for (const [index, mutation] of batch.entries()) {
              const result = results[index].status === 'rejected' ? results[index] : flushFailure || results[index]
              if (result.status === 'rejected') { failure ||= result.reason; mutation.reject(result.reason) } else mutation.resolve(result.value)
            }
          }
        }
      } finally {
        this._switchMutations = null
        this.switching = false
      }
    }
    if (failure) throw failure
    return result
  }

  _deferSwitchMutation (work) {
    if (!this._switchMutations) return
    const { promise, resolve, reject } = Promise.withResolvers()
    promise.catch(error => logger.error('[QQBot-Plugin] 切换期间的召回记录保存失败:', error.message))
    this._switchMutations.push({ apply: async () => {
      this.checkSelection()
      if (!this._ready) throw new Error('召回存储不可用')
      return work()
    }, resolve, reject })
    return promise
  }

  checkSelection () {
    if (this.selectionUnverified) throw new Error('召回存储切换结果待核实，请重新切换')
  }

  async reconcileSelection () {
    if (this._storageSwitch) await this._storageSwitch.catch(() => {})
    if (!this.selectionUnverified) return
    await this.withStorageSwitch(() => this.resolveSelection())
    this.checkSelection()
  }

  async resolveSelection () {
    const target = this._unverifiedTarget
    if (!target) { this.checkSelection(); return }
    const fallback = this._readSelector(JSON_FALLBACK)
    if (fallback !== true && (fallback !== undefined || this._readSelector(LEVEL_SELECTED) !== 'level')) {
      throw new Error('召回存储切换结果待核实，请检查存储标记')
    }
    if (!fs.existsSync(fallback ? this._dataJsonPath() : join(LEVEL_DATA_DIR, 'CURRENT'))) throw new Error('已选用的召回源存储不可用')
    if (target.type === (fallback ? 'json' : 'level')) this._adoptBackend(target)
    this.selectionUnverified = false
    this._unverifiedTarget = null
    await target._closeHandles()
  }

  async _flushSwitchedData () {
    const pending = this.type === 'json' && !this._userDb() ? [
      ['_c2cSaveTimer', this._c2cJsonPath(), this._c2c, '_c2cWriteQueue'],
      ['_atIdSaveTimer', this._atIdJsonPath(), this._atId, '_atIdWriteQueue']
    ] : []
    const jsonWrites = pending.map(([timer, path, data, queue]) => {
      const save = () => this._writeJsonAtomic(path, data, queue, true)
      if (!this[timer]) return this[queue].catch(save)
      clearTimeout(this[timer])
      this[timer] = null
      return save()
    })
    const results = await Promise.allSettled([
      this.flushUserRows(), this.flushGroupInviteWrites(), this._drainRecallRunWrites(), ...this._pendingWrites,
      ...jsonWrites
    ])
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  // ========== invite 数据 ==========
  _mergeInviteRows (a, b) {
    if (!a) return b
    const merged = { ...b, ...a }
    for (const [count, field, stamp] of [['number', 'groups', 'time'], ['kick', 'kickGroups', 'kicktime'], ['otherkick', 'otherkickGroups', 'otherkicktime']]) {
      const groups = merged[field] = { ...a[field] }
      // Old counters can predate the per-group maps. Keep those totals while
      // deduplicating the known groups by their exact, case-sensitive ID.
      const unmapped = row => Math.max(0, (Number(row[count]) || 0) - Object.keys(row[field] || {}).length)
      for (const [id, time] of Object.entries(b[field] || {})) {
        if (!groups[id] || this._timestampMs(time) > this._timestampMs(groups[id])) groups[id] = time
      }
      merged[count] = Object.keys(groups).length + unmapped(a) + unmapped(b)
      if (!a[stamp] || this._timestampMs(b[stamp]) > this._timestampMs(a[stamp])) merged[stamp] = b[stamp] || ''
    }
    return merged
  }

  async _normalizeInviteRows () {
    let changed = false, ops = []
    for (const name of Object.keys(this._data)) {
      // Only invitation keys have an account prefix followed by a user ID.
      // Forced receipts share this table but must retain their original keys.
      if (name.startsWith('__forced_wakeup__')) continue
      const match = /^([^:]+:)([a-f\d]{32})$/i.exec(name)
      if (!match || !this._data[name] || typeof this._data[name] !== 'object') continue
      const key = match[1] + c2cId(match[2])
      if (key === name) continue
      this._data[key] = this._mergeInviteRows(this._data[key], this._data[name])
      delete this._data[name]
      changed = true
      if (!this._db) continue
      ops.push({ type: 'put', key, value: this._data[key] }, { type: 'del', key: name })
      if (ops.length >= 128) { await this._db.db.batch(ops, { sync: true }); ops = [] }
    }
    if (ops.length) await this._db.db.batch(ops, { sync: true })
    if (!this._db && changed) await this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true)
  }

  async flushGroupInviteWrites () {
    while (this._groupInviteChanges.size) {
      if (!this._ready) throw new Error('召回存储不可用')
      this._groupInviteWrite ||= Promise.resolve().then(async () => {
        const changes = [...this._groupInviteChanges]
        if (this.type === 'level' && this._db) {
          await this._db.db.batch(changes.map(([key, read]) => ({ type: 'put', key, value: read() })), { sync: true })
        } else {
          await this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true)
          await this._writeJsonAtomic(this._groupInvitersJsonPath(), this._groupInviters, '_groupInvitersWriteQueue', true)
        }
        for (const [key, read] of changes) if (this._groupInviteChanges.get(key) === read) this._groupInviteChanges.delete(key)
      }).finally(() => { this._groupInviteWrite = null })
      // Keep failed changes dirty. A duplicate event may make no new mutation
      // but must still persist these changes before acknowledging its replay.
      await this._groupInviteWrite
    }
  }

  _markGroupInviters (selfId) {
    this._groupInviteChanges.set(`__group_inviters__${selfId}`, () => this._groupInviters[selfId])
  }

  _ensureInvite (selfId, userOpenid, scope) {
    const key = `${invitePrefix(selfId, scope)}${userOpenid}`
    this._data[key] ||= emptyInvite()
    if (!this._data[key].groups || typeof this._data[key].groups !== 'object') this._data[key].groups = {}
    if (!this._data[key].kickGroups || typeof this._data[key].kickGroups !== 'object') this._data[key].kickGroups = {}
    if (!this._data[key].otherkickGroups || typeof this._data[key].otherkickGroups !== 'object') this._data[key].otherkickGroups = {}
    return this._data[key]
  }

  _groupLifecycle (selfId, groupOpenid, scope) {
    const groups = this._groupInviters[selfId] ||= {}
    const key = scope ? JSON.stringify([scope, groupOpenid]) : groupOpenid
    const legacy = groups[groupOpenid]
    const previous = groups[key] || (scope && legacy?.membership_event?.scope === scope ? { ...legacy } : null)
    return { groups, key, previous }
  }

  _recordInviteChange (selfId, openid, group, scope, time, field) {
    // Membership can change without a known operator. Only attribute known users.
    if (!openid) return
    const key = `${invitePrefix(selfId, scope)}${openid}`
    const row = this._ensureInvite(selfId, openid, scope)
    const groups = field === 'number' ? row.groups : row[`${field}Groups`]
    const stamp = field === 'number' ? 'time' : `${field}time`
    // A later cycle in this group can still predate a change in another group.
    if (!row[stamp] || this._timestampMs(time) > this._timestampMs(row[stamp])) row[stamp] = time
    if (!group || !Object.hasOwn(groups, group)) row[field] = this._getInviteCount(row, field) + 1
    if (group) groups[group] = time
    this._groupInviteChanges.set(key, () => this._data[key])
    return row
  }

  async recordGroupAdd (selfId, userOpenid, groupOpenid, timestamp = '', event, scope = event?.scope) {
    while (this._legacyTable === 'invite') await this._legacyWrite
    if (this._switchMutations) return this._deferSwitchMutation(() => this.recordGroupAdd(selfId, userOpenid, groupOpenid, timestamp, event, scope))
    this.checkSelection()
    userOpenid = canonicalOpenid(userOpenid)
    const { groups, key: groupKey, previous: lifecycle } = this._groupLifecycle(selfId, groupOpenid, scope)
    const eventMs = this._timestampMs(timestamp)
    if (lifecycle) {
      const boundaryMs = this._timestampMs(lifecycle.active === false ? lifecycle.removed_at : lifecycle.added_at)
      const order = compareGroupInviteEvents(event, lifecycle.membership_event)
      const currentJoinAfterLegacyLeave = event && !event.replay && lifecycle.active === false && eventMs !== null && eventMs === boundaryMs
      if (order !== null ? order <= 0 : eventMs === null || (boundaryMs !== null && eventMs <= boundaryMs && !currentJoinAfterLegacyLeave)) {
        await this.flushGroupInviteWrites()
        return this.getInvite(selfId, userOpenid, scope)
      }
    }
    const time = this._resolveTime(timestamp)
    const inv = this._recordInviteChange(selfId, userOpenid, groupOpenid, scope, time, 'number')
    if (groupOpenid) {
      groups[groupKey] = {
        inviter_openid: userOpenid,
        active: true,
        added_at: time,
        removed_at: '',
        removed_by: '',
        ...groupInviteCheckpoint(event)
      }
      this._markGroupInviters(selfId)
    }
    await this.flushGroupInviteWrites()
    return inv
  }

  async recordGroupDel (selfId, userOpenid, groupOpenid, timestamp = '', event, scope = event?.scope) {
    while (this._legacyTable === 'invite') await this._legacyWrite
    if (this._switchMutations) return this._deferSwitchMutation(() => this.recordGroupDel(selfId, userOpenid, groupOpenid, timestamp, event, scope))
    this.checkSelection()
    userOpenid = canonicalOpenid(userOpenid)
    const time = this._resolveTime(timestamp)
    const eventMs = this._timestampMs(timestamp)
    const { groups, key: groupKey, previous } = this._groupLifecycle(selfId, groupOpenid, scope)
    let lifecycle = previous
    let lifecycleCreated = false
    if (!lifecycle && groupOpenid) {
      const inviter = !scope && this._findLatestInviter(selfId, groupOpenid)
      lifecycle = groups[groupKey] = { inviter_openid: inviter?.openid || '', active: true, added_at: inviter?.time || '', removed_at: '', removed_by: '' }
      lifecycleCreated = true
    }
    const addedMs = this._timestampMs(lifecycle?.added_at)
    const order = compareGroupInviteEvents(event, lifecycle?.membership_event)
    if (lifecycle?.active === false || (order !== null ? order <= 0 : (addedMs !== null && (eventMs === null || eventMs < addedMs)))) {
      if (lifecycleCreated) this._markGroupInviters(selfId)
      await this.flushGroupInviteWrites()
      return this.getInvite(selfId, userOpenid, scope)
    }
    const inv = this._recordInviteChange(selfId, userOpenid, groupOpenid, scope, time, 'kick')
    const inviterOpenid = canonicalOpenid(lifecycle?.inviter_openid)
    if (groupOpenid && userOpenid && inviterOpenid && inviterOpenid !== userOpenid) {
      this._recordInviteChange(selfId, inviterOpenid, groupOpenid, scope, time, 'otherkick')
    }
    if (groupOpenid && lifecycle) {
      groups[groupKey] = { ...lifecycle, inviter_openid: inviterOpenid, active: false, removed_at: time, removed_by: userOpenid, membership_event: undefined, ...groupInviteCheckpoint(event) }
      this._markGroupInviters(selfId)
    }
    await this.flushGroupInviteWrites()
    return inv
  }

  async recordGroupDismiss (selfId, groupOpenid, timestamp = '', event, scope = event?.scope) {
    while (this._legacyTable === 'invite') await this._legacyWrite
    if (this._switchMutations) return this._deferSwitchMutation(() => this.recordGroupDismiss(selfId, groupOpenid, timestamp, event, scope))
    this.checkSelection()
    if (!selfId || !/^[a-f0-9]{32}$/i.test(String(groupOpenid || ''))) return false
    const { groups, key, previous } = this._groupLifecycle(selfId, groupOpenid, scope)
    const inviter = previous || (!scope && this._findLatestInviter(selfId, groupOpenid))
    const added = this._timestampMs(previous?.added_at || inviter?.time)
    const eventTime = this._timestampMs(timestamp)
    const order = compareGroupInviteEvents(event, previous?.membership_event)
    if (previous?.active === false || (order !== null ? order <= 0 : (added !== null && (eventTime === null || eventTime < added)))) {
      await this.flushGroupInviteWrites()
      return false
    }
    groups[key] = {
      inviter_openid: c2cId(previous?.inviter_openid || inviter?.openid || ''),
      added_at: previous?.added_at || inviter?.time || '', active: false,
      removed_at: this._resolveTime(timestamp), removed_by: '', removed_reason: 'dismiss',
      ...groupInviteCheckpoint(event)
    }
    this._markGroupInviters(selfId)
    await this.flushGroupInviteWrites()
    return true
  }

  _findLatestInviter (selfId, groupOpenid) {
    let result = null
    let latest = 0
    for (const [key, value] of Object.entries(this._data)) {
      if (!key.startsWith(`${selfId}:`) || !value?.groups?.[groupOpenid]) continue
      const time = Date.parse(value.groups[groupOpenid]) || 0
      if (!result || time > latest) {
        result = { openid: key.slice(String(selfId).length + 1), time: value.groups[groupOpenid] }
        latest = time
      }
    }
    return result
  }

  getInvite (selfId, userOpenid, scope) {
    const inv = this._data[`${invitePrefix(selfId, scope)}${c2cId(userOpenid)}`] || emptyInvite()
    return {
      ...inv,
      number: this._getInviteCount(inv),
      kick: this._getInviteCount(inv, 'kick'),
      otherkick: this._getInviteCount(inv, 'otherkick')
    }
  }

  _getInviteCount (value, field = 'number') {
    const groupKey = field === 'number' ? 'groups' : `${field}Groups`
    const groupCount = Object.keys(value?.[groupKey] || {}).length
    return Math.max(groupCount, Number(value?.[field]) || 0)
  }

  _inviteRankEntries (prefix) {
    return Object.entries(this._data).filter(([key]) => key.startsWith(prefix) && canonicalOpenid(key.slice(prefix.length)))
  }

  getInviteRank (selfId, field = 'number', limit = 20, scope) {
    const countKey = field === 'kick' ? 'kick' : 'number'
    const timeKey = field === 'kick' ? 'kicktime' : 'time'
    const prefix = invitePrefix(selfId, scope)
    return this._inviteRankEntries(prefix)
      .map(([key, value]) => ({
        openid: key.slice(prefix.length),
        count: this._getInviteCount(value, countKey),
        time: value?.[timeKey] || ''
      }))
      .filter(item => item.count > 0)
      .sort((a, b) => b.count - a.count || String(b.time).localeCompare(String(a.time)))
      .slice(0, Math.max(1, Number(limit) || 20))
  }

  getInviteRankCount (selfId, field = 'number', scope) {
    const countKey = field === 'kick' ? 'kick' : 'number'
    const prefix = invitePrefix(selfId, scope)
    return this._inviteRankEntries(prefix)
      .filter(([, value]) => this._getInviteCount(value, countKey) > 0)
      .length
  }

  getInviteRankPage (selfId, field = 'number', page = 1, pageSize = 20, scope) {
    const countKey = field === 'kick' ? 'kick' : 'number'
    const timeKey = field === 'kick' ? 'kicktime' : 'time'
    const prefix = invitePrefix(selfId, scope)
    const entries = this._inviteRankEntries(prefix)
    const total = entries.filter(([, value]) => this._getInviteCount(value, countKey) > 0).length
    const size = Math.max(1, Number(pageSize) || 20)
    const maxPage = Math.max(1, Math.ceil(total / size))
    const current = Math.max(1, Math.min(maxPage, Number(page) || 1))
    const start = (current - 1) * size
    const list = entries.map(([key, value]) => ({ openid: key.slice(prefix.length), count: this._getInviteCount(value, countKey), time: value?.[timeKey] || '' })).filter(item => item.count > 0).sort((a, b) => b.count - a.count || String(b.time).localeCompare(String(a.time))).slice(start, start + size)
    return { list, total, page: current, maxPage, pageSize: size, start }
  }

  // ========== C2C openid 记录 (用于召回) ==========
  _rebaseWakeupAttempt (row, merged, attempt, forced = false) {
    if (!attempt?.lastActive || attempt.wakeupSuperseded) return false
    // Cycle numbers belong to one spelling. Once the source activity has
    // advanced, neither the destination counter nor a later increment can
    // make this receipt current again, even at the exact same timestamp.
    const cycle = attempt.aliasWakeupCycle ?? attempt.wakeupCycle ?? 0
    if (attempt.lastActive !== row.lastActive || row.lastActive !== merged.lastActive || cycle !== (row.wakeupCycle || 0)) {
      attempt.wakeupSuperseded = true
      return true
    }
    // Forced receipts can reach disk before the C2C rows. Keep the source
    // counter so replaying an interrupted migration is idempotent.
    if (forced && this._sameWakeupActivity(merged, attempt)) return false
    if (forced) attempt.aliasWakeupCycle = cycle
    attempt.wakeupCycle = merged.wakeupCycle || 0
    if ((row.friendRevision || 0) === (attempt.friendRevision || 0)) attempt.friendRevision = merged.friendRevision || 0
    return true
  }

  _mergeFriendRelation (rows, merged) {
    const relationAt = row => row.friendNoticeAt || Number(row.friendInfoAt) || this._timestampMs(row.friendDeletedTime) || this._timestampMs(row.lastActive) || 0
    const session = event => JSON.stringify([event.scope, event.stream])
    const heads = new Map(), observations = []
    const collect = row => {
      const event = row.friendGatewayEvent, key = session(event), head = heads.get(key)
      if (!head || event.seq > head.friendGatewayEvent.seq ||
          (event.seq === head.friendGatewayEvent.seq && (row.friendDeleted || !relationAt(head)))) heads.set(key, row)
    }
    for (const row of rows) {
      for (const head of row.friendGatewayHeads || []) {
        if (!head.friendGatewayEvent?.stream || !Number.isSafeInteger(head.friendGatewayEvent.seq)) continue
        // The profile hook also reconciles changes whose incoming frame lost
        // and therefore never ran recall business. Keep superseded sequences
        // for replay checks without letting them override that reconciliation.
        if (row.friendRelationFromGateway === false && head.friendInfoAt <= row.friendInfoAt) collect({ friendGatewayEvent: head.friendGatewayEvent })
        else collect(head)
      }
      const event = row.friendGatewayEvent
      if (!event?.stream || !Number.isSafeInteger(event.seq)) { observations.push(row); continue }
      // R23 removed the flag on HTTP and private updates but kept the replay
      // checkpoint. HTTP can advance either relation without activity, while
      // a private message advances the activity cycle on the existing row.
      const profile = row.lastActive && Number(row.friendInfoAt) > this._timestampMs(row.lastActive)
      const privateActivity = !row.friendDeleted && row.wakeupCycle > 0
      const fromGateway = row.friendRelationFromGateway ?? !(profile || privateActivity)
      if (!fromGateway) {
        observations.push(row)
        collect({ friendGatewayEvent: event })
      } else if (!row.friendGatewayHeads?.length) collect(row)
    }
    const latest = (a, b, gateway = false) => {
      if (!a) return b
      const x = relationAt(a), y = relationAt(b)
      const tied = gateway ? Math.floor(x / 1000) === Math.floor(y / 1000) : x === y
      if (tied && Boolean(a.friendDeleted) !== Boolean(b.friendDeleted)) return a.friendDeleted ? a : b
      return x >= y ? a : b
    }
    let notice
    for (const head of heads.values()) if (relationAt(head)) notice = latest(notice, head, true)
    let relation = notice
    for (const observation of observations) relation = latest(relation, observation)
    const observedAt = rows.reduce((at, row) => Math.max(at, row.friendObservedAt || 0), 0)
    if (observedAt) merged.friendObservedAt = observedAt
    if (relation === notice) {
      for (const observation of observations) {
        // The profile hook publishes a notice before its durable recall write.
        // A matching value and time are the same evidence, not an HTTP floor.
        if (!observation.friendNoticeAt && relationAt(observation) < relationAt(notice)) merged.friendObservedAt = Math.max(merged.friendObservedAt || 0, relationAt(observation))
      }
    }
    // Keep effective notice times separate from lastActive and the profile
    // cache clock. A later sequence may expose a previously losing Session.
    if (heads.size) merged.friendGatewayHeads = [...heads.values()].map(row => ({ friendGatewayEvent: row.friendGatewayEvent,
      friendInfoAt: relationAt(row), friendDeleted: row.friendDeleted === true }))
    else delete merged.friendGatewayHeads
    merged.friendDeleted = relation.friendDeleted === true
    const effectiveAt = relationAt(relation)
    // The profile cache can be ahead of a higher sequence. Preserve its clock
    // without lending it to the selected event or to recall activity.
    if (relation === notice || relation.friendNoticeAt) {
      merged.friendInfoAt = rows.reduce((at, row) => row.friendNoticeAt ? Math.max(at, row.friendInfoAt) : at, effectiveAt)
      merged.friendNoticeAt = effectiveAt
    } else {
      merged.friendInfoAt = effectiveAt
      delete merged.friendNoticeAt
    }
    merged.friendRevision = relation.friendRevision ?? rows.find(row => row.friendGatewayHeads?.includes(relation))?.friendRevision ?? 0
    const checkpoint = relation.friendGatewayEvent && heads.get(session(relation.friendGatewayEvent))?.friendGatewayEvent
    if (checkpoint) {
      merged.friendGatewayEvent = checkpoint
      merged.friendRelationFromGateway = relation === notice && checkpoint.seq === relation.friendGatewayEvent.seq
    } else {
      delete merged.friendGatewayEvent
      delete merged.friendRelationFromGateway
    }
    if (relation.friendDeleted) merged.friendDeletedTime = relation.friendDeletedTime || new Date(effectiveAt).toISOString()
    else delete merged.friendDeletedTime
    return relation
  }

  _applyFriendNotice (existing, gateway, now, deleted, eventId = '') {
    const incoming = { friendGatewayEvent: gateway, friendRelationFromGateway: true, friendInfoAt: this._timestampMs(now), friendDeleted: deleted }
    if (incoming.friendInfoAt < (existing.friendObservedAt || 0)) return
    const wasDeleted = existing.friendDeleted === true
    const revision = existing.friendRevision || 0
    const relation = this._mergeFriendRelation([existing, incoming], existing)
    delete existing.relationJob
    existing.friendRevision = revision + (wasDeleted !== existing.friendDeleted ? 1 : 0)
    // Only a winning ADD starts a new activity cycle. Saving a losing head
    // must not consume attempts, change eventId or disturb audit accounting.
    if (relation !== incoming || deleted) return
    delete existing.legacyContact
    if (incoming.friendInfoAt >= this._timestampMs(existing.lastActive)) {
      existing.lastActive = now
      existing.eventId = eventId || existing.eventId
    }
    existing.wakeupCycle = (existing.wakeupCycle || 0) + 1
    delete existing.wakeupSent
    delete existing.wakeupFailed
    delete existing.wakeupUnconfirmed
  }

  _mergeC2cRows (...rows) {
    if (!rows[0]) rows.shift()
    if (rows.length === 1) return rows[0]
    const active = rows.reduce((a, b) => this._timestampMs(a.lastActive) >= this._timestampMs(b.lastActive) ? a : b)
    const merged = { ...active }
    this._mergeFriendRelation(rows, merged)
    // An alias can have the newest relationship while another owns an unsettled
    // send. Keep its original attempt and raw for subsequent audit settlement.
    delete merged.wakeupUnconfirmed
    delete merged.wakeupSent
    delete merged.wakeupFailed
    delete merged.wakeupAttempts
    for (const row of rows) {
      if (row.firstTime && (!merged.firstTime || this._timestampMs(row.firstTime) < this._timestampMs(merged.firstTime))) merged.firstTime = row.firstTime
      for (const [period, summary] of Object.entries(row.wakeupUnconfirmed || {})) {
        if (!summary) continue
        // Legacy receipts stored the audit ID only on the summary. Associate it
        // while attempts from different spellings are still distinguishable.
        const attempt = this._wakeupSummaryAttempt(row, period, summary)
        if (summary.audit_id && attempt && !attempt.audit_id) attempt.audit_id = summary.audit_id
        if (row.lastActive !== active.lastActive || !this._currentWakeupSummary(row, summary, attempt)) continue
        const summaries = merged.wakeupUnconfirmed ||= {}
        if (!summaries[period] || this._timestampMs(summary.time) > this._timestampMs(summaries[period].time)) summaries[period] = summary
      }
      // Check ownership before rebasing cycles. A decision can arrive after a
      // newer activity on another spelling, even when the send predates it.
      if (row.lastActive === active.lastActive) for (const field of ['wakeupSent', 'wakeupFailed']) {
        for (const period of Object.keys(row[field] || {})) {
          const value = this._currentWakeupResult(row, period, field)
          if (!value) continue
          const map = merged[field] ||= {}, previous = map[period]
          if (!previous || this._timestampMs(value.time || value) > this._timestampMs(previous.time || previous)) map[period] = value
        }
      }
      for (const [period, attempts] of Object.entries(row.wakeupAttempts || {})) {
        for (const attempt of attempts) this._rebaseWakeupAttempt(row, merged, attempt)
        const map = merged.wakeupAttempts ||= {}
        map[period] = [...(map[period] || []), ...attempts]
      }
    }
    for (const attempts of Object.values(merged.wakeupAttempts || {})) attempts.sort((l, r) => this._timestampMs(l?.time || l) - this._timestampMs(r?.time || r))
    return merged
  }

  async _normalizeC2cRows () {
    // Forced sends are independent receipts. Index old spellings rather than
    // overwriting one unresolved attempt with a different one.
    this._forcedAliases.clear()
    for (const name of Object.keys(this._data)) {
      const match = /^__forced_wakeup__([^:]+):([a-f\d]{32})$/i.exec(name)
      if (!match || match[2] === c2cId(match[2])) continue
      const key = this._forcedWakeupKey(match[1], c2cId(match[2]))
      if (!this._forcedAliases.has(key)) this._forcedAliases.set(key, [])
      this._forcedAliases.get(key).push(name)
    }
    const db = this._userDb()
    let changed = false, forcedChanged = false, ops = []
    const flush = async () => {
      // JSON and SQLite keep forced receipts separately. Save them first so
      // an interrupted merge can still replay from the original alias rows.
      if (forcedChanged) {
        await this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true)
        forcedChanged = false
      }
      if (ops.length) { await db.batch(ops, { sync: true }); ops = [] }
    }
    for (const [id, users] of Object.entries(this._c2c)) {
      const aliases = new Map()
      for (const alias of Object.keys(users)) {
        const key = c2cId(alias)
        if (alias === key) continue
        if (!aliases.has(key)) aliases.set(key, [])
        aliases.get(key).push(alias)
        for (const attempts of Object.values(users[alias].wakeupAttempts || {})) {
          for (const attempt of attempts) if (attempt?.pending) attempt.audit_target ||= alias
        }
      }
      for (const [key, spellings] of aliases) {
        const sources = users[key] ? [key, ...spellings] : spellings
        const merged = this._mergeC2cRows(...sources.map(alias => users[alias]))
        // Check every receipt, including the canonical spelling, against the
        // final activity owner while source cycles are still available.
        for (const alias of sources) {
          const name = this._forcedWakeupKey(id, alias), forced = this._data[name]
          if (forced && this._rebaseWakeupAttempt(users[alias], merged, forced, true)) {
            if (this._db) ops.push({ type: 'put', key: name, value: forced })
            else forcedChanged = true
          }
        }
        users[key] = merged
        for (const alias of spellings) delete users[alias]
        changed = true
        if (!db) continue
        // The replacement and deletion must survive a restart together.
        ops.push({ type: 'put', key: `row:c2c:${id}:${key}`, value: merged })
        for (const alias of spellings) ops.push({ type: 'del', key: `row:c2c:${id}:${alias}` })
        if (ops.length >= 128) await flush()
      }
    }
    await flush()
    if (!db && changed) await this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true)
  }

  recordC2cUser (selfId, userOpenid, eventId = '', timestamp = '', switching = false, durable = false, gateway, messageEvent) {
    userOpenid = c2cId(userOpenid)
    if (this._copyingContact('c2c', selfId, userOpenid)) return this._legacyWrite.then(() => this.recordC2cUser(selfId, userOpenid, eventId, timestamp, switching, durable, gateway, messageEvent))
    if (this._switchMutations) return this._deferSwitchMutation(() => this.recordC2cUser(selfId, userOpenid, eventId, timestamp, true, durable, gateway, messageEvent))
    if (this.selectionUnverified) return Promise.reject(new Error('召回存储切换结果待核实，请重新切换'))
    const key = `row:c2c:${selfId}:${userOpenid}`, uncertain = this._unverifiedRecallDeletes.get(key)
    if (uncertain) return this._verifyRecallDeletion(key, uncertain).then(missing => {
      const old = uncertain.row
      if (missing && (friendReplay(old, gateway) ||
          (eventId && old.eventId === eventId && this._resolveTime(timestamp) === old.lastActive))) return
      return this.recordC2cUser(selfId, userOpenid, eventId, timestamp, switching, durable, gateway, messageEvent)
    })
    const persist = () => durable ? this._persistFriendRow(selfId, userOpenid) : undefined
    if (!this._c2c[selfId]) this._c2c[selfId] = {}
    const existing = this._c2c[selfId][userOpenid]
    const now = this._resolveTime(timestamp)
    const eventMs = this._timestampMs(timestamp)
    if (friendReplay(existing, gateway)) return persist()
    // Private messages and friendship notices have independent replay rules.
    // Match the profile service's per-Session heads within the wire second.
    const sequenced = !gateway && eventMs !== null && messageEvent?.stream && Number.isSafeInteger(messageEvent.seq)
    const sameSecond = at => Math.floor(at / 1000) === Math.floor(eventMs / 1000)
    const heads = sequenced ? (existing?.privateMessageEvents || []).filter(head => sameSecond(head.at)) : []
    const previous = heads.find(head => head.stream === messageEvent.stream)
    if (previous && messageEvent.seq <= previous.seq) return persist()
    if (!existing) {
      this._friendListVersions.delete(this._c2c[selfId])
      this._c2c[selfId][userOpenid] = { firstTime: now, lastActive: now, eventId, friendDeleted: false, friendInfoAt: this._timestampMs(now) }
    } else if (gateway?.stream && Number.isSafeInteger(gateway.seq)) {
      this._applyFriendNotice(existing, gateway, now, false, eventId)
      return durable ? persist() : this._saveUserMutation('c2c', selfId, userOpenid, switching)
    } else {
      const lastActiveMs = this._timestampMs(existing.lastActive)
      const deletedMs = this._timestampMs(existing.friendDeletedTime)
      const latestRelation = Math.max(deletedMs || 0, Number(existing.friendInfoAt) || 0)
      if (existing.friendDeleted === true && (gateway ? Math.floor(eventMs / 1000) < Math.floor(latestRelation / 1000)
        : eventMs === null || (deletedMs === null && !existing.relationJob) || eventMs <= latestRelation)) return persist()
      const olderActivity = eventMs !== null && lastActiveMs !== null && eventMs < lastActiveMs
      // A later private message may have lost millisecond precision. Replace
      // the observed row so an in-flight rejection cannot delete this contact.
      const tiedContact = sequenced && !existing.friendDeleted && sameSecond(lastActiveMs) && (previous || eventMs % 1000 === 0)
      if (!gateway && ((olderActivity && !tiedContact) || (existing.friendDeleted !== true && eventId && eventId === existing.eventId && now === existing.lastActive))) return persist()
      const current = { ...existing, lastActive: olderActivity ? existing.lastActive : now, eventId: ((!olderActivity || tiedContact) && eventId) || existing.eventId, friendDeleted: false,
        friendInfoAt: Math.max(Number(existing.friendInfoAt) || 0, this._timestampMs(now) || 0),
        friendRevision: (existing.friendRevision || 0) + (existing.friendDeleted === true ? 1 : 0),
        wakeupCycle: (existing.wakeupCycle || 0) + 1 }
      delete current.relationJob
      delete current.friendDeletedTime
      delete current.legacyContact
      delete current.friendNoticeAt
      delete current.wakeupSent
      delete current.wakeupFailed
      delete current.wakeupUnconfirmed
      this._c2c[selfId][userOpenid] = current
    }
    if (sequenced) this._c2c[selfId][userOpenid].privateMessageEvents = [
      ...heads.filter(head => head !== previous), { stream: messageEvent.stream, seq: messageEvent.seq, at: eventMs }
    ]
    if (gateway) Object.assign(this._c2c[selfId][userOpenid], { friendGatewayEvent: gateway, friendRelationFromGateway: true,
      friendGatewayHeads: [{ friendGatewayEvent: gateway, friendInfoAt: this._timestampMs(now), friendDeleted: false }] })
    else if (this._c2c[selfId][userOpenid].friendGatewayEvent) this._c2c[selfId][userOpenid].friendRelationFromGateway = false
    return durable ? persist() : this._saveUserMutation('c2c', selfId, userOpenid, switching)
  }

  markC2cFriendDeleted (selfId, userOpenid, timestamp = '', switching = false, durable = false, gateway) {
    userOpenid = c2cId(userOpenid)
    if (this._copyingContact('c2c', selfId, userOpenid)) return this._legacyWrite.then(() => this.markC2cFriendDeleted(selfId, userOpenid, timestamp, switching, durable, gateway))
    if (!selfId || !userOpenid) return
    if (this._switchMutations) return this._deferSwitchMutation(() => this.markC2cFriendDeleted(selfId, userOpenid, timestamp, true, durable, gateway))
    if (this.selectionUnverified) return Promise.reject(new Error('召回存储切换结果待核实，请重新切换'))
    const key = `row:c2c:${selfId}:${userOpenid}`, uncertain = this._unverifiedRecallDeletes.get(key)
    if (uncertain) return this._verifyRecallDeletion(key, uncertain).then(missing => {
      if (!missing) return this.markC2cFriendDeleted(selfId, userOpenid, timestamp, switching, durable, gateway)
    })
    const persist = () => durable ? this._persistFriendRow(selfId, userOpenid) : undefined
    if (!this._c2c[selfId]) this._c2c[selfId] = {}
    const now = this._resolveTime(timestamp)
    const eventMs = this._timestampMs(timestamp)
    if (!this._c2c[selfId][userOpenid]) {
      this._friendListVersions.delete(this._c2c[selfId])
      this._c2c[selfId][userOpenid] = { firstTime: now, lastActive: now, eventId: '', friendDeleted: true, friendDeletedTime: now, friendInfoAt: this._timestampMs(now) }
    } else {
      const existing = this._c2c[selfId][userOpenid]
      if (friendReplay(existing, gateway)) return persist()
      if (gateway?.stream && Number.isSafeInteger(gateway.seq)) {
        this._applyFriendNotice(existing, gateway, now, true)
        return durable ? persist() : this._saveUserMutation('c2c', selfId, userOpenid, switching)
      }
      const deletedMs = this._timestampMs(existing.friendDeletedTime)
      const lastActiveMs = this._timestampMs(existing.lastActive)
      if (gateway) {
        if (Math.floor(eventMs / 1000) < Math.floor(Math.max(Number(existing.friendInfoAt) || 0, lastActiveMs || 0) / 1000)) return persist()
      } else {
        if ((eventMs ?? this._timestampMs(now)) < (Number(existing.friendInfoAt) || 0)) return persist()
        if (eventMs !== null && lastActiveMs !== null && eventMs < lastActiveMs) return persist()
        if (existing.friendDeleted === true && eventMs !== null && deletedMs !== null && eventMs <= deletedMs) return persist()
      }
      if (existing.friendDeleted !== true) existing.friendRevision = (existing.friendRevision || 0) + 1
      existing.friendDeleted = true
      delete existing.relationJob
      delete existing.friendNoticeAt
      existing.friendDeletedTime = now
      existing.friendInfoAt = Math.max(Number(existing.friendInfoAt) || 0, this._timestampMs(now) || 0)
    }
    if (gateway) Object.assign(this._c2c[selfId][userOpenid], { friendGatewayEvent: gateway, friendRelationFromGateway: true,
      friendGatewayHeads: [{ friendGatewayEvent: gateway, friendInfoAt: this._timestampMs(now), friendDeleted: true }] })
    else if (this._c2c[selfId][userOpenid].friendGatewayEvent) this._c2c[selfId][userOpenid].friendRelationFromGateway = false
    return durable ? persist() : this._saveUserMutation('c2c', selfId, userOpenid, switching)
  }

  _resolveTime (timestamp) {
    if (!timestamp) return new Date().toISOString()
    if (typeof timestamp === 'number' || /^\d+$/.test(String(timestamp))) {
      const num = Number(timestamp)
      if (Number.isFinite(num)) return new Date(num < 10000000000 ? num * 1000 : num).toISOString()
    }
    const d = new Date(timestamp)
    if (!Number.isNaN(d.getTime())) return d.toISOString()
    return new Date().toISOString()
  }

  _timestampMs (timestamp) {
    if (timestamp === '' || timestamp === null || typeof timestamp === 'undefined') return null
    if (typeof timestamp === 'number' || /^\d+$/.test(String(timestamp))) {
      const num = Number(timestamp)
      if (!Number.isFinite(num) || num <= 0) return null
      return num < 10000000000 ? num * 1000 : num
    }
    const parsed = Date.parse(String(timestamp))
    return Number.isFinite(parsed) ? parsed : null
  }

  getC2cFriendVersions (selfId) {
    // Row revisions restart after recall-list deletion. A new table (including
    // a backend switch) or a recreated row retires the in-memory page snapshot.
    const table = this._c2c[selfId]
    if (!table) return new Map()
    if (!this._friendListVersions.has(table)) this._friendListVersions.set(table, ++this._friendListSerial)
    const version = this._friendListVersions.get(table)
    return new Map(Object.entries(this.getC2cUsers(selfId)).filter(([, info]) => info?.friendDeleted !== true)
      .map(([openid, info]) => [openid, `${version}:${info?.friendRevision || 0}`]))
  }

  getC2cUsers (selfId) {
    const users = this._c2c[selfId] || {}
    if (!this._unverifiedRecallDeletes.size) return users
    return Object.fromEntries(Object.entries(users).filter(([openid]) => !this.isRecallDeletionUnverified(selfId, openid)))
  }

  getC2cUserCount (selfId) {
    return Object.keys(this.getC2cUsers(selfId)).length
  }

  getC2cUser (selfId, userOpenid) {
    return this.isRecallDeletionUnverified(selfId, userOpenid) ? null : this._c2c[selfId]?.[c2cId(userOpenid)] || null
  }

  isRecallDeletionUnverified (selfId, openid) { return this._unverifiedRecallDeletes.has(`row:c2c:${selfId}:${c2cId(openid)}`) }
  isRecallDeletionPending (selfId, openid) { return this._recallDeleting.has(`row:c2c:${selfId}:${c2cId(openid)}`) }

  async _verifyRecallDeletion (key, entry, json) {
    const db = this._userDb(), { selfId, openid } = entry
    const saved = db ? await db.get(key).catch(error => {
      if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
    }) : (json || await this._readRecallJson(this._c2cJsonPath()))[selfId]?.[openid]
    if (this._unverifiedRecallDeletes.get(key) === entry) {
      const users = this._c2c[selfId]
      if (users?.[openid] === entry.row && (db || JSON.stringify(entry.row) === entry.snapshot)) {
        if (saved === undefined) delete users[openid]
        else if (JSON.stringify(saved) !== JSON.stringify(entry.row)) users[openid] = saved
      }
      this._unverifiedRecallDeletes.delete(key)
    }
    return saved === undefined
  }

  async reconcileRecallDeletions (selfId) {
    if (!this._unverifiedRecallDeletes.size) return
    let data
    for (const [key, entry] of this._unverifiedRecallDeletes) {
      if (selfId !== undefined && entry.selfId !== selfId) continue
      if (!this._userDb()) data ||= await this._readRecallJson(this._c2cJsonPath())
      await this._verifyRecallDeletion(key, entry, data)
    }
  }

  async reconcileRecallDeletion (selfId, openid) {
    openid = c2cId(openid)
    const key = `row:c2c:${selfId}:${openid}`, entry = this._unverifiedRecallDeletes.get(key)
    return entry ? !await this._verifyRecallDeletion(key, entry) : true
  }

  updateC2cFriendState (selfId, userOpenid, friend, at, switching = false, noticeAt) {
    userOpenid = c2cId(userOpenid)
    if (this._copyingContact('c2c', selfId, userOpenid)) return this._legacyWrite.then(() => this.updateC2cFriendState(selfId, userOpenid, friend, at, switching, noticeAt))
    if (this._switchMutations) return this._deferSwitchMutation(() => this.updateC2cFriendState(selfId, userOpenid, friend, at, true, noticeAt))
    if (this.selectionUnverified) return
    const user = this.getC2cUser(selfId, userOpenid)
    if (!user || typeof friend !== 'boolean' || !Number.isFinite(at)) return
    const observed = Math.max(this._timestampMs(user.friendDeletedTime) || 0, Number(user.friendInfoAt) || 0)
    if (at < observed || (user.friendDeleted === !friend && at === user.friendInfoAt && (noticeAt ?? at) === (user.friendNoticeAt ?? at))) return
    // Preserve a legacy gateway head before an independent observation takes
    // ownership. Otherwise alias normalization can lose its replay fence.
    if (user.friendGatewayEvent && !user.friendGatewayHeads) this._mergeFriendRelation([user], user)
    if (!user.friendRelationFromGateway && !user.friendNoticeAt && observed && at > observed) user.friendObservedAt = Math.max(user.friendObservedAt || 0, observed)
    user.friendInfoAt = at
    delete user.relationJob
    if (noticeAt) user.friendNoticeAt = noticeAt
    else delete user.friendNoticeAt
    if (user.friendGatewayEvent) user.friendRelationFromGateway = false
    if ((user.friendDeleted === true) === friend) user.friendRevision = (user.friendRevision || 0) + 1
    user.friendDeleted = !friend
    if (friend) delete user.friendDeletedTime
    else user.friendDeletedTime = new Date(noticeAt || at).toISOString()
    // Checking a profile must never create a recall target or reset lastActive.
    return this._saveUserMutation('c2c', selfId, userOpenid, switching)
  }

  // The profile and the refresh cursor live in a different database. An
  // identical in-memory denial can still be awaiting its first durable write.
  async confirmFriendRemoval (owner, id, version, at) {
    this.friendProjection(owner, id)
    const row = this.getC2cUser(owner, id)
    if (!row || !Number.isFinite(at) || at <= 0) return false
    const removed = row.friendDeleted === true
    const prior = (row.friendRevision || 0) - (removed ? 1 : 0)
    if (version !== JSON.stringify([row.firstTime || '', prior]) || (removed && row.friendInfoAt !== at) ||
        (!removed && (row.relationJob || Math.max(this._timestampMs(row.lastActive) || 0, Number(row.friendInfoAt) || 0) >= at))) return false
    this._relationWrites = (this._relationWrites || 0) + 1
    try {
      if (!removed) this.updateC2cFriendState(owner, id, false, at)
      if (!row.friendDeleted || row.friendInfoAt !== at) return false
      await this._persistFriendRow(owner, id)
      const latest = this.getC2cUser(owner, id)
      return latest?.friendDeleted === true && latest.friendInfoAt === at && latest.friendRevision === prior + 1
    } finally { this._relationWrites-- }
  }

  friendProjection (owner, id) {
    this.checkSelection()
    if (!this._ready || this.switching || this._copyingContact('c2c', owner, id) ||
        this.isRecallDeletionPending(owner, id) || this.isRecallDeletionUnverified(owner, id)) throw Error('好友列表存储暂不可写')
    const row = this.getC2cUser(owner, id)
    return row && { present: row.friendDeleted !== true, job: row.relationJob,
      version: JSON.stringify([row.friendDeleted, row.friendRevision, row.friendGatewayEvent, row.friendInfoAt,
        row.friendNoticeAt, row.privateMessageEvents, row.relationJob]) }
  }

  async applyFriendProjections (owner, targets, job) {
    this._relationWrites = (this._relationWrites || 0) + 1
    try {
      const writes = []
      const previous = targets.map(({ id, projection }) => {
        const current = this.friendProjection(owner, id)
        if (current?.job !== job && (current?.version ?? null) !== projection) throw Error('好友列表已变化，请继续恢复任务')
        return current
      })
      for (const [index, { id, present }] of targets.entries()) {
        const current = previous[index]
        if (current?.job !== job && Boolean(current?.present) === present) continue
        if (current?.job !== job) {
          const table = this._c2c[owner] ??= {}
          if (!current) this._friendListVersions.delete(table)
          // An imported contact has no activity or delivery credentials. Only a
          // real message or ADD can make such a row eligible for recall.
          const row = table[id] ??= { legacyContact: true, firstTime: '', lastActive: '', eventId: '' }
          if (row.friendGatewayEvent && !row.friendGatewayHeads) this._mergeFriendRelation([row], row)
          row.relationJob = job
          row.friendDeleted = !present
          row.friendRevision = (row.friendRevision || 0) + 1
          if (row.friendGatewayEvent) row.friendRelationFromGateway = false
          if (present) delete row.friendDeletedTime
        }
        writes.push(id)
      }
      if (!writes.length) return
      if (this._userDb()) {
        await Promise.all(writes.map(id => this._markUserRow('c2c', owner, id, true)))
        await this.flushUserRows()
      } else await this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true)
    } finally { this._relationWrites-- }
  }

  getC2cFriendPage (selfId, page = 1, pageSize = 10) {
    const size = Math.max(1, Math.min(100, Number(pageSize) || 10))
    const list = Object.entries(this.getC2cUsers(selfId))
      .filter(([, info]) => info?.friendDeleted !== true)
      .map(([openid, info]) => ({ openid, ...info }))
      .sort((a, b) => new Date(b.lastActive || 0) - new Date(a.lastActive || 0))
    const total = list.length
    const pageCount = Math.max(1, Math.ceil(total / size))
    const current = Math.min(Math.max(1, Number(page) || 1), pageCount)
    return {
      list: list.slice((current - 1) * size, current * size),
      page: current,
      pageCount,
      total
    }
  }

  getAtVirtualId (selfId, openid) {
    return this._atId[selfId]?.[openid] || ''
  }

  findAtOpenids (selfId, virtualId) {
    const source = this._atId[selfId]
    if (!source || typeof source !== 'object') return []
    const id = String(virtualId), key = this._atLookupKey(selfId, id), cached = this._atIdReverse.get(key)
    if (!/^\d+$/.test(id)) return []
    if (cached?.source === source) {
      this._atIdReverse.delete(key)
      this._atIdReverse.set(key, cached)
      return [...cached.matches]
    }
    const matches = []
    for (const openid in source) {
      if (!Object.hasOwn(source, openid) || !/^[a-f0-9]{32}$/i.test(openid)) continue
      const value = source[openid]
      if (String(value?.id || value || '') !== id) continue
      // Preserve the first spelling and stop only at a second distinct member.
      if (matches.length && matches[0].toUpperCase() === openid.toUpperCase()) continue
      matches.push(openid)
      if (matches.length === 2) break
    }
    this._atIdReverse.delete(key)
    if (this._atIdReverse.size >= AT_LOOKUP_CACHE_LIMIT) this._atIdReverse.delete(this._atIdReverse.keys().next().value)
    this._atIdReverse.set(key, { source, matches })
    return [...matches]
  }

  _atLookupKey (selfId, virtualId) { return `${selfId}:${virtualId}` }

  setAtVirtualId (selfId, openid, virtualId, version = 0, switching = false) {
    if (this._copyingContact('atid', selfId, openid)) return this._legacyWrite.then(() => this.setAtVirtualId(selfId, openid, virtualId, version, switching))
    if (!selfId || !openid || !virtualId) return
    if (this._switchMutations) return this._deferSwitchMutation(() => this.setAtVirtualId(selfId, openid, virtualId, version, true))
    if (this.selectionUnverified) return
    if (!this._atId[selfId]) this._atId[selfId] = {}
    const next = version ? { id: virtualId, version } : virtualId
    const current = this._atId[selfId][openid]
    if (current === virtualId || (current?.id === virtualId && current?.version === version)) return
    this._atIdReverse.delete(this._atLookupKey(selfId, current?.id || current || ''))
    this._atIdReverse.delete(this._atLookupKey(selfId, virtualId))
    this._atId[selfId][openid] = next
    return this._saveUserMutation('atid', selfId, openid, switching)
  }

  _recallCategory (selfId, openid, info, now) {
    if (info.friendDeleted) return { reason: info.friendInfoAt ? '无好友关系' : '已删除好友' }
    const period = this._calcPeriod(new Date(info.lastActive).getTime(), now)
    if (period === null) return { reason: '超过30天' }
    const reason = this.getWakeupUnconfirmed(selfId, openid, period)?.reason || this._getPeriodBlockedReason(info, period)
    return reason ? { period, reason } : { period }
  }

  getRecallableList (selfId) {
    const users = this.getC2cUsers(selfId)
    const now = Date.now()
    const canRecall = []
    const cannotRecall = []
    for (const [openid, info] of Object.entries(users)) {
      if (info.legacyContact) continue
      const category = this._recallCategory(selfId, openid, info, now)
      const list = category.reason ? cannotRecall : canRecall
      list.push({ openid, ...info, ...category })
    }
    canRecall.sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive))
    cannotRecall.sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive))
    return { canRecall, cannotRecall }
  }

  _canDeleteRecall (selfId, type, openid, row, now) {
    if (!row || row.legacyContact || this.isRecallDeletionUnverified(selfId, openid) || this.getWakeupUnconfirmed(selfId, openid)) return false
    if (type !== 'can' && type !== 'cannot') return true
    return Boolean(this._recallCategory(selfId, openid, row, now).reason) === (type === 'cannot')
  }

  planRecallListDeletion (selfId, type) {
    const users = this._c2c[selfId] || {}, now = Date.now(), selected = new Map()
    for (const openid in users) {
      if (!Object.hasOwn(users, openid)) continue
      const row = users[openid]
      if (this._canDeleteRecall(selfId, type, openid, row, now)) selected.set(openid, { row, snapshot: JSON.stringify(row) })
    }
    return selected
  }

  async previewRecallDeletion (selfId, type, current) {
    const users = this._c2c[selfId], now = Date.now(), plan = new Map()
    const result = { can: 0, cannot: 0, plan }
    if (!users) return result
    let scanned = 0
    for (const openid in users) {
      if (++scanned % 256 === 0) {
        await yieldRecall()
        if (!current() || users !== this._c2c[selfId] || this.switching) return
      }
      if (!Object.hasOwn(users, openid)) continue
      const row = users[openid]
      if (!row || row.legacyContact || this.isRecallDeletionUnverified(selfId, openid)) continue
      if (!type) result[this._recallCategory(selfId, openid, row, now).reason ? 'cannot' : 'can']++
      else if (this._canDeleteRecall(selfId, type, openid, row, now)) plan.set(openid, { row, snapshot: JSON.stringify(row) })
    }
    return result
  }

  async deleteRecallList (selfId, type = 'all', confirmed, checkCurrent) {
    while (this._legacyTable === 'c2c' && this._legacyContacts.owner === selfId) await this._legacyWrite
    this.checkSelection()
    if (this.switching) throw new Error('召回存储正在切换，请稍后再试')
    if (this._recallDeleteJobs.has(selfId)) throw new Error('当前 Bot 已在清理召回列表')
    this._recallDeleteJobs.add(selfId)
    try { return await this._deleteRecallList(selfId, type, confirmed, checkCurrent) } finally { this._recallDeleteJobs.delete(selfId) }
  }

  async _deleteRecallList (selfId, type, confirmed, checkCurrent) {
    const db = this._userDb()
    if (db) await this.flushUserRows()
    await this.reconcileRecallDeletions(selfId)
    checkCurrent?.()
    const users = this._c2c[selfId] || {}
    // Recheck only the displayed identities. A second sorted copy of the
    // complete address book would also duplicate every serialized snapshot.
    const targets = [], now = Date.now()
    let scanned = 0
    for (const entry of confirmed || this.planRecallListDeletion(selfId, type)) {
      if (++scanned % 256 === 0) { await yieldRecall(); checkCurrent?.() }
      const [openid, { row, snapshot }] = entry
      if (users[openid] === row && this._canDeleteRecall(selfId, type, openid, row, now) && JSON.stringify(row) === snapshot) targets.push(entry)
    }
    const unchanged = ([openid, { row, snapshot }]) => users[openid] === row && JSON.stringify(row) === snapshot && !this.getWakeupUnconfirmed(selfId, openid)
    const keyFor = openid => `row:c2c:${selfId}:${openid}`
    // Without a C2C row, a standalone claim must block another send. Persist
    // retirement before removing the only evidence that activity advanced.
    const retired = []
    try {
      for (const entry of targets) {
        if (++scanned % 256 === 0) { await yieldRecall(); checkCurrent?.() }
        const [openid, { row }] = entry
        for (const key of this._forcedWakeupKeys(selfId, openid)) {
          const attempt = this._data[key]
          if (!attempt || attempt.wakeupSuperseded || this._sameWakeupActivity(row, attempt) || !unchanged(entry)) continue
          attempt.wakeupSuperseded = true
          retired.push({ type: 'put', key, value: attempt })
        }
      }
      if (retired.length) {
        if (this._db) {
          for (let i = 0; i < retired.length; i += 128) {
            // A late audit may have released a claim during the previous write.
            const batch = retired.slice(i, i + 128).filter(({ key, value }) => this._data[key] === value)
            if (batch.length) await this._db.db.batch(batch, { sync: true })
          }
        } else await this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true)
      }
    } catch (error) {
      for (const { value } of retired) delete value.wakeupSuperseded
      throw error
    }
    if (retired.length) checkCurrent?.()
    if (!db) {
      let selected = [], attempted = false
      try {
        await this._writeJsonAtomic(this._c2cJsonPath(), () => {
          selected = targets.filter(unchanged)
          const remaining = { ...users }
          for (const [openid] of selected) {
            this._recallDeleting.set(keyFor(openid), selected)
            delete remaining[openid]
          }
          return { ...this._c2c, [selfId]: remaining }
        }, '_c2cWriteQueue', true, () => { checkCurrent?.(); attempted = true }, async () => {
          if (!attempted) return false
          for (const [openid, target] of selected.filter(unchanged)) {
            this._unverifiedRecallDeletes.set(keyFor(openid), { selfId, openid, ...target })
          }
          const saved = (await this._readRecallJson(this._c2cJsonPath()))[selfId]
          if (selected.some(([openid]) => saved?.[openid] !== undefined)) return false
          for (const [openid] of selected) this._unverifiedRecallDeletes.delete(keyFor(openid))
          return true
        })
        const deleted = selected.filter(unchanged)
        for (const [openid] of deleted) delete users[openid]
        // A friend update during the atomic write remains authoritative.
        if (deleted.length !== selected.length) await this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true)
        return deleted.length
      } finally {
        for (const [openid] of selected) if (this._recallDeleting.get(keyFor(openid)) === selected) this._recallDeleting.delete(keyFor(openid))
      }
    }
    let count = 0
    for (let i = 0; i < targets.length; i += 128) {
      if (i && i % 512 === 0) await yieldRecall()
      const batch = targets.slice(i, i + 128).filter(entry => unchanged(entry) && !this._userRows.has(keyFor(entry[0])))
      if (!batch.length) continue
      checkCurrent?.(count)
      const request = {}
      for (const [openid] of batch) this._recallDeleting.set(keyFor(openid), request)
      try {
        const remove = openid => {
          if (this._recallDeleting.get(keyFor(openid)) === request) { delete users[openid]; count++ }
        }
        try {
          await db.batch(batch.map(([openid]) => ({ type: 'del', key: keyFor(openid) })), { sync: true })
          for (const [openid] of batch) remove(openid)
        } catch (error) {
          // Fence every affected row before reading any of them back. If a read
          // fails, subsequent commands cannot revive the old in-memory entry.
          const unresolved = batch.filter(([openid]) => this._recallDeleting.get(keyFor(openid)) === request)
          for (const [openid, { row }] of unresolved) this._unverifiedRecallDeletes.set(keyFor(openid), { selfId, openid, row })
          const verified = await Promise.allSettled(unresolved.map(([openid]) => this._verifyRecallDeletion(keyFor(openid), this._unverifiedRecallDeletes.get(keyFor(openid)))))
          count += verified.filter(result => result.status === 'fulfilled' && result.value).length
          if (verified.some(result => result.status === 'rejected' || !result.value)) throw error
        }
      } finally {
        for (const [openid] of batch) if (this._recallDeleting.get(keyFor(openid)) === request) this._recallDeleting.delete(keyFor(openid))
      }
    }
    return count
  }

  trackRecallTask (selfId, id, interrupt, { exclusive = true } = {}) {
    selfId = String(selfId)
    if (this.switching || this.selectionUnverified || this._stoppingRecallTasks || this._recallTasks.has(id) ||
        (exclusive && [...this._recallTasks.values()].some(task => task.selfId === selfId && task.exclusive))) return false
    this._recallTasks.set(id, { selfId, interrupt, exclusive })
    return () => this._recallTasks.delete(id)
  }

  async saveRecallRun (selfId, run = {}, { update = false, checkpoint = false, source } = {}) {
    if (!selfId) return null
    if (this._switchMutations) return this._deferSwitchMutation(() => this.saveRecallRun(selfId, run, { update, checkpoint, source }))
    const item = {
      ...run,
      id: run.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      self_id: selfId,
      successes: Array.isArray(run.successes) ? run.successes.slice() : [],
      failures: Array.isArray(run.failures) ? run.failures.slice() : []
    }
    if (!checkpoint) return this._writeRecallRun(selfId, item, update, source)
    const entry = { selfId, item }
    this._pendingRecallCheckpoints.set(item.id, entry)
    return this._persistRecallCheckpoint(entry)
  }

  _writeRecallRun (selfId, item, update, expectedSource) {
    return this._changeRecallRuns(selfId, async previous => {
      item = await this._applyRunAudits(selfId, item)
      const index = update ? previous.findIndex(entry => entry.id === item.id && (entry.account_scope || '') === (item.account_scope || '')) : -1
      const runs = previous.slice()
      let reservation, prepared
      if (item.source_run_id) {
        const original = this.getRecallRunById(selfId, item.source_run_id, item.account_scope)
        // Recheck the confirmation inside the same serialized write as the
        // first reservation. Later checkpoints must survive parent eviction.
        const first = expectedSource || (index < 0 && item.status === 'running')
        if (first && (!original || !expectedSource || original !== this.findConfirmedRecallRun(selfId, expectedSource, item.account_scope) ||
          this.isRecallRunActive(selfId, original))) {
          throw Object.assign(new Error('原召回结果已变更或已不存在，请重新发起重发。'), { code: 'QQBOT_RECALL_RESULT_CHANGED' })
        }
        const parent = runs.indexOf(original)
        if (parent >= 0) {
          const source = runs[parent]
          const claimed = new Set((source.retried_targets || []).map(c2cId))
          if (index < 0 && item.targets?.some(target => claimed.has(c2cId(target)))) {
            throw Object.assign(new Error('原任务的收件人已由另一重发任务领取，请重新查看结果'), { code: 'QQBOT_RECALL_RESULT_CHANGED' })
          }
          if (item.status === 'running') {
            for (const target of (item.targets || []).slice(0, item.reserved_through ?? item.targets?.length)) claimed.add(c2cId(target))
          } else if (runs[index]?.status === 'running' && runs[index].source_run_id === item.source_run_id) {
            // Only the transition out of running can return this reservation.
            // Late receipts must never undo another retry's later claims.
            const submitted = new Set([...item.successes, ...item.failures.filter(row => !row.not_dispatched)].map(row => c2cId(row.openid)))
            const reservation = runs[index]
            for (const target of (reservation.targets || []).slice(0, reservation.reserved_through)) {
              if (!submitted.has(c2cId(target))) claimed.delete(c2cId(target))
            }
          }
          // Both preparatory writes keep the original list and its claims.
          if (expectedSource) {
            reservation = previous.with(parent, { ...source, reserved_retry_id: item.id })
            prepared = previous.slice()
          }
          runs[parent] = { ...source, retried_targets: [...claimed] }
        }
      }
      if (index >= 0) runs[index] = item
      else runs.unshift(item)
      const scope = item.account_scope || ''
      const scoped = runs.filter(run => (run.account_scope || '') === scope)
      // The exclusive retry needs both records to return unused claims, even
      // if a concurrent single send also inserts a result at the limit.
      if (scoped.length > 20) {
        const retry = scoped.find(run => run.source_run_id && run.status === 'running' && (run === item || this.isRecallRunActive(selfId, run)))
        const removable = scoped.filter(run => run !== retry && (!retry || run.id !== retry.source_run_id))
        for (const old of removable.slice(20 - scoped.length)) {
          runs.splice(runs.indexOf(old), 1)
          // Keep the history slot recoverable until dispatch is authorized.
          if (prepared && prepared.includes(old)) {
            prepared[prepared.indexOf(old)] = { ...item, dispatch_phase: 'prepared', displaced_result: old }
          }
        }
      }
      if (prepared && scoped.length <= 20) prepared.unshift({ ...item, dispatch_phase: 'prepared' })
      return { runs, reservation, prepared, result: item }
    }, undefined, item.account_scope || '')
  }

  async _applyRunAudits (selfId, run, event) {
    if (!run.account_scope || !run.failures?.length) return run
    const failures = [], successes = [...(run.successes || [])]
    let passed = 0, rejected = 0
    for (let row of run.failures) {
      if (row?.unconfirmed && !row.skipped && !row.audit_id && this.lookupAuditOrigin) {
        const origin = await this.lookupAuditOrigin({ account_scope: run.account_scope, kind: 'recall-send', target_id: row.openid, event_id: run.id })
        if (origin) row = { ...row, audit_id: origin.audit_id, audit_raw: origin.raw }
      }
      const matches = row?.unconfirmed && !row.skipped && row.audit_id && (!event || event.audit_id === row.audit_id)
      const decision = matches && (event || await this.lookupAuditDecision?.(selfId, run.account_scope, row.audit_id, row.openid, 'user'))
      if (!decision || (decision.target_id && c2cId(decision.target_id) !== c2cId(row.openid)) || (decision.type && decision.type !== 'user')) { failures.push(row); continue }
      const result = { ...row, unconfirmed: false, audit_event: decision.raw, ...(decision.message_id && { message_id: decision.message_id }) }
      if (decision.status === 'passed') {
        delete result.reason
        successes.push(result)
        passed++
      } else {
        failures.push({ ...result, reason: '消息审核未通过' })
        rejected++
      }
    }
    if (!passed && !rejected && failures.every((row, index) => row === run.failures[index])) return run
    return { ...run, successes, failures, success_count: (Number(run.success_count) || 0) + passed, failed_count: (Number(run.failed_count) || 0) + rejected,
      unconfirmed_count: Math.max(0, (Number(run.unconfirmed_count) || 0) - passed - rejected) }
  }

  async settleRecallAudit (decision) {
    if (this._switchMutations) return this._deferSwitchMutation(() => this.settleRecallAudit(decision))
    this.checkSelection()
    const { self_id: selfId, account_scope: scope } = decision
    if (!scope || (decision.type && decision.type !== 'user')) return
    const key = encodeURIComponent(scope)
    const targets = decision.target_id ? [decision.target_id] : Object.keys(this._c2c[key] || {})
    // A forced send can have an occupancy record without a current friend row.
    const forcedPrefix = this._forcedWakeupKey(key, '')
    if (!decision.target_id) for (const name of Object.keys(this._data)) {
      if (name.startsWith(forcedPrefix) && this._data[name]?.audit_id === decision.audit_id) targets.push(name.slice(forcedPrefix.length))
    }
    for (const target of new Set(targets)) await this._settleWakeupAudit(key, target, decision)
    await this._changeRecallRuns(selfId, async previous => {
      const runs = await Promise.all(previous.map(run => run.account_scope === scope ? this._applyRunAudits(selfId, run, decision) : run))
      return { runs: runs.some((run, i) => run !== previous[i]) ? runs : previous }
    }, undefined, scope)
  }

  _persistRecallCheckpoint (entry) {
    if (entry.writing) return entry.writing
    const { selfId, item } = entry
    entry.writing = this._writeRecallRun(selfId, item, true).then(result => {
      if (this._pendingRecallCheckpoints.get(item.id) === entry) this._pendingRecallCheckpoints.delete(item.id)
      return result
    }).finally(() => {
      entry.writing = null
      if (!this._maintenanceClosing && !this._sealed && this._pendingRecallCheckpoints.get(item.id) === entry && !this._recallCheckpointTimer) {
        this._recallCheckpointTimer = setTimeout(() => {
          this._recallCheckpointTimer = null
          this._trackWrite(this._flushRecallCheckpoints())
        }, 1000)
        this._recallCheckpointTimer.unref?.()
      }
    })
    return entry.writing
  }

  async _flushRecallCheckpoints (selfId, scope) {
    const writes = [...this._pendingRecallCheckpoints.values()]
      .filter(entry => (selfId === undefined || entry.selfId === selfId) && (scope === undefined || entry.item.account_scope === scope))
      .map(entry => this._persistRecallCheckpoint(entry))
    const failed = (await Promise.allSettled(writes)).find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  async _drainRecallRunWrites () {
    await this._flushRecallCheckpoints()
    await this._recallRunsMutations
    await Promise.all(this._wakeupSettlements.values())
    await this._reconcileRecallRunWrites()
  }

  getRecallRuns (selfId, scope) {
    const affected = this._unverifiedRecallRuns.get(selfId)
    const uncertain = this._unverifiedRecallRuns.has(selfId) && (scope === undefined || affected === undefined || affected === scope)
    let runs = uncertain ? [] : this._recallRuns[selfId] || []
    // Only an explicit pre-dispatch marker can undo a running checkpoint.
    // Older tasks with no receipts may already have submitted a request.
    if (runs.some(run => run.dispatch_phase === 'prepared')) runs = runs.flatMap(run => {
      if (run.dispatch_phase !== 'prepared' || run.status !== 'running' || !run.source_run_id || run.successes?.length || run.failures?.length) return [run]
      return run.displaced_result ? [run.displaced_result] : []
    })
    // Archive reads must not clear reservations or infer retry settings, even
    // on other environments' tasks held in this same account bucket.
    if (scope === '') return runs.filter(run => !run.account_scope)
    for (const run of runs) {
      // Only a cold load or an unacknowledged write can expose a provisional marker.
      if (run?.reserved_retry_id) delete run.reserved_retry_id
      // Older snapshots only distinguished this command by its built-in title.
      if (run?.mode === 'active' && run.cannotRecallOnly == null && /^不可召回主动发送(?:失败重发)*$/.test(run.title)) run.cannotRecallOnly = true
    }
    return scope === undefined ? runs : runs.filter(run => (run.account_scope || '') === scope)
  }

  async ensureRecallRuns (selfId, scope) {
    await this._flushRecallCheckpoints(selfId, scope)
    const read = this._recallRunsMutations.then(async () => {
      if (!this._unverifiedRecallRuns.has(selfId)) return
      try { await this._reconcileRecallRuns(selfId) } catch (error) {
        const affected = this._unverifiedRecallRuns.get(selfId)
        if (scope === undefined || affected === undefined || affected === scope) throw error
      }
    })
    this._recallRunsMutations = read.catch(() => {})
    return read
  }

  getLatestRecallRun (selfId, scope) {
    return this.getRecallRuns(selfId, scope)[0] || null
  }

  getRecallRunBySequence (selfId, sequence = 0, scope) {
    const index = Number(sequence) - 1
    return index >= 0 ? this.getRecallRuns(selfId, scope)[index] || null : null
  }

  getRecallRunById (selfId, id, scope) {
    const matches = this.getRecallRuns(selfId, scope).filter(run => run.id === id)
    return matches.length === 1 ? matches[0] : null
  }

  isRecallRunActive (selfId, run) {
    return Boolean(run && (this._recallTasks.get(run.id)?.selfId === String(selfId) || this._pendingRecallCheckpoints.get(run.id)?.selfId === selfId))
  }

  findConfirmedRecallRun (selfId, reference, scope) {
    const runs = this.getRecallRuns(selfId, scope)
    if (runs.includes(reference)) return reference
    if (!reference?.id) return null
    const match = this.getRecallRunById(selfId, reference.id, scope)
    return match && JSON.stringify(match) === JSON.stringify(reference) ? match : null
  }

  async deleteRecallRuns (selfId, confirmedRuns, checkCurrent, scope) {
    if (this.switching) throw new Error('召回存储正在切换，请稍后再试')
    return this._changeRecallRuns(selfId, previous => {
      const selected = new Set()
      const visible = this.getRecallRuns(selfId, scope)
      for (const reference of confirmedRuns) {
        const run = this.findConfirmedRecallRun(selfId, reference, scope)
        if (run) selected.add(run)
        else if (reference.id && visible.some(row => row.id === reference.id)) {
          // A late audit may have replaced a row after the confirmation was
          // displayed. Abort the entire batch before writing any deletion.
          throw Object.assign(new Error('召回结果已变更，请重新查看并确认删除。'), { code: 'QQBOT_RECALL_RESULT_CHANGED' })
        }
      }
      if ([...selected].some(run => this.isRecallRunActive(selfId, run))) throw new Error('召回任务仍在执行，请结束后再删除结果')
      const runs = previous.filter(run => !selected.has(run))
      const result = previous.length - runs.length
      return { runs: result ? runs : previous, result }
    }, checkCurrent, scope)
  }

  _calcPeriod (lastActiveMs, nowMs) {
    if (!Number.isFinite(lastActiveMs)) return null
    const diffDays = this._naturalDayDiff(lastActiveMs, nowMs)
    if (diffDays === 0) return '0'
    if (diffDays >= 1 && diffDays <= 3) return '1'
    if (diffDays >= 4 && diffDays <= 7) return '2'
    if (diffDays >= 8 && diffDays <= 30) return '3'
    return null
  }

  _naturalDayDiff (fromMs, toMs) {
    const tzOffset = 8 * 60 * 60 * 1000
    const from = new Date(fromMs + tzOffset).toISOString().slice(0, 10)
    const to = new Date(toMs + tzOffset).toISOString().slice(0, 10)
    const fromDay = Date.parse(`${from}T00:00:00.000Z`)
    const toDay = Date.parse(`${to}T00:00:00.000Z`)
    return Math.floor((toDay - fromDay) / (24 * 60 * 60 * 1000))
  }

  _currentWakeupResult (info, period, field) {
    const value = info[field]?.[period]
    if (!value) return
    const time = value.time || value
    const sent = field === 'wakeupSent'
    const attempts = info.wakeupAttempts?.[period]
    let matched = false, undatedAudit = false, possibleCurrent = false
    for (const attempt of Array.isArray(attempts) ? attempts : []) {
      // A fresh alias merge already excluded superseded summaries. The
      // remaining summary can belong to a different, summary-only spelling.
      if (!attempt?.lastActive || attempt.wakeupSuperseded) continue
      // Previously merged rows only have the original gateway frame. Match
      // its outcome and decision time, never the most recent send by position.
      const event = attempt.audit_event
      // Audit rejection summaries have code zero. A nonzero API rejection
      // belongs to a direct send, even if the settlement times coincide.
      if (event && !sent && Number(value.code)) continue
      if (attempt.result_time) {
        if (attempt.result_time !== time || attempt.result_sent !== sent) continue
      } else if (!event) {
        // Legacy direct sends have no result_time or audit frame.
        if (!attempt.pending && this._sameWakeupActivity(info, attempt)) possibleCurrent = true
        continue
      } else {
        if (event.t !== (sent ? 'MESSAGE_AUDIT_PASS' : 'MESSAGE_AUDIT_REJECT')) continue
        const at = this._timestampMs(event.d?.audit_time)
        if (!at) {
          // Older releases used local settlement time when the frame had
          // no audit_time. Only the attempt still identifies the activity.
          undatedAudit = true
          if (this._sameWakeupActivity(info, attempt)) possibleCurrent = true
          continue
        }
        if (at !== this._timestampMs(time)) continue
      }
      if (this._sameWakeupActivity(info, attempt)) return value
      matched = true
    }
    // Summary-only legacy records retain their original time-based protection.
    if (!matched && (!undatedAudit || possibleCurrent) && !(Date.parse(info.lastActive) > Date.parse(time))) return value
  }

  _isPeriodAlreadySent (info, period) {
    return Boolean(this._currentWakeupResult(info, period, 'wakeupSent'))
  }

  _getPeriodBlockedReason (info, period, retry = false) {
    if (this._getWakeupAttemptCount(info, period) >= 2) return `周期${period}本地当天已尝试2次`
    if (this._isPeriodAlreadySent(info, period)) return `周期${period}已发送`
    if (retry) return ''
    const failed = this._currentWakeupResult(info, period, 'wakeupFailed')
    if (!failed) return ''
    return failed.msg ? `周期${period}失败: ${failed.msg}` : `周期${period}失败`
  }

  _getWakeupAttemptCount (info, period) {
    const attempts = info.wakeupAttempts?.[period]
    if (!Array.isArray(attempts)) return 0
    const now = Date.now()
    return attempts.filter(item => {
      const time = new Date(item?.time || item).getTime()
      if (!Number.isFinite(time)) return false
      // 周期0按本地自然日限制；其它周期按当前周期内累计限制。
      if (period === '0') return this._naturalDayDiff(time, now) === 0
      return item?.lastActive ? this._sameWakeupActivity(info, item) : !(Date.parse(info.lastActive) > time)
    }).length
  }

  markWakeupAttempt (selfId, userOpenid, period = '', pending = false) {
    userOpenid = c2cId(userOpenid)
    if (!this._c2c[selfId]?.[userOpenid] || period === null || typeof period === 'undefined') return
    const user = this._c2c[selfId][userOpenid]
    if (!user.wakeupAttempts) user.wakeupAttempts = {}
    if (!Array.isArray(user.wakeupAttempts[period])) user.wakeupAttempts[period] = []
    const attempt = { time: new Date().toISOString(), lastActive: user.lastActive, wakeupCycle: user.wakeupCycle || 0, friendRevision: user.friendRevision || 0 }
    if (pending) attempt.pending = true
    user.wakeupAttempts[period].push(attempt)
    if (user.wakeupAttempts[period].length > 20) user.wakeupAttempts[period] = user.wakeupAttempts[period].slice(-20)
    if (!pending) this._trackWrite(this._saveC2cData(selfId, userOpenid))
    return attempt
  }

  async claimWakeupAttempt (selfId, userOpenid, period, runId, task = false) {
    userOpenid = c2cId(userOpenid)
    this.checkSelection()
    if (this.switching) throw new Error('召回存储正在切换，请稍后再试')
    if (this._recallDeleteJobs.has(selfId)) throw new Error('正在清理召回列表，请稍后再试')
    if (this.isRecallDeletionUnverified(selfId, userOpenid) && !await this.reconcileRecallDeletion(selfId, userOpenid)) throw new Error('召回记录已删除')
    const unresolved = this.getWakeupUnconfirmed(selfId, userOpenid, period)
    if (unresolved) throw new Error(unresolved.reason)
    const attempt = this.markWakeupAttempt(selfId, userOpenid, period, true)
    if (!attempt) throw new Error('召回记录已变更，请重新操作')
    if (runId) attempt.run_id = runId
    try {
      if (this._userDb()) {
        await this._markUserRow('c2c', selfId, userOpenid, true)
        await this.flushUserRows()
      } else {
        await this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true)
      }
      if (!this._c2c[selfId]?.[userOpenid]?.wakeupAttempts?.[period]?.includes(attempt)) throw new Error('召回尝试记录已变更')
      return attempt
    } catch (error) {
      // A task will persist a not-dispatched result. Keep the possibly
      // committed claim visible until its rollback is also durable.
      if (!task) this.rollbackWakeupAttempt(selfId, userOpenid, period, attempt)
      throw error
    }
  }

  _forcedWakeupKey (selfId, userOpenid) { return `__forced_wakeup__${selfId}:${userOpenid}` }

  _forcedWakeupKeys (selfId, userOpenid) {
    const key = this._forcedWakeupKey(selfId, c2cId(userOpenid))
    return [key, ...(this._forcedAliases.get(key) || [])]
  }

  _saveForcedWakeup (key, attempt) {
    if (this._db) return this._db.db.batch([attempt ? { type: 'put', key, value: attempt } : { type: 'del', key }], { sync: true })
    return this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true)
  }

  async claimForcedWakeup (selfId, userOpenid, { active = false, runId, task = false } = {}) {
    userOpenid = c2cId(userOpenid)
    this.checkSelection()
    if (this.switching) throw new Error('召回存储正在切换，请稍后再试')
    if (this._recallDeleteJobs.has(selfId)) throw new Error('正在清理召回列表，请稍后再试')
    if (this.isRecallDeletionUnverified(selfId, userOpenid) && !await this.reconcileRecallDeletion(selfId, userOpenid)) throw new Error('召回记录已删除')
    const key = this._forcedWakeupKey(selfId, userOpenid)
    const user = this.getC2cUser(selfId, userOpenid), previous = this._data[key]
    const unresolved = this.getWakeupUnconfirmed(selfId, userOpenid)
    if (unresolved) throw new Error(unresolved.reason)
    const attempt = { lastActive: user?.lastActive || '', wakeupCycle: user?.wakeupCycle || 0,
      friendRevision: user?.friendRevision || 0, time: new Date().toISOString(), ...(active && { active: true }), ...(runId && { run_id: runId }) }
    this._data[key] = attempt
    try {
      await this._saveForcedWakeup(key, attempt)
      return attempt
    } catch (error) {
      if (!task) {
        if (previous) this._data[key] = previous
        else delete this._data[key]
      }
      throw error
    }
  }

  async releaseForcedWakeup (selfId, userOpenid, attempt) {
    this.checkSelection()
    const exact = this._forcedWakeupKey(selfId, userOpenid)
    const key = this._data[exact] === attempt ? exact : this._forcedWakeupKey(selfId, c2cId(userOpenid))
    if (!attempt || this._data[key] !== attempt) return
    delete this._data[key]
    try { await this._saveForcedWakeup(key) } catch (error) {
      this._data[key] ||= attempt
      throw error
    }
  }

  async retainWakeupReceipt (key, target, period, attempt, messageId, rejection) {
    if (this._switchMutations) return this._deferSwitchMutation(() => this.retainWakeupReceipt(key, target, period, attempt, messageId, rejection))
    this.checkSelection()
    if (!attempt?.run_id || attempt.audit_id || attempt.audit_event || attempt.audit_raw) return
    if (period === null ? attempt.active || this._data[this._forcedWakeupKey(key, c2cId(target))] !== attempt : !attempt.pending) return
    if (rejection ? messageId || attempt.message_id || !(rejection.code > 0 && rejection.code === rejection.rejected_code) : !hasQQBotMessageId({ id: messageId })) return
    // Direct calls have no task checkpoint. Keep the receipt outside the
    // failed friend row until that exact attempt has been durably settled.
    const name = `__wakeup_receipt__${key}:${attempt.run_id}`
    const receipt = { key, target: c2cId(target), period, time: attempt.result_time || attempt.time,
      lastActive: attempt.lastActive, wakeupCycle: attempt.wakeupCycle || 0, attempt_time: attempt.time,
      ...(rejection || { message_id: messageId }) }
    this._data[name] = receipt
    await this._saveForcedWakeup(name, receipt)
  }

  async _directWakeupReceipt (scope, target, period, attempt) {
    if (!attempt.run_id || attempt.audit_id || attempt.audit_event || attempt.audit_raw || attempt.active) return
    const key = encodeURIComponent(scope)
    const row = this._data[`__wakeup_receipt__${key}:${attempt.run_id}`]
    if (row?.key !== key || row.target !== c2cId(target) || row.period !== period || row.unconfirmed || row.audit_id || row.audit_event || row.audit_raw) return
    // Earlier direct receipts recorded only period successes and the unique run ID.
    if (row.attempt_time !== undefined || period === null || row.rejected_code) {
      if (row.attempt_time !== attempt.time || row.lastActive !== attempt.lastActive || row.wakeupCycle !== (attempt.wakeupCycle || 0)) return
    }
    if (row.rejected_code || row.code) {
      if (row.message_id || attempt.message_id || !(row.rejected_code > 0 && row.rejected_code === row.code)) return
    } else if (!hasQQBotMessageId({ id: row.message_id })) return
    if (await this.lookupAuditOrigin?.({ account_scope: scope, kind: 'recall-send', target_id: target, event_id: attempt.run_id })) return
    return row
  }

  async _clearWakeupReceipt (key, attempt, receipt) {
    const name = `__wakeup_receipt__${key}:${attempt.run_id}`
    if (!receipt || this._data[name] !== receipt) return
    delete this._data[name]
    await this._saveForcedWakeup(name)
  }

  async _confirmedWakeupResult (selfId, scope, target, attempt, modes) {
    if (!attempt?.run_id || attempt.audit_id || attempt.audit_event || attempt.audit_raw) return
    const run = this.getRecallRunById(selfId, attempt.run_id, scope)
    if (!run || run.self_id !== selfId || !modes.includes(run.mode)) return
    const matches = row => c2cId(row?.openid) === c2cId(target)
    const successes = (run.successes || []).filter(matches), failures = (run.failures || []).filter(matches)
    const preparing = run.status === 'interrupted' && run.pending_count > 0 &&
      run.not_dispatched_targets?.some(id => c2cId(id) === c2cId(target)) &&
      run.targets?.slice(0, run.reserved_through).some(id => c2cId(id) === c2cId(target))
    if (successes.length + failures.length !== (preparing ? 0 : 1)) return
    const row = successes[0] || failures[0] || { skipped: true, not_dispatched: true }
    if (row.unconfirmed || row.audit_id || row.audit_event || row.audit_raw) return
    if (successes.length) return !row.skipped && !row.not_dispatched && hasQQBotMessageId({ id: row.message_id }) ? row : undefined
    if (row.message_id || attempt.message_id) return
    if (row.not_dispatched) {
      if (row.not_dispatched !== true || row.skipped !== true || row.code || row.rejected_code) return
    } else if (!(row.rejected_code > 0 && row.rejected_code === row.code)) return
    // A wire audit may have reached its own store before the task checkpoint.
    const origin = await this.lookupAuditOrigin?.({ account_scope: scope, kind: 'recall-send', target_id: target, event_id: attempt.run_id })
    if (!origin && !attempt.audit_id && !attempt.audit_event && this.getRecallRunById(selfId, attempt.run_id, scope) === run) return row
  }

  async reconcileForcedWakeup (selfId, scope, target, onlyRun) {
    if (!scope || this.selectionUnverified) return
    const key = encodeURIComponent(scope)
    // A release removes the in-memory claim before its durable write. Join
    // that write before deleting its proof or authorizing another send.
    const identity = `${key}:${c2cId(target)}`
    while (this._wakeupSettlements.has(identity)) await this._wakeupSettlements.get(identity)
    if ((this.switching && !onlyRun) || this.selectionUnverified) return
    // New private activity clears the visible pending status, but period 0
    // attempts still count towards the same day's limit across activities.
    const daily = this.getC2cUser(key, target)?.wakeupAttempts?.[0]
    if (!this.getWakeupUnconfirmed(key, target) && !(Array.isArray(daily) && daily.some(a => a?.pending && a.run_id))) return
    const settling = this._settleWakeupResult(selfId, scope, target, onlyRun)
    this._wakeupSettlements.set(identity, settling)
    try { await settling } finally { this._wakeupSettlements.delete(identity) }
  }

  async _settleWakeupResult (selfId, scope, target, onlyRun) {
    const key = encodeURIComponent(scope)
    for (const name of this._forcedWakeupKeys(key, target)) {
      const attempt = this._data[name]
      if (!attempt || (onlyRun && onlyRun !== attempt.run_id)) continue
      const direct = await this._directWakeupReceipt(scope, target, null, attempt)
      if (!direct && !await this._confirmedWakeupResult(selfId, scope, target, attempt, [attempt.active ? 'active' : 'force'])) continue
      if (attempt.audit_id || attempt.audit_event || attempt.audit_raw) continue
      await this.releaseForcedWakeup(key, name.slice(this._forcedWakeupKey(key, '').length), attempt)
      if (direct) await this._clearWakeupReceipt(key, attempt, direct)
      globalThis.logger?.info?.(`[QQBot-Plugin] [${selfId}] 已按任务回执解除${attempt.active ? '主动发送' : '强制召回'}占用`)
    }
    const user = this.getC2cUser(key, target)
    for (const [period, attempts] of Object.entries(user?.wakeupAttempts || {})) {
      if (!Array.isArray(attempts)) continue
      for (const attempt of [...attempts]) {
        if (!attempt?.pending || (onlyRun && onlyRun !== attempt.run_id)) continue
        if (!this._sameWakeupActivity(user, attempt)) {
          // A stale activity can only give back an explicitly unused daily
          // attempt. Never apply its success or rejection to the new cycle.
          if (period !== '0' || !attempt.run_id || attempt.result_time) continue
          const row = await this._confirmedWakeupResult(selfId, scope, attempt.audit_target || target, attempt, ['wakeup', 'force'])
          if (row?.not_dispatched && attempt.pending && !attempt.audit_id && !attempt.audit_event && !attempt.audit_raw) {
            await this.rollbackWakeupAttempt(key, target, period, attempt, true)
          }
          continue
        }
        // A confirmed delivery still consumes the same activity after a
        // relationship change, just as it does during live settlement.
        if (user.wakeupUnconfirmed?.[period]) continue
        const direct = await this._directWakeupReceipt(scope, target, period, attempt)
        const row = direct || await this._confirmedWakeupResult(selfId, scope, target, attempt, ['wakeup', 'force'])
        if (!attempt.pending || attempt.audit_id || attempt.audit_event || attempt.audit_raw || user.wakeupUnconfirmed?.[period]) continue
        if (row?.message_id) {
          await this.markWakeupSent(key, target, period, row.time || attempt.time, attempt)
          globalThis.logger?.info?.(`[QQBot-Plugin] [${selfId}] 已按正式消息回执恢复召回周期${period}的发送记录`)
        } else if (row?.rejected_code) {
          await this.markWakeupFailed(key, target, period, row.code, row.reason, attempt, true)
        } else if (row?.not_dispatched) {
          await this.rollbackWakeupAttempt(key, target, period, attempt, true)
        }
        if (direct && !attempt.pending) await this._clearWakeupReceipt(key, attempt, direct)
      }
    }
  }

  rollbackWakeupAttempt (selfId, userOpenid, period, attempt, durable = false) {
    userOpenid = c2cId(userOpenid)
    if (this.selectionUnverified) return false
    const user = this._c2c[selfId]?.[userOpenid]
    const attempts = user?.wakeupAttempts?.[period]
    const index = Array.isArray(attempts) ? attempts.indexOf(attempt) : -1
    if (index < 0) return false
    attempts.splice(index, 1)
    if (!attempts.length) delete user.wakeupAttempts[period]
    if (!Object.keys(user.wakeupAttempts).length) delete user.wakeupAttempts
    if (durable) {
      return this._persistFriendRow(selfId, userOpenid).then(() => {
        delete attempt.pending
        return true
      }, error => {
        const current = this.getC2cUser(selfId, userOpenid)
        if (current && (current === user || this._sameWakeupActivity(current, attempt))) {
          const rows = (current.wakeupAttempts ||= {})[period] ||= []
          if (!rows.includes(attempt)) rows.splice(index, 0, attempt)
        }
        throw error
      })
    }
    this._trackWrite(this._saveC2cData(selfId, userOpenid))
    return true
  }

  markWakeupSent (selfId, userOpenid, period = '', timestamp = '', attempt) {
    userOpenid = c2cId(userOpenid)
    if (this.selectionUnverified) return
    const user = this._c2c[selfId]?.[userOpenid]
    if (!user || (attempt && !user.wakeupAttempts?.[period]?.includes(attempt))) return
    if (attempt) delete attempt.pending
    if (!attempt || this._sameWakeupActivity(user, attempt)) {
      if (!user.wakeupSent) user.wakeupSent = {}
      user.wakeupSent[period] = this._resolveTime(timestamp)
      if (attempt) Object.assign(attempt, { result_time: user.wakeupSent[period], result_sent: true })
    }
    return this._persistWakeupResult(selfId, userOpenid, attempt)
  }

  _persistWakeupResult (selfId, userOpenid, attempt) {
    return this._persistFriendRow(selfId, userOpenid).catch(error => {
      if (attempt?.run_id) attempt.pending = true
      throw error
    })
  }

  markWakeupError (selfId, userOpenid, errorCode, errorMsg = '') {
    userOpenid = c2cId(userOpenid)
    if (this.selectionUnverified) return
    if (!this._c2c[selfId]?.[userOpenid]) return
    const user = this._c2c[selfId][userOpenid]
    if (!user.wakeupErrors) user.wakeupErrors = []
    user.wakeupErrors.push({ code: errorCode, msg: errorMsg, time: new Date().toISOString() })
    if (user.wakeupErrors.length > 10) user.wakeupErrors = user.wakeupErrors.slice(-10)
    this._trackWrite(this._saveC2cData(selfId, userOpenid))
  }

  markWakeupFailed (selfId, userOpenid, period = '', errorCode = 0, errorMsg = '', attempt, hasReceipt = false) {
    userOpenid = c2cId(userOpenid)
    if (this.selectionUnverified) return
    const user = this._c2c[selfId]?.[userOpenid]
    if (!user || period == null || (attempt && !user.wakeupAttempts?.[period]?.includes(attempt))) return
    if (attempt) delete attempt.pending
    if (this._currentWakeupAttempt(user, period, attempt)) {
      if (!user.wakeupFailed) user.wakeupFailed = {}
      user.wakeupFailed[period] = {
        code: errorCode || 0,
        msg: errorMsg || '',
        time: new Date().toISOString()
      }
      if (attempt) Object.assign(attempt, { result_time: user.wakeupFailed[period].time, result_sent: false })
    }
    return this._persistWakeupResult(selfId, userOpenid, hasReceipt ? attempt : undefined)
  }

  markWakeupUnconfirmed (selfId, userOpenid, period, reason, auditId, attempt) {
    userOpenid = c2cId(userOpenid)
    if (this.selectionUnverified) return
    const user = this._c2c[selfId]?.[userOpenid]
    if (!user || period == null || !this._currentWakeupAttempt(user, period, attempt)) return
    user.wakeupUnconfirmed ||= {}
    user.wakeupUnconfirmed[period] = { reason, audit_id: auditId, time: new Date().toISOString() }
    this._trackWrite(this._saveC2cData(selfId, userOpenid))
  }

  async registerWakeupAudit (selfId, scope, target, period, attempt, auditId, raw, reason, runId) {
    if (this._switchMutations) return this._deferSwitchMutation(() => this.registerWakeupAudit(selfId, scope, target, period, attempt, auditId, raw, reason, runId))
    this.checkSelection()
    if (!scope) return
    const key = encodeURIComponent(scope), user = this.getC2cUser(key, target)
    const origin = { self_id: selfId, account_scope: scope, kind: 'recall-send', type: 'user', target_id: target, event_id: runId || auditId }
    const fields = { audit_id: auditId, audit_raw: raw, ...(runId && { run_id: runId }), ...(c2cId(target) !== target && { audit_target: target }) }
    if (attempt && period != null && user?.wakeupAttempts?.[period]?.includes(attempt) && !attempt.audit_event) {
      Object.assign(attempt, fields)
      if (this._currentWakeupAttempt(user, period, attempt)) {
        user.wakeupUnconfirmed ||= {}
        user.wakeupUnconfirmed[period] = { reason, audit_id: auditId, time: attempt.time }
      }
      await this._persistFriendRow(key, c2cId(target))
    } else if (attempt && period == null) {
      const name = this._forcedWakeupKeys(key, target).find(name => this._data[name] === attempt)
      if (name) {
        Object.assign(attempt, fields)
        await this._saveForcedWakeup(name, attempt)
      }
    }
    await this.recordAuditReceipt?.(origin, auditId, raw)
    const decision = await this.lookupAuditDecision?.(selfId, scope, auditId, target, 'user')
    if (decision) await this._settleWakeupAudit(key, target, decision)
  }

  async recoverWakeupAudits (visit = work => work()) {
    const recoverAttempt = async (key, target, period, attempt, auditId) => {
      const scope = decodeURIComponent(key)
      if (!scope.startsWith('[')) return
      const selfId = JSON.parse(scope)[0]
      return visit(async () => {
        if (!auditId && attempt.run_id) {
          await this.reconcileForcedWakeup(selfId, scope, target)
          if (period === null ? !this._forcedWakeupKeys(key, target).some(name => this._data[name] === attempt) : !attempt.pending) return
        }
        const receipt = !auditId && attempt.run_id && await this.lookupAuditOrigin?.({ account_scope: scope, kind: 'recall-send', target_id: target, event_id: attempt.run_id })
        auditId ||= receipt?.audit_id
        if (!auditId) return
        const raw = attempt.audit_raw || receipt?.raw
        if (raw) await this.registerWakeupAudit(selfId, scope, target, period, attempt, auditId, raw, '待审核，尚未确认送达', attempt.run_id)
        else {
          const decision = await this.lookupAuditDecision(selfId, scope, auditId, target, 'user')
          if (decision) await this._settleWakeupAudit(key, target, decision)
        }
      }, selfId, scope)
    }
    for (const [key, users] of Object.entries(this._c2c)) {
      for (const [target, user] of Object.entries(users)) {
        for (const [period, attempts] of Object.entries(user.wakeupAttempts || {})) {
          const summary = user.wakeupUnconfirmed?.[period]
          const owner = summary?.audit_id && this._wakeupSummaryAttempt(user, period, summary)
          for (const attempt of Array.isArray(attempts) ? [...attempts] : []) {
            const auditId = attempt?.audit_id || (owner === attempt && summary?.audit_id)
            if (attempt?.pending && (auditId || attempt.run_id)) await visit(() => recoverAttempt(key, attempt.audit_target || target, period, attempt, auditId))
          }
        }
      }
    }
    for (const [name, attempt] of Object.entries(this._data)) {
      const match = /^__forced_wakeup__([^:]+):(.+)$/.exec(name)
      if (match && (attempt?.audit_id || attempt?.run_id)) await visit(() => recoverAttempt(match[1], attempt.audit_target || match[2], null, attempt, attempt.audit_id))
    }
    for (const selfId of Object.keys(this._recallRuns)) {
      for (const item of this.getRecallRuns(selfId)) {
        await visit(async () => {
          if (!item.failures?.some(row => row?.unconfirmed) && item.status !== 'running') return
          await this._changeRecallRuns(selfId, async previous => {
            const index = previous.findIndex(run => run.id === item.id && run.account_scope === item.account_scope)
            if (index < 0) return { runs: previous }
            let snapshot = previous[index]
            if (snapshot.status === 'running' && !this.isRecallRunActive(selfId, snapshot) && this.lookupAuditOrigin) {
              const recorded = new Set([...snapshot.successes, ...snapshot.failures].map(row => c2cId(row.openid)))
              const missing = []
              for (const openid of (snapshot.targets || []).slice(0, snapshot.reserved_through)) {
                if (recorded.has(c2cId(openid))) continue
                const receipt = await this.lookupAuditOrigin({ account_scope: snapshot.account_scope, kind: 'recall-send', target_id: openid, event_id: snapshot.id })
                if (receipt?.audit_id) {
                  recorded.add(c2cId(openid))
                  missing.push({ openid, unconfirmed: true, reason: '待审核，尚未确认送达', audit_id: receipt.audit_id, audit_raw: receipt.raw })
                }
              }
              if (missing.length) snapshot = { ...snapshot, failures: [...snapshot.failures, ...missing], unconfirmed_count: (snapshot.unconfirmed_count || 0) + missing.length,
                pending_count: Math.max(0, snapshot.pending_count - missing.length) }
            }
            const run = await this._applyRunAudits(selfId, snapshot)
            return { runs: run === previous[index] ? previous : previous.with(index, run) }
          }, undefined, item.account_scope || '')
        }, selfId, item.account_scope)
      }
    }
  }

  async _settleWakeupAudit (key, target, decision) {
    const auditId = decision.audit_id
    const retain = (attempt, original = target) => attempt.audit_raw && this.recordAuditReceipt?.({ self_id: decision.self_id, account_scope: decision.account_scope,
      kind: 'recall-send', type: 'user', target_id: attempt.audit_target || original, event_id: attempt.run_id || auditId }, auditId, attempt.audit_raw)
    for (const name of this._forcedWakeupKeys(key, target)) {
      const forced = this._data[name]
      if (forced?.audit_id !== auditId) continue
      const original = name.slice(this._forcedWakeupKey(key, '').length)
      await retain(forced, original)
      await this.releaseForcedWakeup(key, original, forced)
    }
    const user = this.getC2cUser(key, target)
    if (!user) return
    for (const [period, attempts] of Object.entries(user.wakeupAttempts || {})) {
      if (!Array.isArray(attempts)) continue
      const row = user.wakeupUnconfirmed?.[period]
      const attempt = attempts.find(a => a?.audit_id === auditId) || (row?.audit_id === auditId && this._wakeupSummaryAttempt(user, period, row))
      if (!attempt) continue
      // Keep the result on its own attempt even after a friend/activity revision.
      if (!attempt.audit_event) {
        Object.assign(attempt, { audit_id: auditId, audit_event: decision.raw, ...(decision.message_id && { message_id: decision.message_id }) })
        delete attempt.pending
        if (row?.audit_id === auditId) delete user.wakeupUnconfirmed[period]
        // A delayed receipt from another activity can sort after the current send.
        const latest = attempts.findLast(a => a?.lastActive && this._sameWakeupActivity(user, a))
        // As with markWakeupSent, a PASS consumes the activity even if a
        // profile refresh changed the friendship while the audit was pending.
        if (latest === attempt && (!row || row.audit_id === auditId) &&
            (decision.status === 'passed' || this._currentWakeupAttempt(user, period, attempt))) {
          Object.assign(attempt, { result_time: decision.time, result_sent: decision.status === 'passed' })
          if (decision.status === 'passed') (user.wakeupSent ||= {})[period] = decision.time
          else (user.wakeupFailed ||= {})[period] = { code: 0, msg: '消息审核未通过', time: decision.time }
        }
      }
      await this._persistFriendRow(key, c2cId(target))
      await retain(attempt)
    }
  }

  _sameWakeupActivity (user, attempt) {
    return !attempt.wakeupSuperseded && (user?.lastActive || '') === attempt.lastActive && (user?.wakeupCycle || 0) === (attempt.wakeupCycle || 0)
  }

  _currentWakeupAttempt (user, period, attempt) {
    return !attempt || (this._sameWakeupActivity(user, attempt) && (user.friendRevision || 0) === (attempt.friendRevision || 0) &&
      user.wakeupAttempts?.[period]?.includes(attempt))
  }

  _wakeupSummaryAttempt (user, period, summary) {
    const attempts = user.wakeupAttempts?.[period]
    if (!Array.isArray(attempts)) return
    if (summary.audit_id) {
      const owner = attempts.find(a => a?.audit_id === summary.audit_id)
      if (owner) return owner
    }
    const candidates = attempts.filter(a => a?.pending && !a.audit_id && (!summary.audit_id || !a.run_id))
    const matches = candidates.filter(a => a.time && a.time === summary.time)
    if (matches.length === 1) return matches[0]
    if (candidates.length === 1 && (!summary.audit_id || this._sameWakeupActivity(user, candidates[0]))) return candidates[0]
  }

  _currentWakeupSummary (user, summary, attempt) {
    if (attempt?.lastActive) return attempt.pending === true && this._sameWakeupActivity(user, attempt)
    return !(Date.parse(user.lastActive) > Date.parse(summary.time))
  }

  _getWakeupUnconfirmed (user, period) {
    const row = user?.wakeupUnconfirmed?.[period]
    if (row && this._currentWakeupSummary(user, row, this._wakeupSummaryAttempt(user, period, row))) return row
    const pending = user?.wakeupAttempts?.[period]
    if (Array.isArray(pending) && pending.some(attempt => attempt?.pending === true && this._sameWakeupActivity(user, attempt))) {
      return { reason: '上次召回提交结果未确认，请勿重复发送' }
    }
  }

  getWakeupUnconfirmed (selfId, userOpenid, period, ownClaim) {
    const user = this._c2c[selfId]?.[c2cId(userOpenid)]
    for (const name of this._forcedWakeupKeys(selfId, userOpenid)) {
      const forced = this._data[name]
      if (forced && forced !== ownClaim && forced.wakeupSuperseded !== true && (!user?.lastActive || this._sameWakeupActivity(user, forced))) {
        return { reason: `上次${forced.active ? '主动发送' : '强制召回'}提交结果未确认，请勿重复发送`, ...(forced.audit_id && { audit_id: forced.audit_id }) }
      }
    }
    if (period != null) return this._getWakeupUnconfirmed(user, period)
    const periods = new Set([...Object.keys(user?.wakeupAttempts || {}), ...Object.keys(user?.wakeupUnconfirmed || {})])
    for (const key of periods) {
      const unresolved = this._getWakeupUnconfirmed(user, key)
      if (unresolved) return unresolved
    }
  }

  getUserWakeupPeriod (selfId, userOpenid) {
    const user = this._c2c[selfId]?.[c2cId(userOpenid)]
    if (!user) return null
    return this._calcPeriod(new Date(user.lastActive).getTime(), Date.now())
  }

  isWakeupSentInPeriod (selfId, userOpenid, retry = false, ownClaim) {
    userOpenid = c2cId(userOpenid)
    const period = this.getUserWakeupPeriod(selfId, userOpenid)
    if (period === null) return { sent: false, period: null, expired: true }
    const user = this._c2c[selfId]?.[userOpenid]
    const reason = this.getWakeupUnconfirmed(selfId, userOpenid, period, ownClaim)?.reason || this._getPeriodBlockedReason(user, period, retry)
    if (!reason) return { sent: false, period, expired: false }
    return { sent: true, period, expired: false, sentTime: this._currentWakeupResult(user, period, 'wakeupSent'), reason }
  }

  // ========== 存储切换/迁移 ==========
  async switchBackend (type, commit, checkCurrent) {
    if (this._maintenanceClosing || this._sealed) throw Error('邀请召回存储已关闭')
    // Keep the authoritative handles and tables live until the destination is committed.
    await this._flushBeforeClose()
    checkCurrent?.()
    if (type === 'level') await this.preserveJsonSelection()
    const target = new InviteStore()
    try {
      await target.init(type, { switching: true })
      const source = this.getAllData()
      const result = await target.migrateFrom(source)
      await target.verifyMigration(source)
      checkCurrent?.()
      try { await commit(target) } catch (error) {
        if (error.code === 'QQBOT_RECALL_BACKEND_UNCONFIRMED') {
          this.selectionUnverified = true
          this._unverifiedTarget = target
        }
        throw error
      }
      this._adoptBackend(target)
      return result
    } finally {
      // Only close handles. Writing a partially loaded target could destroy old data.
      if (this._unverifiedTarget !== target) await target._closeHandles()
    }
  }

  _adoptBackend (target) {
    const sourceLevel = this._db, sourceSqlite = this._jsonUserDb
    for (const field of ['type', '_db', '_jsonUserDb', '_data', '_c2c', '_forcedAliases', '_atId', '_atIdReverse', '_recallRuns', '_groupInviters']) this[field] = target[field]
    target._db = sourceLevel
    target._jsonUserDb = sourceSqlite
  }

  async verifyMigration (source) {
    const verify = (expected, saved) => {
      if (JSON.stringify(expected) !== JSON.stringify(saved)) throw new Error('召回存储迁移校验失败，已保留原存储')
    }
    const db = this._userDb(), rows = new Map()
    for (const [field, file] of [['data', this._dataJsonPath()], ['recallRuns', this._recallRunsJsonPath()], ['groupInviters', this._groupInvitersJsonPath()]]) {
      if (!this._db) verify(source[field], JSON.parse(await fs.promises.readFile(file, 'utf8')))
      else for (const [id, value] of Object.entries(source[field])) {
        rows.set(field === 'data' ? id : `${field === 'recallRuns' ? '__recall_runs__' : '__group_inviters__'}${id}`, value)
      }
    }
    for (const [table, users, file] of [['c2c', source.c2c, this._c2cJsonPath()], ['atid', source.atId, this._atIdJsonPath()]]) {
      if (!db) verify(users, JSON.parse(await fs.promises.readFile(file, 'utf8')))
      else for (const [id, entries] of Object.entries(users)) {
        for (const [openid, value] of Object.entries(entries)) rows.set(`row:${table}:${id}:${openid}`, value)
      }
    }
    if (!db) return
    if (this._db) rows.set(LEVEL_MIGRATION, 'done')
    for await (const [key, value] of db.iterator(this._db ? {} : { gte: 'row:', lt: 'row:\uffff' })) {
      verify(rows.get(key), value)
      rows.delete(key)
    }
    if (rows.size) throw new Error('召回存储迁移缺少记录，已保留原存储')
  }

  getAllData () {
    return { data: { ...this._data }, c2c: JSON.parse(JSON.stringify(this._c2c)), atId: JSON.parse(JSON.stringify(this._atId)), recallRuns: JSON.parse(JSON.stringify(this._recallRuns)), groupInviters: JSON.parse(JSON.stringify(this._groupInviters)) }
  }

  async migrateFrom (oldData) {
    const markLevelMigration = value => this._db.db.batch([{ type: 'put', key: LEVEL_MIGRATION, value }], { sync: true })
    if (this._db) await markLevelMigration('pending')
    if (oldData.data && typeof oldData.data === 'object') {
      const obsolete = Object.keys(this._data).filter(key => !Object.hasOwn(oldData.data, key))
      for (let start = 0; start < obsolete.length; start += 128) {
        const keys = obsolete.slice(start, start + 128)
        if (this._db) await this._db.db.batch(keys.map(key => ({ type: 'del', key })))
        for (const key of keys) delete this._data[key]
      }
      for (const [key, value] of Object.entries(oldData.data)) {
        this._data[key] = value
        if (this.type === 'level' && this._db) {
          await this._db.set(key, value, 0)
        }
      }
      this._data = { ...oldData.data }
    }
    if (oldData.c2c && typeof oldData.c2c === 'object') await this._replaceUserTable('c2c', '_c2c', oldData.c2c)
    await this._normalizeInviteRows()
    await this._normalizeC2cRows()
    if (oldData.atId && typeof oldData.atId === 'object') {
      await this._replaceUserTable('atid', '_atId', oldData.atId)
      this._atIdReverse.clear()
    }
    if (oldData.recallRuns && typeof oldData.recallRuns === 'object') {
      if (this._db) {
        const obsolete = Object.keys(this._recallRuns).filter(id => !Object.hasOwn(oldData.recallRuns, id))
        if (obsolete.length) await this._db.db.batch(obsolete.map(id => ({ type: 'del', key: `__recall_runs__${id}` })), { sync: true })
      }
      this._recallRuns = {}
      for (const [selfId, runs] of Object.entries(oldData.recallRuns)) {
        this._recallRuns[selfId] = Array.isArray(runs) ? runs : []
        if (this.type === 'level' && this._db) await this._db.set(`__recall_runs__${selfId}`, this._recallRuns[selfId], 0)
      }
    }
    if (oldData.groupInviters && typeof oldData.groupInviters === 'object') {
      if (this._db) {
        const obsolete = Object.keys(this._groupInviters).filter(id => !Object.hasOwn(oldData.groupInviters, id))
        if (obsolete.length) await this._db.db.batch(obsolete.map(id => ({ type: 'del', key: `__group_inviters__${id}` })), { sync: true })
      }
      this._groupInviters = {}
      for (const [selfId, groups] of Object.entries(oldData.groupInviters)) {
        this._groupInviters[selfId] = groups && typeof groups === 'object' ? groups : {}
        if (this.type === 'level' && this._db) await this._db.set(`__group_inviters__${selfId}`, this._groupInviters[selfId], 0)
      }
    }
    if (this.type === 'json') {
      const writes = await Promise.allSettled([
        this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true),
        ...(!this._userDb() ? [
          this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true),
          this._writeJsonAtomic(this._atIdJsonPath(), this._atId, '_atIdWriteQueue', true)
        ] : []),
        this._writeJsonAtomic(this._recallRunsJsonPath(), this._recallRuns, '_recallRunsWriteQueue', true),
        this._writeJsonAtomic(this._groupInvitersJsonPath(), this._groupInviters, '_groupInvitersWriteQueue', true)
      ])
      const failed = writes.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    }
    if (this._db) await markLevelMigration('done')
    const inviteCount = Object.keys(oldData.data || {}).length
    const c2cCount = Object.values(oldData.c2c || {}).reduce((sum, users) => sum + Object.keys(users).length, 0)
    return { inviteCount, c2cCount }
  }

  async _replaceUserTable (table, field, incoming) {
    const db = this._userDb()
    if (db) {
      await this.flushUserRows()
      let deletes = []
      for (const id in this[field]) for (const openid in this[field][id]) {
        if (incoming[id] && Object.hasOwn(incoming[id], openid)) continue
        deletes.push({ type: 'del', key: `row:${table}:${id}:${openid}` })
        if (deletes.length === 128) { await db.batch(deletes); deletes = [] }
      }
      if (deletes.length) await db.batch(deletes)
      for (const id in incoming) await this._writeUserRows(table, id, incoming[id])
    }
    this[field] = incoming
  }

  async flushUserRows () {
    if (this._userRowsTimer) { clearTimeout(this._userRowsTimer); this._userRowsTimer = null }
    while (this._userDb() && (this._userRows.size || this._userRowsWrite)) await this._flushUserRows()
  }

  resumeRecallTasks () { this._stoppingRecallTasks = false }

  async flush () {
    this._stoppingRecallTasks = true
    const checkpoints = Promise.allSettled([...this._recallTasks.values()].map(({ interrupt }) => interrupt()))
    try {
      while (this._storageSwitch) await this._storageSwitch
    } finally {
      const results = await checkpoints
      if (this._maintenanceClosing) this.checkSelection()
      if (!this.selectionUnverified) await this._flushSwitchedData()
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    }
  }

  async _flushBeforeClose () {
    while (this._legacyWrite) await this._legacyWrite
    await this.flushGroupInviteWrites()
    await this.flushUserRows()
    await this._drainRecallRunWrites()
    await this.reconcileRecallDeletions()
    if (this._userRowsTimer) { clearTimeout(this._userRowsTimer); this._userRowsTimer = null }
    this._userRows.clear()
    if (this._c2cSaveTimer) { clearTimeout(this._c2cSaveTimer); this._c2cSaveTimer = null }
    if (this._atIdSaveTimer) { clearTimeout(this._atIdSaveTimer); this._atIdSaveTimer = null }
    if (this.type === 'json' && this._ready) {
      const writes = [
        this._writeJsonAtomic(this._dataJsonPath(), this._data, '_writeQueue', true),
        this._writeJsonAtomic(this._recallRunsJsonPath(), this._recallRuns, '_recallRunsWriteQueue', true),
        this._writeJsonAtomic(this._groupInvitersJsonPath(), this._groupInviters, '_groupInvitersWriteQueue', true)
      ]
      if (!this._jsonUserDb) {
        writes.push(this._writeJsonAtomic(this._c2cJsonPath(), this._c2c, '_c2cWriteQueue', true),
          this._writeJsonAtomic(this._atIdJsonPath(), this._atId, '_atIdWriteQueue', true))
      }
      const results = await Promise.allSettled(writes)
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    }
    while (this._pendingWrites.size) await Promise.allSettled([...this._pendingWrites])
  }

  async _closeHandles () {
    if (this._db) {
      try { await this._db.close() } catch (error) { if (this._maintenanceClosing) throw error }
      this._db = null
    }
    if (this._jsonUserDb) { await this._jsonUserDb.close(); this._jsonUserDb = null }
    this._ready = false
  }

  async close () {
    await this._flushBeforeClose()
    if (this._recallCheckpointTimer) clearTimeout(this._recallCheckpointTimer)
    this._recallCheckpointTimer = null
    await this._closeHandles()
  }
}

const store = new InviteStore()
export default store
