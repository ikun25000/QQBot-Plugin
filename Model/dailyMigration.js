import { backupRows, getMany, migrationBatches, readProgress, recordFailure, rowsIn, saveProgress } from './dataMigration.js'

const kinds = ['user', 'user_full', 'user_at', 'group', 'group_full', 'group_at']
const put = (key, value) => ({ type: 'put', key, value })
const valid = n => Number.isSafeInteger(n) && n >= 0
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const checkRoute = (key, value) => {
  if (!object(value) || `${value.method} ${value.path}` !== key || ![value.success, value.error, value.pending].every(valid)) throw Error('接口历史明细无效，已保留原记录')
}

function * dailyMembers (header, row, totals, mergeUsers) {
  for (const kind of kinds) {
    if (!Object.hasOwn(row, kind)) continue
    const members = row[kind]
    if (!object(members)) throw Error('DAU 历史明细格式无效')
    if (kind.startsWith('user')) mergeUsers(members, totals, kind)
    for (const id in members) {
      const count = members[id]
      if (!id || !valid(count) || !count) throw Error('DAU 历史成员计数无效')
      yield [`${header}:${kind}:${id}`, { count, ...(row.expiredTime ? { expiredTime: row.expiredTime } : {}) }]
    }
  }
}

function * dailyRoutes (header, row) {
  if (!object(row.interfaces)) throw Error('接口日表格式无效')
  for (const route in row.interfaces) {
    checkRoute(route, row.interfaces[route])
    yield [`${header}:${route}`, row.interfaces[route]]
  }
}

// A stored member/route is an absolute replacement, including when resuming
// after a previous batch. Never add the old daily count to a replacement.
async function splitDay (db, id, header, row, date, progress, dau) {
  if (!object(row)) throw Error('统计日表格式无效')
  const statsKey = `dau_stats:${date}`
  const totals = dau && await db.get(statsKey)
  const retry = progress?.day === date
  const range = { gte: header + ':', lt: header + ';' }
  let mixed = retry && progress.mixed
  if (!retry) {
    mixed = false
    for await (const _ of db.keys({ ...range, limit: 1 })) { mixed = true; break }
  }
  const copy = `${id}:${date}`
  async function * originals () {
    yield [header, row]
    if (totals) yield [statsKey, totals]
    if (mixed) yield * rowsIn(db, range)
  }
  await backupRows(db, copy, originals(), { expires: dau && row.expiredTime })
  const base = retry ? progress.base : progress?.processed || 0
  const meta = { ...row }
  if (dau) {
    for (const kind of ['user', 'group']) {
      meta[`${kind}_scope_available`] ??= Object.hasOwn(row, `${kind}_full`) && Object.hasOwn(row, `${kind}_at`)
    }
    for (const kind of kinds) if (Object.hasOwn(meta, kind)) meta[kind] = {}
  } else meta.interfaces = {}
  const entries = dau ? dailyMembers(header, row, mixed ? undefined : totals, dau._mergeDailyUsers.bind(dau)) : dailyRoutes(header, row)
  let count = 0
  for await (const records of migrationBatches(entries)) {
    const keys = records.map(([key]) => key)
    const old = await getMany(db, keys)
    const writes = []
    for (let i = 0; i < records.length; i++) {
      const [key, value] = records[i]
      if (old[i] === undefined) writes.push(put(key, value))
      else if (!dau) checkRoute(key.slice(header.length + 1), old[i])
      else if (!valid(old[i]?.count) || !old[i].count) throw Error('DAU 增量计数无效')
    }
    count += records.length
    const fields = { status: 'running', day: date, base, mixed, backup: copy, processed: base + count, cursor: keys.at(-1) }
    if (writes.length) await saveProgress(db, id, fields, writes)
    const check = await getMany(db, keys)
    for (let i = 0; i < records.length; i++) {
      if (JSON.stringify(check[i]) !== JSON.stringify(old[i] ?? records[i][1])) throw Error('统计迁移回读不一致')
    }
  }
  // Only now detach the old maps. A restart before this commit sees a fully
  // usable old header plus a subset of identical overrides.
  const ops = [put(header, meta)]
  if (totals && !mixed) ops.push(put(statsKey, totals))
  return saveProgress(db, id, { status: 'running', day: null, backup: copy, cursor: header,
    lastDate: date, processed: base + count, verified: base + count, days: (progress?.days || 0) + 1 }, ops)
}

export async function migrateDaily (db, { dau, scope }) {
  const id = dau ? 'dau' : `calls:${scope}`
  const prefix = dau ? 'user_group_stats:' : `daily:${scope}:`
  let progress = await readProgress(db, id)
  if (progress?.status === 'completed') return progress
  try {
    const start = progress?.lastDate ? `${prefix}${progress.lastDate};` : prefix
    for await (const key of db.keys({ gte: start, lt: prefix + '\uffff' })) {
      const date = key.slice(prefix.length)
      if (!/^\d{4}-\d\d-\d\d$/.test(date)) continue
      const row = await db.get(key)
      if (!dau && object(row?.interfaces) && !Object.keys(row.interfaces).length) continue
      progress = await splitDay(db, id, key, row, date, progress, dau)
    }
    return await saveProgress(db, id, { status: 'completed', cursor: null, day: null })
  } catch (error) {
    await recordFailure(db, id, error).catch(() => {})
    throw error
  }
}
