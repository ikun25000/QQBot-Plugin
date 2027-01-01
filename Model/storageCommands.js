import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { commandInput } from './commandInput.js'
import { moduleNames } from './legacyScope.js'
import { levelMetrics } from './levelMetrics.js'

const base = '#QQBot存储分析'
const button = (text, callback) => ({ text, callback })
const main = button('存储总览', base)
const other = button('返回', '#QQBot其他菜单 2')
const runtime = button('后台运行状态', '#QQBot后台运行状态')
const indexStatus = button('索引详情', '#QQBot历史索引状态')
const controls = [button('暂停索引', '#QQBot历史索引暂停'), button('继续索引', '#QQBot历史索引继续')]
const overviewButtons = [
  [button('目录详情', `${base} 目录`), button('文件分析', `${base} 文件`)],
  [button('历史分析', `${base} 历史`), button('迁移分析', `${base} 迁移`)],
  [runtime, button('重新分析', `${base} 刷新`)],
  [button('增长趋势', `${base} 趋势`), button('各库空间', `${base} 库`)],
  [other]
]

export function privateArchiveOwner (event, masters) {
  return event.isMaster === true && masters?.includes(String(event.user_id)) === true && privateFriendEvent(event)
}

export function privateFriendEvent (event) {
  return event.message_type === 'private' && !event.isGroup && (!event.sub_type || ['friend', 'callback'].includes(event.sub_type)) &&
    !String(event.user_id).startsWith('qg_') && !event._qqbotCallbackOriginGroup &&
    (!event.raw?.notice_type || ['friend', 'direct'].includes(event.raw.notice_type)) &&
    ![event, event.raw, event.raw?.raw].some(e => e?.group_id || e?.group_openid || e?.guild_id || e?.channel_id || e?.src_guild_id || e?.src_channel_id) &&
    (!event.raw?._qqbotRawEvent || event.raw._qqbotRawEvent === (event.sub_type === 'callback' ? 'INTERACTION_CREATE' : 'C2C_MESSAGE_CREATE'))
}

// All diagnostics use existing handles or counters. Never open a database or
// run maintenance to obtain a status. Use fresh button objects for TRSS.
export function panel (text, rows, raw = false) {
  const links = rows.map(row => row.map(({ callback, text }) => commandInput(callback, text, raw)).join('  ')).join('\n')
  return { text: `${text}\n\n${links}`, rows: rows.map(row => row.map(b => ({ ...b }))) }
}

export function migrationPanel (raw, text = '数据迁移菜单\n查看当前账号进度。暂停和继续作用于所有账号的后台迁移，当前批次结束后暂停。') {
  return panel(text, [
    [button('查看状态', '#QQBot数据迁移状态'), button('暂停迁移', '#QQBot数据迁移暂停')],
    [button('继续迁移', '#QQBot数据迁移继续'), button('迁移核对', '#QQBot迁移核对')],
    [indexStatus, other]
  ], raw)
}

function indexState (search) {
  if (search?.ready) return search.skipped?.size ? '已完成，有跳过记录' : '已完成'
  if (search?.diskFull) return '磁盘空间不足，恢复空间后请继续索引'
  if (search?.paused) return search.task && search.progress?.waiting !== '已暂停' ? '等待批次结束后暂停' : '已暂停'
  if (search?.stopped) return '等待存储切换或退出'
  const p = search?.progress
  if (search?.task) return `${p?.waiting || (p?.pacing ? `降速中（${p.pacing}）` : '构建中')} · ${p?.phase || '准备'}`
  return p?.failed ? '构建失败，请检查日志后继续索引' : '未运行'
}

function indexProgress (search, detail = false) {
  const p = search?.progress
  if (!p) return []
  const end = p.endedAt || Date.now(), age = Math.max(0, end - (p.lastAt || end))
  const first = p.rates?.find(row => row.at >= end - 10000)
  const speed = field => first && end > first.at ? ((p[field] - first[field]) * 1000 / (end - first.at)).toFixed(1) : '待采样'
  const review = p.phase?.startsWith('复核索引') || p.phase === '读取复核名单' || p.targets > 0
  const lines = []
  if (review) {
    lines.push(`复核名单 · 已收尾 ${p.reviewed}/${p.targets} 条${p.accounts ? ` · 账号 ${p.account}/${p.accounts}` : ' · 读取中'}`)
    if (p.accounts) lines.push(`累计扫描 ${p.scanned} 键 · 断点带入 ${p.restored} 键 · 本轮移除失效索引 ${p.removed} 键`)
  }
  if (detail || !review) lines.push(`本轮已检查 ${p.processed} 条会话或消息`)
  if (search.task && !search.paused && !search.stopped && !p.waiting) {
    const measure = p.phase === '读取复核名单' ? `读取 ${speed('targets')} 条/秒` : p.phase === '复核索引 · 收尾'
      ? `收尾 ${speed('reviewed')} 条/秒` : review ? `扫描 ${speed('scanned')} 键/秒` : `${speed('processed')} 条/秒`
    lines.push(first && end > first.at ? `近 10 秒 · ${measure} · 索引键写入 ${speed('written')} 键/秒` : '近 10 秒 · 暂无速度样本')
    if (age >= 30000) lines.push('超过 30 秒未观察到推进，请留意存储负载和日志。')
  }
  if (p.startedAt) lines.push(`本轮历时 ${Math.floor((end - p.startedAt) / 1000)} 秒${p.endedAt ? '' : ` · 上次推进 ${Math.floor(age / 1000)} 秒前`}`)
  return lines
}

