import { dauGroupDay } from './dauGroupChanges.js'
import { getQQBotAccountScope } from './messageIdentity.js'
import { readInteractionDay } from './interactionStats.js'
import { getCallStats } from './callStats.js'

const groupChanges = ['group_increase_count', 'group_decrease_count']
const core = [
  'user_count', 'user_full_count', 'user_at_count', 'group_count', 'group_full_count', 'group_at_count',
  'receive_msg_count', 'receive_msg_full_count', 'receive_msg_at_count', 'send_msg_count',
  'friend_add_count', 'friend_delete_count', ...groupChanges
]
const extra = [
  'receive_private_count', 'receive_group_count', 'send_private_count', 'send_group_count',
  'user_total', 'group_total', 'friend_total', 'replyRate', 'strictReplyRate', 'firstReplyRate', 'responseSeconds', 'turnsPerUser', 'pendingReplies'
]
const metrics = [...core, ...extra]
const dayBefore = (date, n = 1) => new Date(Date.parse(date) - n * 86400000).toISOString().slice(0, 10)
const failure = (code, message) => ({ ok: false, code, message })

function dailyRow (date, stats, interaction, beijingDate, groups) {
  // Copy only public counts. A raw archive row can contain reconciliation state.
  const row = {
    date, time: date, beijingDate, recorded: Boolean(stats && !stats.group_count_only && stats.activity_count_basis !== 'deferred'),
    status: interaction?.status || 'missing',
    group_count_basis: groups?.group_count_basis ?? null, group_count_note: groups?.group_count_note || '',
    activity_count_basis: stats?.activity_count_basis ?? null
  }
  for (const key of core) {
    const value = (groupChanges.includes(key) ? groups : stats)?.[key]
    row[key] = Number.isFinite(value) ? value : null
  }
  for (const key of extra) row[key] = Number.isFinite(interaction?.[key]) ? interaction[key] : null
  return row
}

function summarize (today, yesterday, trend) {
  const average = {}, samples = {}, change = {}
  const official = trend.filter(row => row.group_count_basis === 'official')
  for (const key of metrics) {
    const rows = groupChanges.includes(key) && official.length ? official : trend
    const values = rows.map(row => row[key]).filter(Number.isFinite)
    samples[key] = values.length
    average[key] = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
    change[key] = today[key] == null || !yesterday[key] ? null : (today[key] - yesterday[key]) / yesterday[key]
  }
  const recorded = trend.filter(row => row.recorded || row.group_count_basis).length
  if (official.length < recorded) {
    average.group_count_note = official.length ? `群变动平均仅使用 ${official.length} 天完整的新口径记录` : '群变动平均含旧口径或不完整日期'
  }
  return { average, samples, change }
}

function coverageOf (rows, callsStatus) {
  const dates = rows.filter(row => row.recorded).map(row => row.date)
  const missingDates = rows.filter(row => !row.recorded).map(row => row.date)
  const missing = metrics.filter(key => rows.some(row => row[key] == null))
  if (rows.some(row => row.status !== 'ok')) missing.push('interaction')
  if (rows.some(row => row.group_count_basis !== 'official')) missing.push('groupChanges')
  if (callsStatus !== 'ok') missing.push('calls')
  return {
    startDate: dates[0] ?? null, endDate: dates.at(-1) ?? null, days: dates.length,
    complete: !missingDates.length && !missing.length, missing, missingDates
  }
}

