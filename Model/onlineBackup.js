import * as fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'

const dbRoot = 'plugins/QQBot-Plugin/db'
const native = /^(?:CURRENT|LOCK|LOG(?:\.old)?|MANIFEST-\d+|\d+\.(?:log|ldb|sst|dbtmp))$/
const sqliteFile = /\.sqlite(?:\.owner)?(?:-(?:wal|shm|journal))?$/
const historyDb = `${dbRoot}/userManage`
const error = message => Object.assign(Error(message), { code: 'QQBOT_FULL_BACKUP' })
const directory = { recursive: true, mode: 0o700 }

// Only use handles owned by the plugin. Never reopen an active Level directory
// or copy individual files from its changing set of tables and logs.
async function handles (ctx) {
  const result = new Map()
  for (const db of await ctx.live.databases()) {
    if (!db?.location || db.status === 'closed') continue
    const path = relative(ctx.root, resolve(db.location))
    if (!(path.startsWith(`${dbRoot}/`) || path.startsWith('data/QQBot/')) || db.status !== 'open' || !db.supports?.explicitSnapshots || (result.has(path) && result.get(path) !== db)) {
      throw error('数据库正在切换或不支持在线快照，请检查数据库状态后重试')
    }
    result.set(path, db)
  }
  return result
}

export async function estimate (ctx, inventory) {
  const rows = await inventory(ctx.root, { estimate: true })
  const disk = await ctx.statfs(join(ctx.root, 'data'), { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return ctx.statfs(ctx.root, { bigint: true })
  })
  const bytes = rows.reduce((n, r) => n + r.size, 0)
  const historyBytes = rows.filter(r => r.path.startsWith(historyDb + '/') || r.path.startsWith('data/QQBotUserManage/'))
    .reduce((n, r) => n + r.size, 0)
  return { bytes, historyBytes, free: Number(disk.bavail * disk.bsize) }
}

async function copyLevel (ctx, dir, db, snapshot, history) {
  const Level = ctx.Level || (await import('level')).Level
  const binary = { keyEncoding: 'buffer', valueEncoding: 'buffer' }
  const output = new Level(dir, { ...binary, errorIfExists: true })
  try {
    await output.open()
    let done = 0
    for (const { keysOnly, gte, lt } of history ? history.historyRanges() : [{}]) {
      const options = { ...binary, snapshot, fillCache: false, highWaterMarkBytes: 1024 * 1024 }
      if (gte) options.gte = Buffer.from(gte)
      if (lt) options.lt = Buffer.from(lt)
      const cursor = keysOnly ? db.keys(options) : db.iterator(options)
      try {
        for (;;) {
          ctx.check()
          const batch = await cursor.nextv(2048)
          if (!batch.length) break
          const writes = keysOnly ? batch.map(key => ({ type: 'put', key, value: Buffer.alloc(0) }))
            : batch.map(([key, value]) => ({ type: 'put', key, value }))
          await output.batch(writes)
          done += batch.length
          ctx.progress('已扫描键', done, 0)
          await yieldTurn()
        }
      } finally { await cursor.close() }
    }
  } finally { await output.close() }
}

// Pin all native views in one JS turn. BEGIN alone is deferred in SQLite,
// so force a read before yielding. The writer remains usable in WAL mode.
function pin (ctx, levels, files, views) {
  for (const [path, db] of levels) {
    const snapshot = db.snapshot()
    views.push({ path, db, snapshot, close: () => snapshot.close() })
  }
  for (const row of files.filter(r => r.path.endsWith('.sqlite') && r.size)) {
    const sqlite = process.getBuiltinModule?.('node:sqlite')
    if (!sqlite?.backup) throw error('SQLite 在线备份需要支持 node:sqlite.backup 的 Node.js')
    const reader = new sqlite.DatabaseSync(join(ctx.root, row.path), { readOnly: true })
    views.push({ path: row.path, reader, close: () => reader.close(), backup: sqlite.backup })
    reader.exec('BEGIN; SELECT count(*) FROM sqlite_master')
  }
}

async function copyRows (ctx, rows, dest) {
  let done = 0
  for (const row of rows) {
    ctx.check()
    const file = join(dest, row.path)
    await fs.mkdir(row.dir ? file : dirname(file), directory)
    if (!row.dir) {
      await fs.copyFile(join(ctx.root, row.path), file, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      await fs.utimes(file, row.time / 1000, row.time / 1000)
    }
    ctx.progress('文件快照', ++done, rows.length)
  }
}

export async function stageBackup (ctx, dest, inventory, captureRedis) {
  const slim = ctx.range === 'no-history'
  const history = slim && await import('./backupHistory.js')
  const views = []
  try {
    ctx.progress('刷新存储', 0, 0)
    await ctx.live?.flush()
    const levels = ctx.live ? await handles(ctx) : new Map()
    const skip = path => (slim && history.historyOnlyPath(path)) ||
      (levels.has(dirname(path)) && native.test(basename(path)))
    const scan = () => inventory(ctx.root, { skip, sqlite: !!ctx.live })
    const rows = await scan()
    const paths = new Set(rows.filter(r => r.dir).map(r => r.path))
    for (const path of levels.keys()) if (!paths.has(path)) throw error('在线数据库目录与备份范围不一致')
    if (ctx.live) {
      const data = new Set(rows.filter(r => r.path.endsWith('.sqlite') && r.size > 0 && !r.dir).map(r => r.path))
      for (const row of rows) if (sqliteFile.test(row.path) && !data.has(row.path.replace(/(\.sqlite)(?:\.owner)?(?:-(?:wal|shm|journal))?$/, '$1'))) {
        throw error('SQLite 主库缺失或为空，请核对存储后再备份')
      }
    }
    const ordinary = list => list.filter(r => !ctx.live || !sqliteFile.test(r.path))
      .map(r => r.dir ? { path: r.path, dir: true, ino: r.ino } : r)
    const files = ordinary(rows)
    if (ctx.live) {
      const confirmRedis = await captureRedis()
      ctx.check()
      pin(ctx, levels, rows, views)
      await confirmRedis()
    }
    await copyRows(ctx, files, dest)
    const after = await scan()
    const dbNames = list => list.filter(r => r.path.endsWith('.sqlite')).map(r => [r.path, r.ino, !!r.size])
    if (JSON.stringify(ordinary(after)) !== JSON.stringify(files) || JSON.stringify(dbNames(rows)) !== JSON.stringify(dbNames(after))) {
      throw error('文件在取得快照期间发生变化，请稍后重试')
    }
    for (const view of views.sort((a, b) => Number(!!b.reader) - Number(!!a.reader))) {
      ctx.check()
      const target = join(dest, view.path)
      if (view.reader) {
        await view.backup(view.reader, target, { rate: 256, progress ({ totalPages, remainingPages }) {
          ctx.check()
          ctx.progress('SQLite 快照', totalPages - remainingPages, totalPages)
        } })
      } else {
        const filter = slim && view.path === historyDb ? history : undefined
        await copyLevel(ctx, target, view.db, view.snapshot, filter)
      }
      await view.close()
      view.close = null
    }
    if (slim) {
      ctx.progress('排除历史', 0, 0)
      await history.stripHistory({ root: dest, Level: ctx.Level, signal: ctx.signal })
    }
  } finally {
    await Promise.allSettled(views.map(async view => view.close?.()))
  }
}
