import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { getMany, migrationBatches, readProgress, saveProgress } from './dataMigration.js'
import { dauRedisPrefix } from './dauGroupChanges.js'
import { hasExistingLevel } from './levelDirectory.js'
import { reviewLimit } from './legacyScope.js'

const messages = ['receive_msg_count', 'receive_msg_full_count', 'receive_msg_at_count', 'send_msg_count']
const kinds = ['user', 'user_full', 'user_at', 'group', 'group_full', 'group_at']
const maps = ['friend_add', 'friend_delete', 'group_increase', 'group_decrease', 'call_stats']
const stage = 'legacy-dau:pending:v1'
const receipt = day => `legacy-dau:day:v1:${day}`
const put = (key, value) => ({ type: 'put', key, value })
const size = value => Object.keys(value || {}).length
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const valid = n => Number.isSafeInteger(n) && n >= 0
const dateKey = /^(\w+):(\d{4}-\d\d-\d\d)$/

function confirmed (dau) {
  if (dau.legacyScopeConfirmed !== true || !/^[a-zA-Z0-9_-]+$/.test(dau.self_id)) return false
  let owner
  try { owner = JSON.parse(dau.accountScope) } catch { return false }
  return Array.isArray(owner) && typeof owner[1] === 'string' && owner[1].trim() &&
    dau.accountScope === JSON.stringify([String(dau.self_id), owner[1], false])
}

function checkMap (map, key) {
  if (!object(map) || Object.entries(map).some(([name, n]) => !name || !valid(n) || !n)) throw Error(`旧 DAU 明细无效 ${key}`)
}

async function * scan (redis, prefix) {
  let cursor = '0'
  do {
    const page = await redis.scan(cursor, { MATCH: prefix.replace(/[\\*?\[\]]/g, '\\$&') + '*', COUNT: 512 })
    cursor = page.cursor
    for (const key of page.keys) if (key.startsWith(prefix)) yield key
  } while (cursor != 0)
}

async function stamp (path) {
  try {
    const info = await fs.stat(path, { bigint: true })
    return `${info.ino}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

// New files and atomic replacements change their parent directory. Also
// notice appends to the last month. After restoring Redis alone or editing an
// older month in place, touching the old QQ archive directory requests a pass.
async function sourceState (old, location, lastMonth) {
  const last = /^\d{4}-\d\d\.json$/.test(lastMonth) ? lastMonth : null
  return { level: await stamp(location), archive: await stamp(old), last, latest: last && await stamp(join(old, last)) }
}

async function collect (dau, db, old, location, redis, frameworkChecked, conflict) {
  const done = new Set()
  for await (const key of db.keys({ gte: receipt(''), lt: receipt(';') })) done.add(key.slice(-10))
  const days = new Map()
  const entry = day => {
    if (!days.has(day)) days.set(day, {})
    return days.get(day)
  }
  const files = (await fs.readdir(old).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })).filter(file => /^\d{4}-\d\d\.json$/.test(file)).sort()
  for (const file of files) {
    const rows = JSON.parse(await fs.readFile(join(old, file), 'utf8'))
    if (!Array.isArray(rows)) throw Error(`旧 DAU 月档格式无效 ${file}`)
    for (const [index, row] of rows.entries()) {
      // The original Redis rollover omitted time. Array position is not a
      // date (the bot may have been offline). Recover from dated keys below.
      if (object(row) && row.time == null) { conflict(`${file}#${index + 1}:time`); continue }
      dau._validateArchiveRows([row], file.slice(0, 7))
      const day = row.time.slice(0, 10)
      if (done.has(day)) continue
      const item = entry(day)
      if (item.month && !equal(item.month, row)) conflict(`${day}:duplicate`)
      else item.month = row
    }
  }

  if (hasExistingLevel(location)) {
    // Use the same native Level implementation as the scope. Never start the
    // plugin's cleanup scheduler against the source or create a missing DB.
    const source = new db.constructor(location, { valueEncoding: 'json', createIfMissing: false })
    try {
      await source.open()
      for (const name of ['dau_stats', 'user_group_stats', ...maps]) {
        for await (const key of source.keys({ gte: name + ':', lt: name + ';' })) {
          const match = dateKey.exec(key)
          if (!match || done.has(match[2])) continue
          const row = await source.get(key)
          if (!object(row)) throw Error(`旧 DAU 日表无效 ${key}`)
          delete row.expiredTime
          const level = entry(match[2]).level ||= {}
          level[name] = row
        }
      }
    } finally { await source.close() }
  }

  const result = { days, sources: await sourceState(old, location, files.at(-1)), redisChecked: false }
  if (!redis) return result
  try {
    await collectRedis(dau, redis, done, days, entry, frameworkChecked)
    result.redisChecked = true
  } catch (error) {
    if (redis.isReady !== false && !['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'].includes(error.code)) throw error
    // Never publish an incomplete SCAN as a measured total. Keep the local
    // sources available for Level-only startup and retry Redis on reconnect.
    for (const [day, item] of days) {
      delete item.redis
      delete item.framework
      if (!item.level && !item.month) days.delete(day)
    }
  }
  return result
}

