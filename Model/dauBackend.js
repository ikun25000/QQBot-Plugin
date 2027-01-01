import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { dauRedisPrefix } from './dauGroupChanges.js'
import { migrateDaily } from './dailyMigration.js'
import { migrateLegacyDau } from './legacyDau.js'

const selector = 'dau_backend:v1'
const guard = 'dau_backend_initialized:v1'
const counts = ['receive_msg_count', 'receive_msg_at_count', 'receive_msg_full_count', 'send_msg_count']
const kinds = ['user', 'user_full', 'user_at', 'group', 'group_full', 'group_at']
const maps = ['friend_add', 'friend_delete', 'call_stats', 'group_increase', 'group_decrease']

async function readLevel (db, key) {
  try { return await db.get(key) } catch (error) {
    if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
  }
}

async function hasLegacyData (day, backend, get) {
  // R64 opened both stores with a date checkpoint and an official-group
  // epoch. Also recognize older daily rows without either checkpoint.
  const daily = backend === 'level' ? ['dau_stats', 'user_group_stats'] : counts
  const keys = ['archive_day:v1', 'archive_pending:v1', 'robot_groups_v2_since', ...[...maps, ...daily].map(key => `${key}:${day}`)]
  for (const key of keys) if (await get(key) != null) return true
  return false
}

async function legacyBackend (dau, db, redis, prefix, guardPath) {
  const selected = await fs.stat(guardPath).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (selected || await readLevel(db, guard)) throw new Error('DAU 选库记录缺失，请恢复该账号环境的 Level 备份后重试')
  const level = await hasLegacyData(dau.today, 'level', key => readLevel(db, key))
  let remote, marker, timer
  try {
    if (!redis || redis.isReady === false) throw new Error('DAU Redis 尚未就绪')
    const probe = async () => {
      marker = await redis.get(prefix + selector)
      if (marker == null) remote = await hasLegacyData(dau.today, 'redis', key => redis.get(prefix + key))
    }
    if (dau.dauDB === 'redis') await probe()
    else await Promise.race([probe(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('DAU Redis 探测超时')), 1500)
    })])
  } catch (error) {
    // Offline Level-only installations may not have a Redis client. The
    // destination is checked again before any future switch to Redis.
    if (dau.dauDB !== 'level') throw error
    return 'level'
  } finally { clearTimeout(timer) }
  if (marker != null) throw new Error('DAU Redis 已绑定其他选库记录，请恢复该账号环境的 Level 备份后重试')
  if (level && remote) throw new Error('DAU 检测到两份旧库，无法判断重叠记录。请停机备份并核对该账号环境的 Level 和 Redis 数据，保留一份完整原库后重试')
  return level ? 'level' : remote ? 'redis' : dau.dauDB
}

// Once a scope switches, its permanent keys stay beside the selector. This
// avoids rebuilding or merging an ever-growing receipt index on every switch.
async function importRedisReceipts (db, redis, prefix) {
  const since = await redis.get(prefix + 'robot_groups_v2_since')
  if (!since) throw new Error('DAU Redis 群变动起始日缺失，请恢复原库后重试')
  await db.put('robot_groups_v2_since', { date: since }, { sync: true })
  let cursor = '0'
  do {
    const page = await redis.scan(cursor, { MATCH: `${prefix.replace(/[\\*?\[\]]/g, '\\$&')}*`, COUNT: 512 })
    cursor = page.cursor
    const batch = []
    for (const name of page.keys) {
      if (!name.startsWith(prefix)) continue
      const key = name.slice(prefix.length)
      if (/^outbound_(message|receipts):/.test(key)) {
        const raw = await redis.get(name)
        const total = key.startsWith('outbound_receipts:')
        if (raw == null || (total && (!Number.isSafeInteger(Number(raw)) || Number(raw) < 0))) throw new Error('DAU 下行回执数据无效')
        batch.push({ type: 'put', key, value: total ? Number(raw) : raw })
      } else if (/^robot_groups_v2_group_(increase|decrease):\d{4}-\d{2}-\d{2}$/.test(key)) {
        const groups = await redis.sMembers(name)
        for (const group of groups) batch.push({ type: 'put', key: `${key}:group:${group}`, value: true })
        batch.push({ type: 'put', key: `${key}:total`, value: groups.length })
      }
    }
    if (batch.length) await db.batch(batch, { sync: true })
  } while (cursor != 0)
}

