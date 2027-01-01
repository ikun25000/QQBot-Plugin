import { commandInput } from './commandInput.js'

const PAGE_SIZE = 6
const RECEIPTS = 10
const kinds = ['召回结果', '加群申请', '删除审计']
const requestStatus = new Map(Object.entries({
  pending: '当时待处理', approved: '已通过', declined: '已拒绝', invalidated: '已失效',
  expired: '已过期', unprocessable: '无法处理', resolved: '已处理'
}))
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
})

function time (value) {
  const ms = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : value
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8640000000000000 ? dateFormat.format(ms) : '未知'
}

const safeId = value => typeof value === 'string' && /^[\w-]{1,80}$/.test(value)
const openid = value => typeof value === 'string' && /^[a-f\d]{32}$/i.test(value) ? value : '未知'
const count = (value, fallback = '未知') => Number.isSafeInteger(value) && value >= 0 ? value : fallback
const message = text => ({ text, rows: [] })

function render ({ id, kind, page, detail, clickable }, lines, more, buttons = []) {
  const title = `旧${kind}${detail ? '详情' : ''}`
  const command = `#QQBot${title}${detail ? ` ${detail}` : ''}`
  const rows = []
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2))
  const nav = []
  if (page > 1) nav.push({ text: '上一页', callback: `${command} ${page - 1}` })
  if (more) nav.push({ text: '下一页', callback: `${command} ${page + 1}` })
  if (nav.length) rows.push(nav)
  const header = `#[${id}] ${title} · 第 ${page} 页\n未分环境旧档 · 只读 · 北京时间`
  const commands = rows.flat().map(({ callback, text }) => commandInput(callback, text, clickable))
  return { text: [header, lines.join('\n\n') || '本页暂无记录。', ...commands].join('\n\n'), rows }
}

function listView (query, list, total, describe) {
  const buttons = []
  const lines = list.map((item, index) => {
    const n = (query.page - 1) * PAGE_SIZE + index + 1
    const text = n < 100 ? `第${n}条详情` : `本页第${index + 1}条`
    if (safeId(item.id)) buttons.push({ text, callback: `#QQBot旧${query.kind}详情 ${item.id} 1` })
    return `${n}. 编号 ${safeId(item.id) ? item.id : '不可用'}\n${describe(item)}`
  })
  return render(query, lines, query.page * PAGE_SIZE < total, buttons)
}

function recallSummary (run) {
  const mode = run.mode === 'active' ? '主动发送' : run.mode === 'force' ? '强制召回' : '召回'
  const success = count(run.success_count, count(run.successes?.length, 0))
  const failed = count(run.failed_count, count(run.failures?.length, 0))
  const incomplete = run.status === 'interrupted' || run.status === 'running'
  return `${mode}${incomplete ? '（未完成）' : ''} · ${time(run.finished_at || run.started_at)}\n总计 ${count(run.total)} · 成功 ${success} · 失败 ${failed}（含跳过 ${count(run.skipped_count, 0)}）`
}

function recallView (query, store) {
  const { id, page, detail } = query
  const runs = store.getRecallRuns(id, '').filter(run => !run.account_scope && String(run.self_id) === id)
  if (!detail) return listView(query, runs.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), runs.length, recallSummary)
  const matches = runs.filter(run => run.id === detail)
  if (matches.length !== 1) return message('未找到唯一的旧召回任务。')
  const [run] = matches
  const failures = Array.isArray(run.failures) ? run.failures : []
  const successes = Array.isArray(run.successes) ? run.successes : []
  // Legacy writers kept only the last 500 entries of each kind. Page over
  // retained receipts without copying or iterating the full arrays.
  const total = failures.length + successes.length
  const entries = []
  for (let i = (page - 1) * RECEIPTS; i < Math.min(total, page * RECEIPTS); i++) {
    const failed = i < failures.length
    const row = failed ? failures[i] : successes[i - failures.length]
    const state = failed ? row?.skipped === true ? '跳过' : '失败' : '成功'
    const code = failed && Number.isSafeInteger(row?.code) && row.code ? ` · 错误码 ${row.code}` : ''
    entries.push(`${i + 1}. ${state}${code} · ${time(row?.time)}\n${openid(row?.openid)}`)
  }
  const summary = `编号 ${detail}\n${recallSummary(run)}\n留存明细 ${total} 条（失败在前）`
  return render(query, [summary, entries.join('\n') || '本页暂无明细。'], page * RECEIPTS < total)
}

function requestSummary (item) {
  const when = item.application_time ? `申请 ${time(item.application_time)}` : `入档 ${time(item.created_at)}`
  return `${requestStatus.get(item.status) || '状态未知'} · ${when}\n群 ${openid(item.group_openid)}`
}

function requestView (query, store) {
  const { id, page, detail } = query
  if (!detail) {
    const { list, total } = store.listLegacyRequests(id, page, PAGE_SIZE)
    return listView(query, list, total, requestSummary)
  }
  const item = store.getLegacyRequest(id, detail)
  if (!item) return message('未找到对应的旧加群申请。')
  if (page !== 1) return render(query, [], false)
  const source = item.source === 'invited' ? '受邀入群' : item.source === 'self_apply' ? '主动申请' : '未知'
  const lines = [`编号 ${detail}`, requestSummary(item), `申请人 ${openid(item.applicant_openid)}`, `来源 ${source}`]
  if (item.resolved_at) lines.push(`处理时间 ${time(item.resolved_at)}`)
  return render(query, [lines.join('\n')], false)
}

function auditSummary (item) {
  const type = item.type === 'group' ? '群聊' : item.type === 'user' ? '私聊' : '类型未知'
  const status = ['完成', '部分完成', '失败', '处理中／中断待核实'].includes(item.status) ? item.status : '状态未知'
  const operator = typeof item.operator === 'string' && /^\d{1,20}$/.test(item.operator) ? item.operator : openid(item.operator)
  const target = item.target === '' ? '全部' : openid(item.target)
  const requested = item.requested === '全部' || (typeof item.requested === 'string' && /^\d{1,16}$/.test(item.requested)) ? item.requested : count(item.requested)
  return `${time(item.time)} · ${type} · ${status}\n操作者 ${operator}\n目标 ${target}\n请求 ${requested} · 已删 ${count(item.deleted)} 条 · ${count(item.conversations)} 个对话`
}

// The caller verifies production account ownership before entering this view.
export async function legacyView ({ kind, id, page = 1, detail = '', clickable = false, inviteStore, joinRequestStore, userManageStore }) {
  id = String(id ?? '')
  if (!kinds.includes(kind) || !safeId(id) || Object.hasOwn(Object.prototype, id) ||
      (detail !== '' && (kind === '删除审计' || !safeId(detail)))) return message('旧档查询参数无效。')
  if (typeof page === 'string' && /^\d+$/.test(page)) page = Number(page)
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * RECEIPTS)) return message('页码无效。')
  const query = { kind, id, page, detail, clickable }
  if (kind === '召回结果') return recallView(query, inviteStore)
  if (kind === '加群申请') return requestView(query, joinRequestStore)
  const { list, more } = await userManageStore.listLegacyHistoryAudit(id, page, PAGE_SIZE)
  return render(query, list.map(auditSummary), more)
}