async function collectRedis (dau, redis, done, days, entry, frameworkChecked) {
  const prefix = dauRedisPrefix(dau.self_id)
  const keys = new Set()
  for await (const key of scan(redis, prefix)) {
    const match = dateKey.exec(key.slice(prefix.length))
    if (match && !done.has(match[2]) && (messages.includes(match[1]) || maps.includes(match[1]))) keys.add(key)
  }
  for await (const batch of migrationBatches(keys)) {
    const values = redis.mGet ? await redis.mGet(batch) : await Promise.all(batch.map(key => redis.get(key)))
    for (const [i, raw] of values.entries()) {
      if (raw == null) continue
      const [, name, day] = dateKey.exec(batch[i].slice(prefix.length))
      const remote = entry(day).redis ||= {}
      remote[name] = JSON.parse(raw)
      if (messages.includes(name) && !valid(remote[name])) throw Error(`旧 DAU 计数无效 ${name}:${day}`)
    }
  }
  // Framework keys keep being written by the host after upgrade. Only the
  // first snapshot may supply standalone identities. Later backfills require
  // explicit dated QQBot data, and never resample a committed day.
  if (frameworkChecked && !keys.size) return
  for (const kind of ['user', 'group']) {
    const base = `Yz:count:receive:msg:${kind}:${dau.self_id}${dau.sep}`
    for await (const key of scan(redis, base)) {
      const match = /^(.+):(\d{4}):(\d\d):(\d\d)$/.exec(key.slice(base.length))
      if (!match) continue
      const day = match.slice(2).join('-')
      if (done.has(day) || (frameworkChecked && !days.get(day)?.redis)) continue
      const item = entry(day)
      if (item.level?.user_group_stats || (item.month && day < dau.yesterday)) continue
      const activity = item.framework ||= {}
      const member = kind === 'user' ? dau._dailyUserId(match[1]) : match[1]
      Object.defineProperty(activity[kind] ||= {}, member, { value: 1, enumerable: true, configurable: true })
    }
  }
}

