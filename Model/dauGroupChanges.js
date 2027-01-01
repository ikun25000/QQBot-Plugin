const dayKey = 'robot_groups_v2_since'
export const dauGroupDay = (offset = 0, now = Date.now()) => new Date(now + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10)

function eventTime (value) {
  if (value == null || value === '') return Date.now()
  const number = Number(value)
  if (number > 0 && number < 8e15) return number < 1e11 ? number * 1000 : number
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

async function getLevelValue (db, key) {
  try { return await db.get(key) } catch (error) {
    if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
  }
}

const countKeys = ['group_increase_count', 'group_decrease_count']

export function dauRedisPrefix (selfId, scope) {
  return scope ? `QQBot:DAU:v3:${encodeURIComponent(scope)}:` : `QQBot:${selfId}:`
}

export function createDauGroupChanges (db, redis, selfId, scope = '') {
  const prefix = dauRedisPrefix(selfId, scope)
  const queues = new Map()
  let since
  const keyOf = (date, direction) => `robot_groups_v2_${direction}:${date}`
  const totalKey = key => `${key}:total`
  const memberKey = (key, group) => `${key}:group:${group}`
  const legacyGroups = async key => {
    const value = await getLevelValue(db, key)
    if (value == null) return []
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('无效的DAU群变动记录')
    return Object.keys(value)
  }
  const size = async (date, direction) => {
    const key = keyOf(date, direction)
    if (redis) return await redis.sCard(prefix + key) || undefined
    const total = await getLevelValue(db, totalKey(key))
    return total ?? ((await legacyGroups(key)).length || undefined)
  }
  return {
    async init () {
      const day = dauGroupDay()
      if (redis) {
        await redis.set(prefix + dayKey, day, { NX: true })
        since = await redis.get(prefix + dayKey)
      } else {
        const saved = await getLevelValue(db, dayKey)
        if (!saved?.date) await db.put(dayKey, { date: day })
        since = saved?.date || day
      }
    },
    record (type, event) {
      const group = event?._qqbotOriginalEvent?.d?.group_openid || event?.group_openid || event?.raw?.group_openid || event?.group_id
      const expected = type === 'group_increase' ? 'GROUP_ADD_ROBOT' : 'GROUP_DEL_ROBOT'
      const observed = event?._qqbotOriginalEvent?.t || event?._qqbotRawEvent || event?.raw?._qqbotRawEvent
      if (observed !== expected) return
      if (typeof group !== 'string' || !/^[a-f\d]{32}$/i.test(group)) return
      const time = eventTime(event._qqbotOriginalEvent?.d?.timestamp || event._rawTimestamp || event.raw?.timestamp || event.timestamp || event.time)
      const date = dauGroupDay(0, time)
      const key = keyOf(date, type)
      if (redis) return redis.sAdd(prefix + key, group)
      const task = (queues.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
        const total = await getLevelValue(db, totalKey(key))
        if (total !== undefined) {
          if (await getLevelValue(db, memberKey(key, group))) return
          await db.batch([
            { type: 'put', key: memberKey(key, group), value: true },
            { type: 'put', key: totalKey(key), value: total + 1 }
          ])
          return
        }
        const groups = new Set(await legacyGroups(key))
        groups.add(group)
        // The old day map remains readable until all group keys and the total commit.
        await db.batch([
          ...[...groups].map(id => ({ type: 'put', key: memberKey(key, id), value: true })),
          { type: 'put', key: totalKey(key), value: groups.size }
        ])
      })
      queues.set(key, task)
      return task.finally(() => { if (queues.get(key) === task) queues.delete(key) })
    },
    async stats (date, row, { current = false } = {}) {
      if (!since) return row
      const totals = await Promise.all([size(date, 'group_increase'), size(date, 'group_decrease')])
      if (row?.group_count_basis === 'legacy' || (row && !row.group_count_basis && !current)) {
        const [added, removed] = totals
        const group_count_note = added || removed ? `群变动为旧口径，已核实补报新增 ${added ?? 0}、减少 ${removed ?? 0}` : '群变动为旧口径，新增可能含成员入群'
        return { ...row, group_count_basis: 'legacy', group_count_note }
      }
      if (!row && totals.every(value => value === undefined)) return null
      const validArchive = row?.group_count_basis === 'official' || row?.group_count_basis === 'partial'
      const incomplete = validArchive && countKeys.some((key, index) =>
        (row[key] == null && totals[index] == null) || Number(row[key]) > (totals[index] ?? 0))
      const groupsOnly = !row || row.group_count_only === true
      const counts = Object.fromEntries(countKeys.map((key, index) => [key,
        validArchive && row[key] == null ? totals[index] ?? null : Math.max(validArchive ? row[key] ?? 0 : 0, totals[index] ?? 0)]))
      const official = (row?.group_count_basis === 'official' || date > since) && !groupsOnly && !incomplete && row?.group_count_basis !== 'partial'
      const group_count_note = groupsOnly ? '仅有群变动记录，其他指标无日报数据'
        : incomplete ? '部分群明细不可用，保留已归档的群数'
          : official ? '' : '群变动仅显示已记录的官方事件，当天可能不完整'
      return {
        ...row, ...counts, group_count_only: groupsOnly,
        group_count_basis: official ? 'official' : 'partial', group_count_note
      }
    }
  }
}
