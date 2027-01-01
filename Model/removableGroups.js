import { commandInput } from './commandInput.js'
import { userInfoInline } from './userInfoCommands.js'

const sessions = new WeakMap()
const ttl = 10 * 60 * 1000
const day = time => time == null ? null : new Date(time + 8 * 3600000).toISOString().slice(0, 10)
const byConfirmation = (a, b) => (b.confirmedAt ?? 0) - (a.confirmedAt ?? 0) ||
  (a.openid < b.openid ? -1 : a.openid > b.openid ? 1 : 0)

// Keep the boundaries of pages already traversed. Removing an earlier group
// must not move an unread group onto a page the caller has already seen.
function resumeOrder (previous, grants, requested) {
  const order = [], ends = []
  let cursor = 0, page = requested
  const retainThrough = end => {
    while (cursor < end) {
      const row = previous.order[cursor++]
      const grant = grants.get(row.openid)
      if (grant && grant.epoch === row.epoch) order.push(row)
    }
  }
  for (const [index, end] of previous.ends.entries()) {
    retainThrough(end)
    if (order.length > (ends.at(-1) ?? 0)) ends.push(order.length)
    else if (index + 1 < requested) page--
  }
  retainThrough(previous.order.length)
  return { order, ends, page }
}

export function removableGroupPage ({ selfId, runtime, scope, owner, store, groups, page, pageSize, resume }) {
  const now = Date.now(), key = JSON.stringify([scope, owner, pageSize])
  let cache = sessions.get(runtime)
  if (!cache) sessions.set(runtime, cache = new Map())
  for (const [id, entry] of cache) {
    if (entry.expires <= now || entry.generation !== runtime.connectionGeneration) cache.delete(id)
  }
  const previous = (resume || page > 1) && cache.get(key)
  const grants = new Map(), profiles = new Map()
  let unknownCount = 0
  for (const group of groups) {
    const { openid } = group
    const permission = store.removalPermission(selfId, openid, scope)
    if (permission === null) unknownCount++
    if (!permission) continue
    profiles.set(openid, group)
    grants.set(openid, { openid, confirmedAt: permission.confirmedAt, epoch: store.membershipEpoch(selfId, openid, scope) })
  }
  const { order, ends, page: requested } = previous
    ? resumeOrder(previous, grants, page)
    : { order: [...grants.values()].sort(byConfirmation), ends: [], page }
  const total = order.length, remaining = total - (ends.at(-1) ?? 0)
  const pageCount = Math.max(1, ends.length + Math.ceil(remaining / pageSize))
  page = Math.max(1, Math.min(requested, pageCount))
  while (ends.length < page) ends.push(Math.min(total, (ends.at(-1) ?? 0) + pageSize))
  cache.delete(key)
  if (cache.size >= 128) cache.delete(cache.keys().next().value)
  cache.set(key, { order, ends, expires: previous?.expires ?? now + ttl, generation: runtime.connectionGeneration })

  const offset = ends[page - 2] ?? 0
  const items = order.slice(offset, ends[page - 1]).map(({ openid, confirmedAt }) => {
    const profile = profiles.get(openid)
    const official = store.peekInfo(selfId, openid)?.group_name?.trim() || profile.name?.trim()
    const name = official || profile.remark_name?.trim() || null
    return { openid, name, nameSource: official ? 'official' : name ? 'remark' : 'unknown',
      memberCount: store.getGroupMemberCount(selfId, openid), confirmedAt }
  })
  const missing = []
  if (unknownCount) missing.push('permission')
  if (total && order.at(-1).confirmedAt == null) missing.push('confirmedAt')
  for (const field of ['name', 'memberCount']) if (items.some(item => item[field] == null)) missing.push(field)
  const first = order.findLast(row => row.confirmedAt != null)
  const data = { page, pageSize, pageCount, total, unknownCount, items }
  if (owner != null) data.offset = offset
  return { ok: true, data,
    coverage: { startDate: day(first?.confirmedAt), endDate: day(order[0]?.confirmedAt), complete: !missing.length, missing } }
}

export function removableGroupMessage (data, rows, markdown, formatTime) {
  const { page, pageCount, pageSize, offset = (page - 1) * pageSize, total, unknownCount, items } = data
  const lines = [`可移除群成员  ·  ${total} 个群  ·  第 ${page}/${pageCount} 页`,
    `按最近确认权限时间排序  ·  另有 ${unknownCount} 群待核实`, '']
  if (!items.length) lines.push('暂无已确认可移除成员的群')
  for (const [index, item] of items.entries()) {
    const rank = String(offset + index + 1).padStart(2, '0')
    const name = userInfoInline(item.name || '群名未知', Boolean(markdown)) + (item.nameSource === 'remark' ? '（备注名）' : '')
    const count = item.memberCount == null ? '人数未知' : `${item.memberCount} 人`
    const time = item.confirmedAt == null ? '时间未知' : formatTime(item.confirmedAt).slice(5, 16)
    lines.push(`${rank}  ${name}  ·  ${count}  ·  ${time}`, `群 OpenID  ${item.openid}`)
  }
  lines.push('')
  for (const { callback, text } of rows.flat()) lines.push(commandInput(callback, text, markdown === 'raw'))
  return lines.join('\n')
}