function snapshot (dau, day, item, conflict) {
  const { month, level, redis, framework } = item
  if (level && redis) conflict(`${day}:level/redis`)
  const source = { ...redis, ...level }
  const activity = level?.user_group_stats || framework || {}
  // An absent historical counter is unknown. Explicit zeroes and measured
  // empty maps still count as samples. Today's live Redis counters start at 0.
  const stats = dau._emptyStats()
  const liveRedis = day === dau.today && redis && !level?.dau_stats
  if (!liveRedis) for (const key of Object.keys(stats)) stats[key] = null
  if (level?.dau_stats) {
    dau._validateArchiveRows([{ ...level.dau_stats, time: day }], day.slice(0, 7))
    Object.assign(stats, level.dau_stats)
  } else if (redis) {
    for (const key of messages) if (Object.hasOwn(redis, key)) stats[key] = redis[key]
  } else if (month) {
    Object.assign(stats, month)
  }
  const detail = {}
  for (const name of maps) {
    if (Object.hasOwn(source, name)) {
      checkMap(source[name], `${name}:${day}`)
      detail[name] = source[name]
      if (name.startsWith('friend_')) dau._mergeDailyUsers(detail[name])
    }
    if (name !== 'call_stats' && detail[name]) stats[`${name}_count`] = size(detail[name])
  }
  for (const kind of kinds) {
    const field = `${kind}_count`
    if (Object.hasOwn(activity, kind)) {
      checkMap(activity[kind], `${kind}:${day}`)
      if (kind.startsWith('user')) dau._mergeDailyUsers(activity[kind], stats, kind)
      const count = size(activity[kind])
      if (stats[field] > count) conflict(`${day}:${field}:incomplete`)
      else stats[field] = count
    } else if (redis && !level?.dau_stats && stats.receive_msg_count) stats[field] = null
    else if (level?.dau_stats?.[field] > 0) conflict(`${day}:${field}:incomplete`)
  }
  for (const kind of ['user', 'group']) {
    const full = stats[`${kind}_full_count`], at = stats[`${kind}_at_count`]
    // Older writers also used a pair of placeholder zeroes with a positive
    // total. Preserve that exception, but keep a single measured zero.
    const measured = !liveRedis && (valid(full) || valid(at)) && !(stats[`${kind}_count`] > 0 && full === 0 && at === 0)
    const available = activity[`${kind}_scope_available`] ?? ((activity[`${kind}_full`] && activity[`${kind}_at`]) || measured)
    activity[`${kind}_scope_available`] = !!available
    if (!available) stats[`${kind}_full_count`] = stats[`${kind}_at_count`] = null
  }
  stats.activity_count_basis = level?.user_group_stats || level?.dau_stats ? 'openid' : 'framework'
  stats.group_count_basis = 'legacy'
  const row = { ...stats, time: day }
  dau._validateArchiveRows([row], day.slice(0, 7))
  if (month && (level?.dau_stats || redis) && messages.some(key => month[key] != null && month[key] !== stats[key])) conflict(`${day}:month/daily`)
  // Monthly rows are sealed snapshots. Never sum them with a daily row.
  return { day, row: month && day < dau.today ? month : row, detail, activity }
}

function destination (db, redis, prefix, backend) {
  return backend === 'level' ? key => db.get(key) : async key => {
    const value = await redis.get(prefix + key)
    return value == null ? undefined : JSON.parse(value)
  }
}

// initData materializes an empty current day even when no event has arrived.
// Historical zeroes are measured data. Only replace today's placeholder,
// after checking the journal, receipts, map contents and incremental rows.
function blankToday (dau, key, value) {
  const [name, day] = key.split(':')
  if (day !== dau.today) return false
  if (messages.includes(name)) return value === 0
  if (!object(value)) return false
  if (name === 'dau_stats') {
    const metrics = dau._emptyStats()
    return Object.entries(value).every(([field, n]) => field === 'activity_count_basis'
      ? n === 'openid' : Object.hasOwn(metrics, field) && n === 0)
  }
  if (name === 'user_group_stats' && key === `${name}:${day}`) {
    return Object.entries(value).every(([field, map]) => field === 'expiredTime' ||
      (['user_scope_available', 'group_scope_available'].includes(field) && map === true) ||
      (kinds.includes(field) && object(map) && !size(map)))
  }
  return maps.includes(name) && Object.keys(value).every(field => field === 'expiredTime')
}

