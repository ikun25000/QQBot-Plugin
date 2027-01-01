import { isDeepStrictEqual } from 'node:util'
import { backupRows, getMany, legacyMigrationCheckpoint, migrationBatches, readBackup, readProgress, recordFailure, rowsIn, runLegacyMigration, saveProgress } from './dataMigration.js'
import { hasExistingLevel } from './levelDirectory.js'

// A JSON store publishes the journal, backup and rows with one rename. Keep
// the overlay private until that rename succeeds, including on a failed retry.
function jsonBatch (store, scope) {
  const snapshot = { ...store._data }
  const changes = Object.create(null)
  return {
    get: key => changes[key] ?? snapshot[key],
    imported: key => !Object.hasOwn(snapshot, key),
    batch (ops) { for (const { key, value } of ops) changes[key] = value },
    commit: () => store._publishMigration(scope, () => {
      // A delivery may have filled a missing key while we checked the backup.
      for (const key in changes) {
        if (Object.hasOwn(store._data, key) && !key.startsWith('migration:v1:') && !key.startsWith('migration-copy:v1:')) delete changes[key]
      }
      return store.flush(true, changes)
    })
  }
}

function validOwner (selfId, scope) {
  let owner
  try { owner = JSON.parse(scope) } catch { return false }
  return selfId && Array.isArray(owner) && owner[1] && scope === JSON.stringify([String(selfId), String(owner[1]), false])
}

