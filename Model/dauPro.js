import { dauChart, hourWindow } from './dauChart.js'

const cards = [
  ['user_count', '活跃用户', '人', ['user_full_count', 'user_at_count']],
  ['group_count', '活跃群聊', '群', ['group_full_count', 'group_at_count']],
  ['receive_msg_count', '上行消息', '条', ['receive_msg_full_count', 'receive_msg_at_count']],
  ['send_msg_count', '下行消息', '条', ['send_private_count', 'send_group_count']]
]
const contacts = [['user_total', '总用户'], ['group_total', '总群聊'], ['friend_total', '已确认好友']]
const changes = [
  ['friend_add_count', '新增好友'], ['friend_delete_count', '删除好友'],
  ['group_increase_count', '新增群聊'], ['group_decrease_count', '减少群聊']
]
const quality = [
  ['replyRate', '应答成功率', '%', '#2365ec', '成功回复的互动消息数 ÷ 已有明确结果的互动消息数。待确认回复暂不计入。'],
  ['strictReplyRate', '严格应答成功率', '%', '#7851d6', '按符合条件的上行消息统计，含未触发插件的全量群消息。群聊 5 分钟、单聊 60 分钟后仍未回复算失败，等待中和待确认暂不计入。'],
  ['firstReplyRate', '首轮应答率', '%', '#009887', '成功回复的首轮数 ÷ 已结算的首轮数。同一用户在同一会话中间隔 30 分钟重新计算首轮。观察期内尚未回复及待确认的首轮暂不计入。'],
  ['responseSeconds', '平均响应耗时', '秒', '#c97914', '从收到互动消息到首次正式成功回执的平均时间。'],
  ['turnsPerUser', '人均有效轮数', '轮', '#2365ec', '成功回复的有效轮数 ÷ 参与互动的用户数。同一条上行收到多包回复只计一轮，全量旁听和主动推送不产生有效轮次。'],
  ['pendingReplies', '待确认回复', '次', '#d34781', '已尝试回复但结果尚未确定的互动消息数。']
]
const statusText = { ok: '已采集', disabled: '未开启', missing: '尚未采集', partial: '数据不完整', error: '统计读取失败' }
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2, useGrouping: false })
const format = (value, key, narrow = false) => {
  if (!Number.isFinite(value)) return '—'
  if (key === 'replyRate' || key === 'strictReplyRate' || key === 'firstReplyRate') return `${number.format(value * 100)}%`
  const unit = key === 'responseSeconds' ? ' 秒' : key === 'turnsPerUser' ? ' 轮' : ''
  const text = number.format(value) + unit
  // Keep exact counts in text. Abbreviate only narrow cells where a long
  // string of digits would otherwise wrap midway through a number.
  return narrow && text.length > 10 ? compact.format(value) + unit : text
}
const time = (stamp, timezone) => new Date(stamp).toLocaleTimeString('zh-CN', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const clock = timezone => ({ 'Asia/Shanghai': '北京时间', UTC: 'UTC' })[timezone] || timezone
const route = row => `${row.method} ${row.path}`
function series (key) {
  if (key.endsWith('_full_count')) return 'full'
  if (key.endsWith('_at_count')) return 'at'
  if (key.endsWith('_private_count')) return 'private'
  if (key.endsWith('_group_count')) return 'group'
  return 'total'
}

function comparison (yesterday, previous, key) {
  const a = yesterday[key], b = previous[key]
  if (!Number.isFinite(a) || !Number.isFinite(b)) return { tone: '', text: '—' }
  if (a === b) return { tone: '', text: b ? '持平 0%' : '持平' }
  const inverse = ['responseSeconds', 'pendingReplies', 'friend_delete_count', 'group_decrease_count'].includes(key)
  const tone = (a > b) !== inverse ? 'up' : 'down'
  if (!b) return { tone, text: `新增 ${format(a, key)}`, short: `新增 ${format(a, key, true)}` }
  const value = (a - b) / b
  const percent = Math.abs(value * 100)
  const prefix = value > 0 ? '↑ +' : '↓ −'
  const text = `${prefix}${percent < 0.01 ? '<0.01' : number.format(percent)}%`
  return { tone, text, short: text.length > 12 ? `${prefix}${compact.format(percent)}%` : text }
}

function callsView ({ calls, callsStatus, callCoverage, timezone }, more, summaryOnly) {
  if (summaryOnly) {
    if (callsStatus === 'disabled') return { notice: '调用统计未开启' }
    if (!calls || callsStatus === 'error') return { notice: '调用统计读取失败' }
    return { notice: `今日接口调用 · 成功 ${format(calls.success)} / 错误 ${format(calls.error)} / 待确认 ${format(calls.pending)}${callsStatus === 'partial' ? ' · 数据不完整' : ''}` }
  }
  if (callsStatus === 'disabled') return { notice: '调用统计未开启，可发送 #QQBot设置调用统计开启' }
  if (!calls || callsStatus === 'error') return { notice: '调用统计读取失败' }
  const missing = callCoverage?.missing || []
  const plugins = calls.plugins.slice().sort((a, b) => b.count - a.count)
  const total = plugins.reduce((sum, row) => sum + row.count, 0)
  const limit = more ? 10 : 3
  const ranking = plugins.slice(0, limit)
  const rest = plugins.slice(limit).reduce((sum, row) => sum + row.count, 0)
  if (rest) ranking.push({ name: '其他', count: rest })
  const worst = calls.interfaces.reduce((result, row) => row.error > (result?.error || 0) ? row : result, null)
  const { startedAt, resumedAt } = callCoverage || {}
  const notices = []
  if (missing.includes('dau')) notices.push('DAU 暂不可用，排行仅含已存记录')
  if (missing.includes('storage')) notices.push('统计存储异常，数据不完整')
  if (missing.includes('partialDay')) {
    if (startedAt != null) notices.push(`${time(startedAt, timezone)} 起算`)
    if (resumedAt != null) notices.push(`${time(resumedAt, timezone)} 恢复`)
  }
  if (!notices.length && callsStatus === 'partial') notices.push('数据不完整')
  return {
    notices: notices.join(' · '), total: missing.includes('plugins') ? '—' : format(total),
    pluginNote: missing.includes('plugins') ? '尚未采集插件调用' : !total ? '已记录 0 次调用' : '',
    ranking: ranking.map(({ name, count }, i) => {
      const percent = total ? count / total * 100 : 0
      return { name, rank: i < limit ? i + 1 : '…', count: format(count), width: percent,
        percent: !total ? '—' : count && percent < 0.01 ? '<0.01%' : `${format(percent)}%` }
    }),
    requestCount: format(calls.success + calls.error + calls.pending),
    requests: [['成功', 'success'], ['错误', 'error'], ['待确认', 'pending']].map(([label, key]) => ({ label, key, value: format(calls[key]) })),
    worst: worst ? `${calls.total > calls.interfaces.length ? '本页' : ''}错误最多 · ${route(worst)} × ${format(worst.error)}` : '',
    interfaceNote: missing.includes('interfaces') ? '尚未采集接口请求' : '',
    interfaces: more ? calls.interfaces.slice(0, 10).map(row => ({ ...row, route: route(row),
      success: format(row.success), error: format(row.error), pending: format(row.pending) })) : [],
    next: more && calls.total > 10 ? `共 ${calls.total} 个接口，下一页请发送 #QQBot调用统计 接口 2` : ''
  }
}

function textReport (view) {
  const { calls } = view
  const text = [view.date + ' · ' + view.updated, view.period, '日环比为昨日较前日变化',
    `指标  今日 / 昨日 / ${view.hourly ? '' : '日均（有效天数） / '}前日 / 日环比`]
  for (const row of view.details) {
    const mean = view.hourly ? '' : `${row.average}（${row.days}） / `
    text.push(`${row.label}  ${row.today} / ${row.yesterday} / ${mean}${row.previous} / ${row.comparison.text}`)
  }
  if (view.hourly) {
    const open = view.core.filter(c => c.chart.current).map(c => `${c.label} ${c.chart.current}`)
    if (open.length) text.push(view.partialTime + '　' + open.join(' · '))
    text.push(view.hourNote, view.qualityHourNote)
  }
  text.push(...view.notes, `互动质量与消息来源 · 本地统计 · ${view.status} · ${view.qualityPeriod}`, ...view.replyNotes.map(n => `${n.label}  ${n.text}`))
  if (calls.notice) text.push(calls.notice)
  else {
    text.push(`插件调用 ${calls.total} 次  ${calls.notices}`, calls.pluginNote)
    for (const row of calls.ranking) text.push(`${row.rank} ${row.name}  ${row.count} 次 · ${row.percent}`)
    text.push('接口请求 ' + calls.requests.map(row => `${row.label} ${row.value}`).join(' / '), calls.interfaceNote, calls.worst)
    for (const row of calls.interfaces) text.push(`${row.route} 成功 ${row.success} 错误 ${row.error} 待确认 ${row.pending}`)
    text.push(calls.next)
  }
  if (!view.more) text.push(`更多信息请发送 ${view.moreCommand}`)
  return text.filter(Boolean).join('\n')
}

export function createDauProView ({ data }, more = false, summaryOnly = false) {
  const { date, days, timezone, updatedAt, today, yesterday, average, samples, trend } = data
  const hourly = Array.isArray(data.hours), previous = trend.at(-2) || {}
  const asOf = time(updatedAt, timezone), beijingTime = time(updatedAt, 'Asia/Shanghai')
  const hours = hourly && hourWindow(data.hours, [yesterday.date, date], asOf, data.hoursError)
  const qualityHours = hourly && hourWindow(data.qualityHours, [yesterday.beijingDate || yesterday.date, today.beijingDate || date], beijingTime, data.qualityHoursError)
  const beijing = trend.map(row => ({ ...row, date: row.beijingDate || row.date }))
  const compare = key => ({ yesterday: format(yesterday[key], key, true), previous: format(previous[key], key, true), comparison: comparison(yesterday, previous, key) })
  const chart = (key, unit, parts = [], color) => {
    const window = color ? qualityHours : hours, current = window?.current?.[key]
    const render = value => format(value, key, true)
    return dauChart({ trend: color ? beijing : trend, hours: window, color, unit, quality: !!color,
      series: [{ key, label: '合计', series: 'total' }, ...parts], format: render,
      current: Number.isFinite(current) ? render(current) + (color && key !== 'pendingReplies' ? '' : ' ' + unit) : '' })
  }
  const field = ([key, label]) => ({ key, label, series: series(key), value: format(today[key], key, true) })
  const range = [trend[0].date, trend.at(-1).date].map(value => value.slice(5))
  const count = trend.filter(row => row.recorded).length
  const core = cards.map(([key, label, unit, split], index) => {
    const labels = index === 3 ? ['单聊', '群聊'] : ['全量', '非全量']
    const parts = split.map((name, i) => field([name, labels[i]]))
    const value = format(today[key])
    return { key, index, label, value, unit, parts, ...compare(key), todayLabel: `今日截至 ${asOf}`,
      size: value.length > 17 ? 'tiny' : value.length > 13 ? 'small' : value.length > 8 ? 'medium' : '',
      chart: chart(key, unit, more ? parts : []) }
  })
  const sources = [['receive_private_count', '上行单聊'], ['receive_group_count', '上行群聊']]
  const summary = cards.map(([key, label]) => [key, label])
  const all = cards.flatMap(([key, label, , split], index) => [
    [key, label], ...split.map((name, i) => [name, `${label.slice(0, 2) === '活跃' ? label.slice(2) : label.slice(0, 2)}${core[index].parts[i].label}`]),
    ...(index === 2 ? sources : [])
  ])
  const details = [...all, ...contacts, ...changes, ...quality]
  const rows = (items, narrow = false) => items.map(([key, label]) => ({
    label, series: series(key), today: format(today[key], key, narrow), yesterday: format(yesterday[key], key, narrow), average: format(average[key], key, narrow), days: samples[key],
    previous: format(previous[key], key, narrow), comparison: comparison(yesterday, previous, key)
  }))
  const notes = [
    '用户与群按并集去重，全量与非全量可能重叠。',
    today.beijingDate && today.beijingDate !== date
      ? `今日群变动、消息来源与互动质量按北京日期 ${today.beijingDate} 统计。`
      : '群变动、消息来源与互动质量按北京时间统计。',
    trend.some(row => row.status === 'error') && '部分日期的消息来源与互动统计读取失败，缺失项显示「—」。',
    trend.some(row => row.activity_count_basis === 'deferred') && '仅有补记的日期保留已知计数，不计入日报覆盖。',
    ...[today, yesterday, previous].filter(row => row.group_count_note).map(row => `${(row.beijingDate || row.date).slice(5)} ${row.group_count_note}`),
    !hourly && average.group_count_note
  ].filter(Boolean)
  const view = {
    more, date, days, range, core, notes, hourly, asOf, zone: clock(timezone),
    moreCommand: hourly ? '#QQBotDAUPro 更多信息' : `#QQBotDAUPro 近${days}天 更多信息`,
    updated: `${clock(timezone)} · 更新于 ${asOf}`,
    period: hourly ? `48 小时趋势　${yesterday.date.slice(5)} 00:00 – ${date.slice(5)} 24:00` : `前 ${days} 天 · ${range.join(' 至 ')} · 日报覆盖 ${count}/${days} 天`,
    partialTime: `${asOf.slice(0, 2)}:00–${asOf}`,
    hourNote: hourly && `折线只画已结束的小时，当前小时单列。活跃用户和群聊分别按小时和自然日去重。${hours.note}`,
    qualityPeriod: hourly ? `北京时间 ${qualityHours.dates.map(day => day.slice(5)).join(' 至 ')} · 截至 ${beijingTime}` : `北京时间 ${beijing[0].date.slice(5)} 至 ${beijing.at(-1).date.slice(5)}`,
    qualityHourNote: hourly && qualityHours.note,
    rows: rows(more ? details : summary, true), details: rows(details),
    // TRSS forwards the top-level quality option to Page.captureScreenshot.
    sources: sources.map(field), contacts: contacts.map(field), changes: changes.map(field),
    interactionQuality: quality.map(([key, label, unit, color]) => ({ ...field([key, label]), ...compare(key), unit, color,
      value: format(today[key], key, true) + (key === 'pendingReplies' && Number.isFinite(today[key]) ? ' 次' : ''), chart: chart(key, unit, [], color) })),
    pending: format(today.pendingReplies, 'pendingReplies', true), status: statusText[today.status] || statusText.missing,
    replyNotes: quality.slice(0, more ? 6 : 3).map(([, label, , , text]) => ({ label, text })),
    summaryOnly, calls: callsView(data, more, summaryOnly)
  }
  view.text = textReport(view)
  for (const item of view.calls.requests || []) item.value = format(data.calls[item.key], item.key, true)
  return view
}
