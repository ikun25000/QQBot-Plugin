import { createHash } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { AsyncLocalStorage } from 'node:async_hooks'

// Keep the journal and the data it describes in the same atomic database.
const meta = id => `migration:v1:${encodeURIComponent(id)}`
const backup = id => `migration-copy:v1:${encodeURIComponent(id)}`
const put = (key, value) => ({ type: 'put', key, value })
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// DAU initialization and independent migrations can use the same DB helpers
// concurrently. Only the selected worker's async chain observes its pause.
const migrationRuntime = new AsyncLocalStorage()
export const runLegacyMigration = (runtime, work) => migrationRuntime.run(runtime, work)

function reportProgress (id, state) {
  if (!String(id).startsWith('legacy-')) return
  try { migrationRuntime.getStore()?.report?.(id, state) } catch {}
}

export function reportLegacyMigrationProgress (id, state) {
  reportProgress(id, state)
}

export async function legacyMigrationCheckpoint (id, state) {
  reportProgress(id, state)
  if (String(id).startsWith('legacy-')) await migrationRuntime.getStore()?.gate?.(id, state)
}
export const readProgress = (db, id) => db.get(meta(id))

function report (id, state) {
  const name = { dau: 'DAU', calls: '接口调用', 'active-v1': '群活跃', interaction: '互动历史' }[id.split(':')[0]]
  const text = { completed: '完成', running: '进行中', failed: '中断，源数据或备份已保留' }[state.status]
  if (!name || !text || (!state.processed && state.status !== 'failed')) return
  try {
    globalThis.Bot?.makeLog?.(state.status === 'failed' ? 'error' : 'info',
      [`${name}数据迁移${text}，已处理 ${state.processed}，已核对 ${state.verified}`], 'QQBot-Plugin')
  } catch {}
}

export async function saveProgress (db, id, fields, ops = []) {
  const old = await readProgress(db, id)
  const now = Date.now()
  const next = { version: 0, targetVersion: 1, processed: 0, verified: 0, startedAt: now, ...old, ...fields, updatedAt: now }
  if (/^legacy-(chat|active):/.test(id) && !Number.isSafeInteger(next.total) && next.backup) {
    const manifest = await db.get(backup(id))
    if (Number.isSafeInteger(manifest?.count)) next.total = manifest.count
  }
  if (next.status === 'completed') Object.assign(next, { version: 1, completedAt: now, lastError: null })
  const notify = next.status !== 'running' || now - (old?.loggedAt || 0) >= 10000
  if (notify) next.loggedAt = now
  await db.batch([...ops, put(meta(id), next)], { sync: true })
  if (notify) report(id, next)
  // Callers can hold a dialog or group write lane until readback. Pause only
  // at explicit checkpoints after that lane is released.
  reportProgress(id, next)
  return next
}

export async function * migrationBatches (entries) {
  let rows = [], size = 0
  for await (const entry of entries) {
    const length = Buffer.byteLength(JSON.stringify(entry))
    if (rows.length && (rows.length >= 500 || size + length > 4 * 1024 * 1024)) {
      yield rows
      await yieldToIO()
      rows = []; size = 0
    }
    rows.push(entry)
    size += length
  }
  if (rows.length) yield rows
}

// The manifest is published last. An interruption before then leaves the
// original untouched. Retries replace incomplete pages by ordinal.
export async function backupRows (db, id, entries, { expires } = {}) {
  const key = backup(id)
  const previous = await db.get(key)
  if (previous) {
    for await (const _ of readBackup(db, id, true)) { /* verify before reuse */ }
    await legacyMigrationCheckpoint(id, { status: 'running', stage: 'copy', total: previous.count })
    return id
  }
  const ttl = expires ? { expiredTime: expires } : {}
  let pages = 0, count = 0
  const hash = createHash('sha256')
  for await (const rows of migrationBatches(entries)) {
    // Check the actual filesystem before the first page and periodically.
    // This is a lower bound. Database compaction can still require more space.
    if (pages % 32 === 0 && typeof db.location === 'string') {
      const disk = await statfs(db.location)
      if (disk.bavail * disk.bsize < Buffer.byteLength(JSON.stringify(rows))) {
        throw Object.assign(Error('磁盘空间不足，迁移备份未完成'), { code: 'ENOSPC' })
      }
    }
    const page = `${key}:${pages++}`, checksum = digest(rows)
    await db.batch([put(page, { ...ttl, rows, checksum })], { sync: true })
    const saved = await db.get(page)
    if (!saved || checksum !== saved.checksum || checksum !== digest(saved.rows)) throw Error('迁移备份写入校验失败')
    hash.update(checksum)
    count += rows.length
    await legacyMigrationCheckpoint(id, { status: 'running', stage: 'backup', backupPages: pages, backupProcessed: count, updatedAt: Date.now() })
  }
  const manifest = { ...ttl, pages, count, checksum: hash.digest('hex'), createdAt: Date.now() }
  await db.batch([put(key, manifest)], { sync: true })
  if (digest(await db.get(key)) !== digest(manifest)) throw Error('迁移备份清单校验失败')
  await legacyMigrationCheckpoint(id, { status: 'running', stage: 'copy', total: count, backupPages: pages, backupProcessed: count, updatedAt: Date.now() })
  return id
}

export async function * readBackup (db, id, checking = false) {
  const key = backup(id), manifest = await db.get(key)
  if (!Number.isSafeInteger(manifest?.pages) || manifest.pages < 0) throw Error('迁移备份清单缺失或无效')
  const hash = createHash('sha256')
  let count = 0
  for (let i = 0; i < manifest.pages; i++) {
    if (migrationRuntime.getStore()) {
      await legacyMigrationCheckpoint(id, checking
        ? { status: 'running', stage: 'verify', current: count, total: manifest.count }
        : { status: 'running', stage: 'copy', total: manifest.count })
    }
    const page = await db.get(`${key}:${i}`)
    if (!Array.isArray(page?.rows) || digest(page.rows) !== page.checksum) throw Error('迁移备份页校验失败')
    hash.update(page.checksum)
    count += page.rows.length
    yield * page.rows
  }
  if (count !== manifest.count || hash.digest('hex') !== manifest.checksum) throw Error('迁移备份内容不完整')
}

export async function getMany (db, keys) {
  return db.getMany ? db.getMany(keys) : Promise.all(keys.map(key => db.get(key)))
}

export async function * rowsIn (db, range) {
  if (db.iterator) yield * db.iterator(range)
  else for await (const key of db.keys(range)) yield [key, await db.get(key)]
}

export async function recordFailure (db, id, error) {
  // A thrown acknowledgement can follow a successful commit.
  const saved = await readProgress(db, id)
  if (saved?.status === 'completed') return
  await saveProgress(db, id, { status: 'failed', lastError: String(error.code || error.message).slice(0, 160) })
}
