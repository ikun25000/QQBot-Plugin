// Online creation receives live handles explicitly. Restore requires closed stores.
import * as fs from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import * as zlib from 'node:zlib'

const config = 'config/QQBot.yaml'
const maintenancePath = 'plugins/QQBot-Plugin/Model/fullBackup.js'
const home = 'data/QQBotBackup'
const journalName = '.full-restore-v1.json'
// The order is part of journal version 1. Never include home, full or import.
export const fullBackupRoots = Object.freeze([
  config, 'plugins/QQBot-Plugin/db', 'data/QQBot', 'data/QQBotConfigBackup',
  'data/QQBotActive', 'data/QQBotAdvancedWelcome', 'data/QQBotChat', 'data/QQBotDAU',
  'data/QQBotFullMessage', 'data/QQBotGroupInfo', 'data/QQBotInvite',
  'data/QQBotJoinRequest', 'data/QQBotUserManage', `${home}/viewers.json`, `${home}/tasks`
])
const single = new Set([config, `${home}/viewers.json`])
const exportsOnly = /^plugins\/QQBot-Plugin\/db\/(?:history|errorLog|announcement)-export(?:\/|$)/
const version = 1
const format = 'QQBot-Plugin/full'
const fileName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,150}\.qbf$/
const hash = () => createHash('sha256')
const validSize = n => Number.isSafeInteger(n) && n >= 0
const reserve = 16 * 1024 * 1024
const maxFrame = 128 * 1024
const maxDump = 512 * 1024 * 1024
const mode = 0o600
const directory = { mode: 0o700 }
const remove = path => fs.rm(path, { force: true, recursive: true })
class BackupError extends Error {
  code = 'QQBOT_FULL_BACKUP'
}
const check = (ok, message = '备份格式或完整性校验失败') => {
  if (!ok) throw new BackupError(message)
}

async function stat (path) {
  try { return await fs.lstat(path) } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
}

async function folder (root, path, create = false) {
  let target = root
  for (const part of path.split('/')) {
    target = join(target, part)
    let entry = await stat(target)
    if (!entry && create) {
      await fs.mkdir(target, directory).catch(err => { if (err.code !== 'EEXIST') throw err })
      entry = await stat(target)
    }
    if (!entry) return
    check(entry.isDirectory(), '目录无效或为符号链接')
  }
  return target
}