async function occupied (ctx, day) {
  const { dau, db, backend, get, redis, prefix, pending, shared } = ctx
  if (pending.has(day)) return 'pending'
  if (dau.getArchivedStats(day, { recovering: true })) return 'archive'
  const receiptKey = `outbound_receipts:${day}`
  if (await (shared ? db.get(receiptKey) : get(receiptKey))) return 'receipt'
  for (const kind of ['group_increase', 'group_decrease']) {
    const key = `robot_groups_v2_${kind}:${day}`
    if (backend === 'level' || shared) {
      if (await db.get(key + ':total') || await db.get(key)) return 'groups'
    } else if (await redis.sCard(prefix + key)) return 'groups'
  }
  const names = backend === 'level' ? ['dau_stats', 'user_group_stats'] : [...messages, 'legacy_stats']
  for (const name of [...names, ...maps]) {
    const key = `${name}:${day}`, value = await get(key)
    if (value != null && !blankToday(dau, key, value)) return 'daily'
  }
  if (backend === 'level') {
    for await (const _ of db.keys({ ...dau._dailyMemberRange(day), limit: 1 })) return 'activity'
  } else {
    for (const kind of kinds) if (await redis.sCard(`${prefix}active_${kind}:${day}`)) return 'activity'
  }
  return false
}

// Record only measured totals. An occupied day may have incomplete or
// conflicting inputs, so do not synthesize a merged day for the review.
function scopedSample (item, reason) {
  const sample = { reason }
  for (const [source, row] of [['month', item.month], ['level', item.level?.dau_stats], ['redis', item.redis]]) {
    if (!row) continue
    const totals = {}
    for (const field of ['receive_msg_count', 'send_msg_count', 'user_count', 'group_count']) {
      if (valid(row[field])) totals[field] = row[field]
    }
    if (size(totals)) sample[source] = totals
  }
  return sample
}

async function writeLevel (ctx, day, stats, activity, detail, expiredTime) {
  const { db, id } = ctx
  const header = `user_group_stats:${day}`
  function * entries () {
    if (stats) yield put(`dau_stats:${day}`, stats)
    for (const [name, map] of Object.entries(detail)) yield put(`${name}:${day}`, { ...map, expiredTime })
    const meta = { expiredTime }
    for (const kind of kinds) {
      meta[kind] = {}
      for (const [member, count] of Object.entries(activity[kind] || {})) yield put(`${header}:${kind}:${member}`, { count, expiredTime })
    }
    for (const kind of ['user', 'group']) meta[`${kind}_scope_available`] = activity[`${kind}_scope_available`]
    yield put(header, meta)
  }
  for await (const batch of migrationBatches(entries())) {
    const keys = batch.map(op => op.key)
    const before = await getMany(db, keys)
    const writes = batch.filter((op, i) => before[i] === undefined || blankToday(ctx.dau, op.key, before[i]))
    if (writes.length) await saveProgress(db, id, { status: 'running' }, writes)
    const after = await getMany(db, keys)
    if (batch.some((op, i) => !equal(after[i], op.value))) throw Error(`DAU Level 迁移回读不一致 ${day}`)
  }
}

async function writeRedis (ctx, day, stats, activity, detail) {
  const { redis, prefix, get } = ctx
  const entries = { ...detail }
  if (stats) {
    for (const name of messages) entries[name] = stats[name] ?? 0
    entries.legacy_stats = stats
  }
  for (const [name, value] of Object.entries(entries)) {
    const key = `${name}:${day}`, prior = await get(key)
    if (prior == null || blankToday(ctx.dau, key, prior)) {
      await redis.set(prefix + key, JSON.stringify(value), stats && name !== 'call_stats' ? undefined : { EX: 172800 })
    }
    if (!equal(await get(key), value)) throw Error(`DAU Redis 迁移回读不一致 ${key}`)
  }
  for (const kind of kinds) {
    const key = `${prefix}active_${kind}:${day}`, ids = Object.keys(activity[kind] || {})
    for await (const batch of migrationBatches(ids)) await redis.sAdd(key, batch)
    if (!stats && ids.length) await redis.expire(key, 172800)
    if (!equal(new Set(await redis.sMembers(key)), new Set(ids))) throw Error(`DAU Redis 成员回读不一致 ${day}`)
  }
}

