import fs from 'node:fs'
import { hasExistingLevel } from './levelDirectory.js'
import { join } from 'node:path'
import { pluginPath } from './common.js'
import { isKnownQQBotOpenid } from './messageIdentity.js'
import { canMigrateGroups, failedMigration, migrateFullGroups } from './legacyGroups.js'

const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotFullMessage')
const LEVEL_DATA_DIR = join(pluginPath, 'db', 'fullMessage')
const LEVEL_FALLBACK = join(JSON_DATA_DIR, 'level-fallback.json')
const SELECTION_VERSION = join(JSON_DATA_DIR, 'selection-version.json')
const MEMBER_NICKNAME_LIMIT = 20000
const RECORD_CACHE_LIMIT = 20000
const RECORD_ORDER = '__meta__time:'
const RECORD_ORDER_READY = '__meta__time-v1'
const RECORD_BATCH_SIZE = 128
const RECORD_CLEAR_TTL = 120000
const yieldClear = () => new Promise(resolve => typeof setImmediate === 'function' ? setImmediate(resolve) : setTimeout(resolve, 0))
const isMap = value => value && typeof value === 'object' && !Array.isArray(value)
const blackGroupKey = (selfId, groupOpenid, scope) => scope ? JSON.stringify([scope, groupOpenid]) : `${selfId}:${groupOpenid}`
function nicknameOrder (at, event, priorAt, prior) {
  if (Math.floor(at / 1000) === Math.floor(priorAt / 1000) && event?.stream && event.stream === prior?.stream &&
      Number.isSafeInteger(event.seq) && Number.isSafeInteger(prior.seq)) return event.seq - prior.seq
  return at - priorAt
}

function memberNicknameKey (selfId, memberOpenid, scope) {
  const member = typeof memberOpenid === 'string' && /^[a-f\d]{32}$/i.test(memberOpenid) ? memberOpenid.toUpperCase() : memberOpenid
  return scope ? JSON.stringify([scope, member]) : `${selfId}:${member}`
}

function canonicalNicknameKey (key) {
  if (!key.startsWith('[')) return key.replace(/:[a-f\d]{32}$/i, suffix => suffix.toUpperCase())
  try {
    const parts = JSON.parse(key)
    if (Array.isArray(parts) && parts.length === 2 && parts[0]) return memberNicknameKey('', parts[1], parts[0])
  } catch {}
  return key
}
const recordPrefix = (selfId, scope) => selfId ? `${selfId}:${scope === undefined ? '' : `${encodeURIComponent(scope)}:`}` : ''

// Keep the existing pretty-printed bytes for exact readback after a lost
// rename acknowledgement. Only a clear holds a stable, private records object.
function * clearedRecordsJson (records) {
  let chunk = '{', separator = '\n'
  for (const key in records) {
    if (!Object.hasOwn(records, key)) continue
    const value = JSON.stringify(records[key], null, 2).replaceAll('\n', '\n  ')
    chunk += `${separator}  ${JSON.stringify(key)}: ${value}`
    separator = ',\n'
    if (chunk.length >= 65536) { yield chunk; chunk = '' }
  }
  yield chunk + (separator === '\n' ? '}' : '\n}')
}

function recordOrderKey (key, record) {
  const value = record?.last_time
  const number = typeof value === 'number' || /^\d{9,}$/.test(value || '') ? Number(value) : NaN
  const time = Number.isFinite(number) ? Math.trunc(number < 10000000000 ? number * 1000 : number) : Date.parse(value)
  const order = Number.isFinite(time) ? String(8640000000000001n + BigInt(time)).padStart(17, '0') : '00000000000000000'
  return `${RECORD_ORDER}${order}:${key}`
}

async function readLevelValue (db, key, options) {
  try { return await db.get(key, options) } catch (error) {
    if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
  }
}

const legacyFiles = ['records.json', 'meta.json', 'level-fallback.json', 'selection-version.json']