async function copyToLevel (source, db, shared, redis, prefix) {
  if (!shared) await importRedisReceipts(db, redis, prefix)
  const stats = await source.getCurrentStats()
  const ops = [{ type: 'put', key: `dau_stats:${source.today}`, value: stats }]
  for (const date of [source.today, source.yesterday]) {
    const expiredTime = date === source.today ? source.tomorrow : source.today
    const detail = { expiredTime }
    // Retire the previous Level epoch before putting the new absolute rows
    // in the same selector batch, including members present in both epochs.
    for await (const key of db.keys(source._dailyMemberRange(date))) ops.push({ type: 'del', key })
    for (const kind of kinds) {
      const ids = await source.db.members(`active_${kind}:${date}`)
      const count = stats[`${kind}_count`]
      if (date === source.today && count != null && count !== ids.length) throw new Error('DAU 迁移时活跃明细已变化，请停止旧实例后重试')
      detail[kind] = {}
      for (const id of ids) ops.push({ type: 'put', key: `user_group_stats:${date}:${kind}:${id}`, value: { count: 1, expiredTime } })
    }
    ops.push({ type: 'put', key: `user_group_stats:${date}`, value: detail })
    for (const key of maps) {
      const data = date === source.today ? source[key] : await source.getDB(key, date)
      ops.push({ type: 'put', key: `${key}:${date}`, value: { ...data, expiredTime } })
    }
  }
  return ops
}

async function copyToRedis (source, redis, prefix) {
  const stats = await source.getCurrentStats()
  const missing = []
  for (const key of counts) {
    if (stats[key] == null) missing.push(key)
    await redis.set(`${prefix}${key}:${source.today}`, String(stats[key] ?? 0))
  }
  for (const date of [source.today, source.yesterday]) {
    const current = date === source.today
    const detail = current ? source.today_user_data : source.yestoday_user_data
    for (const kind of kinds) {
      const ids = Object.keys(detail[kind])
      const key = `${prefix}active_${kind}:${date}`
      if (current) {
        const count = stats[`${kind}_count`]
        if (count == null) missing.push(`${kind}_count`)
        else if (count !== ids.length) throw new Error('DAU 旧库活跃明细不完整，请保留原库完成当日归档后再切换')
      }
      await redis.del(key)
      for (let i = 0; i < ids.length; i += 512) {
        const batch = redis.multi()
        for (const id of ids.slice(i, i + 512)) batch.sAdd(key, id)
        await batch.exec()
      }
      if (await redis.sCard(key) !== ids.length) throw new Error('DAU 目标 Redis 活跃明细不完整，已保留原库，请重试')
      if (!current && ids.length) await redis.expire(key, 2 * 86400)
    }
    for (const key of maps) {
      const data = current ? source[key] : await source.getDB(key, date)
      if (current && key.startsWith('friend_') && stats[`${key}_count`] !== Object.keys(data).length) {
        if (stats[`${key}_count`] == null) missing.push(`${key}_count`)
        else throw new Error('DAU 旧库好友明细不完整，请保留原库完成当日归档后再切换')
      }
      await redis.set(`${prefix}${key}:${date}`, JSON.stringify(data || {}), current && key !== 'call_stats' ? undefined : { EX: 2 * 86400 })
    }
  }
  await redis.set(`${prefix}missing_metrics:${source.today}`, JSON.stringify(missing))
  await redis.set(`${prefix}legacy_stats:${source.today}`, JSON.stringify(stats.group_count_basis === 'legacy' ? stats : null))
  await redis.set(prefix + 'archive_pending:v1', '[]')
  await redis.set(prefix + 'archive_day:v1', JSON.stringify(source.today))
}

