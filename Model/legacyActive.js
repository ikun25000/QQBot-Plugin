import { readFile } from 'node:fs/promises'
import { productionScope } from './legacyScope.js'
import { backupRows, getMany, legacyMigrationCheckpoint, migrationBatches, readBackup, readProgress, recordFailure, rowsIn, saveProgress } from './dataMigration.js'

const present = value => value === true || value?.__originalValue === true
const put = (key, value) => ({ type: 'put', key, value })

async function * memberships (store, id) {
  const prefix = `user:${id}:`
  function * project (key, value) {
    if (!present(value) || !key.startsWith(prefix)) return
    const match = /^([^:]+):(all|activeat|activenoat):([^:]+)$/.exec(key.slice(prefix.length))
    if (!match) return
    const [, group, type, raw] = match
    yield [group, type, /^[a-f\d]{32}$/i.test(raw) ? raw.toUpperCase() : raw]
  }
  for await (const [key, value] of rowsIn(store._db.db, { gte: prefix, lt: `${prefix}\uffff` })) yield * project(String(key), value)
  // SQLite already owns its imported JSON. An older Level installation can
  // also have a separate fallback file with members missing from Level.
  if (store.type !== 'level') return
  let source
  try { source = JSON.parse(await readFile(store._jsonPath(), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const key in source.users) yield * project(key.startsWith('user:') ? key : `user:${key}`, source.users[key])
}

// Reserve exactly the same lanes as live record/rollback, for one batch only.
// Publish the promise before awaiting predecessors so later messages follow it.
async function withGroups (store, groups, work) {
  const pending = Promise.allSettled([...groups].map(group => store._queues.get(group))).then(work)
  for (const group of groups) store._queues.set(group, pending)
  try { await pending } finally {
    for (const group of groups) if (store._queues.get(group) === pending) store._queues.delete(group)
  }
}

export async function importActiveMembers (store, id, scope) {
  if (!productionScope(id, scope)) throw Error('活跃统计旧档归属不符')
  const db = store._db.db, job = `legacy-active:${scope}`
  const state = await readProgress(db, job)
  if (state?.status === 'completed') return state
  try {
    const backup = await backupRows(db, job, memberships(store, id))
    let processed = 0, verified = 0
    const sourceCounts = new Map()
    for await (const batch of migrationBatches(readBackup(db, backup))) {
      const members = new Map(), evidence = new Set()
      for (const [group, type, user] of batch) {
        const dest = `${id}:${encodeURIComponent(scope)}:${group}`
        const field = type === 'all' ? 'user' : type
        if (!sourceCounts.has(group)) sourceCounts.set(group, store._emptyStats())
        sourceCounts.get(group)[field]++
        members.set(`user:${dest}:${type}:${user}`, [dest, field])
        if (type !== 'all') members.set(`user:${dest}:all:${user}`, [dest, 'user'])
        if (type === 'activenoat') evidence.add(`evidence:${dest}:${user}`)
      }
      processed += batch.length
      if (processed <= (state?.verified || 0)) { verified = processed; continue }
      const groups = new Set([...members.values()].map(([dest]) => dest))
      await withGroups(store, groups, async () => {
        const keys = [...members.keys()], flags = await getMany(db, keys)
        const stats = new Map(), ops = []
        const targets = [...groups].map(dest => `stats:${dest}`)
        const values = await getMany(db, targets)
        for (const [i, dest] of [...groups].entries()) stats.set(dest, store._normalizeStats(values[i]))
        const changed = new Set()
        for (const [i, key] of keys.entries()) {
          if (present(flags[i])) continue
          const [dest, field] = members.get(key)
          stats.get(dest)[field]++
          changed.add(dest)
          ops.push(put(key, true))
        }
        // Preserve permanent historical no-@ evidence across late corrections.
        const owners = [...evidence], counts = await getMany(db, owners)
        for (const [i, key] of owners.entries()) if (counts[i]) ops.push({ type: 'del', key })
        for (const dest of changed) ops.push(put(`stats:${dest}`, stats.get(dest)))
        try { await saveProgress(db, job, { backup, processed, verified, status: 'running' }, ops) }
        finally { for (const dest of changed) store._stats.delete(dest) }
        if (!(await getMany(db, keys)).every(present)) throw Error('活跃成员回读失败')
        const saved = await getMany(db, targets)
        for (const [i, dest] of [...groups].entries()) {
          if (!changed.has(dest)) continue
          const value = stats.get(dest)
          if (Object.keys(value).some(key => value[key] !== saved[i]?.[key])) throw Error('活跃计数回读失败')
          store._stats.set(dest, value)
        }
      })
      verified = processed
      await saveProgress(db, job, { verified })
      await legacyMigrationCheckpoint(job, { stage: 'copy', processed, verified })
    }
    let conflicts = 0
    for (const [key, stats] of store._stats) {
      const [owner, group, extra] = key.split(':')
      if (owner !== id || extra !== undefined) continue
      const found = sourceCounts.get(group) || store._emptyStats()
      if (Object.keys(stats).some(field => stats[field] > found[field])) conflicts++
    }
    return await saveProgress(db, job, { backup, processed, verified, conflicts, status: 'completed' })
  } catch (error) {
    await recordFailure(db, job, error)
    throw error
  }
}
