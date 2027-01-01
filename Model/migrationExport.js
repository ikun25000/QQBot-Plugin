import { exportLegacyActiveRows } from './activeMigration.js'
import { getMany, migrationBatches, rowsIn } from './dataMigration.js'

const range = prefix => ({ gte: prefix, lt: prefix + '\uffff' })

// Run against a stopped database copy. Keep unrelated application keys,
// including audit IDs, deduplication receipts and SQLite import markers.
export async function * legacyRows (db, kind) {
  if (!['active', 'dau', 'calls'].includes(kind)) throw Error('未知导出模块')
  for await (const [, state] of rowsIn(db, range('migration:v1:'))) {
    if (state.status !== 'completed') throw Error('迁移未完成，请恢复迁移后再导出')
  }
  if (kind === 'active') {
    if (!await db.get('meta:activePages:v1')) throw Error('尚未完成活跃证据转换')
    yield * exportLegacyActiveRows(db)
  }
  if (kind === 'dau' && (await db.get('dau_backend:v1'))?.backend === 'redis') throw Error('该账号正在使用 Redis，不能导出旧的 Level 副本')
  let lastHeader
  for await (const [key, row] of rowsIn(db, {})) {
    if (/^migration(-copy)?:v1:/.test(key)) continue
    if (kind === 'active' && /^(stats:|user:|evidence:|activeIds:|activeMigration:|activeRecount:|prune:|meta:activePages:)/.test(key)) continue
    const daily = kind === 'dau' ? /^(user_group_stats:\d{4}-\d\d-\d\d)(:|$)/.exec(key)
      : kind === 'calls' && /^(daily:\[.*?\]:\d{4}-\d\d-\d\d)(:|$)/.exec(key)
    if (daily) {
      if (daily[2]) {
        if (lastHeader !== daily[1]) throw Error('缺少日表，无法导出独立明细')
        continue
      }
      lastHeader = key
      for await (const [name, value] of rowsIn(db, range(key + ':'))) {
        const suffix = name.slice(key.length + 1)
        if (kind === 'calls') row.interfaces[suffix] = value
        else {
          const match = /^(user|group)(_at|_full)?:(.+)$/.exec(suffix)
          if (!match || !Number.isSafeInteger(value.count)) throw Error('DAU 成员明细无效')
          const map = row[match[1] + (match[2] || '')] ||= {}
          Object.defineProperty(map, match[3], { value: value.count, enumerable: true, configurable: true, writable: true })
        }
      }
    }
    yield [key, row]
  }
}

export async function exportLegacy (source, target, kind) {
  for await (const _ of target.keys({ limit: 1 })) throw Error('目标库必须为空')
  let count = 0
  for await (const rows of migrationBatches(legacyRows(source, kind))) {
    await target.batch(rows.map(([key, value]) => ({ type: 'put', key, value })), { sync: true })
    const values = await getMany(target, rows.map(([key]) => key))
    if (rows.some(([, value], index) => JSON.stringify(value) !== JSON.stringify(values[index]))) throw Error('旧格式导出校验失败')
    count += rows.length
  }
  return count
}
