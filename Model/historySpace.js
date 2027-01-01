import { createHash } from 'node:crypto'
import { lstat, readdir, realpath, statfs } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { compactCopies, legacyCopies } from './historyCompact.js'

const GiB = 1024 ** 3
const valid = n => Number.isSafeInteger(n) && n >= 0
const sidecars = ['', '-wal', '-shm', '-journal'].flatMap(s => [s, '.owner' + s])

async function available (path) {
  const volume = await statfs(path)
  const free = volume.bavail * volume.bsize
  if (!valid(free)) throw Error('无法核实可用空间')
  return free
}

// Measure a shared store, never assign file sizes to a bot or environment.
// Ignore verification subdirectories. Compactions can retire files during
// lstat, so retry a changed listing once without waiting for a quiet store.
export async function measureSpace (db) {
  const path = db.location, sqlite = typeof db.sqliteSpace === 'function'
  const root = await lstat(path)
  if (!(sqlite ? root.isFile() : root.isDirectory())) throw Error('历史库路径无效')
  for (let attempt = 0; ; attempt++) {
    const files = sqlite ? sidecars.map(s => path + s) : (await readdir(path, { withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => join(path, entry.name))
    const links = new Set()
    let bytes = 0, wal = 0, changed = false
    for (let offset = 0; offset < files.length; offset += 32) {
      await Promise.all(files.slice(offset, offset + 32).map(async file => {
        let info
        try { info = await lstat(file) } catch (error) {
          if (error.code !== 'ENOENT' || file === path) throw error
          if (!sqlite) changed = true
          return
        }
        if (!info.isFile() || !valid(info.blocks)) throw Error('无法核实历史库文件占用')
        if (info.nlink > 1) {
          const key = `${info.dev}:${info.ino}`
          if (links.has(key)) return
          links.add(key)
        }
        const allocated = info.blocks * 512
        bytes += allocated
        if (sqlite && file === path + '-wal') wal = allocated
      }))
    }
    if (changed && !attempt) continue
    if (!valid(bytes)) throw Error('无法核实历史库占用')
    const free = await available(path)
    if (!sqlite) return { bytes, free, engine: 'level' }
    const { reusable } = db.sqliteSpace()
    if (!valid(reusable)) throw Error('无法核实 SQLite 空闲页')
    return { bytes, free, engine: 'sqlite', reusable, wal }
  }
}

// This order defines persisted progress. Each interval ends at the next
// boundary or the byte successor of the bot's trailing colon. Hash-only
// receipt keys have no bot prefix and must not trigger a global compaction.
function ranges (bot, scope) {
  const result = []
  function add (prefix, cuts = '') {
    let from = prefix
    for (const cut of cuts) {
      result.push([from, prefix + cut])
      from = prefix + cut
    }
    result.push([from, prefix.slice(0, -1) + ';'])
  }
  for (const dialog of [`${bot}:`, `user:${bot}:`]) {
    for (const head of ['historyItem:', 'historyRaw:', 'historyTime:', 'historySearchDoc:1:historyItem:',
      'historyScopeSeq:["', 'historyAlias:["']) add(head + dialog, '48Cc')
    for (const head of ['history:', 'historyHead:', 'historyGroupTime:1:', 'historyGroupCheck:1:']) add(head + dialog)
  }
  for (const head of ['historyReceivedGroup:', 'recentGroup:', 'recentUser:']) add(`${head}${bot}:`)
  for (const head of [...compactCopies, ...legacyCopies]) add(`${head}${bot}:`, '123456789abcdef')
  // Append only, to preserve the numbering of earlier checkpoints. Binding
  // keys use the JSON-encoded account scope, not the plain numeric bot ID.
  if (scope) {
    const account = JSON.parse(scope)
    if (!Array.isArray(account) || account.length !== 3 || account[0] !== String(bot) || typeof account[2] !== 'boolean') throw Error('账号范围无效')
    const prefix = 'fullBinding:[' + JSON.stringify(scope)
    result.push([prefix + ',', prefix + '-'])
  }
  return result
}

export async function reclaimSpace (db, bot, { gate, progress, start = 0, scope } = {}) {
  if (!(typeof bot === 'string' || valid(bot)) || !/^\d+$/.test(bot)) throw Error('历史库回收范围无效')
  const before = await measureSpace(db)
  const sqlite = before.engine === 'sqlite'
  const segments = sqlite ? [null] : ranges(bot, scope)
  if (!valid(start) || start > segments.length) throw Error('历史库回收断点无效')
  if (!sqlite && (typeof db.compactRange !== 'function' || typeof db.approximateSize !== 'function')) throw Error('当前历史库不支持原生压实')
  for (let i = start; i < segments.length; i++) {
    await gate?.()
    // PASSIVE does not truncate the WAL. Synchronous TRUNCATE or VACUUM on
    // the live writer could stall messages or contend with snapshot readers.
    if (!sqlite) {
      const bounds = segments[i]
      const estimate = await db.approximateSize(...bounds)
      if (!valid(estimate) || !valid(GiB + estimate)) throw Error('无法核实压实范围大小')
      // Other account ranges may overlap the same tables. Snapshots can pin
      // old versions, so never count expected savings towards the next call.
      if (await available(db.location) < GiB + estimate) throw Object.assign(Error('空间不足'), { code: 'ENOSPC' })
      try { await db.compactRange(...bounds) } catch (error) {
        // Native LevelDB can wrap a failed write as LEVEL_IO_ERROR.
        if (/\bENOSPC\b|no space left on device/i.test(error.message)) {
          throw Object.assign(Error('空间不足', { cause: error }), { code: 'ENOSPC' })
        }
        throw error
      }
    }
    await progress?.(i + 1, segments.length)
  }
  const after = await measureSpace(db)
  return sqlite ? { before, after, maintenance: Boolean(after.reusable || after.wal) } : { before, after }
}

const entry = 'plugins/QQBot-Plugin/Model/historySpace.js'

export function vacuumBudget (db, usage) {
  const required = GiB + 2 * Math.max(usage.bytes, db.sqliteSpace().logical)
  if (!valid(required)) throw Error('无法核实深度回收所需空间')
  return required
}

// Run in a dedicated maintenance process after releasing the live DB handles.
export async function vacuumHistory () {
  const root = process.cwd()
  const directory = resolve(root, 'data/QQBotUserManage')
  const path = join(directory, 'rows.sqlite')
  const marker = join(directory, 'rows-imported.json')
  const owner = path + '.owner'

  function check (condition, message) {
    if (!condition) throw Object.assign(Error(message), { code: 'HISTORY_SPACE' })
  }

  async function validatePaths () {
    check(await realpath(resolve(root, entry)).catch(() => null) === import.meta.filename, '请在框架根目录执行历史库维护')
    for (const dir of [resolve(root, 'data'), directory]) check((await lstat(dir)).isDirectory(), '数据目录无效或含链接')
    for (const base of [path, owner, marker]) {
      for (const suffix of base === marker ? [''] : ['', '-wal', '-shm', '-journal']) {
        const file = await lstat(base + suffix).catch(error => {
          if (error.code !== 'ENOENT' || !suffix) throw error
        })
        if (!file) continue
        check(file.isFile() && file.nlink === 1 && (base === owner || suffix || file.size), '数据库文件为空、类型异常或含链接')
      }
    }
  }

  await validatePaths()
  const { sqliteSpace, verifyHistoryImport } = await import('./historyFallbackDb.js')
  function verify (writer) {
    check(writer.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok', 'SQLite 完整性校验失败')
    verifyHistoryImport(writer, path, marker)
    const hash = createHash('sha256')
    const rows = writer.prepare('SELECT CAST(k AS BLOB) AS k, CAST(v AS BLOB) AS v FROM kv ORDER BY k')
    for (const { k, v } of rows.iterate()) hash.update(`${k.length}:${v.length}:`).update(k).update(v)
    return hash.digest('hex')
  }

  process.env.SQLITE_TMPDIR = directory
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const lock = new DatabaseSync(owner)
  let writer
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    await validatePaths()
    writer = new DatabaseSync(path)
    writer.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE')
    check(writer.prepare('PRAGMA journal_mode').get().journal_mode === 'wal', '需要 WAL 模式的历史库')
    writer.exec('BEGIN EXCLUSIVE; COMMIT')
    const db = { location: path, sqliteSpace: () => sqliteSpace(writer) }
    async function budget () {
      const usage = await measureSpace(db)
      check(usage.free >= vacuumBudget(db, usage), '磁盘空间不足，需预留两倍库大小和 1 GiB')
      return usage
    }
    function checkpoint () {
      const row = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      check(!row.busy && row.log === 0 && row.checkpointed === 0, 'WAL 检查点未完成，请确认所有进程已释放历史库')
    }
    const before = await budget()
    const digest = verify(writer)
    checkpoint()
    await budget()
    writer.exec('VACUUM')
    checkpoint()
    check(verify(writer) === digest, '维护前后数据不一致，请保持历史库关闭并核对备份')
    return { before, after: await measureSpace(db) }
  } finally {
    try { writer?.close() } finally { lock.close() }
  }
}

if (import.meta.main ?? (process.argv[1] === import.meta.filename)) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== '--vacuum') {
      throw Object.assign(Error(`请先备份并停止框架及所有读写进程，在框架根目录执行 node ${entry} --vacuum`), { code: 'HISTORY_SPACE' })
    }
    console.log(JSON.stringify({ ok: true, ...await vacuumHistory() }))
  } catch (error) {
    const message = error.code === 'HISTORY_SPACE' ? error.message
      : [5, 6].includes(error.errcode) ? '历史库仍被占用，请完全停机'
        : error.errcode === 13 || error.code === 'ENOSPC' ? '磁盘空间不足'
          : '维护失败，请保持停机，核对历史库路径、权限、导入标记和备份'
    console.error(JSON.stringify({ ok: false, error: message }))
    process.exitCode = 1
  }
}