async function sync (path) {
  const handle = await fs.open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function space (ctx, path, bytes) {
  const info = await ctx.statfs(path, { bigint: true })
  check(validSize(bytes) && info.bavail * info.bsize >= BigInt(bytes) + BigInt(reserve), '磁盘空间不足，请保留至少 16 MiB 余量')
}

function rootOf (path) {
  check(typeof path === 'string' && path.length <= 4096 && !/[\\:\x00-\x1f]/.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..'))
  check(!/\.qbf(?:\.part)?$/i.test(path), '白名单中存在完整归档，请移至备份目录后重试')
  check(!exportsOnly.test(path), '完整备份不包含临时导出文件')
  const root = fullBackupRoots.find(r => path === r || (!single.has(r) && path.startsWith(`${r}/`)))
  check(root, '文件超出插件备份白名单')
  return root
}

// Level LOCK and SQLite main/shm locks are advisory. Opening a Level database to
// test ownership would itself replay logs and mutate the snapshot.
async function databaseLocks () {
  if (process.platform !== 'linux') return new Set()
  const locks = await fs.readFile('/proc/locks', 'utf8')
  return new Set(Array.from(locks.matchAll(/\b([a-f0-9]+):([a-f0-9]+):(\d+)\b/gi), ([, major, minor, ino]) => {
    const device = BigInt('0x' + major) * 256n + (BigInt('0x' + minor) & 255n) + ((BigInt('0x' + minor) >> 8n) << 20n)
    return `${device}:${ino}`
  }))
}

async function inventory (root, { skip, sqlite, estimate } = {}) {
  const rows = [], locks = estimate ? new Set() : await databaseLocks()
  async function visit (path, entry) {
    if (exportsOnly.test(path) || skip?.(path)) return
    const owner = rootOf(path), dir = entry.isDirectory()
    check((dir || (entry.isFile() && entry.nlink === 1)) && (path !== owner || dir !== single.has(owner)), '白名单中存在链接、特殊文件或类型不符的路径')
    const target = join(root, path)
    if (!dir && locks.size && !(sqlite && /\.sqlite(?:\.owner)?(?:-(?:wal|shm|journal))?$/.test(path))) {
      const { dev, ino } = await fs.lstat(target, { bigint: true })
      check(!locks.has(`${dev}:${ino}`), '数据库仍有锁，请完全停止框架和所有读写进程')
    }
    rows.push({ path, dir, size: dir ? 0 : entry.size, time: entry.mtimeMs, ino: entry.ino, change: entry.ctimeMs })
    if (dir) {
      for (const name of (await fs.readdir(target)).sort()) {
        if (skip?.(`${path}/${name}`)) continue
        const child = await stat(join(target, name))
        if (child) await visit(`${path}/${name}`, child)
        else check(estimate, '扫描期间文件发生变化，请稍后重试')
      }
    }
  }
  for (const path of fullBackupRoots) {
    if (!await folder(root, dirname(path))) continue
    const entry = await stat(join(root, path))
    if (entry) await visit(path, entry)
  }
  return rows
}

async function unchanged (root, rows) {
  const now = await inventory(root)
  check(rows.length === now.length && rows.every((row, i) => Object.keys(row).every(k => row[k] === now[i][k])), '运行期间源数据发生变化，请确认已停机')
}

// Prefixes from dauGroupChanges.js and the dated legacy DAU keys. TRSS counters
// are shared framework state, even when used as a legacy activity reference.
const legacyKey = /^(?:robot_groups_v2_since|(?:archive_day|archive_pending|dau_backend):v1|outbound_message:\[.+\]|(?:receive_msg(?:_full|_at)?_count|send_msg_count|friend_add|friend_delete|group_(?:increase|decrease)(?:_count)?|call_stats|active_(?:user|group)(?:_full|_at)?|robot_groups_v2_group_(?:increase|decrease)|inbound_receipts|outbound_receipts|legacy_stats|missing_metrics|dau_stats|user_group_stats|all_user|all_group|all_group_member):\d{4}-\d\d-\d\d)$/
export function isFullBackupRedisKey (key) {
  if (typeof key !== 'string') return false
  if (/^QQBot:DAU:v3:[^:]+:.+$/s.test(key)) return true
  const match = /^QQBot:[a-zA-Z0-9_-]+:(.+)$/s.exec(key)
  return !!match && legacyKey.test(match[1])
}

// Only endpoint and logical database identify the target. In particular a
// credential rotation must not invalidate a pending rollback.
function endpoint (options) {
  const socket = options?.socket || {}
  const url = options?.url && new URL(options.url)
  const unix = url?.protocol === 'unix:'
  check(!url || (unix ? !url.host : ['redis:', 'rediss:'].includes(url.protocol) && url.hostname))
  const db = (!unix && url?.pathname?.slice(1) || undefined) ?? url?.searchParams.get('db') ?? options.database ?? options.db ?? 0
  check(/^\d+$/.test(db) && validSize(Number(db)))
  const path = unix ? decodeURIComponent(url.pathname) : socket.path
  let address
  if (path) address = ['unix', resolve(path)]
  else {
    const host = url?.hostname || socket.host || 'localhost'
    const port = Number(url?.port || socket.port || 6379)
    check((url || options?.socket) && typeof host === 'string' && Number.isInteger(port) && port > 0 && port <= 65535)
    address = [url?.protocol === 'rediss:' || socket.tls ? 'tls' : 'tcp', host.toLowerCase().replace(/^\[|\]$/g, ''), port]
  }
  return { id: hash().update(JSON.stringify([...address, Number(db)])).digest('hex'), database: Number(db), path }
}

// An injected adapter with no connection metadata is only identifiable in
// this process. Never let a different adapter resume that transaction.
const adapterIds = new WeakMap()
async function redisTarget (options) {
  const env = options.env || process.env
  const url = env.QQBOT_BACKUP_REDIS_URL
  const path = env.QQBOT_BACKUP_SQLITE_PATH, db = env.QQBOT_BACKUP_SQLITE_DB
  const shared = options.maintenanceRedis || options.live?.redis
  const adapter = options.client
  const sqlite = shared?.isSqlite ? shared : adapter?.isSqlite ? adapter : null
  if (sqlite || path !== undefined || db !== undefined) {
    check(!url && env.QQBOT_BACKUP_REDIS !== 'none' &&
      (sqlite ? path === undefined && db === undefined && !(shared && adapter) : !shared && !adapter && !options.live), 'SQLite Redis 参数冲突，请勿混用框架连接、外部 Redis 和停机路径')
    const { sqliteTarget } = await import('./sqliteRedisBackup.js')
    return sqliteTarget(resolve(options.root || process.cwd()), [...fullBackupRoots, home], sqlite, path, db)
  }
  if (env.QQBOT_BACKUP_REDIS === 'none') {
    check(!url, 'Redis 参数冲突')
    return { id: 'none' }
  }
  if (!url && !shared && !adapter) return {}
  try {
    if (adapter && !url && !adapter.options) {
      if (!adapterIds.has(adapter)) adapterIds.set(adapter, hash().update(randomUUID()).digest('hex'))
      return { id: adapterIds.get(adapter), adapter }
    }
    return { url, shared: !url && shared, adapter, ...endpoint(url ? { url } : (adapter || shared).options) }
  } catch { check(false, '无法确认 Redis 地址和库号，请核对框架配置') }
}

function compatible (summary, target) {
  check((summary.version >= 3) === !!target.sqlite, '归档与目标 Redis 驱动不一致，SQLite Redis 和外部 Redis 归档不能混用')
  if (target.id) check(summary.redis === (target.id !== 'none'), '归档与目标 Redis 模式不一致，请核对选库')
}

async function connectRedis (ctx, options, expected, writable = false, summary) {
  const target = await redisTarget(options)
  check(target.id, '请指定 QQBOT_BACKUP_REDIS_URL 或 QQBOT_BACKUP_SQLITE_PATH 和 QQBOT_BACKUP_SQLITE_DB，纯本地安装请查阅文档')
  // Pre-maintenance CLI journals hashed URL host + pathname. Only accept that
  // legacy encoding for the explicit URL, never the old adapter placeholder.
  let legacy
  if (ctx.legacyJournal && target.url && !target.adapter) {
    const url = new URL(target.url)
    const address = url.host + url.pathname
    if (address !== 'test' && !url.searchParams.has('db')) legacy = hash().update(address).digest('hex')
  }
  check(!expected || expected === target.id || expected === legacy, 'Redis 目标库已变化，请核对原地址和库号')
  if (summary) compatible(summary, target)
  ctx.redisId = expected || target.id
  ctx.sqlite = !!target.sqlite
  if (target.sqlite) {
    const { openSqliteRedis } = await import('./sqliteRedisBackup.js')
    ctx.client = await openSqliteRedis(target, writable, isFullBackupRedisKey)
  } else if (target.id !== 'none') ctx.client = target.adapter || await redisClient(target)
}

// Redis 5+ DUMP/RESTORE preserves hashes, sets, binary data and server-side
// absolute deadlines. Never place connection settings in an archive or error.
async function redisClient ({ url, shared, database, path, id }) {
  let client
  try {
    const socket = { reconnectStrategy: false, connectTimeout: 5000 }
    if (shared) {
      const duplicate = shared.duplicate({ database, disableOfflineQueue: true, pingInterval: 0, socket: { ...shared.options.socket, ...socket } })
      check(duplicate && duplicate !== shared)
      client = duplicate
    } else {
      const { createClient } = await import('redis')
      const connection = path ? { socket: { ...socket, path } } : { url, socket }
      client = createClient({ ...connection, database, disableOfflineQueue: true })
    }
    if (client.options) check(endpoint(client.options).id === id)
    client.on('error', () => {})
    await client.connect()
    const binary = client.withTypeMapping ? client.withTypeMapping({ [(await import('redis')).RESP_TYPES.BLOB_STRING]: Buffer }) : client
    const command = args => client.sendCommand(args)
    await command(['PING'])
    return {
      async * keys () {
        let cursor = '0'
        do {
          const result = await command(['SCAN', cursor, 'MATCH', 'QQBot:*', 'COUNT', '512'])
          cursor = String(result[0])
          for (const key of result[1]) if (isFullBackupRedisKey(key)) yield key
        } while (cursor !== '0')
      },
      async get (key) {
        // This connection is exclusive to the backup. Submit a single ordered
        // batch and decode EXEC as binary so DUMP never passes through UTF-8.
        const [start, time, ttl, dump, row] = await Promise.all([
          command(['MULTI']), command(['TIME']), command(['PTTL', key]), command(['DUMP', key]),
          binary === client ? client.sendCommand(['EXEC'], { returnBuffers: true }) : binary.sendCommand(['EXEC'])
        ])
        const invalid = 'Redis 快照事务读取失败，请检查 TIME、PTTL、DUMP 和事务权限'
        check(start === 'OK' && [time, ttl, dump].every(value => value === 'QUEUED') && Array.isArray(row) && row.length === 3, invalid)
        const [clock, remaining, data] = row
        check(Array.isArray(clock) && clock.length === 2 && Number.isSafeInteger(remaining) && remaining >= -2, invalid)
        if (remaining === -2 && data === null) return
        check(remaining !== -2 && Buffer.isBuffer(data), invalid)
        const now = Number(clock[0]) * 1000 + Math.floor(Number(clock[1]) / 1000)
        check(Number.isSafeInteger(now) && now > 0, invalid)
        return { expires: remaining === -1 ? 0 : now + remaining, data }
      },
      async beforeWrite () {
        const info = await command(['INFO', 'memory'])
        check(/^maxmemory:0\s*$/m.test(info) || /^maxmemory_policy:noeviction\s*$/m.test(info), 'Redis 有淘汰其他键的风险，请先确认内存充足并使用 noeviction')
      },
      delete: key => command(['DEL', key]),
      put: (key, expires, data) => command(['RESTORE', key, String(expires), data, 'REPLACE', ...(expires ? ['ABSTTL'] : [])]),
      close: () => client.isOpen && (client.destroy ? client.destroy() : client.disconnect())
    }
  } catch {
    if (client?.isOpen) await Promise.resolve().then(() => client.disconnect()).catch(() => {})
    check(false, '无法连接 Redis，请核对框架的 Redis 依赖、地址、库号与权限')
  }
}

async function localOnly (rows, yaml, source) {
  check(!rows.some(r => r.path.endsWith('/.dau-backend-v1')), '存在 Redis 选库标记，不能跳过 Redis')
  if (rows.some(r => r.path === config)) {
    const { default: YAML } = await import('yaml')
    const settings = YAML.parse(source ?? await fs.readFile(yaml, 'utf8'))
    check(['level', false].includes(settings?.dauDB), 'DAU 使用 Redis 或无法确认选库，不能跳过 Redis')
  }
}

function frame (value) {
  const text = Buffer.from(JSON.stringify(value))
  check(text.length <= maxFrame)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(text.length)
  return Buffer.concat([length, text])
}

class Reader {
  constructor (stream) {
    this.source = stream.iterator({ destroyOnReturn: false })
    this.part = Buffer.alloc(0)
  }

  async * take (size) {
    while (size) {
      if (!this.part.length) {
        const next = await this.source.next()
        check(!next.done, '备份内容被截断')
        this.part = next.value
      }
      const chunk = this.part.subarray(0, size)
      this.part = this.part.subarray(chunk.length)
      size -= chunk.length
      yield chunk
    }
  }

  async bytes (size) {
    const parts = []
    for await (const part of this.take(size)) parts.push(part)
    return Buffer.concat(parts, size)
  }

  async frame () {
    const length = (await this.bytes(4)).readUInt32BE()
    check(length > 0 && length <= maxFrame)
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(await this.bytes(length)))
  }

  async finish () {
    check(!this.part.length && (await this.source.next()).done, '备份存在多余数据')
  }
}

async function * redisRecords (client, selectors, observe) {
  const seen = new Set()
  if (client) {
    for await (const key of client.keys()) {
      if (!isFullBackupRedisKey(key) || seen.has(key)) continue
      const row = await client.get(key)
      if (!row) continue // expired between SCAN and DUMP
      const { data, expires } = row
      check(Buffer.isBuffer(data) && data.length && data.length <= maxDump && validSize(expires), 'Redis 数据读取失败或单键超过 512 MiB')
      seen.add(key)
      selectors?.delete(key)
      observe?.(key, expires, data)
      yield frame({ key, expires, size: data.length })
      yield data
      yield hash().update(data).digest()
    }
  }
  check(!selectors?.size, '缺少 Redis 选库记录，请核对原库与库号')
  yield frame({ end: seen.size })
}

async function readRedis (reader, consume, selectors) {
  const seen = new Set()
  for (;;) {
    const row = await reader.frame()
    if (row.end !== undefined) {
      check(row.end === seen.size && !selectors?.size)
      return seen.size
    }
    const { key, size, expires } = row
    check(isFullBackupRedisKey(key) && !seen.has(key) && validSize(size) && size > 0 && size <= maxDump && validSize(expires))
    seen.add(key)
    selectors?.delete(key)
    const data = await reader.bytes(size)
    check(hash().update(data).digest().equals(await reader.bytes(32)))
    if (consume) await consume(key, expires, data)
  }
}

function selectorsFor (rows) {
  const keys = new Set()
  for (const row of rows) {
    const match = /^data\/QQBotDAU\/scopes-v3\/([^/]+)\/\.dau-backend-v1$/.exec(row.path)
    if (match) keys.add(`QQBot:DAU:v3:${match[1]}:dau_backend:v1`)
  }
  return keys
}

const codecs = {
  gzip: [zlib.createGzip, zlib.createGunzip],
  zstd: [zlib.createZstdCompress, zlib.createZstdDecompress]
}
// Old readers must reject both reduced archives and SQLite records. Never
// let an old RESTORE implementation consume SQLite values as binary DUMP.
const archiveVersion = prefix => prefix[3] - 48
const magic = (codec, v = 1) => Buffer.from(`QBF${v}${codec === 'gzip' ? 'G' : 'Z'}`)
const output = path => createWriteStream(path, { flags: 'wx', mode })

async function * encode (ctx, rows, header) {
  yield frame(header)
  let completed = 0
  for (const { path, dir, size, time } of rows) {
    ctx.check()
    yield frame({ path, dir, size, time })
    if (dir) continue
    const digest = hash()
    let count = 0
    for await (const chunk of createReadStream(join(ctx.root, path))) {
      count += chunk.length
      completed += chunk.length
      ctx.progress('压缩', completed, header.bytes)
      digest.update(chunk)
      yield chunk
    }
    check(count === size, '读取期间文件长度改变')
    yield digest.digest()
  }
  if (ctx.redisCopy) yield * createReadStream(ctx.redisCopy)
  else yield * redisRecords(ctx.client, selectorsFor(rows), ctx.observeRedis)
}

async function accountRows (data) {
  const { default: YAML } = await import('yaml')
  const cfg = YAML.parse(data)
  const result = []
  if (!Array.isArray(cfg?.token)) return []
  for (const token of cfg.token) {
    const values = String(token).split(':').map(v => v.trim())
    const [selfId, appid] = values
    if (![4, 6].includes(values.length) || !/^\d{1,20}$/.test(selfId) || !/^\d{1,20}$/.test(appid) || !values.every(Boolean) || !/^[01]$/.test(values.at(-1))) return []
    const sandbox = cfg.bots?.[selfId]?.ws?.sandbox
    result.push({ selfId, appid, sandbox: typeof sandbox === 'boolean' ? sandbox : null })
  }
  return result
}

async function targetConfig (ctx) {
  check(await folder(ctx.root, 'config') && (await stat(join(ctx.root, config)))?.isFile(), '无法确认目标框架配置')
  const data = await fs.readFile(join(ctx.root, config))
  const accounts = await accountRows(data.toString('utf8'))
  check(accounts.length, '无法确认目标机器人，请在服务器核对')
  return { accounts, configDigest: hash().update(data).digest('hex') }
}

function ticketFile (ctx, ticket) {
  check(typeof ticket === 'string' && /^[a-f0-9]{32}$/.test(ticket), '任务号无效')
  return join(ctx.home, `.restore-${ticket}.json`)
}

async function maintenancePlan (ctx, ticket) {
  const task = ticketFile(ctx, ticket)
  check((await stat(task))?.isFile(), '未找到维护任务')
  const plan = JSON.parse(await fs.readFile(task, 'utf8'))
  check(typeof plan?.name === 'string' && fileName.test(plan.name) && /^[a-f0-9]{64}$/.test(plan.sha256) &&
    validSize(plan.expires) && plan.expires > Date.now() && /^[a-f0-9]{64}$/.test(plan.configDigest), '任务无效或已过期，请重新预览')
  const { accounts, configDigest } = await targetConfig(ctx)
  check(JSON.stringify(plan.accounts) === JSON.stringify(accounts), '目标账号已变化，请重新预览')
  check(plan.configDigest === configDigest, '目标配置已变化，请重新预览')
  if (ctx.plan) check(JSON.stringify(plan) === JSON.stringify(ctx.plan), '维护任务已变化，请重新预览')
  return plan
}

async function instance (home) {
  const path = join(home, 'instance-id')
  if (!await stat(path)) await fs.writeFile(path, randomUUID(), { flag: 'wx', mode, flush: true })
  check((await fs.lstat(path)).isFile(), '备份实例标识无效')
  const id = await fs.readFile(path, 'utf8')
  check(/^[a-f0-9-]{36}$/.test(id), '备份实例标识无效')
  return id
}

function metadata (h, codec, v) {
  check([1, 2, 3, 4].includes(v) && h.format === format && h.version === v && h.codec === codec && typeof h.redis === 'boolean' &&
    (v >= 3 ? h.redis && h.redisFormat === 'sqlite-v1' : h.redisFormat === undefined) &&
    validSize(h.entries) && validSize(h.bytes) && typeof h.createdAt === 'string' && new Date(h.createdAt).toISOString() === h.createdAt,
  '归档类型、版本或摘要无效')
  if (v === 1 && !h.manifest) return
  const m = h.manifest
  check(m && m.range === (v % 2 === 0 ? 'no-history' : 'all') && /^[a-f0-9-]{36}$/.test(m.instance) && Array.isArray(m.accounts))
  const accounts = m.accounts.map(({ selfId, appid, sandbox }) => {
    check(typeof selfId === 'string' && typeof appid === 'string' && /^\d{1,20}$/.test(selfId) && /^\d{1,20}$/.test(appid) && [true, false, null].includes(sandbox))
    return { selfId, appid, sandbox }
  })
  return { instance: m.instance, range: m.range, accounts, createdAt: h.createdAt, bytes: h.bytes }
}

const redisSignature = data => hash().update(data).digest('hex')
const redisChanged = 'Redis 业务数据正在变化，请稍后重试'
function compareRedis (before, tolerance = 2) {
  const remaining = new Map(before)
  return {
    observe (key, expires, data) {
      const original = remaining.get(key)
      check(original && Math.abs(expires - original.expires) <= tolerance && redisSignature(data) === original.digest, redisChanged)
      remaining.delete(key)
    },
    finish (now) {
      // An absolute deadline can pass between staging and BEGIN IMMEDIATE.
      for (const { expires } of remaining.values()) check(now && expires && expires <= now, redisChanged)
    }
  }
}

// Redis SCAN alone has no snapshot semantics. Bracket the native snapshots
// with two independent passes and reject changes, even for newly added keys.
async function captureRedis (ctx, work) {
  if (!ctx.client) return async () => {}
  const copy = join(work, 'redis.snapshot'), before = new Map()
  ctx.progress('Redis 快照', 0, 0)
  await pipeline(redisRecords(ctx.client), output(copy), { signal: ctx.signal })
  await fromRedisFile(copy, (key, expires, data) => before.set(key, { expires, digest: redisSignature(data) }))
  return async () => {
    const seen = new Set(), comparison = compareRedis(before)
    for await (const key of ctx.client.keys()) {
      if (!isFullBackupRedisKey(key) || seen.has(key)) continue
      seen.add(key)
      const row = await ctx.client.get(key)
      check(row, redisChanged)
      comparison.observe(key, row.expires, row.data)
    }
    comparison.finish()
    ctx.redisCopy = copy
  }
}

async function build (ctx) {
  ctx.check()
  if (!ctx.live && ctx.range === 'all') return create(ctx)
  const { stageBackup } = await import('./onlineBackup.js')
  const work = await fs.mkdtemp(join(ctx.home, '.snapshot-'))
  const copy = { ...ctx }
  try {
    await fs.writeFile(join(work, '.qqbot-snapshot'), '1', { flag: 'wx', mode })
    const dest = join(work, 'tree')
    await stageBackup(copy, dest, inventory, () => captureRedis(copy, work))
    copy.check()
    return await create({ ...copy, root: dest })
  } finally { await remove(work) }
}

async function create (ctx, rows) {
  rows ||= await inventory(ctx.root)
  check(rows.some(r => r.path === config && r.size), '缺少非空 config/QQBot.yaml，拒绝生成不完整备份')
  if (!ctx.client) await localOnly(rows, join(ctx.root, config))
  const bytes = rows.reduce((n, r) => n + r.size, 0)
  const codec = ctx.codec || (codecs.zstd.every(Boolean) ? 'zstd' : 'gzip')
  check(codecs[codec]?.every(Boolean), '当前 Node.js 不支持指定压缩格式')
  const createdAt = new Date().toISOString()
  const accounts = await accountRows(await fs.readFile(join(ctx.root, config), 'utf8'))
  const manifest = { range: ctx.range, instance: await instance(ctx.home), accounts }
  if (ctx.live) check(accounts.length && ctx.live.allowed(accounts), '快照账号与已授权范围不一致')
  const version = (ctx.range === 'all' ? 1 : 2) + (ctx.sqlite ? 2 : 0)
  const header = { format, version, codec, createdAt, entries: rows.length, bytes, redis: !!ctx.client, manifest }
  if (ctx.sqlite) header.redisFormat = 'sqlite-v1'
  const name = `QQBot-full-${createdAt.replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}.qbf`
  const path = join(ctx.full, name), temp = path + '.part'
  await space(ctx, ctx.full, Math.ceil(bytes * 1.02) + rows.length * 1024)
  try {
    await pipeline(encode(ctx, rows, header), codecs[codec][0](), async function * (source) {
      const prefix = magic(codec, header.version), digest = hash().update(prefix)
      yield prefix
      for await (const chunk of source) {
        digest.update(chunk)
        yield chunk
      }
      yield digest.digest()
    }, output(temp), { signal: ctx.signal })
    await sync(temp)
    await space(ctx, ctx.full, 0)
    ctx.progress('回读核验', 0, bytes)
    const stamp = await archiveStamp(temp)
    const result = await inspect(ctx, temp)
    await unchanged(ctx.root, rows)
    ctx.check()
    check(await archiveStamp(temp) === stamp, '回读期间归档发生变化，已取消发布')
    await fs.link(temp, path)
    await sync(ctx.full)
    return { name, ...result }
  } finally { await fs.rm(temp, { force: true }) }
}

async function writeAll (handle, chunk) {
  while (chunk.length) {
    const { bytesWritten } = await handle.write(chunk)
    check(bytesWritten, '写入暂存文件失败')
    chunk = chunk.subarray(bytesWritten)
  }
}

async function saveFile (path, work) {
  const handle = await fs.open(path, 'wx', mode)
  try {
    const result = await work(chunk => writeAll(handle, chunk))
    await handle.sync()
    return result
  } finally { await handle.close() }
}

async function decode (ctx, reader, codec, stage, v) {
  const h = await reader.frame()
  const manifest = metadata(h, codec, v)
  if (stage || ctx.plan) compatible(h, ctx)
  if (stage) check(!h.redis || ctx.client, '该备份依赖 Redis，无法按纯本地模式还原')
  const entries = new Map(), costs = new Map()
  let bytes = 0, files = 0, localConfig
  for (let i = 0; i < h.entries; i++) {
    ctx.signal?.throwIfAborted()
    const { path, dir, size, time } = await reader.frame()
    const owner = rootOf(path)
    check(!entries.has(path) && (path === owner ? dir === !single.has(path) : entries.get(dirname(path))?.dir) &&
      typeof dir === 'boolean' && validSize(size) && (!dir || !size) && Number.isFinite(time) && Math.abs(time) <= 8.64e15)
    entries.set(path, { path, dir, size })
    bytes += size
    check(bytes <= h.bytes)
    costs.set(owner, (costs.get(owner) || 0) + size + 4096)
    const target = stage && stage.paths.get(owner).next + path.slice(owner.length)
    if (dir) {
      if (stage) await fs.mkdir(target, directory)
      continue
    }
    files++
    const yaml = path === config && manifest ? [] : null
    if (yaml) check(size <= 32 * 1024 * 1024, '配置文件超过校验上限')
    const receive = async write => {
      const digest = hash()
      for await (const chunk of reader.take(size)) {
        digest.update(chunk)
        if (yaml) yaml.push(chunk)
        if (write) await write(chunk)
      }
      check(digest.digest().equals(await reader.bytes(32)), '文件 SHA-256 校验失败')
      if (yaml) {
        const source = Buffer.concat(yaml).toString('utf8')
        if (!h.redis && ctx.plan) localConfig = source
        const accounts = await accountRows(source)
        check(JSON.stringify(accounts) === JSON.stringify(manifest.accounts), '备份归属与内含配置不一致')
      }
      ctx.progress('回读核验', bytes, h.bytes)
    }
    if (stage) {
      await saveFile(target, receive)
      await fs.utimes(target, time / 1000, time / 1000)
    } else await receive()
  }
  check(entries.get(config)?.size && bytes === h.bytes)
  const selectors = selectorsFor(entries.values())
  const sqlite = v >= 3 && await import('./sqliteRedisBackup.js')
  let redisBytes = 0
  const consume = async write => {
    const count = await readRedis(reader, async (key, expires, data) => {
      if (sqlite) sqlite.decodeSqliteRecord(key, data)
      const head = frame({ key, expires, size: data.length })
      redisBytes += head.length + data.length + 32
      if (write) {
        await write(head)
        await write(data)
        await write(hash().update(data).digest())
      }
    }, selectors)
    if (write) await write(frame({ end: count }))
    return count
  }
  const redisKeys = stage ? await saveFile(stage.incoming, consume) : await consume()
  check(h.redis || redisKeys === 0)
  await reader.finish()
  if (!stage && localConfig !== undefined) await localOnly([...entries.values()], null, localConfig)
  if (stage) {
    if (!h.redis) await localOnly([...entries.values()], stage.paths.get(config).next)
    for (const { path, dir } of [...entries.values()].reverse()) {
      if (dir) {
        const owner = rootOf(path)
        await sync(stage.paths.get(owner).next + path.slice(owner.length))
      }
    }
  }
  return { version: v, codec, createdAt: h.createdAt, files, bytes, redis: h.redis, ...(sqlite && { redisFormat: h.redisFormat }), redisKeys, redisBytes, costs, manifest }
}

async function inspect (ctx, path, stage) {
  const file = await fs.lstat(path)
  check(file.isFile() && file.size > 37, '文件无效或归档被截断')
  const handle = await fs.open(path, 'r')
  const prefix = Buffer.alloc(5), trailer = Buffer.alloc(32)
  try {
    await handle.read(prefix, 0, 5, 0)
    await handle.read(trailer, 0, 32, file.size - 32)
  } finally { await handle.close() }
  const v = archiveVersion(prefix)
  const codec = Object.keys(codecs).find(c => magic(c, v).equals(prefix))
  check(codec, '归档标识或版本不兼容')
  check(codecs[codec][1], '当前 Node.js 缺少 Zstd 解压支持，不能读取此归档')
  const digest = hash().update(prefix)
  const result = await pipeline(createReadStream(path, { start: 5, end: file.size - 33 }), async function * (source) {
    for await (const chunk of source) {
      digest.update(chunk)
      yield chunk
    }
  }, codecs[codec][1](), async source => decode(ctx, new Reader(source), codec, stage, v), { signal: ctx.signal })
  check(digest.digest().equals(trailer), '归档 SHA-256 校验失败')
  if (stage) check(stage.sha256 === trailer.toString('hex'), '暂存期间备份发生变化')
  const { costs, ...summary } = result
  return Object.defineProperty({ ...summary, archiveBytes: file.size, sha256: trailer.toString('hex') }, 'costs', { value: costs })
}

// Detect replacement or in-place edits even after the verified stream has
// been consumed, while the other archive or rollback data is being prepared.
async function archiveStamp (path) {
  const file = await fs.lstat(path, { bigint: true })
  check(file.isFile(), '归档文件无效')
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

async function peek (path, size) {
  if (size <= 37) return
  const file = await fs.open(path, 'r')
  const prefix = Buffer.alloc(5)
  try { await file.read(prefix, 0, 5, 0) } finally { await file.close() }
  const v = archiveVersion(prefix)
  const codec = Object.keys(codecs).find(c => magic(c, v).equals(prefix))
  if (!codec || !codecs[codec][1]) return
  const input = createReadStream(path, { start: 5, end: Math.min(size - 33, maxFrame * 2) })
  const stream = codecs[codec][1]()
  input.on('error', error => stream.destroy(error)).pipe(stream)
  try { return metadata(await new Reader(stream).frame(), codec, v) } finally { input.destroy(); stream.destroy() }
}

async function list (root, headers = false) {
  const files = []
  for (const [source, path] of [['full', `${home}/full`], ['import', `${home}/import/full`]]) {
    const base = await folder(root, path)
    if (!base) continue
    for (const name of await fs.readdir(base)) {
      if (!fileName.test(name)) continue
      const entry = await fs.lstat(join(base, name))
      if (entry.isFile()) {
        const manifest = headers ? await peek(join(base, name), entry.size).catch(() => undefined) : undefined
        files.push({ name, source, archiveBytes: entry.size, modifiedAt: entry.mtime.toISOString(), manifest, verified: false })
      }
    }
  }
  return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}

async function locate (root, name) {
  check(fileName.test(name), '请使用 list 列出的 .qbf 文件名，不接受路径')
  const items = (await list(root)).filter(f => f.name === name)
  check(items.length === 1, items.length ? '本地与导入目录存在同名文件，请先更名' : '未找到备份文件')
  return join(root, home, items[0].source === 'full' ? 'full' : 'import/full', name)
}

function transaction (ctx, state) {
  check(state?.version === version && typeof state.id === 'string' && /^[a-f0-9-]{36}$/.test(state.id) &&
    ['stage', 'files', 'redis', 'done'].includes(state.phase) && typeof state.name === 'string' && fileName.test(state.name) &&
    (state.ticket === undefined || (typeof state.ticket === 'string' && /^[a-f0-9]{32}$/.test(state.ticket))) &&
    (state.safetyBackup === undefined || (typeof state.safetyBackup === 'string' && fileName.test(state.safetyBackup))) &&
    Array.isArray(state.present) && new Set(state.present).size === state.present.length &&
    state.present.every(key => fullBackupRoots.includes(key)), '还原日志不兼容，请保持停机并保留现场')
  const paths = new Map()
  for (const [i, owner] of fullBackupRoots.entries()) {
    const live = join(ctx.root, owner)
    const base = join(dirname(live), `.qqbot-${state.id}-${i}`)
    paths.set(owner, { live, next: base + '.new', old: base + '.old' })
  }
  const prefix = join(ctx.home, `.redis-${state.id}`)
  return { paths, incoming: prefix + '.new', previous: prefix + '.old', sha256: state.sha256 }
}

async function record (ctx, state, phase) {
  const tmp = ctx.journal + '.part'
  await fs.rm(tmp, { force: true })
  state.phase = phase
  await saveFile(tmp, write => write(Buffer.from(JSON.stringify(state))))
  await fs.rename(tmp, ctx.journal)
  await sync(ctx.home)
}

async function fingerprint (file) {
  const digest = hash()
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

async function fromRedisFile (file, consume) {
  const input = createReadStream(file)
  try {
    const reader = new Reader(input)
    await readRedis(reader, consume)
    await reader.finish()
  } finally { input.destroy() }
}

async function replaceRedis (client, file, expected, signal, previous) {
  check(client && (await fs.lstat(file)).isFile() && await fingerprint(file) === expected, 'Redis 暂存数据校验失败')
  if (client.sqliteFile) {
    await client.beforeWrite()
    return client.replace(consume => fromRedisFile(file, consume), signal, previous && compareRedis(previous, 0))
  }
  await fromRedisFile(file)
  await client.beforeWrite()
  // SCAN is not a snapshot. Finish the iteration before removing any key.
  const keys = new Set()
  for await (const key of client.keys()) if (isFullBackupRedisKey(key)) keys.add(key)
  await fromRedisFile(file, async (key, expires, data) => {
    signal?.throwIfAborted()
    await client.put(key, expires, data)
    keys.delete(key)
  })
  for (const key of keys) {
    signal?.throwIfAborted()
    await client.delete(key)
  }
}

async function readJournal (ctx) {
  const info = await stat(ctx.journal)
  if (!info) return
  check(info.isFile() && info.nlink === 1 && info.size <= maxFrame, '还原日志无效')
  try { return JSON.parse(await fs.readFile(ctx.journal, 'utf8')) } catch { check(false, '还原日志读取失败或已损坏') }
}

async function recover (ctx, state) {
  if (state === undefined) state = await readJournal(ctx)
  if (state === undefined) return
  const tx = transaction(ctx, state)
  if (state.phase === 'redis') check(ctx.client && ctx.redisId === state.redisId, '回退需使用原还原目标 Redis 库')
  for (const owner of fullBackupRoots) check(await folder(ctx.root, dirname(owner)), '暂存父目录丢失')
  const committed = state.phase === 'done'
  if (state.phase === 'files' || state.phase === 'redis') {
    await inventory(ctx.root)
    for (const [owner, { live, old }] of [...tx.paths].reverse()) {
      if (await stat(old)) {
        await remove(live)
        await fs.rename(old, live)
      } else if (!state.present.includes(owner)) await remove(live)
      else check(await stat(live), '原始目录与回退目录均缺失')
      await sync(dirname(live))
    }
    if (state.phase === 'redis' && !(ctx.sqlite && ctx.client.unchanged)) {
      try { await replaceRedis(ctx.client, tx.previous, state.previousDigest) } catch (error) {
        if (error instanceof BackupError) throw error
        throw new BackupError('Redis 回退未完成，请检查原库连接、权限和暂存文件')
      }
    }
    // An interrupted rollback can repeat every step until this is durable.
    await record(ctx, state, 'stage')
  }
  for (const { next, old } of tx.paths.values()) {
    await remove(next)
    await remove(old)
  }
  await remove(tx.incoming)
  await remove(tx.previous)
  if (committed && state.ticket) await fs.rm(ticketFile(ctx, state.ticket), { force: true })
  await fs.rm(ctx.journal + '.part', { force: true })
  await fs.unlink(ctx.journal)
  await sync(ctx.home)
  return committed
}

// A journal is the only authority for startup recovery. Never look up the
// incoming archive, read the ticket, or enter the apply path here.
async function recoverPending (ctx, options, argv) {
  const state = await readJournal(ctx)
  if (state === undefined) return { recovered: false }
  transaction(ctx, state)
  const { phase, name, ticket, safetyBackup } = state
  if (argv) check(argv[0] === 'apply' ? ticket === argv[1] : name === argv[1] && !ticket,
    '存在未完成的还原，请使用原文件名或原维护任务恢复')
  if (phase === 'redis') {
    check(/^[a-f0-9]{64}$/.test(state.redisId) && /^[a-f0-9]{64}$/.test(state.previousDigest), 'Redis 回退标识或摘要无效')
    ctx.legacyJournal = state.redisIdentityVersion === undefined
    await connectRedis(ctx, options, state.redisId, true)
  }
  const committed = await recover(ctx, state)
  const result = { name, recovered: true, restored: committed, retryRestore: !committed }
  return argv ? result : { ...result, phase, ticket, safetyBackup }
}

export async function recoverFullBackup (options = {}) {
  try {
    const root = resolve(options.root || process.cwd())
    const journal = join(root, home, journalName)
    if (!await stat(journal)) return { recovered: false }
    const base = await folder(root, home)
    if (!base) return { recovered: false }
    check(!options.live, '请在启动框架前恢复还原日志')
    const ctx = { root, home: base, journal }
    const unlock = await lock(ctx)
    try { return await recoverPending(ctx, options) } finally {
      try { await ctx.client?.close() } finally { await unlock() }
    }
  } catch (error) {
    const reason = error.code === 'QQBOT_FULL_BACKUP' ? error.message : '请核对还原日志、磁盘权限和原 Redis 库'
    throw new BackupError(`启动前还原恢复失败，请保持停机。${reason}`)
  }
}

async function prepare (ctx, tx, summary, estimate) {
  const volumes = new Map()
  const add = async (path, bytes, history = false) => {
    const { dev } = await fs.stat(path)
    const volume = volumes.get(dev) || { path, bytes: 0, scratch: 0 }
    volume.bytes += bytes
    // History stores are merged sequentially, reusing scratch space.
    if (history) volume.scratch = Math.max(volume.scratch, bytes + estimate.historyBytes * 2)
    volumes.set(dev, volume)
  }
  await add(ctx.home, summary.redisBytes)
  if (ctx.sqlite) await add(ctx.client.sqliteFile, 2 * (summary.redisBytes + (estimate?.redisBytes || 0)))
  if (estimate) {
    await add(ctx.home, estimate.redisBytes)
    await add(ctx.full || ctx.home, estimate.safetyBytes)
  }
  for (const [owner, { next, old }] of tx.paths) {
    const parent = await folder(ctx.root, dirname(owner), !estimate)
    check(parent, '暂存父目录缺失')
    check(!await stat(next) && !await stat(old), '暂存目录冲突')
    const history = estimate && summary.manifest?.range === 'no-history' &&
      ['plugins/QQBot-Plugin/db', 'data/QQBotUserManage', 'data/QQBotAdvancedWelcome'].includes(owner)
    await add(parent, summary.costs.get(owner) || 0, history)
  }
  for (const { path, bytes, scratch } of volumes.values()) await space(ctx, path, bytes + scratch)
}

function restoreState (ctx, name, summary, rows) {
  return {
    version, name, sha256: summary.sha256, id: randomUUID(), phase: 'stage', redisId: ctx.redisId, redisIdentityVersion: 2,
    ticket: ctx.ticket, safetyBackup: ctx.safetyBackup,
    present: rows.filter(r => fullBackupRoots.includes(r.path)).map(r => r.path)
  }
}

async function inspectMaintenance (ctx, path, online) {
  const stamp = await archiveStamp(path)
  const summary = await inspect(ctx, path)
  check(summary.sha256 === ctx.plan.sha256 && summary.manifest?.accounts?.length, '归档已发生变化，请重新预览')
  check(summary.redis === !!ctx.client, '归档与目标 Redis 模式不一致，请核对选库')
  const rows = await inventory(ctx.root, { estimate: online })
  if (!ctx.client) await localOnly(rows, join(ctx.root, config))
  else await ctx.client.beforeWrite()
  let redisBytes = 0, historyBytes = 0, bytes = 0
  const before = new Map()
  const observe = online ? null : (key, expires, data) => before.set(key, { expires, digest: redisSignature(data) })
  for await (const chunk of redisRecords(ctx.client, selectorsFor(rows), observe)) {
    ctx.check()
    redisBytes += chunk.length
  }
  for (const row of rows) {
    bytes += row.size
    if (/^(?:plugins\/QQBot-Plugin\/db\/(?:userManage|advancedWelcome)|data\/QQBot(?:UserManage|AdvancedWelcome))\//.test(row.path)) historyBytes += row.size
  }
  const safetyBytes = Math.ceil((bytes + redisBytes) * 1.02) + rows.length * 1024
  const estimate = { bytes, historyBytes, redisBytes, safetyBytes }
  await prepare(ctx, transaction(ctx, restoreState(ctx, ctx.plan.name, summary, rows)), summary, estimate)
  await maintenancePlan(ctx, ctx.ticket)
  ctx.check()
  check(await archiveStamp(path) === stamp, '归档已发生变化，请重新预览')
  return { summary, rows, before, estimate, stamp }
}

async function restore (ctx, name, path, summary, maintenance) {
  const rows = maintenance?.rows || await inventory(ctx.root)
  if (maintenance) {
    ctx.progress('创建还原前安全备份', 0, 0)
    const comparison = compareRedis(maintenance.before)
    const safety = await create({ ...ctx, observeRedis: comparison.observe }, rows)
    comparison.finish()
    ctx.safetyBackup = safety.name
    maintenance.safetyStamp = await archiveStamp(join(ctx.full, safety.name))
    await maintenancePlan(ctx, ctx.ticket)
    await unchanged(ctx.root, rows)
  } else if (!ctx.client) await localOnly(rows, join(ctx.root, config))
  const state = restoreState(ctx, name, summary, rows)
  const tx = transaction(ctx, state)
  const previous = ctx.sqlite && (maintenance?.before || new Map())
  await prepare(ctx, tx, summary)
  await record(ctx, state, 'stage')
  try {
    ctx.progress('解压并核验还原文件', 0, 0)
    await inspect(ctx, path, tx)
    if (summary.manifest?.range === 'no-history') {
      ctx.progress('合并本机聊天历史', 0, 0)
      const { preserveHistory } = await import('./backupHistory.js')
      await preserveHistory({ root: ctx.root, paths: tx.paths, signal: ctx.signal, Level: ctx.Level })
    }
    if (ctx.client) {
      ctx.progress('保存 Redis 回退数据', 0, 0)
      await ctx.client.beforeWrite()
      await pipeline(redisRecords(ctx.client), output(tx.previous), { signal: ctx.signal })
      await sync(tx.previous)
      const comparison = maintenance && compareRedis(maintenance.before, ctx.sqlite ? 0 : 2)
      const observe = comparison?.observe || (previous ? (key, expires, data) => previous.set(key, { expires, digest: redisSignature(data) }) : undefined)
      await fromRedisFile(tx.previous, observe)
      comparison?.finish()
      state.previousDigest = await fingerprint(tx.previous)
      state.incomingDigest = await fingerprint(tx.incoming)
    }
    await space(ctx, ctx.home, 0)
    await unchanged(ctx.root, rows)
    ctx.check()
    if (maintenance) {
      await maintenancePlan(ctx, ctx.ticket)
      check(await archiveStamp(path) === maintenance.stamp, '归档已发生变化，请重新预览')
      check(await archiveStamp(join(ctx.full, ctx.safetyBackup)) === maintenance.safetyStamp, '还原前安全备份已变化，已取消还原')
    }
    await record(ctx, state, 'files')
    let switched = 0
    for (const [owner, { live, next, old }] of tx.paths) {
      ctx.progress('切换配置与业务数据库', switched++, tx.paths.size)
      ctx.signal?.throwIfAborted()
      if (state.present.includes(owner)) {
        await fs.rename(live, old)
        await sync(dirname(live))
      }
      if (await stat(next)) await fs.rename(next, live)
      await sync(dirname(live))
    }
    if (ctx.client) {
      ctx.progress('还原 Redis 业务数据', 0, 0)
      await record(ctx, state, 'redis')
      await replaceRedis(ctx.client, tx.incoming, state.incomingDigest, ctx.signal, previous)
    }
    ctx.signal?.throwIfAborted()
    await record(ctx, state, 'done')
  } catch (error) {
    let committed
    try { committed = await recover(ctx) } catch {
      check(false, '回退尚未完成，请保留还原日志和暂存文件，修复磁盘或 Redis 后重启框架自动回退')
    }
    if (!committed) {
      if (maintenance && !(error instanceof BackupError)) throw new BackupError('还原中断，已回退并保留还原前安全备份')
      throw error
    }
  }
  ctx.progress('清理已提交的还原任务', 0, 0)
  try { await recover(ctx) } catch {
    check(false, '还原已提交，清理未完成，请保留还原日志并重启框架完成清理，勿重复还原')
  }
  return { name, ...summary, restored: true, safetyBackup: ctx.safetyBackup }
}

async function checkLock (path) {
  const info = await stat(path)
  if (!info) return
  check(info.isDirectory(), '操作锁无效')
  const entries = await fs.readdir(path)
  if (!entries.length) return
  const match = /^(\d+)-[a-f\d-]{36}$/.exec(entries[0])
  check(entries.length === 1 && match, '操作锁异常，请检查其他备份进程')
  let running = true
  try { process.kill(Number(match[1]), 0) } catch (error) { running = error.code !== 'ESRCH' }
  check(!running, '另一个完整备份或还原正在运行')
  return join(path, entries[0])
}

async function lock (ctx) {
  const path = join(ctx.home, '.full-lock')
  const owner = `${process.pid}-${randomUUID()}`
  const tmp = path + '-' + owner
  await fs.mkdir(tmp, directory)
  try {
    await fs.writeFile(join(tmp, owner), '', { flag: 'wx', mode })
    const stale = await checkLock(path)
    if (stale) await fs.unlink(stale)
    // Atomic rename cannot replace a directory containing another owner's file.
    await fs.rename(tmp, path)
  } finally { await remove(tmp) }
  return async () => {
    await fs.unlink(join(path, owner))
    await fs.rmdir(path).catch(err => { if (err.code !== 'ENOTEMPTY') throw err })
  }
}

function context (options, range = 'all') {
  const root = resolve(options.root || process.cwd())
  return { root, home: join(root, home), journal: join(root, home, journalName),
    signal: options.signal, codec: options.codec, statfs: options.statfs || fs.statfs,
    live: options.live, Level: options.Level, range,
    check () {
      options.signal?.throwIfAborted()
      check(!options.current || options.current(), '权限或账号环境已变化')
    },
    progress: (phase, done, total) => options.onProgress?.({ phase, done, total }) }
}

// Online feasibility only. No lock files, directory creation, native database
// opens, flushes or writes. Apply repeats all checks with writers stopped.
export async function preflightMaintenance (ticket, options = {}) {
  const ctx = context(options)
  try {
    ctx.check()
    check(await folder(ctx.root, 'plugins/QQBot-Plugin') && await folder(ctx.root, home), '无法确认框架目录或维护任务')
    check(!await stat(ctx.journal), '上次还原未清理，请先恢复')
    await checkLock(join(ctx.home, '.full-lock'))
    ctx.ticket = ticket
    ctx.plan = await maintenancePlan(ctx, ticket)
    const path = await locate(ctx.root, ctx.plan.name)
    ctx.full = await folder(ctx.root, `${home}/full`)
    try {
      await connectRedis(ctx, options, ctx.plan.redisId)
      const { summary, estimate } = await inspectMaintenance(ctx, path, true)
      return { ready: true, ticket, name: ctx.plan.name, ...summary, estimate }
    } finally { await ctx.client?.close() }
  } catch (error) {
    if (error.code === 'QQBOT_FULL_BACKUP') throw error
    throw new BackupError('维护预检失败，请核对任务、归档、配置、磁盘和 Redis 权限')
  }
}

export async function runFullBackup (argv, options = {}) {
  let [command, name, confirm] = argv
  check((['list', 'create', 'estimate'].includes(command) && argv.length === 1) ||
    (command === 'create' && name === '--no-history' && argv.length === 2) ||
    (command === 'plan' && argv.length === 3 && /^[a-f0-9]{64}$/.test(confirm)) ||
    (command === 'verify' && argv.length === 2) ||
    (['restore', 'apply'].includes(command) && !options.live && argv.length === 3 && confirm === '--confirm'),
  '用法：create [--no-history] | list | estimate | verify 文件名 | restore 文件名 --confirm | apply 任务号 --confirm')
  const ctx = context(options, name === '--no-history' ? 'no-history' : 'all')
  const { root } = ctx
  if (command !== 'create') ctx.check()
  if (command === 'list') return { files: await list(root, true) }
  if (command === 'estimate') return (await import('./onlineBackup.js')).estimate(ctx, inventory)
  if (command === 'verify') return { name, ...await inspect(ctx, await locate(root, name)) }
  check(await folder(root, 'plugins/QQBot-Plugin'), '请在框架根目录运行，插件目录必须为真实目录')
  await folder(root, home, true)
  const unlock = await lock(ctx)
  try {
    const interrupted = await stat(ctx.journal)
    if (interrupted) {
      check(command === 'restore' || command === 'apply', '上次还原未清理，请保留还原日志并重启框架自动恢复')
      return await recoverPending(ctx, options, argv)
    }
    for (const item of await fs.readdir(ctx.home, { withFileTypes: true })) {
      if (item.isDirectory() && /^\.snapshot-[a-zA-Z0-9]{6}$/.test(item.name) &&
        (await stat(join(ctx.home, item.name, '.qqbot-snapshot')))?.isFile()) await remove(join(ctx.home, item.name))
    }
    if (command === 'apply') {
      ctx.ticket = name
      ctx.plan = await maintenancePlan(ctx, name)
      name = ctx.plan.name
      command = 'restore'
    }
    if (command === 'plan') {
      const summary = await inspect(ctx, await locate(root, name))
      const { accounts, configDigest } = await targetConfig(ctx)
      check(summary.sha256 === confirm && summary.manifest?.accounts?.length && ctx.live?.allowed([...accounts, ...summary.manifest.accounts]), '文件或授权范围已变化，请重新预览')
      ctx.check()
      const ticket = randomUUID().replaceAll('-', '')
      const target = await redisTarget(options)
      compatible(summary, target)
      const redisId = target.id
      await fs.writeFile(ticketFile(ctx, ticket), JSON.stringify({ name, sha256: confirm, accounts, configDigest, redisId, expires: Date.now() + 86400000 }), { flag: 'wx', mode, flush: true })
      await sync(ctx.home)
      return { ticket, command: `node ${maintenancePath} apply ${ticket} --confirm` }
    }
    const path = command === 'restore' ? await locate(root, name) : null
    const direct = path && !ctx.plan ? await inspect(ctx, path) : null
    await connectRedis(ctx, options, ctx.plan?.redisId, !!path, direct)
    ctx.full = await folder(root, `${home}/full`, true)
    if (command === 'restore') {
      const maintenance = ctx.plan && await inspectMaintenance(ctx, path, false)
      return await restore(ctx, name, path, maintenance?.summary || direct, maintenance)
    }
    await folder(root, `${home}/import/full`, true)
    for (const file of await fs.readdir(ctx.full)) {
      if (/^QQBot-full-\d{8}T\d{9}Z-[a-f\d]{8}\.qbf\.part$/.test(file)) await fs.rm(join(ctx.full, file))
    }
    return await build(ctx)
  } finally {
    try { await ctx.client?.close() } finally { await unlock() }
  }
}

// Only direct execution may run maintenance. Importing the plugin must not
// consume framework arguments or attach process signal handlers.
if (import.meta.main ?? (process.argv[1] === import.meta.filename)) {
  const argv = process.argv.slice(2)
  const command = ['list', 'estimate', 'verify', 'create', 'restore', 'apply'].includes(argv[0]) ? argv[0] : null
  const stop = new AbortController()
  const interrupt = () => stop.abort()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const event of signals) process.on(event, interrupt)
  try {
    check(import.meta.filename === await fs.realpath(maintenancePath).catch(() => null), '请在框架根目录执行维护命令')
    const result = await runFullBackup(argv, { signal: stop.signal })
    console.log(JSON.stringify({ ok: true, command, ...result }))
  } catch (error) {
    // Redis, YAML and filesystem errors may include account or credential material.
    const message = error.code === 'QQBOT_FULL_BACKUP' ? error.message
      : stop.signal.aborted ? '操作已中断，请保持停机并检查还原日志'
        : error.code === 'ENOSPC' ? '磁盘空间不足'
          : command === 'verify' ? '备份读取、解压或完整性校验失败'
            : '操作失败，请检查停机状态、权限、磁盘、归档及 Redis 连接和依赖'
    console.error(JSON.stringify({ ok: false, command, error: message }))
    process.exitCode = stop.signal.aborted ? 130 : 1
  } finally {
    for (const event of signals) process.off(event, interrupt)
  }
}