export function indexPanel (action, search, raw, onError) {
  let result = ''
  if (action !== '状态') {
    if (!search || search.ready) result = '当前没有待处理的后台索引任务。'
    else if (action === '暂停') {
      search.pause()
      result = '已请求暂停，当前批次结束后生效。'
    } else if (action === '继续') {
      const running = search.task
      const task = search.resume()
      if (!running) task?.catch(onError)
      result = search.stopped ? '已取消手动暂停，等待存储恢复。' : '已请求继续后台索引。'
    }
  }
  const text = [result, `历史搜索索引 · ${indexState(search)}`, ...indexProgress(search, true),
    '暂停作用于所有账号的后台索引，本次进程内有效。新消息照常写入，旧记录在完成前可能搜不全。'].filter(Boolean).join('\n')
  return panel(text, [[indexStatus, runtime], controls, [main, other]], raw)
}

function taskSummary (worker, search, queues, scan) {
  const state = worker?.snapshot()
  const phase = state?.diskFull ? '磁盘不足，已停止' : state?.waitingForMessages ? '等待消息积压回落'
    : state?.paused && state.status !== 'paused' ? '等待批次结束后暂停'
      : ({ completed: '已完成', running: '运行中', paused: '已暂停', idle: '待启动', failed: '失败，待重试' })[state?.status] || '未启动'
  let waiting = 0, active = 0, current = ''
  for (const item of queues.values()) { waiting += item.queue.size; active += item.active || 0 }
  if (state?.status === 'running' || state?.paused) {
    for (const account of state.accounts.values()) {
      const key = Object.keys(account.modules).find(k => account.modules[k].status === 'running')
      if (key) { current = ` · ${moduleNames[key]}`; break }
    }
  }
  const index = indexState(search)
  const job = search?.compact?.task && search.compact.job
  return [`消息队列 · 等待 ${waiting} 条 · 处理 ${active} 条`, `旧版迁移 · ${phase}${current}`, `历史搜索索引 · ${index}`,
    ...(job ? [`存储优化 · ${job.waiting || job.step || '运行中'} · ${job.maintenance ? `扫描旧键 ${job.processed} 个 · 最近核验 ${job.checked || 0} 条` : `本轮 ${job.processed} 条`}`] : []),
    ...compactSummary(search?.compact),
    scan.running ? `存储分析 · 已扫描 ${scan.directories} 个目录、${scan.files} 个文件` : '存储分析 · 空闲']
}

function compactSummary (manager) {
  if (!manager?.states) return []
  const rows = [...manager.states.values()]
  const dual = rows.filter(row => ['build', 'verify', 'active', 'fallback'].includes(row.phase)).length
  const halted = rows.filter(row => ['build', 'verify', 'purge'].includes(row.phase) &&
    !(manager.task && manager.job.bot === row.bot && manager.job.scope === row.scope)).length
  const recovery = rows.filter(row => row.phase === 'done' && row.recovery && !row.recovery.after &&
    !(manager.task && manager.job.action === 'recover' && manager.job.bot === row.bot && manager.job.scope === row.scope)).length
  const result = dual || halted ? [`存储优化 · ${halted} 个环境待继续 · ${dual} 个环境双写索引`] : []
  if (recovery) result.push(`空间回收 · ${recovery} 个环境待继续`)
  return result
}