export async function selectDauBackend (dau, redis, archiveDirectory, openSource) {
  const db = dau._scopeDb.db, prefix = dauRedisPrefix(dau.self_id, dau.accountScope)
  const guardPath = join(archiveDirectory, '.dau-backend-v1')
  let active = await readLevel(db, selector)
  if (active === undefined) {
    const backend = await legacyBackend(dau, db, redis, prefix, guardPath)
    active = { backend, shared: false, redisId: backend === 'redis' ? randomUUID() : null, registering: backend === 'redis' }
    // Reserve the source before touching the destination. A failed copy can
    // then be discarded or retried without mistaking it for an older writer.
    await db.batch([{ type: 'put', key: selector, value: active }, { type: 'put', key: guard, value: true }], { sync: true })
  }
  if (!['level', 'redis'].includes(active?.backend) || typeof active.shared !== 'boolean' ||
      (active.backend === 'redis' && !active.redisId)) throw new Error('DAU 选库记录无效，请恢复备份')
  if (active.backend === 'redis' || dau.dauDB === 'redis') {
    if (!redis || redis.isReady === false) throw new Error('DAU Redis 尚未就绪，请恢复连接后重试')
    // A missing entire Level directory plus an offline Redis must not appear
    // to be a fresh Level installation. This sentinel stores no counters.
    await fs.mkdir(archiveDirectory, { recursive: true })
    await fs.writeFile(guardPath, 'v1\n', { flag: 'wx', flush: true }).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
    if (active.registering) await redis.set(prefix + selector, active.redisId, { NX: true })
    const remote = await redis.get(prefix + selector) ?? null
    if (remote !== active.redisId && remote !== active.copyId) throw new Error('DAU 原 Redis 库丢失或不匹配，请恢复原库后重试')
    if (active.registering) {
      active.registering = false
      await db.put(selector, active, { sync: true })
    }
    if (remote == null && await hasLegacyData(dau.today, 'redis', key => redis.get(prefix + key))) {
      throw new Error('DAU 目标 Redis 中有未核对的旧数据，请先备份并核对后重试')
    }
  }
  if (active.backend === 'level') await dau._scopeDb.withExpiryWrite(() => migrateDaily(db, { dau }))
  if (dau.legacyScopeConfirmed === true) {
    await dau._scopeDb.withExpiryWrite(() => migrateLegacyDau(dau, redis, archiveDirectory, active))
  }
  if (active.backend === dau.dauDB) return active.shared

  const source = await openSource(active.backend, active.shared)
  const target = { backend: dau.dauDB, shared: true, redisId: active.redisId }
  const ops = []
  if (target.backend === 'redis') {
    target.redisId = active.copyId || randomUUID()
    await db.put(selector, { ...active, copyId: target.redisId }, { sync: true })
    await redis.set(prefix + selector, target.redisId, active.redisId == null ? { NX: true } : undefined)
    if (await redis.get(prefix + selector) !== target.redisId) throw new Error('DAU 目标 Redis 已变更，请核对原库后重试')
    await copyToRedis(source, redis, prefix)
    if (await redis.get(prefix + selector) !== target.redisId) throw new Error('DAU 迁移期间 Redis 已变更，已保留原库，请重试')
  } else {
    for (const op of await copyToLevel(source, db, active.shared, redis, prefix)) ops.push(op)
    ops.push({ type: 'put', key: 'archive_day:v1', value: source.today }, { type: 'put', key: 'archive_pending:v1', value: [] })
  }
  ops.push({ type: 'put', key: selector, value: target })
  await dau._scopeDb.batchWithExpiry(ops, { sync: true })
  return true
}