// The command keeps original storage exceptions for its scoped error log. Only
// the public entry point below translates them into a generic failure result.
export async function readOverview (bot, { date, days = 30, hourly = false } = {}) {
  const dau = bot?.dau
  if (!dau?.dauDB) return failure('DISABLED', 'DAU统计未开启')
  if (![7, 14, 30].includes(days)) return failure('INVALID_DAYS', '统计窗口仅支持 7、14、30 天')
  // The two closed days are needed for yesterday's day-on-day change.
  if (hourly) days = 2
  const id = dau.self_id ?? bot.uin ?? bot.self_id, scope = dau.accountScope
  const stale = () => bot.dau !== dau || bot.disabledRuntime || dau.closed || dau.accountScope !== scope ||
    (globalThis.Bot && id != null && globalThis.Bot[id] !== bot) || (scope && scope !== getQQBotAccountScope(id, bot))
  const expired = () => failure('STALE_RUNTIME', '机器人连接已变更，请重新获取机器人对象')
  if (stale()) return expired()
  await dau.ensureCurrentDay()
  const current = dau.today
  if (date === undefined) date = current
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date || date > current || date < `${Number(current.slice(0, 4)) - 1}-${current.slice(5)}`) {
    return failure('INVALID_DATE', '请提供近一年内有效的 YYYY-MM-DD 日期')
  }
  const now = () => bot._interactionStats?.now?.() ?? Date.now()
  const stamp = now(), updatedAt = new Date(stamp).toISOString(), live = date === current
  const groupDay = live ? dauGroupDay(0, stamp) : date
  const dates = Array.from({ length: days + 1 }, (_, index) => dayBefore(date, days - index))
  const deferred = await dau._deferredSnapshot?.(dates)
  const selected = await dau.getStats(date, date, { deferred })
  const history = await dau.recentStats(date, days, deferred)
  const byDate = new Map(history.map(row => [row.time, row]))
  byDate.set(date, selected)
  // Keep the local DAU calendar intact. Shift the entire Beijing window,
  // including yesterday and the trend, so no day is repeated or skipped.
  const beijingDates = dates.map((_, i) => dayBefore(groupDay, days - i))
  const groups = new Map(byDate)
  for (const day of beijingDates) {
    if (day < dates[0]) groups.set(day, await dau.getStats(day, day))
    else if (day > date) groups.set(day, await dau.getStats(date, day, { deferred }))
  }
  let interactions
  const tracker = bot._interactionStats
  if (tracker?.days && tracker.enabled()) {
    try { interactions = await tracker.days(beijingDates) } catch { /* isolate unreadable days below */ }
  }
  interactions ||= await Promise.all(beijingDates.map(day => readInteractionDay(bot, day)))
  const rows = dates.map((day, i) => dailyRow(day, byDate.get(day), interactions[i], beijingDates[i], groups.get(beijingDates[i])))
  const today = rows.pop(), trend = rows, yesterday = { ...trend.at(-1) }
  const windows = {}
  if (hourly) {
    for (const [field, method, calendar] of [['hours', 'activityHours', dates], ['qualityHours', 'hours', beijingDates]]) {
      try {
        windows[field] = tracker?.enabled() && tracker[method] ? await tracker[method](calendar.slice(-2)) : []
      } catch {
        windows[field] = []
        windows[field + 'Error'] = true
      }
    }
  }
  if (live) {
    today.user_total = bot.fl?.size ?? today.user_total
    today.group_total = bot.gl?.size ?? today.group_total
  }
  let calls = null, callsStatus = 'error', callCoverage = null
  try {
    // Rank errors across routes, including those below the first page by volume.
    const result = await getCallStats(bot, { date, page: 1, pageSize: 1000 })
    if (result.ok) {
      calls = structuredClone(result.data)
      callCoverage = structuredClone(result.coverage ?? null)
      callsStatus = !calls.enabled ? 'disabled' : callCoverage?.complete === false ? 'partial' : 'ok'
    } else if (result.code === 'DISABLED') callsStatus = 'disabled'
  } catch {}
  if (stale()) return expired()
  if (current !== dau.today || (live && groupDay !== dauGroupDay(0, now()))) return failure('DAY_CHANGED', '查询期间日期已切换，请重试')
  const data = {
    date, days, live, updatedAt, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    today, yesterday, trend, ...windows, ...summarize(today, yesterday, trend), calls, callsStatus, callCoverage
  }
  return { ok: true, data, coverage: coverageOf([...trend, today], callsStatus) }
}

export async function getOverview (bot, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return failure('INVALID_OPTIONS', '请使用对象传入查询参数')
  // Keep the public API's daily calendar and `change` contract unchanged.
  try { return await readOverview(bot, { date: options.date, days: options.days }) } catch {
    return failure('READ_FAILED', 'DAU统计查询失败，无法确认数据是否完整，请检查统计存储后重试。')
  }
}