const mib = bytes => (bytes / 1048576).toFixed(1) + ' MiB'
function maintenanceSummary (stores, { accounts = [], indexes, errors, audits } = {}) {
  const open = [...new Set(stores.concat(accounts.map(b => b.dau?._scopeDb || b.dau?.db)))].filter(store => typeof store?.cleanup === 'function')
  const cleaning = open.filter(store => store.cleaning).length
  const queued = open.filter(store => store.scheduled && !store.cleaning).length
  const lines = [`Level 过期检查 · ${cleaning ? '运行中' : '空闲'} · ${cleaning}/${open.length} 个库正在检查${queued ? ` · 排队 ${queued} 个` : ''}`]
  const summary = (title, entries) => {
    const rows = entries.filter(row => row?.running || row?.started || row?.lastAt)
    if (!rows.length) return
    const active = rows.filter(row => row.running ?? !row.lastAt)
    const group = active.length ? active : rows
    const sum = key => group.reduce((n, row) => n + (row[key] || 0), 0)
    const elapsed = group.reduce((n, row) => n + (row.started ? Math.max(0, (row.lastAt || Date.now()) - row.started) : 0), 0)
    const parts = [title, active.length ? `运行中${active.length > 1 ? ` ${active.length} 项` : ''}` : '上次执行']
    if (group[0].mode) parts.push(group[0].mode)
    if (group[0].scanned != null) parts.push(`扫描 ${sum('scanned')} 键`)
    if (group[0].removed != null) parts.push(`移除 ${sum('removed')} 键`)
    if (group[0].processed != null) parts.push(`执行 ${sum('processed')} 项`)
    if (group.some(row => row.failed)) parts.push('有失败，请查日志')
    if (group[0].started) parts.push(`累计 ${elapsed} ms`)
    lines.push(parts.join(' · '))
  }
  summary('通用清理', open.map(store => store.cleanupStats))
  summary('消息索引清理', [indexes])
  summary('互动统计清理', accounts.map(b => b._interactionStats?.cleanupStats))
  summary('日志清理', [errors])
  summary('审核恢复', [audits])
  return lines
}

export async function runningStatus ({ worker, search, queues, analysis, stores, metrics, maintenance }) {
  const before = process.cpuUsage(), start = performance.now()
  let peak = 0
  for (let i = 0; i < 5; i++) {
    const at = performance.now()
    await delay(60)
    peak = Math.max(peak, performance.now() - at - 60)
  }
  const usage = process.cpuUsage(before), elapsed = performance.now() - start
  const memory = process.memoryUsage()
  const tasks = taskSummary(worker, search, queues, analysis.snapshot())
  if (search && !search.ready) tasks.splice(3, 0, ...indexProgress(search))
  const pending = search?.store?.pendingHistoryAppends
  if (pending) tasks.push(`历史写入 · 待完成 ${[...pending.values()].reduce((a, b) => a + b, 0)} 条 · 活动对话 ${search.store._historyWriteQueues?.size || 0} 个`)
  return ['后台运行状态 · TRSS 整个进程', `CPU ${((usage.user + usage.system) / (elapsed * 10)).toFixed(1)}%（单核为 100%）`,
    `RSS ${mib(memory.rss)} · JS 堆 ${mib(memory.heapUsed)} · 外部内存 ${mib(memory.external)}`,
    `采样 ${Math.round(elapsed)} ms · 事件循环最大延迟约 ${peak.toFixed(1)} ms`, ...(metrics?.lines() || []), '', 'QQBot · 所有账号', ...tasks,
    ...maintenanceSummary(stores, maintenance?.()),
    ...levelMetrics(search?.store?._db), 'CPU 采样包含框架和其他插件。'].join('\n')
}

export async function storagePanel (kind, page, context) {
  const { raw, analysis } = context
  if (kind === '运行') return panel(await runningStatus(context), [[button('刷新状态', runtime.callback), main], [indexStatus, other], controls], raw)
  if (kind === '趋势') return panel(analysis.trend(), [[main, button('重新分析', `${base} 刷新`)], [other]], raw)
  if (kind === '历史' || kind === '迁移') {
    const estimate = await analysis.estimate(kind)
    const text = kind === '迁移' ? `${await context.migration()}\n\n${estimate}` : estimate
    return panel(text, [[main, other]], raw)
  }
  const scan = analysis.scan(kind === '刷新')
  const listing = ['目录', '文件', '库'].includes(kind)
  // Long scans continue even if the message window closes. A later request
  // reuses the same job or its cached result.
  const stop = new AbortController()
  let result
  try { result = await Promise.race([scan, delay(1200, null, { signal: stop.signal })]) } finally { stop.abort() }
  if (!result) {
    const { files, directories } = analysis.snapshot()
    return panel(`存储分析进行中 · 已扫描 ${directories} 个目录、${files} 个文件\n稍后查看结果，重复查询共用本次扫描。`,
      [[button('查看结果', listing ? `${base} ${kind} ${page}` : base), runtime], [other]], raw)
  }
  const view = analysis.format(result, listing ? kind : '总览', page)
  if (!listing) return panel(`${view.text}\n\n${taskSummary(context.worker, context.search, context.queues, analysis.snapshot()).join('\n')}`, overviewButtons, raw)
  const pages = []
  if (view.page > 1) pages.push(button('上一页', `${base} ${kind} ${view.page - 1}`))
  if (view.page < view.pageCount) pages.push(button('下一页', `${base} ${kind} ${view.page + 1}`))
  return panel(view.text, [pages, [main, other]].filter(row => row.length), raw)
}