// Level takes an exclusive directory lock. Share it between the backup cursor
// and live point reads, including when the cursor is suspended for a pause.
const readers = new WeakMap()
async function acquireSource (store, directory) {
  let entry = readers.get(store)
  if (!entry?.users) {
    const closing = entry?.closing
    const open = async () => {
      await closing
      const { Level } = await import('level')
      if (store._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('群排行存储已关闭')
      return new Level(directory, { valueEncoding: 'json', createIfMissing: false })
    }
    entry = { users: 0, ready: open() }
    readers.set(store, entry)
  }
  entry.users++
  let db
  try { db = await entry.ready } catch (error) { entry.users--; throw error }
  return { db, release () {
    if (!--entry.users) return (entry.closing = db.close())
  } }
}

// Scoped Beijing counters can already exist in the secondary store. Seed
// missing keys before incrementing, using the very same receipts as replay.
// Reads stay private to this write and never publish a partial migration.
export async function withLegacyChatSource (store, selfId, scope, directory, work) {
  if (!validOwner(selfId, scope)) return work()
  const state = await readProgress({ get: key => store._data[key] }, `legacy-chat:${scope}`)
  if (state?.status === 'completed') return work()
  const { db, release } = await acquireSource(store, directory)
  try {
    return await work({ db, rows: range => rowsIn(db, range), async get (key) {
      const row = await db.get(key)
      if (!row || store._isExpired(row)) return null
      const record = destination(key, row, selfId, scope)
      if (record?.[0] !== key) return null
      delete record[1].expiredTime
      return record[1]
    } })
  } finally { await release() }
}

function destination (key, row, selfId, scope) {
  const owner = `${selfId}:${encodeURIComponent(scope)}`
  // Only the secondary Level store contributes already scoped rows. Its
  // message receipts have no account_scope field, so match their full owner.
  if (key.startsWith(`rankid:${owner}:`) || key.startsWith(`rankmsg:rank:${owner}:`)) return [key, { ...row }]
  if (!row?.user_openid || String(row.self_id) !== String(selfId) || (row.account_scope && row.account_scope !== scope)) return
  const source = row.account_scope ? owner : String(selfId)
  const user = row.user_openid, group = row.group_openid
  const day = row.day, bucket = row.account_scope && key.endsWith(`:bj:${day}`) ? `bj:${day}` : day
  let target
  if (group && typeof row.left === 'boolean' && key === `left:${source}:${group}:${user}`) {
    target = `left:${owner}:${group}:${user}`
  } else if (group && key === `rank:${source}:${group}:${user}:${bucket}`) {
    target = `rank:${owner}:${group}:${user}:${bucket}`
  } else if (['group', 'private'].includes(row.scope)) {
    const suffix = `${user}:${row.scope}:${row.target_openid || '-'}:${bucket}`
    if (key === `${source}:${suffix}`) target = `${owner}:${suffix}`
  }
  if (!target) return
  const item = { ...row, self_id: selfId, account_scope: scope }
  if (target.startsWith('left:')) {
    delete item.expiredTime
    item.event_at ??= Date.parse(item.updated_at) || 0
  } else {
    if (!Number.isSafeInteger(item.count) || item.count < 0) throw Error('群发言历史计数无效')
    // Keep the UTC label, even if an intermediate release wrote nickname_at.
    if (!row.account_scope && item.nickname_at != null) item.legacy_utc = true
  }
  return [target, item]
}

async function * originals (store, selfId, scope, directory) {
  const json = store.type === 'json'
  const now = Date.now()
  function * select (key, row, secondary) {
    if ((!secondary && (row?.account_scope || key.startsWith('rankid:') || key.startsWith('rankmsg:'))) || store._isExpired(row, now)) return
    if (destination(key, row, selfId, scope)) yield [key, row]
  }
  if (json) {
    for (const key in store._data) yield * select(key, store._data[key], false)
    if (!hasExistingLevel(directory)) return
  }
  // The original preferred Level, whereas current installations keep using
  // an existing chat.json. Read the other store without running TTL cleanup.
  const { db, release } = json ? await acquireSource(store, directory) : store._db
  try {
    const prefixes = [`${selfId}:`, `rank:${selfId}:`, `left:${selfId}:`]
    if (json) {
      const owner = `${selfId}:${encodeURIComponent(scope)}`
      prefixes.push(`rankid:${owner}:`, `rankmsg:rank:${owner}:`)
    }
    for (const prefix of prefixes) {
      for await (const [key, row] of rowsIn(db, store._prefixRange(prefix))) yield * select(key, row, json)
    }
  } finally {
    if (json) await release()
  }
}

async function restore (store, db, id, progress, selfId, scope, mergeMemberMarker) {
  let processed = 0, conflicts = progress?.conflicts || 0
  const apply = async records => {
    const keys = records.map(([key]) => key)
    const saved = await getMany(db, keys)
    const writes = new Map(), expected = new Map()
    for (let i = 0; i < records.length; i++) {
      const [key, incoming] = records[i]
      if (db.commit && incoming.expiredTime) delete incoming.expiredTime
      const prior = expected.get(key) || saved[i]
      let value = prior ?? incoming
      if (prior && !isDeepStrictEqual(prior, incoming)) {
        if (processed > (progress?.processed || 0)) conflicts++
        // Active scoped totals and membership checkpoints take precedence.
        // Two copies of an old daily counter are absolute snapshots. There
        // are no per-message IDs in the original to justify adding them.
        if (db.imported?.(key)) {
          if (key.startsWith('left:')) value = mergeMemberMarker(prior, incoming)
          else if (incoming.count > prior.count) value = incoming
        }
      }
      if (value !== prior) writes.set(key, { type: 'put', key, value })
      expected.set(key, value)
    }
    const fields = { status: 'running', backup: id, processed, conflicts }
    await saveProgress(db, id, fields, [...writes.values()])
    const check = await getMany(db, keys)
    for (let i = 0; i < keys.length; i++) {
      if (!isDeepStrictEqual(check[i], expected.get(keys[i]))) throw Error('群发言迁移回读不一致')
    }
  }
  for await (const rows of migrationBatches(readBackup(db, id))) {
    processed += rows.length
    if (processed <= (progress?.verified || 0)) continue
    const records = rows.map(([key, row]) => destination(key, row, selfId, scope))
    if (db.commit) await apply(records)
    else await store._publishMigration(scope, () => apply(records))
    const state = await saveProgress(db, id, { verified: processed })
    await legacyMigrationCheckpoint(id, state)
  }
  return saveProgress(db, id, { status: 'completed', processed, verified: processed, conflicts, backup: id })
}

export async function migrateLegacyChat (store, selfId, scope, directory, mergeMemberMarker, runtime) {
  if (runtime) return runLegacyMigration(runtime, () => migrateLegacyChat(store, selfId, scope, directory, mergeMemberMarker))
  if (!validOwner(selfId, scope)) return
  if (!store._ready) await store.init()
  const id = `legacy-chat:${scope}`, json = store.type === 'json'
  const progress = await readProgress(json ? { get: key => store._data[key] } : store._db.db, id)
  if (progress?.status === 'completed') return progress
  const db = json ? jsonBatch(store, scope) : store._db.db
  try {
    if (!json && !progress) await saveProgress(db, id, { status: 'running', conflicts: 0 })
    await backupRows(db, id, originals(store, selfId, scope, directory))
    const result = await restore(store, db, id, progress, selfId, scope, mergeMemberMarker)
    if (json) await db.commit()
    return result
  } catch (error) {
    if (json) {
      const journal = jsonBatch(store, scope)
      await saveProgress(journal, id, { status: 'failed', conflicts: 0, lastError: String(error.code || error.message).slice(0, 160) })
      await journal.commit().catch(() => {})
    } else await recordFailure(db, id, error).catch(() => {})
    throw error
  }
}