async function publish (ctx, draft) {
  const { day, row, detail, activity } = draft
  const { dau, backend, get, db, redis, prefix } = ctx
  const current = day === dau.today
  if (current && !await get('archive_day:v1')) {
    if (backend === 'level') await db.put('archive_day:v1', day, { sync: true })
    else await redis.set(prefix + 'archive_day:v1', JSON.stringify(day), { NX: true })
  }
  if (day >= dau.yesterday) {
    const stats = current ? { ...row } : null
    if (stats) delete stats.time
    if (backend === 'level') {
      const expiry = new Date(day)
      expiry.setUTCDate(expiry.getUTCDate() + 1)
      await writeLevel(ctx, day, stats, activity, detail, expiry.toISOString().slice(0, 10))
    } else await writeRedis(ctx, day, stats, activity, detail)
  }
  if (!current) {
    const read = () => dau.getArchivedStats(day, { recovering: true })
    if (!read()) await dau._archiveDay({ ...row, time: day })
    if (!equal(read(), dau.archivedMetrics({ ...row, time: day }))) throw Error(`DAU 月档迁移回读不一致 ${day}`)
  }
}

export async function migrateLegacyDau (dau, redis, directory, { backend, shared }) {
  if (!confirmed(dau)) return
  const db = dau._scopeDb.db, id = `legacy-dau:${dau.accountScope}`
  const prefix = dauRedisPrefix(dau.self_id, dau.accountScope)
  const get = destination(db, redis, prefix, backend)
  const progress = await readProgress(db, id)
  const conflicts = new Set(progress?.conflictKeys || [])
  const scopedSamples = { ...progress?.scopedSamples }
  const conflict = key => conflicts.add(key)
  let processed = progress?.processed || 0
  const fields = status => ({ status, processed, verified: processed, conflicts: conflicts.size, conflictKeys: [...conflicts],
    ...(size(scopedSamples) && { scopedSamples: { ...scopedSamples } }) })
  try {
    const old = join(directory, '../..', dau.self_id)
    const location = join(directory, '../../../..', 'plugins', 'QQBot-Plugin', 'db', dau.self_id)
    const remote = redis && redis.isReady !== false && typeof redis.scan === 'function' ? redis : null
    if (progress?.status === 'completed' && progress.sources && (progress.redisChecked || !remote) &&
        equal(progress.sources, await sourceState(old, location, progress.sources.last))) return progress
    const pending = new Set((await get('archive_pending:v1') || []).map(row => row.time))
    const ctx = { dau, db, id, backend, shared, prefix, get, redis, pending }
    const finish = async (day, draft) => {
      if (draft) await publish(ctx, draft)
      processed++
      await saveProgress(db, id, fields('running'), [put(receipt(day), { imported: !!draft }), { type: 'del', key: stage }])
    }
    // A Redis TTL or an interrupted rename must not change the snapshot being
    // replayed. Only the final verified day receipt retires this staging row.
    const saved = await db.get(stage)
    if (saved) await finish(saved.day, saved)
    const { days, sources, redisChecked } = await collect(dau, db, old, location, remote, progress?.frameworkChecked, conflict)
    for (const day of [...days.keys()].sort()) {
      if (day > dau.today) { conflict(`${day}:future`); continue }
      const reason = await occupied(ctx, day)
      if (reason) {
        conflict(`${day}:scoped`)
        if (size(scopedSamples) < reviewLimit) scopedSamples[day] = scopedSample(days.get(day), reason)
        await finish(day)
        continue
      }
      const draft = snapshot(dau, day, days.get(day), conflict)
      await saveProgress(db, id, fields('running'), [put(stage, draft)])
      await finish(day, draft)
    }
    return await saveProgress(db, id, { ...fields('completed'), sources, redisChecked,
      frameworkChecked: redisChecked || !!progress?.frameworkChecked })
  } catch (error) {
    const saved = await readProgress(db, id)
    processed = saved?.verified || 0
    await saveProgress(db, id, { ...fields('failed'), lastError: String(error.code || error.message).slice(0, 160) }).catch(() => {})
    throw error
  }
}