function readSelectionVersion () {
  let text
  try { text = fs.readFileSync(SELECTION_VERSION, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  // A truncated version cannot confirm a previous switch. Keep the original
  // bytes for backup, and only repair the marker once LevelDB is ready.
  try { return JSON.parse(text) } catch { return null }
}

async function legacyFileList (dir) {
  const files = await fs.promises.readdir(dir)
  return legacyFiles.filter(name => files.includes(name))
}

// A failed LevelDB open leaves no committed selector. Compare the actual bytes
// before reusing a completed backup, even if timestamps and sizes match.
async function sameLegacyBackup (dir, files) {
  if ((await legacyFileList(dir)).join() !== files.join()) return false
  const buffer = Buffer.allocUnsafe(64 * 1024)
  for (const name of files) {
    const source = join(JSON_DATA_DIR, name), before = await fs.promises.stat(source)
    const copy = await fs.promises.open(join(dir, name), 'r')
    try {
      if ((await copy.stat()).size !== before.size) return false
      let length = 0
      for await (const chunk of fs.createReadStream(source, { highWaterMark: buffer.length })) {
        const { bytesRead } = await copy.read(buffer, 0, chunk.length, length)
        if (bytesRead !== chunk.length || !chunk.equals(buffer.subarray(0, bytesRead))) return false
        length += bytesRead
      }
      const after = await fs.promises.stat(source)
      if (length !== before.size || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) return false
    } finally { await copy.close() }
  }
  return (await legacyFileList(JSON_DATA_DIR)).join() === files.join()
}

async function backupLegacyJson () {
  const root = join(JSON_DATA_DIR, 'backups')
  let pending
  try {
    const files = await legacyFileList(JSON_DATA_DIR)
    if (!files.includes('records.json') && !files.includes('meta.json')) throw new Error('原 JSON 文件已变动')
    await fs.promises.mkdir(root, { recursive: true })
    const latest = (await fs.promises.readdir(root)).filter(name => /^legacy-json-\d+-[a-z0-9]{6}$/i.test(name)).sort().at(-1)
    if (latest) {
      const backup = join(root, latest)
      if (await sameLegacyBackup(backup, files).catch(() => false)) return backup
    }
    pending = await fs.promises.mkdtemp(join(root, '.pending-'))
    // Copy the original bytes, including incomplete legacy JSON, without loading the records into memory.
    for (const name of files) {
      const source = join(JSON_DATA_DIR, name), target = join(pending, name)
      const before = await fs.promises.stat(source)
      await fs.promises.copyFile(source, target)
      const copy = await fs.promises.open(target, process.platform === 'win32' ? 'r+' : 'r')
      try {
        await copy.sync()
        const after = await fs.promises.stat(source)
        if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size || (await copy.stat()).size !== before.size) {
          throw new Error(`${name} 复制期间发生变动或备份不完整`)
        }
      } finally { await copy.close() }
    }
    if ((await legacyFileList(JSON_DATA_DIR)).join() !== files.join()) throw new Error('原 JSON 文件已变动')
    const backup = join(root, `legacy-json-${Date.now()}-${pending.slice(-6)}`)
    await fs.promises.rename(pending, backup)
    return backup
  } catch (error) {
    if (pending) await fs.promises.rm(pending, { recursive: true, force: true }).catch(() => {})
    throw new Error(`无法核实旧版全量消息 JSON 备份，未切换存储。请检查 ${root} 的写入权限及磁盘空间。${error.message}`, { cause: error })
  }
}

class FullMessageStore {
  constructor () {
    this.type = 'json'
    this.records = {}
    this.meta = {
      recordStartTime: '',
      recordStartTimes: {},
      botNicknames: {},
      memberNicknames: {},
      blackGroups: {}
    }
    this._db = null
    this._saveTimer = null
    this._metaSaveTimer = null
    this._jsonWriteQueue = Promise.resolve()
    this._metaWriteQueue = Promise.resolve()
    this._writeSeq = 0
    this._ready = false
    this._botNicknameOrder = new WeakMap()
    this._memberNicknameOrder = new Map()
    this._legacyNicknameKeys = new Map()
    this._recordKeys = new Set()
    this._recordClearPlans = new Map()
    this._recordClearTimes = new Map()
    this._recordCacheOrder = new Map()
    this._recordUpdates = new Map()
    this._unverifiedRecordUpdates = new Map()
    this._unverifiedRecordClear = null
    this._metaOperations = Promise.resolve()
    this._unverifiedBlackGroups = false
    this._unverifiedStartTime = null
    this._switching = null
    this._unverifiedBackendSelection = false
  }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init (type = 'json', { switching = false } = {}) {
    if (this._maintenanceClosing || this._sealed) throw Error('全量消息存储已关闭')
    if (type !== 'json' && type !== 'level') throw new Error('fullMessageDB 仅支持 json 或 level')
    if (this._ready && (!switching || this.type === type)) return
    if (this._ready) await this.close()

    this.type = type
    this.records = {}
    this.meta = {
      recordStartTime: '',
      recordStartTimes: {},
      botNicknames: {},
      memberNicknames: {},
      blackGroups: {}
    }
    this._memberNicknameOrder.clear()
    this._legacyNicknameKeys.clear()
    this._recordKeys.clear()
    this._recordClearPlans.clear()
    this._recordClearTimes.clear()
    this._recordCacheOrder.clear()
    this._unverifiedRecordUpdates.clear()
    this._unverifiedRecordClear = null
    this._unverifiedBlackGroups = false
    this._unverifiedStartTime = null
    this._unverifiedBackendSelection = false

    // The selector is committed after copying and saving YAML. Changing YAML
    // alone must never open the other backend, including on a cold start.
    let fallback, legacyBackup
    if (!switching) {
      try { fallback = JSON.parse(fs.readFileSync(LEVEL_FALLBACK, 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      if (fallback !== undefined && fallback !== true && fallback !== 'level') throw new Error('全量消息切换标记无效')
      if (fallback === true && !fs.existsSync(this._metaJsonPath())) throw new Error('全量消息 JSON 回退元数据不可用')
    }
    const existing = fallback !== true && (!switching || type === 'level') && hasExistingLevel(LEVEL_DATA_DIR)
    if (fallback === 'level' && !existing) throw new Error('已切换的全量消息 LevelDB 不可用')
    const version = existing ? readSelectionVersion() : undefined
    if (!switching) {
      const hasJson = fs.existsSync(this._metaJsonPath()) || fs.existsSync(this._jsonPath())
      // Older versions only updated the selector when switching TO LevelDB.
      // With both stores on disk a legacy "level" can be stale after a return to JSON.
      const confirmedLevel = fallback === 'level' && (version === 2 || (version === undefined && type === 'level'))
      if (existing && hasJson && !confirmedLevel) legacyBackup = await backupLegacyJson()
      if (existing) this.type = 'level'
      else if (fallback === true || hasJson) this.type = 'json'
    }
    if (this.type === 'level') {
      const marker = join(LEVEL_DATA_DIR, 'CURRENT')
      let opened = false
      try {
        const { default: Level } = await import('./level.js')
        fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
        this._db = new Level(LEVEL_DATA_DIR)
        await this._db.open({ cleanup: false })
        opened = true
        const meta = await readLevelValue(this._db.db, '__meta__')
        const normalized = meta !== undefined && this._loadMeta(meta)
        await this._initRecordOrder()
        if (!switching) this._recoverRecordClearTimes()
        if (version !== 2) {
          fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
          await this._writeJsonAtomic(SELECTION_VERSION, 2, '_metaWriteQueue', true)
        }
        if (!switching && fallback === undefined) await this._writeBackendMarker('level')
        if (legacyBackup) logger.info(`[QQBot-Plugin] 旧版全量消息双库并存，JSON 已备份至 ${legacyBackup}，已选用现有 LevelDB。原 JSON 保留，两库未合并。`)
        if (normalized) this._scheduleMetaSave()
      } catch (err) {
        if (this._db) { try { await this._db.close() } catch {} this._db = null }
        if (switching || opened || existing || fs.existsSync(marker) || err.code === 'QQBOT_LEVEL_INCOMPLETE') throw err
        logger.error('[QQBot-Plugin] fullMessageStore LevelDB init failed, fallback to json:', err.message)
        this.type = 'json'
      }
    }

    if (this.type === 'json') {
      fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
      // An explicit migration replaces both target files from the active store.
      if (!switching) this._loadJson()
      const normalized = !switching && this._loadMetaJson()
      this._recordKeys = new Set(Object.keys(this.records))
      if (!switching) this._recoverRecordClearTimes()
      if (!switching && fallback === undefined) {
        await this._writeMeta(undefined, true)
        await this._writeBackendMarker(true)
      }
      if (normalized) this._scheduleMetaSave()
    }

    this._selectionMismatch = this.type !== type
    this._ready = true
  }

  _jsonPath () {
    return join(JSON_DATA_DIR, 'records.json')
  }

  _metaJsonPath () {
    return join(JSON_DATA_DIR, 'meta.json')
  }

  _recordClearPath () {
    return join(JSON_DATA_DIR, `record-clear-${this.type}.json`)
  }

  _recoverRecordClearTimes () {
    let pending
    try { pending = JSON.parse(fs.readFileSync(this._recordClearPath(), 'utf8')) } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    // An empty scope can be freshly enabled. Only a recorded clear of this
    // exact period, followed by the loss of its last group, retires its time.
    if (!isMap(pending)) throw new Error('全量清空记录格式无效')
    for (const [scope, entry] of Object.entries(pending)) {
      const { selfId, time } = entry
      if (!selfId || !scope || (!time && !entry.pendingMigration) || this.getStartTime(selfId, scope) !== time || this.getRecordCount(selfId, scope)) continue
      this._recordClearTimes.set(scope, entry)
      this._deferStartTimeClear(scope)
    }
  }

  _loadJson () {
    try {
      const data = JSON.parse(fs.readFileSync(this._jsonPath(), 'utf-8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('全量消息记录 JSON 格式无效')
      // Older YAML imports could persist null entries. Exclude them before
      // building the key index, checking for missing rows or migrating.
      for (const key of Object.keys(data)) if (!isMap(data[key])) delete data[key]
      this.records = data
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  _loadMetaJson () {
    try {
      return this._loadMeta(JSON.parse(fs.readFileSync(this._metaJsonPath(), 'utf-8')))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  _loadMeta (data) {
    if (!isMap(data) || (Object.hasOwn(data, 'blackGroups') && !isMap(data.blackGroups))) throw new Error('全量消息元数据格式无效')
    this.meta = { ...this.meta, ...data }
    return this._rebuildMemberNicknameOrder()
  }

  _rebuildMemberNicknameOrder () {
    let changed = false
    const names = new Map()
    this._legacyNicknameKeys.clear()
    const time = row => Number(row?.event_at) || Date.parse(row?.updated_at) || 0
    for (const [key, row] of Object.entries(this.meta.memberNicknames || {})) {
      const canonical = canonicalNicknameKey(key)
      if (!key.startsWith('[')) {
        // Resolve old spelling aliases for reads without rewriting the source.
        names.set(key, row)
        const prior = names.get(this._legacyNicknameKeys.get(canonical))
        if (!prior || nicknameOrder(time(row), row?.message_event, time(prior), prior.message_event) >= 0) this._legacyNicknameKeys.set(canonical, key)
        continue
      }
      if (canonical !== key) changed = true
      const prior = names.get(canonical)
      if (prior && nicknameOrder(time(row), row.message_event, time(prior), prior.message_event) < 0) continue
      names.delete(canonical)
      names.set(canonical, row)
    }
    if (changed) this.meta.memberNicknames = Object.fromEntries(names)
    // The original names and their one-time copies are bounded by the old
    // store. They must not evict active names when both formats coexist.
    this._memberNicknameOrder = new Map()
    for (const [key, row] of names) {
      if (key.startsWith('[') && !row?.legacy_source) this._memberNicknameOrder.set(key, true)
    }
    while (this._memberNicknameOrder.size > MEMBER_NICKNAME_LIMIT) {
      const oldest = this._memberNicknameOrder.keys().next().value
      this._memberNicknameOrder.delete(oldest)
      delete this.meta.memberNicknames[oldest]
      changed = true
    }
    return changed
  }

  async _initRecordOrder () {
    const db = this._db.db
    const ready = await readLevelValue(db, RECORD_ORDER_READY) === true
    let invalid = false
    let ops = []
    const enqueue = async op => {
      ops.push(op)
      if (ops.length === RECORD_BATCH_SIZE) {
        await db.batch(ops, { sync: true })
        ops = []
        await new Promise(resolve => setImmediate(resolve))
      }
    }
    // The old ready marker only certifies that the index was built. It can
    // include arrays and scalars. Retain their source rows for inspection.
    for await (const [rawKey, value] of db.iterator()) {
      const key = String(rawKey)
      if (key.startsWith('__meta__')) continue
      if (!isMap(value)) { invalid = true; continue }
      this._recordKeys.add(key)
      if (!ready) await enqueue({ type: 'put', key: recordOrderKey(key, value), value: key })
    }
    if (invalid) {
      for await (const [order, key] of db.iterator({ gte: RECORD_ORDER, lt: `${RECORD_ORDER}\uffff` })) {
        if (String(order).startsWith(RECORD_ORDER) && !this._recordKeys.has(key)) await enqueue({ type: 'del', key: order })
      }
    }
    if (!ready) ops.push({ type: 'put', key: RECORD_ORDER_READY, value: true })
    if (ops.length) await db.batch(ops, { sync: true })
  }

  _scheduleJsonSave (delay = 1000) {
    if (this._maintenanceClosing || this._sealed) return
    if (this._saveTimer) return
    this._saveTimer = setTimeout(async () => {
      this._saveTimer = null
      try {
        while (this._switching || this._unverifiedRecordClear) await (this._switching || this._reconcileRecordClear())
        if (this._maintenanceClosing || this._sealed) return
        if (this.type === 'json') {
          this._checkBackendSelection()
          await this._writeJsonAtomic(this._jsonPath(), () => this.records, '_jsonWriteQueue', true)
        }
      } catch (error) {
        logger.error('[QQBot-Plugin] fullMessageStore record save error:', error.message)
        if (this._ready) this._scheduleJsonSave(5000)
      }
    }, delay)
  }

  _scheduleMetaSave (delay = 1000) {
    if (this._maintenanceClosing || this._sealed) return
    if (this._metaSaveTimer) return
    this._metaSaveTimer = setTimeout(async () => {
      this._metaSaveTimer = null
      await this._writeMeta().catch(error => {
        logger.error('[QQBot-Plugin] fullMessageStore meta save error:', error)
        if (this._ready) this._scheduleMetaSave(5000)
      })
    }, delay)
  }

  _scheduleMemberNicknameFlush () {
    return this._scheduleMetaSave()
  }

  _queueMeta (operation) {
    const next = this._metaOperations.catch(() => {}).then(operation)
    this._metaOperations = next
    return next
  }

  async _readMeta () {
    const saved = this._db ? await readLevelValue(this._db.db, '__meta__') : await fs.promises.readFile(this._metaJsonPath(), 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (saved !== undefined && (!isMap(saved) || (Object.hasOwn(saved, 'blackGroups') && !isMap(saved.blackGroups)))) throw new Error('全量消息元数据暂时无法核实')
    return saved
  }

  async _reconcileBlackGroups () {
    if (!this._unverifiedBlackGroups) return
    const saved = await this._readMeta()
    this.meta.blackGroups = saved?.blackGroups || {}
    if (saved?.legacyGroups) this.meta.legacyGroups = saved.legacyGroups
    this._unverifiedBlackGroups = false
  }

  reconcileBlacklist () {
    if (this._unverifiedBlackGroups) return this._queueMeta(() => this._reconcileBlackGroups())
  }

  reconcileStatus () {
    return this._queueMeta(async () => {
      await this._reconcileBlackGroups()
      await this._reconcileStartTime()
    })
  }

  async _reconcileStartTime () {
    const pending = this._unverifiedStartTime
    if (!pending) return
    const { key, time } = pending
    const saved = await this._readMeta()
    const times = saved?.recordStartTimes
    if (times !== undefined && !isMap(times)) throw new Error('全量消息开始时间暂时无法核实')
    this._unverifiedStartTime = null
    if (key && times?.[key] === time && saved?.legacyGroups?.[key]?.recordsCleared === pending.recordsCleared) {
      this.meta.recordStartTimes = { ...this.meta.recordStartTimes, [key]: time }
      if (saved?.legacyGroups) this.meta.legacyGroups = saved.legacyGroups
      return true
    }
    if (!key && saved?.recordStartTime === time && (time || (times && !Object.keys(times).length))) {
      this.meta.recordStartTime = time
      if (!time) this.meta.recordStartTimes = times
      return true
    }
    return false
  }

  _writeMeta (data = () => this.meta, durable = false, { blacklist = false, recordRemoval = false, checkCurrent, startTime } = {}) {
    return this._queueMeta(async () => {
      this._checkBackendSelection()
      await this._reconcileBlackGroups()
      await this._reconcileStartTime()
      checkCurrent?.()
      const staged = blacklist || recordRemoval || startTime !== undefined
      const snapshot = staged ? data() : null
      if (staged && !snapshot) return false
      const readSnapshot = staged ? () => snapshot : data
      let started = false
      const beforeWrite = () => { checkCurrent?.(); started = true }
      try {
        if (!this._db) await this._writeJsonAtomic(this._metaJsonPath(), readSnapshot, '_metaWriteQueue', durable, beforeWrite)
        else {
          beforeWrite()
          await this._db.db.put('__meta__', readSnapshot(), durable ? { sync: true } : undefined)
        }
      } catch (error) {
        if (!started) throw error
        if (startTime !== undefined) {
          const time = startTime ? snapshot.recordStartTimes[startTime] : snapshot.recordStartTime
          this._unverifiedStartTime = { key: startTime, time, recordsCleared: snapshot.legacyGroups?.[startTime]?.recordsCleared }
          if (!await this._reconcileStartTime()) throw error
          return true
        }
        if (!blacklist) throw error
        this._unverifiedBlackGroups = true
        // A possible addition still blocks and a possible deletion does not unblock.
        this.meta.blackGroups = { ...this.meta.blackGroups, ...snapshot.blackGroups }
        await this._reconcileBlackGroups()
        if (JSON.stringify(this.meta.blackGroups) !== JSON.stringify(snapshot.blackGroups)) throw error
      }
      if (blacklist) this.meta.blackGroups = snapshot.blackGroups
      if (staged && snapshot.legacyGroups) this.meta.legacyGroups = snapshot.legacyGroups
      if (startTime !== undefined) {
        this.meta.recordStartTime = snapshot.recordStartTime
        this.meta.recordStartTimes = snapshot.recordStartTimes
      }
      return true
    })
  }

  _writeJsonAtomic (file, data, queueKey, durable = false, beforeRename, streamRecords = false) {
    this[queueKey] = this[queueKey]
      .catch(() => {})
      .then(async () => {
        if (this._sealed) throw Error('全量消息存储已关闭')
        const tmp = `${file}.${process.pid}.${Date.now()}.${++this._writeSeq}.tmp`
        const lock = `${file}.lock`
        let lockHandle = null
        try {
          lockHandle = await this._acquireFileLock(lock)
          const snapshot = typeof data === 'function' ? data() : data
          const payload = streamRecords ? clearedRecordsJson(snapshot) : JSON.stringify(snapshot, null, 2)
          await fs.promises.writeFile(tmp, payload, { encoding: 'utf8', flush: durable })
          if (this._sealed) throw Error('全量消息存储已关闭')
          beforeRename?.()
          await fs.promises.rename(tmp, file)
        } catch (err) {
          try { await fs.promises.unlink(tmp) } catch {}
          throw err
        } finally {
          if (lockHandle) {
            try { await lockHandle.close() } catch {}
            try { await fs.promises.unlink(lock) } catch {}
          }
        }
      })
    return this[queueKey]
  }

  async _acquireFileLock (lockFile, retry = 50, delayMs = 100) {
    for (let i = 0; i < retry; i++) {
      try {
        return await fs.promises.open(lockFile, 'wx')
      } catch (err) {
        if (err.code !== 'EEXIST' || i === retry - 1) throw err
        try {
          const stat = await fs.promises.stat(lockFile)
          if (Date.now() - stat.mtimeMs > 30000) {
            await fs.promises.unlink(lockFile)
            continue
          }
        } catch {}
        await new Promise(resolve => setTimeout(resolve, delayMs))
      }
    }
  }

  async saveMeta () {
    this._scheduleMetaSave()
  }

  setRecord (key, value) {
    return this.updateRecord(key, () => value)
  }

  async updateRecord (key, change, startTimeKey = '', isRecording = () => true) {
    while (this._switching) await this._switching
    this._checkBackendSelection()
    key = String(key)
    const update = (this._recordUpdates.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
      const previous = await this.getRecordAsync(key)
      if (!isRecording()) return false
      const value = change(previous)
      if (startTimeKey && (isMap(value) || previous) &&
          (!this.meta.recordStartTimes?.[startTimeKey] || this._unverifiedStartTime)) {
        // Persist the start time before exposing a first durable record. An
        // interrupted process must not depend on the deferred metadata timer.
        await this._saveStartTime(startTimeKey, isRecording)
      }
      if (!isMap(value) || !isRecording()) return false
      if (this._db) {
        const db = this._db.db
        try { await db.batch(this._recordOps(key, previous, value)) } catch (error) {
          this._unverifiedRecordUpdates.set(key, { previous, value })
          const saved = await this._reconcileRecordUpdate(key)
          if (JSON.stringify(saved) !== JSON.stringify(value)) throw error
        }
      }
      this._cacheRecord(key, value)
      this._recordKeys.add(key)
      if (!this._db) this._scheduleJsonSave()
      return true
    })
    this._recordUpdates.set(key, update)
    try { return await update } finally { if (this._recordUpdates.get(key) === update) this._recordUpdates.delete(key) }
  }

  _recordOps (key, previous, value) {
    const operations = []
    if (previous) operations.push({ type: 'del', key: recordOrderKey(key, previous) })
    if (value) operations.push({ type: 'put', key, value }, { type: 'put', key: recordOrderKey(key, value), value: key })
    else operations.push({ type: 'del', key })
    return operations
  }

  getRecord (key) {
    key = String(key)
    if (this._unverifiedRecordClear?.includes(key) || this._unverifiedRecordUpdates.has(key)) return null
    if (this.records[key]) return this.records[key]
    if (!this._recordKeys.has(key)) return null
    const split = key.indexOf(':')
    return { self_id: split > 0 ? key.slice(0, split) : '', group_openid: split > 0 ? key.slice(split + 1) : '', _lazy: true }
  }

  _cacheRecord (key, value, changed = true) {
    if (!value) return null
    // 仅回读证实写入未生效时，保留预览资格。同值重写仍按更新处理。
    if (changed) this._recordClearPlans.get(value.account_scope)?.keys.delete(key)
    delete this.records[key]
    this.records[key] = value
    if (this.type !== 'level') return value
    this._recordCacheOrder.delete(key)
    this._recordCacheOrder.set(key, true)
    while (this._recordCacheOrder.size > RECORD_CACHE_LIMIT) {
      const oldest = this._recordCacheOrder.keys().next().value
      this._recordCacheOrder.delete(oldest)
      delete this.records[oldest]
    }
    return value
  }

  async getRecordAsync (key) {
    if (this._unverifiedRecordClear) await this._reconcileRecordClear()
    key = String(key)
    if (this._unverifiedRecordUpdates.has(key)) return await this._reconcileRecordUpdate(key) ?? null
    const cached = this.records[key]
    if (cached) return cached
    if (this.type !== 'level' || !this._db) return null
    const value = await readLevelValue(this._db.db, key)
    return isMap(value) ? value : null
  }

  hasRecord (key) {
    key = String(key)
    return this._recordKeys.has(key) && !this._unverifiedRecordClear?.includes(key) && !this._unverifiedRecordUpdates.has(key)
  }

  async getAnyRecord (selfId = '', scope) {
    if (this._unverifiedRecordClear) await this._reconcileRecordClear()
    const prefix = recordPrefix(selfId, scope)
    await this._reconcileRecordUpdates(prefix)
    if (this.type !== 'level' || !this._db) {
      return Object.values(this.records).find(item => (!selfId || item.self_id === selfId) && (scope === undefined || item.account_scope === scope)) || null
    }
    for (const key of this._recordKeys) {
      if (!key.startsWith(prefix)) continue
      const value = await this.getRecordAsync(key)
      if (value) return value
    }
    return null
  }

  async getRecordGroupOpenids (selfId, scope) {
    if (!selfId || !scope) return []
    while (this._switching) await this._switching
    if (this._unverifiedRecordClear) await this._reconcileRecordClear()
    const prefix = recordPrefix(selfId, scope)
    await this._reconcileRecordUpdates(prefix)
    const groups = new Set()
    if (this._db) {
      // The key index covers cold records beyond the bounded LevelDB cache.
      for (const key of this._recordKeys) {
        if (key.startsWith(prefix) && this.hasRecord(key)) groups.add(key.slice(prefix.length))
      }
    } else {
      for (const item of Object.values(this.records)) {
        if (item?.self_id === selfId && item.account_scope === scope) groups.add(item.group_openid)
      }
    }
    return [...groups].filter(Boolean)
  }

  async getRecordsPage (selfId = '', page = 1, pageSize = 20, scope) {
    while (this._switching) await this._switching
    if (this._unverifiedRecordClear) await this._reconcileRecordClear()
    const prefix = recordPrefix(selfId, scope)
    await this._reconcileRecordUpdates(prefix)
    const size = Math.max(1, Math.floor(Number(pageSize)) || 20)
    const requestedPage = Math.max(1, Math.floor(Number(page)) || 1)
    const db = this._db?.db
    const records = db ? null : Object.entries(this.records).filter(([, value]) => value && (!selfId || value.self_id === selfId) && (scope === undefined || value.account_scope === scope))
    const total = db ? this._countRecordKeys(selfId, scope) : records.length
    const pageCount = Math.max(1, Math.ceil(total / size))
    const current = Math.min(pageCount, requestedPage), start = (current - 1) * size
    if (!db) {
      const byTime = records.map(([key, record]) => ({ order: recordOrderKey(key, record), record }))
      byTime.sort((a, b) => a.order < b.order ? 1 : a.order > b.order ? -1 : 0)
      return { list: byTime.slice(start, start + size).map(({ record }) => record), total, page: current, pageCount }
    }
    const snapshot = total && db.supports?.explicitSnapshots ? db.snapshot() : null
    const options = snapshot ? { snapshot } : {}
    try {
      // Older backends only snapshot the iterator. Rescan once if a record
      // moved between the index read and the point lookup.
      for (let attempt = 0; ; attempt++) {
        const list = []
        let skipped = 0, moved = false
        if (total) for await (const [order, key] of db.iterator({ ...options, gte: RECORD_ORDER, lt: `${RECORD_ORDER}\uffff`, reverse: true })) {
          if (!key.startsWith(prefix)) continue
          if (skipped < start) { skipped++; continue }
          const value = await readLevelValue(db, key, options)
          if (isMap(value) && recordOrderKey(key, value) === order) list.push(value)
          else if (!snapshot && !attempt) { moved = true; break }
          if (list.length >= size) break
        }
        if (!moved) return { list, total, page: current, pageCount }
      }
    } finally {
      await snapshot?.close()
    }
  }

  async getAllRecords () {
    if (this.type !== 'level' || !this._db) return { ...this.records }
    const records = {}
    for await (const [key, value] of this._db.db.iterator()) {
      if (!String(key).startsWith('__meta__') && isMap(value)) records[String(key)] = value
    }
    return records
  }

  getRecords () {
    return this.records
  }

  _countRecordKeys (selfId = '', scope) {
    if (!selfId && !this._unverifiedRecordClear && !this._unverifiedRecordUpdates.size) return this._recordKeys.size
    const prefix = recordPrefix(selfId, scope)
    let count = 0
    for (const key of this._recordKeys) if (key.startsWith(prefix) && this.hasRecord(key)) count++
    return count
  }

  getRecordCount (selfId = '', scope) {
    if (this.type === 'level') {
      return this._countRecordKeys(selfId, scope)
    }
    let count = 0
    for (const key of this._recordKeys) {
      const item = this.records[key]
      if (!this._unverifiedRecordClear?.includes(key) && (!selfId || item.self_id === selfId) &&
          (scope === undefined || item.account_scope === scope)) count++
    }
    return count
  }

  async verifiedRecordCount (selfId, scope) {
    if (this._unverifiedRecordClear) await this._reconcileRecordClear()
    await this._reconcileRecordUpdates(recordPrefix(selfId, scope))
    return this.getRecordCount(selfId, scope)
  }

  getStartTime (selfId = '', scope) {
    if (scope !== undefined) return this.meta.recordStartTimes?.[scope] || ''
    return selfId ? (this.meta.recordStartTimes?.[selfId] ?? this.meta.recordStartTime) || '' : this.meta.recordStartTime || ''
  }

  getMeta () {
    return {
      recordStartTime: this.meta.recordStartTime || '',
      recordStartTimes: { ...(this.meta.recordStartTimes || {}) },
      botNicknames: { ...(this.meta.botNicknames || {}) },
      memberNicknames: { ...(this.meta.memberNicknames || {}) },
      blackGroups: { ...(this.meta.blackGroups || {}) }
    }
  }

  getBotNickname (selfId = '', scope) {
    const key = scope ?? selfId
    return key ? this.meta.botNicknames?.[key] || '' : ''
  }

  // Profile displays and strict-mention settings both query /users/@me.
  // Only a confirmed newer result displaces the earlier request or cache.
  beginBotNicknameRequest (bot) {
    const order = this._botNicknameOrder.get(bot) || { started: 0, confirmed: 0 }
    this._botNicknameOrder.set(bot, order)
    const serial = ++order.started
    return {
      current: () => serial >= order.confirmed,
      accept (name) { order.confirmed = serial; bot._qqbotNickname = name }
    }
  }

  async setBotNickname (selfId = '', nickname = '', { scope, checkCurrent, request } = {}) {
    while (this._switching) await this._switching
    this._checkBackendSelection()
    checkCurrent?.()
    const key = scope ?? selfId
    if (!key || !nickname || request?.current() === false) return false
    request?.accept(nickname)
    if (!this.meta.botNicknames || typeof this.meta.botNicknames !== 'object') this.meta.botNicknames = {}
    if (this.meta.botNicknames[key] === nickname) return false
    this.meta.botNicknames[key] = nickname
    await this.saveMeta()
    return true
  }

  getMemberNickname (selfId = '', memberOpenid = '', scope) {
    if (!selfId || !memberOpenid) return ''
    const key = memberNicknameKey(selfId, memberOpenid, scope)
    return this.meta.memberNicknames?.[this._legacyNicknameKeys.get(key) || key]?.nickname || ''
  }

  async setMemberNickname (selfId = '', memberOpenid = '', nickname = '', extra = {}) {
    if (!selfId || !isKnownQQBotOpenid(memberOpenid) || !nickname) return false
    while (this._switching) await this._switching
    this._checkBackendSelection()
    if (!this.meta.memberNicknames || typeof this.meta.memberNicknames !== 'object') this.meta.memberNicknames = {}
    const canonical = memberNicknameKey(selfId, memberOpenid, extra.scope)
    const key = this._legacyNicknameKeys.get(canonical) || canonical
    const current = this.meta.memberNicknames[key]
    if (Number.isFinite(extra.at) && nicknameOrder(extra.at, extra.messageEvent, current?.event_at || 0, current?.message_event) < 0) return false
    if (current?.nickname === nickname && current.role === extra.role && current.group_openid === extra.group_openid && current.event_at === extra.at &&
        current.message_event?.stream === extra.messageEvent?.stream && current.message_event?.seq === extra.messageEvent?.seq) return false
    if (current) {
      delete this.meta.memberNicknames[key]
      this._memberNicknameOrder.delete(key)
    }
    this.meta.memberNicknames[key] = {
      nickname,
      role: extra.role || current?.role || '',
      group_openid: extra.group_openid || current?.group_openid || '',
      event_at: extra.at ?? current?.event_at,
      ...(extra.messageEvent && { message_event: extra.messageEvent }),
      updated_at: new Date().toISOString()
    }
    this._memberNicknameOrder.set(key, true)
    while (this._memberNicknameOrder.size > MEMBER_NICKNAME_LIMIT) {
      const oldest = this._memberNicknameOrder.keys().next().value
      this._memberNicknameOrder.delete(oldest)
      delete this.meta.memberNicknames[oldest]
    }
    this._scheduleMetaSave()
    return true
  }

  getBlackGroups (selfId = '', scope = '') {
    if (!this.meta.blackGroups || typeof this.meta.blackGroups !== 'object') this.meta.blackGroups = {}
    return Object.entries(this.meta.blackGroups)
      .filter(([key, value]) => (value?.account_scope || '') === scope && (!selfId || (scope ? value.self_id === selfId : key.startsWith(`${selfId}:`))))
      .map(([key, value]) => ({
        self_id: value.self_id || key.split(':')[0],
        group_openid: value.group_openid || key.slice(String(value.self_id || key.split(':')[0]).length + 1),
        time: value.time || ''
      }))
  }

  isBlackGroup (selfId = '', groupOpenid = '', scope = '') {
    if (!selfId || !groupOpenid) return false
    return Boolean(this.meta.blackGroups?.[blackGroupKey(selfId, groupOpenid, scope)])
  }

  async addBlackGroup (selfId = '', groupOpenid = '', options) {
    return this._setBlackGroup(selfId, groupOpenid, true, options)
  }

  async removeBlackGroup (selfId = '', groupOpenid = '', options) {
    return this._setBlackGroup(selfId, groupOpenid, false, options)
  }

  async _setBlackGroup (selfId, groupOpenid, blocked, { scope = '', checkCurrent, prefixedOpenid } = {}) {
    if (!selfId || !groupOpenid) return false
    while (this._switching) await this._switching
    return this._writeMeta(() => {
      const legacy = prefixedOpenid && this.isBlackGroup(selfId, prefixedOpenid, scope)
      if (!legacy && this.isBlackGroup(selfId, groupOpenid, scope) === blocked) return null
      const key = blackGroupKey(selfId, groupOpenid, scope), blackGroups = { ...this.meta.blackGroups }
      if (legacy) delete blackGroups[blackGroupKey(selfId, prefixedOpenid, scope)]
      if (blocked) blackGroups[key] ||= { self_id: selfId, group_openid: groupOpenid, ...(scope && { account_scope: scope }), time: new Date().toISOString() }
      else delete blackGroups[key]
      const next = { ...this.meta, blackGroups }
      const prior = this.meta.legacyGroups?.[scope]
      if (!blocked && prior && prior.status !== 'completed' && !prior.metaCopied) {
        const removedBlackGroups = { ...prior.removedBlackGroups, [key]: true }
        next.legacyGroups = { ...this.meta.legacyGroups, [scope]: { ...prior, removedBlackGroups } }
      }
      return next
    }, true, { blacklist: true, checkCurrent })
  }

  async ensureStartTime (selfId = '', scope, isCurrent = () => true) {
    while (this._switching) await this._switching
    return this._saveStartTime(scope ?? selfId, isCurrent)
  }

  _saveStartTime (key, isCurrent) {
    const checkCurrent = () => {
      if (!isCurrent()) throw Object.assign(new Error('全量消息记录已关闭'), { code: 'QQBOT_RECORDING_STOPPED' })
    }
    return this._writeMeta(() => {
      if (key ? this.meta.recordStartTimes?.[key] : this.meta.recordStartTime) return null
      const time = new Date().toISOString()
      if (!key) return { ...this.meta, recordStartTime: time }
      const next = { ...this.meta, recordStartTimes: { ...this.meta.recordStartTimes, [key]: time } }
      // Re-enabling must not erase an old, ambiguous clear marker before migration.
      const prior = this.meta.legacyGroups?.[key]
      if (this.meta.recordStartTimes?.[key] === '' && prior?.recordsCleared == null && prior?.status !== 'completed' && String(key).startsWith('[')) {
        next.legacyGroups = { ...this.meta.legacyGroups, [key]: { status: 'waiting', ...prior, recordsCleared: true } }
      }
      return next
    }, true, { checkCurrent, startTime: key }).catch(error => {
      if (error.code !== 'QQBOT_RECORDING_STOPPED') throw error
      return false
    })
  }

  async clearStartTime (selfId = '', scope, checkCurrent) {
    while (this._switching) await this._switching
    return this._clearStartTime(selfId, scope, checkCurrent)
  }

  async _clearStartTime (selfId, scope, checkCurrent, clearingRecords = false) {
    const key = scope ?? selfId
    return this._writeMeta(() => {
      if (!key) return { ...this.meta, recordStartTime: '', recordStartTimes: {} }
      // An interrupted migration can have published records before their
      // start time. Persist the clear even in that interval.
      const prior = this.meta.legacyGroups?.[scope]
      const pending = scope && (prior?.status !== 'completed' || (clearingRecords && this.needsLegacyReview(prior)))
      if (!this.getStartTime(selfId, scope) && !pending) return null
      const next = { ...this.meta, recordStartTimes: { ...this.meta.recordStartTimes, [key]: '' } }
      // The timestamp describes the current recording period only. Remember
      // why it is empty even when the migration worker has not started yet.
      if (pending) {
        const recordsCleared = clearingRecords || (prior?.recordsCleared ?? this.meta.recordStartTimes?.[scope] === '')
        next.legacyGroups = { ...this.meta.legacyGroups, [scope]: { status: 'waiting', ...prior, recordsCleared } }
        if (recordsCleared) delete next.legacyGroups[scope].removedRecords
      }
      return next
    }, true, { checkCurrent, startTime: key })
  }

  async _withRecordWriteLock (run) {
    while (this._switching) await this._switching
    this._checkBackendSelection()
    const { promise, resolve } = Promise.withResolvers()
    this._switching = promise
    try {
      await Promise.allSettled(this._recordUpdates.values())
      return await run()
    } finally {
      this._switching = null
      resolve()
    }
  }

  _withRecordClearLock (selfId, scope, checkCurrent, run, preview = false) {
    return this._withRecordWriteLock(async () => {
      checkCurrent?.()
      const prefix = recordPrefix(selfId, scope)
      if (this._unverifiedRecordClear) await this._reconcileRecordClear()
      await this._reconcileRecordUpdates(prefix)
      const keys = preview ? new Set() : null
      let total = 0, scanned = 0
      for (const key of this._recordKeys) {
        if (++scanned % 1024 === 0) { await yieldClear(); checkCurrent?.() }
        if (this._db ? !key.startsWith(prefix) : ((selfId && this.records[key].self_id !== selfId) ||
            (scope !== undefined && this.records[key].account_scope !== scope))) continue
        total++
        if (keys && key.startsWith(prefix)) keys.add(key)
      }
      return run(total, keys)
    })
  }

  async planRecordClear (selfId, scope) {
    if (!selfId || !scope) throw new Error('无法确定全量记录清空范围')
    return this._withRecordClearLock(selfId, scope, null, (_, keys) => {
      const snapshot = { total: keys.size, expires: Date.now() + RECORD_CLEAR_TTL }
      clearTimeout(this._recordClearPlans.get(scope)?.timer)
      const timer = setTimeout(() => {
        if (this._recordClearPlans.get(scope)?.snapshot === snapshot) this._recordClearPlans.delete(scope)
      }, RECORD_CLEAR_TTL)
      timer.unref?.()
      this._recordClearPlans.set(scope, { snapshot, keys, timer })
      return snapshot
    }, true)
  }

  async _rememberLegacyRemovals (selfId, scope, selected, checkCurrent) {
    const prior = this.meta.legacyGroups?.[scope]
    if (!scope || prior?.recordsCleared || prior?.metaCopied || (prior?.status === 'completed' && !this.needsLegacyReview(prior))) return
    // A preview can leave newer rows in place, so no timestamp will be
    // cleared. Journal only the selected rows with an unscoped counterpart
    // before the first delete batch, including interrupted clears.
    const prefix = recordPrefix(selfId, scope), removed = {}
    let scanned = 0, found = false
    for (const key of selected || this._recordKeys) {
      if (++scanned % 1024 === 0) { await yieldClear(); checkCurrent?.() }
      if (key.startsWith(prefix) && this._recordKeys.has(`${selfId}:${key.slice(prefix.length)}`)) {
        removed[key] = true
        found = true
      }
    }
    if (!found) return
    await this._writeMeta(() => {
      const progress = this.meta.legacyGroups?.[scope]
      const removedRecords = { ...progress?.removedRecords, ...removed }
      return { ...this.meta, legacyGroups: { ...this.meta.legacyGroups, [scope]: { status: 'waiting', ...progress, removedRecords } } }
    }, true, { recordRemoval: true, checkCurrent })
  }

  async clearRecords (selfId = '', { scope, checkCurrent, progress = {}, snapshot } = {}) {
    return this._withRecordClearLock(selfId, scope, checkCurrent, async total => {
      const plan = this._recordClearPlans.get(scope)
      if (snapshot && (plan?.snapshot !== snapshot || snapshot.expires <= Date.now())) throw new Error('全量记录清空预览已失效')
      clearTimeout(plan?.timer)
      this._recordClearPlans.delete(scope)
      try {
        if (total) await this._rememberLegacyRemovals(selfId, scope, snapshot && plan.keys, checkCurrent)
        // The records and metadata commit separately. Persist the intent
        // before a possible last deletion, including other pending scopes.
        const time = scope && this.getStartTime(selfId, scope)
        // The migration may have published its first batch before setting
        // any time. Recover a full clear even if that period has no timestamp.
        const prior = scope && this.meta.legacyGroups?.[scope]
        const pendingMigration = prior && prior.status !== 'completed' && !prior.recordsCleared
        if ((time || pendingMigration) && total && (!snapshot || plan.keys.size === total)) {
          this._recordClearTimes.set(scope, { selfId, time, ...(pendingMigration && { pendingMigration: true }) })
          await this._writeJsonAtomic(this._recordClearPath(), Object.fromEntries(this._recordClearTimes), '_metaWriteQueue', true, checkCurrent)
        }
        progress.deleted = await this._clearRecords(selfId, {}, { scope, checkCurrent, progress, selected: snapshot && plan.keys })
      } catch (error) {
        // Count under the write lock. Unreadable batches are hidden from
        // getRecordCount and must not be reported as confirmed deletions.
        const pending = this._unverifiedRecordClear
        if (pending) {
          pending.scope = scope
          pending.selfId = selfId
          // JSON already has a deferred save that reads back first. For
          // LevelDB retry only the verification, never the delete batch.
          if (this._db) {
            pending.timer = setTimeout(async () => {
              if (this._unverifiedRecordClear !== pending || !this._ready) return
              try { await this._reconcileRecordClear() } catch (err) {
                globalThis.logger?.error?.(`[QQBot-Plugin] [${selfId}] 全量记录清理结果仍无法核实`, err.message)
              }
            }, 5000)
            pending.timer.unref?.()
          }
        } else {
          progress.remaining = this.getRecordCount(selfId, scope)
          progress.deleted = total - progress.remaining
          // An iterator can fail on its final next() after an exact multiple
          // of the batch size was committed. No unverified batch remains here.
          if (scope && total > 0 && progress.remaining === 0) {
            this._deferStartTimeClear(scope)
            progress.pendingStartTime = true
          }
        }
        throw error
      }
      if (snapshot) {
        progress.remaining = total - progress.deleted
        if (progress.remaining > 0) return progress.deleted
      }
      let clearedTime
      try { clearedTime = await this._clearStartTime(selfId, scope, checkCurrent, true) } catch (error) {
        // Once the last batch committed, the old time belongs to deleted rows.
        // A disconnected caller must not leave it attached to the next record.
        if (scope && (error.name !== 'AbortError' || progress.deleted > 0)) {
          this._deferStartTimeClear(scope)
          progress.pendingStartTime = true
        }
        throw error
      }
      if (clearedTime && this._recordClearTimes.delete(scope) && !this._recordClearTimes.size) {
        await fs.promises.unlink(this._recordClearPath()).catch(() => {})
      }
      return progress.deleted
    })
  }

  _deferStartTimeClear (scope) {
    // A later first record must establish a new start time. The deferred
    // write uses the latest metadata, so it cannot erase that new time.
    this.meta.recordStartTimes = { ...this.meta.recordStartTimes, [scope]: '' }
    const prior = this.meta.legacyGroups?.[scope]
    if (prior?.status !== 'completed' || this.needsLegacyReview(prior)) {
      this.meta.legacyGroups = { ...this.meta.legacyGroups, [scope]: { status: 'waiting', ...prior, recordsCleared: true } }
      delete this.meta.legacyGroups[scope].removedRecords
    }
    this._scheduleMetaSave(5000)
  }

  _reconcileRecordClear () {
    const pending = this._unverifiedRecordClear
    if (!pending) return
    return pending.reading ||= pending.readBack().then(count => {
      if (pending.timer) clearTimeout(pending.timer)
      this._unverifiedRecordClear = null
      if (count && pending.scope && !this.getRecordCount(pending.selfId, pending.scope)) this._deferStartTimeClear(pending.scope)
      return count
    }).finally(() => { pending.reading = null })
  }

  _reconcileRecordUpdate (key) {
    const pending = this._unverifiedRecordUpdates.get(key)
    if (!pending) return
    return pending.reading ||= readLevelValue(this._db.db, key).then(value => {
      const saved = isMap(value) ? value : undefined
      if (saved) {
        this._recordKeys.add(key)
        const actual = JSON.stringify(saved)
        this._cacheRecord(key, saved, actual !== JSON.stringify(pending.previous) || actual === JSON.stringify(pending.value))
      } else {
        this._recordKeys.delete(key)
        this._recordCacheOrder.delete(key)
        delete this.records[key]
      }
      this._unverifiedRecordUpdates.delete(key)
      return saved
    }).finally(() => { pending.reading = null })
  }

  async _reconcileRecordUpdates (prefix = '') {
    if (!this._unverifiedRecordUpdates.size) return
    await Promise.all([...this._unverifiedRecordUpdates.keys()].filter(key => key.startsWith(prefix)).map(key => this._reconcileRecordUpdate(key)))
  }

  async _verifyRecordClear (error, expected, includes, readBack) {
    this._unverifiedRecordClear = { includes, readBack }
    if (await this._reconcileRecordClear() !== expected) throw error
  }

  async _clearRecords (selfId, keep = {}, { scope, checkCurrent, progress, selected } = {}) {
    if (this._unverifiedRecordClear) await this._reconcileRecordClear()
    if (this.type === 'level' && this._db) {
      const prefix = recordPrefix(selfId, scope)
      await this._reconcileRecordUpdates(prefix)
      const db = this._db.db
      let keys = [], operations = []
      let count = 0
      const removeCached = deleted => {
        for (const key of deleted) {
          this._recordKeys.delete(key)
          this._recordCacheOrder.delete(key)
          delete this.records[key]
        }
        return deleted.length
      }
      const flush = async () => {
        if (!operations.length) return
        checkCurrent?.()
        const batchKeys = keys
        try {
          await db.batch(operations, { sync: true })
          removeCached(batchKeys)
        } catch (error) {
          await this._verifyRecordClear(error, batchKeys.length, key => batchKeys.includes(key), async () => {
            const saved = await Promise.all(batchKeys.map(key => readLevelValue(db, key)))
            return removeCached(batchKeys.filter((_, index) => saved[index] === undefined))
          })
        }
        count += keys.length
        if (progress) progress.deleted = count
        keys = []; operations = []
      }
      // All scoped prefixes end in ':'. Its immediate ASCII successor also
      // covers non-BMP suffixes and avoids decoding other bots or time indexes.
      const range = prefix ? { gte: prefix, lt: `${prefix.slice(0, -1)};` } : {}
      let scanned = 0
      for await (const [rawKey, value] of db.iterator({ ...range, fillCache: false })) {
        if (++scanned % 512 === 0) { await yieldClear(); checkCurrent?.() }
        const key = String(rawKey)
        if (key.startsWith('__meta__') || !key.startsWith(prefix) || Object.hasOwn(keep, key) || !isMap(value)) continue
        if (selected && !selected.has(key)) continue
        keys.push(key)
        operations.push(...this._recordOps(key, value))
        if (keys.length >= RECORD_BATCH_SIZE) await flush()
      }
      await flush()
      return count
    }

    const kept = {}, keptKeys = new Set()
    let scanned = 0
    for (const key of this._recordKeys) {
      if (++scanned % 1024 === 0) { await yieldClear(); checkCurrent?.() }
      const item = this.records[key]
      if ((!selfId || item.self_id === selfId) && (scope === undefined || item.account_scope === scope) &&
          !Object.hasOwn(keep, key) && (!selected || selected.has(key))) continue
      Object.defineProperty(kept, key, { value: item, enumerable: true, writable: true, configurable: true })
      keptKeys.add(key)
    }
    const count = this._recordKeys.size - keptKeys.size
    if (!count) return 0
    clearTimeout(this._saveTimer)
    this._saveTimer = null
    const file = this._jsonPath()
    const applyClear = () => {
      this.records = kept
      this._recordKeys = keptKeys
      return count
    }
    let attempted = false
    try {
      await this._writeJsonAtomic(file, kept, '_jsonWriteQueue', true, () => {
        checkCurrent?.()
        attempted = true
      }, keptKeys.size > 512)
    } catch (error) {
      this._scheduleJsonSave()
      if (!attempted) throw error
      await this._verifyRecordClear(error, count, key => !Object.hasOwn(kept, key), async () => {
        let saved
        try { saved = await fs.promises.readFile(file, 'utf8') } catch (readError) {
          if (readError.code !== 'ENOENT') throw readError
          return 0
        }
        if (saved === JSON.stringify(kept, null, 2)) return applyClear()
        if (!isMap(JSON.parse(saved))) throw new Error('全量消息记录 JSON 格式无效')
        return 0
      })
      return count
    }
    return applyClear()
  }

  needsLegacyReview (prior) {
    // v1 counted skipped rows as verified conflicts, even on completion.
    return prior?.status === 'completed' && !(prior.version >= 2) && prior.conflicts > 0 && !prior.recordsCleared
  }

  async migrateLegacy (selfId, scope, runtime) {
    if (!this._ready || !canMigrateGroups(selfId, scope)) return failedMigration()
    const id = String(selfId)
    try {
      return await migrateFullGroups(this, id, scope, {
        recordPrefix, recordOrderKey, blackGroupKey, memberNicknameKey, legacyNames: this._legacyNicknameKeys
      }, runtime)
    } catch (error) { return failedMigration(error) }
  }

  async migrateFromConfig (records, durable = false, { replace = false } = {}) {
    if (!records || typeof records !== 'object' || Array.isArray(records)) return 0
    const entries = Object.entries(records).filter(([key, value]) => isMap(value) && (replace || !this._recordKeys.has(key)))
    if (!entries.length) return 0

    if (this._db) {
      for (let i = 0; i < entries.length; i += RECORD_BATCH_SIZE) {
        const part = entries.slice(i, i + RECORD_BATCH_SIZE)
        const previous = await Promise.all(part.map(([key]) => this._recordKeys.has(key) ? this.getRecordAsync(key) : null))
        await this._db.db.batch(part.flatMap(([key, value], index) => this._recordOps(key, previous[index], value)), durable ? { sync: true } : undefined)
        for (const [key, value] of part) {
          this._cacheRecord(key, value)
          this._recordKeys.add(key)
        }
      }
    } else {
      const next = { ...this.records, ...Object.fromEntries(entries) }
      if (durable) await this._writeJsonAtomic(this._jsonPath(), next, '_jsonWriteQueue', true)
      this.records = next
      for (const [key, value] of entries) {
        this._recordClearPlans.get(value.account_scope)?.keys.delete(key)
        this._recordKeys.add(key)
      }
      if (!durable) this._scheduleJsonSave()
    }

    return entries.length
  }

  async migrateMetaFromConfig (fullMessage = {}) {
    let changed = false
    if (typeof fullMessage.recordStartTime === 'string' && fullMessage.recordStartTime && !this.meta.recordStartTime) {
      this.meta.recordStartTime = fullMessage.recordStartTime
      changed = true
    }
    if (fullMessage.recordStartTimes && typeof fullMessage.recordStartTimes === 'object' && !Array.isArray(fullMessage.recordStartTimes)) {
      if (!this.meta.recordStartTimes || typeof this.meta.recordStartTimes !== 'object') this.meta.recordStartTimes = {}
      for (const [key, value] of Object.entries(fullMessage.recordStartTimes)) {
        if (!Object.hasOwn(this.meta.recordStartTimes, key)) {
          this.meta.recordStartTimes[key] = value
          changed = true
        }
      }
    }
    if (fullMessage.botNicknames && typeof fullMessage.botNicknames === 'object' && !Array.isArray(fullMessage.botNicknames)) {
      if (!this.meta.botNicknames || typeof this.meta.botNicknames !== 'object') this.meta.botNicknames = {}
      for (const [key, value] of Object.entries(fullMessage.botNicknames)) {
        if (!this.meta.botNicknames[key] && value) {
          this.meta.botNicknames[key] = value
          changed = true
        }
      }
    }
    if (fullMessage.memberNicknames && typeof fullMessage.memberNicknames === 'object' && !Array.isArray(fullMessage.memberNicknames)) {
      if (!this.meta.memberNicknames || typeof this.meta.memberNicknames !== 'object') this.meta.memberNicknames = {}
      for (const [key, value] of Object.entries(fullMessage.memberNicknames)) {
        if (!this.meta.memberNicknames[key] && value) {
          this.meta.memberNicknames[key] = value
          changed = true
        }
      }
    }
    if (fullMessage.blackGroups && typeof fullMessage.blackGroups === 'object' && !Array.isArray(fullMessage.blackGroups)) {
      if (!this.meta.blackGroups || typeof this.meta.blackGroups !== 'object') this.meta.blackGroups = {}
      for (const [key, value] of Object.entries(fullMessage.blackGroups)) {
        if (!this.meta.blackGroups[key] && value) {
          this.meta.blackGroups[key] = value
          changed = true
        }
      }
    }
    if (changed) {
      this._rebuildMemberNicknameOrder()
      await this._writeMeta(undefined, true)
    }
    return changed
  }

  async close () {
    try { await this.flush() }
    finally {
      this._cancelSaveTimers()
      if (this._unverifiedRecordClear?.timer) clearTimeout(this._unverifiedRecordClear.timer)
      for (const plan of this._recordClearPlans.values()) clearTimeout(plan.timer)
      this._recordClearPlans.clear()
      await this._db?.close()
      this._db = null
      this._ready = false
    }
    this.records = {}
    this._recordKeys.clear()
    this._recordCacheOrder.clear()
  }

  _cancelSaveTimers () {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    if (this._metaSaveTimer) {
      clearTimeout(this._metaSaveTimer)
      this._metaSaveTimer = null
    }
  }

  async _flush () {
    this._checkBackendSelection()
    let pendingRecords = this._saveTimer, pendingMeta = this._metaSaveTimer
    this._cancelSaveTimers()
    await Promise.allSettled([...this._recordUpdates.values(), this._metaOperations])
    pendingRecords ||= this._saveTimer
    pendingMeta ||= this._metaSaveTimer
    this._cancelSaveTimers()
    try {
      if (this._unverifiedRecordClear) await this._reconcileRecordClear()
      await this._reconcileRecordUpdates()
      if (this.type === 'json') await this._writeJsonAtomic(this._jsonPath(), () => this.records, '_jsonWriteQueue', true)
      pendingRecords = null
      await this._writeMeta(undefined, true)
      // A successful locked flush confirms both stores, including any
      // delayed timestamp repair, before a shutdown or backend switch.
      if (this._recordClearTimes.size) {
        this._recordClearTimes.clear()
        await fs.promises.unlink(this._recordClearPath()).catch(() => {})
      }
    } catch (error) {
      // A failed flush leaves the source store active. Restore only the
      // deferred writes that have not completed. close() cancels them again.
      if (pendingRecords) this._scheduleJsonSave(5000)
      if (pendingMeta) this._scheduleMetaSave(5000)
      throw error
    }
  }

  async flush () {
    while (this._switching) await this._switching
    if (!this._ready) return
    const { promise, resolve } = Promise.withResolvers()
    this._switching = promise
    try { await this._flush() } finally {
      this._switching = null
      resolve()
    }
  }

  _checkBackendSelection () {
    if (this._sealed) throw Error('全量消息存储已关闭')
    if (this._unverifiedBackendSelection) throw new Error('全量消息存储切换结果待核实，请重试切换')
  }

  async _writeBackendMarker (value, checkCurrent) {
    let attempted = false
    try {
      await this._writeJsonAtomic(LEVEL_FALLBACK, value, '_metaWriteQueue', true, () => {
        checkCurrent?.()
        attempted = true
      })
    } catch (error) {
      if (!attempted) throw error
      let saved
      try {
        saved = JSON.parse(await fs.promises.readFile(LEVEL_FALLBACK, 'utf8'))
        if (saved !== true && saved !== 'level') throw new Error('全量消息切换标记无效')
      } catch (readError) {
        if (readError.code === 'ENOENT') throw error
        this._unverifiedBackendSelection = true
        throw readError
      }
      if (saved !== value) throw error
    }
    this._unverifiedBackendSelection = false
  }

  async switchBackend (type, saveSetting, restoreSetting, checkCurrent) {
    if (this._maintenanceClosing || this._sealed) throw Error('全量消息存储已关闭')
    if (this._switching) throw new Error('全量消息存储正在切换，请稍后再试')
    if (!this._ready) throw new Error('全量消息存储尚未就绪')
    const { promise, resolve } = Promise.withResolvers()
    this._switching = promise
    const target = new FullMessageStore()
    try {
      if (this._unverifiedBackendSelection || (this.type === type && this._selectionMismatch)) {
        await this._writeBackendMarker(this.type === 'level' ? 'level' : true, checkCurrent)
      }
      if (this.type === type) {
        await saveSetting()
        this._selectionMismatch = false
        return null
      }
      await this._flush()
      const records = await this.getAllRecords()
      await target.init(type, { switching: true })
      if (type === 'level') {
        await target._clearRecords('', records)
        await target.migrateFromConfig(records, true, { replace: true })
      } else {
        target.records = records
        target._recordKeys = new Set(Object.keys(records))
      }
      target.meta = this.getMeta()
      if (this.meta.legacyGroups) target.meta.legacyGroups = { ...this.meta.legacyGroups }
      target._rebuildMemberNicknameOrder()
      await target._flush()
      await saveSetting()
      try { await this._writeBackendMarker(type === 'level' ? 'level' : true, checkCurrent) } catch (error) {
        try { await restoreSetting?.() } catch (restoreError) { logger.error('[QQBot-Plugin] 全量消息存储配置回退失败:', restoreError.message) }
        throw error
      }
      const old = this._db
      // Requests belong to the live bot and can span several backend switches.
      Object.assign(this, target, { _switching: promise, _botNicknameOrder: this._botNicknameOrder })
      try { await old?.close() } catch (error) { logger.error('[QQBot-Plugin] fullMessageStore close error:', error) }
      return Object.keys(records).length
    } finally {
      target._cancelSaveTimers()
      if (target._db && target._db !== this._db) {
        try { await target._db.close() } catch (error) { logger.error('[QQBot-Plugin] fullMessageStore close error:', error) }
      }
      this._switching = null
      resolve()
    }
  }
}

const store = new FullMessageStore()

export default store
