import { randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import { panel } from './storageCommands.js'
import { readsCompact } from './historyCompact.js'
import { levelMetrics } from './levelMetrics.js'
import { recoveryBudget, recoverySegments, recoverySupported, validRecovery } from './historyRecovery.js'

const base = '#QQBot存储优化'
const action = (text, suffix) => ({ text, callback: `${base} ${suffix}` })
const automatic = action('一键优化', '一键优化')
const status = action('优化状态', '状态')
const policy = action('运行策略', '运行策略')
const details = action('性能详情', '性能详情')
const count = action('统计总量', '统计总量')
const reclaim = { text: '空间回收', callback: '#QQBot空间回收' }
const sqliteRecovery = 'SQLite 索引优化跳过 Level 残留检测和分段压实。在线复核请用 #QQBot空间回收。深度回收仅支持服务器停机操作。'
const runtime = { text: '后台状态', callback: '#QQBot后台运行状态' }
const back = { text: '返回', callback: '#QQBot其他菜单 2' }
const stages = { build: '构建紧凑索引', verify: '回读核验', active: '已切换，保留旧索引', fallback: '已回退，双写中', purge: '清除旧索引', done: '紧凑索引已启用' }
const choices = { 开始: 'start', 清除旧索引: 'purge', 回退: 'fallback', 重新核验: 'recheck' }
const sizes = n => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(2)} MiB`
const previews = new WeakMap()
const duration = ms => {
  const seconds = Math.floor(ms / 1000)
  return `${seconds >= 3600 ? `${Math.floor(seconds / 3600)} 小时 ` : ''}${seconds >= 60 ? `${Math.floor(seconds / 60) % 60} 分 ` : ''}${seconds % 60} 秒`
}
const stamp = at => new Date(at).toLocaleString('zh-CN', { hour12: false })
const space = n => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GiB` : sizes(n)
const rangeSizes = bytes => `本号各环境范围估算 · 旧主 ${space(bytes[0])} · 旧镜像 ${space(bytes[1])}\n紧凑主 ${space(bytes[2])} · 紧凑镜像 ${space(bytes[3])}`

function automaticSteps (plan) {
  const steps = []
  for (const action of plan.actions) {
    if (action === 'estimate') steps.push(['estimate', '只读预估索引空间'])
    else if (action === 'purge') steps.push(['purge', `${plan.phase === 'purge' ? '继续' : ''}核验并清除旧索引`])
    else if (action === 'inspect') steps.push(['inspect', '残留检测（只读）'])
    else if (action === 'recover') {
      if (plan.index < recoverySegments) steps.push(['recover', `回收前核验、分段压实（已完成 ${plan.index}/${recoverySegments} 段）`])
      steps.push(['after', '回收后核验'])
    } else {
      if (plan.phase !== 'verify') steps.push(['build', `${action === 'resume' ? '继续' : action === 'recheck' ? '重新' : ''}构建紧凑索引`])
      steps.push(['verify', plan.phase === 'verify' ? '继续回读核验' : '全量回读核验'], ['active', '切换紧凑查询'])
    }
  }
  return steps
}

function flowLines (job, row, checklist = false) {
  const { flow, action, phase } = job
  const steps = automaticSteps(flow)
  const current = action === 'recover' ? (phase === '回收后核验' || flow.index === recoverySegments ? 'after' : 'recover') :
    ['start', 'recheck', 'resume'].includes(action) ? (row?.phase === 'active' ? 'active' : row?.phase === 'verify' ? 'verify' : 'build') : action
  const i = steps.findIndex(([key]) => key === current)
  const state = flow.finished ? '已完成' : job.ended ? '已停止' : job.paused ? '正在暂停' : '运行中'
  const lines = [`一键优化 · ${state} · 累计用时 ${duration((job.ended || Date.now()) - flow.started)}`]
  if (!flow.finished && i >= 0) {
    const label = current === 'recover' ? `回收前核验、分段压实 ${row?.recovery?.index || 0}/${recoverySegments} 段` : steps[i][1]
    lines.push(`本次步骤 ${i + 1}/${steps.length} · ${label}`)
    if (job.ended) lines.push('继续自动流程请点「一键优化」重新确认。')
    else if (checklist) {
      for (const [j, [key, name]] of steps.entries()) {
        const text = key === 'recover' ? '回收前核验、分段压实' : name
        lines.push(`${j < i ? '✓' : j === i ? '▶' : '○'} ${text}`)
      }
    } else if (i + 1 < steps.length) lines.push(`下一步 · ${steps[i + 1][1]}`)
  }
  return lines
}

function overview (manager, id, scope, job, row, total) {
  const plan = manager.automaticPlan(id, scope)
  if (plan.problem) return [plan.problem]
  const lines = [`${row ? stages[row.phase] : 'v11 旧索引'} · 运行策略 ${manager.policy(id, scope)}`]
  if (manager.task) {
    if (!job) return ['另一项优化正在进行，请稍后再试。']
    if (job.flow) lines.push(...flowLines(job, row, true))
    else lines.push(job.paused ? '正在暂停' : job.maintenance ? job.phase : job.action === 'estimate' ? '只读预估中' : '优化中')
    lines.push(job.waiting || job.step || '准备中')
    if (job.maintenance) lines.push(`已扫描旧键 ${job.processed} 个 · 最近核验 ${job.checked || 0} 条`)
    else if (total > 0 && row?.phase === job.phase) lines.push(`本阶段已处理 ${row.count} 条 · 参考总量 ${total} 条`)
    else lines.push(`本轮已处理 ${job.processed} 条`)
  } else if (!plan.actions.length && !row?.recovery?.after && row?.recovery) {
    lines.push('回收断点已保留，当前驱动不支持继续压实。')
  } else if (!plan.actions.length) lines.push(...completedLines(row, plan, manager.db))
  else {
    if (job?.reason) lines.push(`停止原因 · ${job.reason}`)
    if (row?.recovery) lines.push(`压实进度 ${row.recovery.index}/${recoverySegments} 段`)
    lines.push(`下一步 · ${automaticSteps(plan)[0][1]}`, '点「一键优化」预览剩余步骤，确认一次后自动执行。保留聊天记录和原件。')
  }
  lines.push('详细进度和核验结果请点「优化状态」。')
  return lines
}

function completedLines (row, plan, db) {
  const lines = ['当前环境已完成可用的优化，无需重复执行。', '紧凑索引已启用 · 旧索引清除流程已完成']
  if (!row.recovery?.after) {
    lines.push(db.sqliteSpace ? sqliteRecovery : plan.inspect ? '残留检测已完成，当前驱动不支持分段压实。' : '当前驱动不支持残留检测和空间回收。')
    return lines
  }
  const { before, after } = row.recovery
  const delta = before.allocated - after.allocated, change = after.messages - before.messages
  lines.push(`空间回收 ${recoverySegments}/${recoverySegments} 段 · 前后快照分别通过核验`,
    `历史库本层净${delta >= 0 ? '减' : '增'} ${space(Math.abs(delta))}（含同期业务和后台压实）`)
  if (before.digest !== after.digest) lines.push(`快照内容变化待核对 · 消息${change ? `净${change > 0 ? '增' : '减'} ${Math.abs(change)} 条` : '总数不变'}，请核对期间增删改。`)
  if (after.counts.some(c => c.own || c.unknown)) lines.push('仍有本环境或归属不明的可见旧键，已保留。')
  return lines
}

function recoveryLines (job, record, inspection) {
  const lines = []
  if (job?.maintenance && !job.ended) {
    const state = job.paused ? '正在暂停' : job.waiting || '处理中'
    lines.push(`${job.phase} · ${state} · ${job.step} · ${duration(Date.now() - job.started)}`,
      `已扫描旧键 ${job.processed} 个${job.pacing ? ` · 降速原因 · ${job.pacing}` : ''}`)
    if (job.merge) lines.push(`本次复核 ${job.checked} 条 · 紧凑主 ${job.merge.primary} 键 · 镜像 ${job.merge.mirror} 键 · 临时 ${space(job.merge.bytes)}`)
  }
  if (inspection) {
    lines.push(`${record?.after && inspection.at < record.after.at ? '回收前只读检测' : '最近只读检测'} · ${stamp(inspection.at)} · 全库可见旧键`)
    for (const [i, c] of inspection.counts.entries()) lines.push(`${i ? '旧镜像' : '旧主索引'} ${c.total} · 当前 ${c.own} · 同号其他环境或应用 ${c.other} · 其他号前缀 ${c.foreign} · 未知 ${c.unknown}`)
    lines.push(rangeSizes(inspection.bytes), '估算含历史版本和删除标记，不能视为可释放空间。',
      `本环境临时目录 · 断点关联 ${inspection.dirs.linked} · 未关联 ${inspection.dirs.unlinked}（只统计）`)
  }
  if (record) {
    const { before, after, index } = record
    const state = after ? before.digest === after.digest ? '已完成' : '压实完成，内容变化待核对' : index === recoverySegments ? '待完成后核验' : '压实进度'
    lines.push(`空间回收 · ${state} ${index}/${recoverySegments} 段 · ${stamp(record.savedAt)}`)
    if (after) {
      const delta = before.allocated - after.allocated
      lines.push(`历史库本层占用 ${space(before.allocated)} → ${space(after.allocated)} · 净${delta >= 0 ? '减' : '增'} ${space(Math.abs(delta))}`,
        `本号旧主 ${space(before.bytes[0])} → ${space(after.bytes[0])} · 旧镜像 ${space(before.bytes[1])} → ${space(after.bytes[1])}`,
        `紧凑主 ${space(before.bytes[2])} → ${space(after.bytes[2])} · 紧凑镜像 ${space(before.bytes[3])} → ${space(after.bytes[3])}`,
        `当前环境旧键（主/镜像）${before.counts.map(c => c.own).join('/')} → ${after.counts.map(c => c.own).join('/')}`,
        `前后快照原件及文档 ${before.messages} → ${after.messages} 条 · 紧凑双份各 ${before.keys} → ${after.keys} 键，均已核验`,
        before.digest === after.digest ? '两次消息与文档摘要一致。' : '两次快照内容有变化，请核对期间的新增、更新或删除。',
        '范围估算含同号各环境。历史库净变化含同期写入和后台压实。')
      if (before.changed || after.changed) lines.push('扫描时文件有变动，占用仅供参考。')
      if (after.counts.some(c => c.own || c.unknown)) lines.push('仍有本环境或归属不明的可见旧键，未删除。')
    } else if (job?.ended || job?.action !== 'recover') lines.push('可在任务停止后点「继续回收」重新确认。已完成的压实段保留，核验从新快照开始。')
  }
  return lines
}

function stageMetrics (job) {
  const start = job.stage || { at: job.started }
  const elapsed = Math.max(1, (job.ended || Date.now()) - start.at)
  const diff = name => (job[name] || 0) - (start[name] || 0)
  return { elapsed, diff, label: stages[job.phase] || '预估' }
}

function mergeLines (job, row) {
  const m = job?.merge, saved = row?.verification?.data
  if (!m && !saved) return []
  const total = m?.total || saved?.keys || 0
  const part = m?.part || (saved?.part < 2 ? 'prepare' : saved?.bucket < 256 ? 'scan' : 'review')
  const purge = (job?.phase || row?.phase) === 'purge'
  const labels = purge ? { prepare: '整理清除清单', scan: '新旧索引与镜像核对', review: '复核原件与清除旧键', done: '清除完成' }
    : { prepare: '整理核验数据', scan: '分桶排序与双副本回读', review: '变更与原件复核', done: '核验完成' }
  const value = n => `${n}/${total} 键${total ? `（${(n * 100 / total).toFixed(1)}%）` : ''}`
  const lines = [`顺序归并 · ${labels[part]} · 临时文件 ${sizes(m?.bytes ?? saved?.bytes ?? 0)}`,
    `已整理 ${m?.prepared ?? saved?.count ?? 0} 条${part === 'prepare' ? '，整理不计入已核对' : ''}`]
  if (part !== 'prepare') {
    lines.push(`${purge ? '紧凑' : ''}主索引 ${value(m?.primary ?? saved?.checked ?? 0)} · 镜像 ${value(m?.mirror ?? saved?.checked ?? 0)}`)
    if (purge) lines.push(`旧主索引 ${value(m?.oldPrimary ?? saved?.checked ?? 0)} · 旧镜像 ${value(m?.oldMirror ?? saved?.checked ?? 0)}`)
  }
  if (!m || job.ended || job.paused || job.waiting || part === 'done' || job.ratePart !== part) return lines
  const now = Date.now(), count = job.lastUnits || 0
  const recent = job.rates.find(sample => now - sample.at <= 61000)
  const remaining = part === 'scan' ? total * (purge ? 4 : 2) - count : part === 'prepare' ? row.total - row.count - count : row.total - job.stageCount
  for (const sample of new Set([recent, job.rates[0]])) {
    if (!sample || now - sample.at < (sample === recent ? 5000 : 120000)) continue
    const seconds = (now - sample.at) / 1000, speed = (count - sample.count) / seconds
    const eta = sample === recent && speed > 0 && remaining > 0 && now - job.lastAt < 30000 ? ` · 此步骤约剩 ${duration(remaining * 1000 / speed)}` : ''
    lines.push(`近 ${Math.round(seconds)} 秒 · ${speed.toFixed(1)} ${part === 'scan' ? '键' : '条'}/秒${eta}`)
  }
  return lines
}

function progress (job, row, total) {
  const now = Date.now(), seconds = Math.max(1, (now - job.started) / 1000)
  const status = job.waiting || (job.paused ? '正在暂停' : job.action === 'estimate' ? '预估中' : '处理中')
  const { elapsed: stageMs, diff } = stageMetrics(job)
  const lines = job.stage ? [`${status} · 本轮当前阶段 ${diff('processed')} 条 · 用时 ${duration(stageMs)}${job.merge && job.merge.part !== 'review' ? '' : ` · 平均 ${(diff('processed') * 1000 / stageMs).toFixed(1)} 条/秒`}`] :
    [`${status} · 本轮 ${job.processed} 条 · 平均 ${(job.processed / seconds).toFixed(1)} 条/秒`]
  if (job.paused || job.waiting || !job.lastAt) return lines
  const age = Math.max(0, Math.floor((now - job.lastAt) / 1000))
  lines.push(`${job.step || '准备中'}${job.pacing ? ` · 降速原因 · ${job.pacing}` : ''} · 上次推进 ${age} 秒前`)
  if (job.ioSlow) lines.push('索引读取较慢，暂时缩小读取批次')
  if (job.merge) return lines
  const sample = job.samples.find(item => now - item.at <= 61000)
  if (!sample || now - sample.at < 5000) return lines
  const elapsed = (now - sample.at) / 1000, speed = (job.processed - sample.count) / elapsed
  let recent = `近 ${Math.round(elapsed)} 秒 · ${speed.toFixed(1)} 条/秒`
  if (job.phase === row?.phase && Number.isSafeInteger(total) && total > job.stageCount && speed > 0 && age < 30) {
    const minutes = Math.ceil((total - job.stageCount) / speed / 60)
    recent += ` · 本阶段约剩 ${minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ` : ''}${minutes % 60} 分钟`
  }
  lines.push(recent)
  return lines
}

function performanceLines (job) {
  if (!job) return ['当前进程没有本账号的优化数据。']
  if (job.maintenance) return [`本轮 · ${job.phase} · ${duration((job.ended || Date.now()) - job.started)} · ${job.step}`,
    `扫描旧键 ${job.processed} 个 · 最近核验 ${job.checked || 0} 条 · 主动等待 ${duration(job.waitMs)}`, job.reason || (job.ended ? '本轮完成' : '处理中')]
  const { elapsed, diff, label } = stageMetrics(job)
  const m = job.merge, read = diff('read'), seq = diff('sequential')
  const times = [['索引读取', diff('readMs')], ['索引写入', diff('writeMs')], ['保存断点', diff('syncMs')], ['主动等待', diff('waitMs')]]
  if (m) times.push(['临时文件', Math.round(m.fileMs)], ['分桶排序', Math.round(m.sortMs)], ['生成预期键', Math.round(m.prepareMs)], ['核对原件', Math.round(m.originalMs)])
  const measured = times.reduce((sum, [, ms]) => sum + ms, 0)
  times.push(['其他处理', Math.max(0, elapsed - measured)])
  const largest = times.reduce((a, b) => a[1] >= b[1] ? a : b)
  return [`本轮 · ${label} · ${duration(elapsed)} · ${diff('processed')} 条`,
    ...times.map(([name, ms]) => `${name} · ${ms} ms · ${(100 * ms / elapsed).toFixed(2)}%`),
    `主要耗时 · ${largest[0]}`, `顺序比对 ${seq} 键 · 范围读取 ${diff('scanned')} 键`,
    `顺序 ${read ? (seq * 100 / read).toFixed(2) + '%' : '—'} · 点读 ${read - seq} 键 · 阶段平均 ${(read * 1000 / elapsed).toFixed(1)} 键/秒`,
    `CPU 调速 ${diff('cpuMs')} ms · 业务、磁盘及策略等待 ${diff('trafficMs')} ms`,
    ...(m ? [`会话排队 ${Math.round(m.queueMs)} ms · 异常复查 ${m.suspects} 条次 · 变更重试 ${m.retries} 条次 · 追补 ${m.changes} 条次`] : []),
    ...(m && job.phase === 'purge' ? [`已修复并回读 ${m.repaired} 键 · 本轮清除 ${m.deleted} 个旧键 · 临时文件 ${sizes(m.bytes)}`] : []),
    `本轮跨阶段合计 · 覆盖旧索引 ${job.rewritten} 键 · 本轮写入共 ${job.written} 键`,
    '用时包含异步等待，各项可能重叠，比例仅供参考。']
}

export async function historyOptimize ({ store, id, scope, operator, conversation, msg, current, running, raw, reply, delivered, onError }) {
  const manager = store.historySearch?.compact
  const show = (text, rows = [[status, back]]) => reply(panel(text, rows, raw))
  if (!manager || !store._db?.db || !scope || !current()) return show('暂时无法确认历史存储和账号。')
  const phase = () => manager.state(id, scope)?.phase
  const args = msg.replace(/^#q+bot存储优化/i, '').trim()
  if (args === '历史空间') return show(manager.db.sqliteSpace ? '历史删除与空间回收 · SQLite 支持在线复核。深度回收仅支持服务器停机操作。' : '历史删除与空间回收 · 只复核已提交的删除范围。', [
    [{ text: '删除任务', callback: '#QQBot删除任务' }, { text: '历史清理', callback: '#QQBot历史清理' }],
    [{ text: '空间分析', callback: '#QQBot空间分析' }, reclaim],
    [{ text: '存储分析', callback: '#QQBot存储分析' }, status]
  ])
  const owner = JSON.stringify([id, scope, operator, conversation])
  const title = `存储优化 · ${id} · ${JSON.parse(scope)[2] ? '沙箱' : '正式环境'}`
  const send = (text, rows) => current() && show(`${title}\n${text}`, rows)
  const previous = manager.job
  const job = previous?.bot === id && previous.scope === scope ? previous : null
  const available = () => store.historySearch?.compact === manager && running()
  const setting = /^运行策略\s+(自动|低负载|高速)$/.exec(args)
  if (setting || args === '运行策略') {
    if (setting && available()) manager.setPolicy(id, scope, setting[1])
    return send([`运行策略 · ${manager.policy(id, scope)}`, '仅当前账号和环境生效，从下一批应用，重启恢复自动。',
      '自动 · 原生 Level 批量构建，大库优先顺序归并，繁忙时降速。', '低负载 · 小批读取，已有归并断点会继续使用。',
      '高速 · 原生 Level 空闲时增大构建写入批次和核验、清旧读取窗口，可能增加内存和磁盘负担。',
      '所有策略均保留积压、事件循环和磁盘保护。'].join('\n'),
    [[action('自动', '运行策略 自动'), action('低负载', '运行策略 低负载')], [action('高速', '运行策略 高速'), status]])
  }
  if (args === '性能详情') return send([...performanceLines(job), ...(job ? levelMetrics(store._db) : [])].join('\n'), [[policy, runtime], [status, back]])
  if (args === '统计总量') {
    if (manager.task && manager.job?.flow) return send('一键优化进行中，请等任务停止后再统计。')
    if (manager.task && manager.job?.action === 'recover') return send('正在回收历史库空间，请等回收停止后再统计。')
    const task = manager.count(id, scope, true, available)
    return send(task ? '已开始按快照只读统计群聊和私聊消息，可在优化状态查看结果。' :
      manager.countTask ? '已有统计任务，请稍后查看优化状态。' : '目前无法统计，请核对账号和历史索引状态。')
  }
  if (args === '停止统计') {
    const record = manager.census(id, scope)
    if (!record?.running) return send('本账号没有进行中的统计。')
    record.cancelled = true
    return send('已请求停止统计，优化断点不受影响。')
  }
  if (!previews.has(manager)) previews.set(manager, new Map())
  const pending = previews.get(manager)
  for (const [key, value] of pending) if (value.expires <= Date.now()) pending.delete(key)
  const submit = operation => {
    const task = manager.start(id, scope, operation, available)
    if (!task) {
      if (['recover', 'auto'].includes(operation) && manager.countTask) return send('历史统计占用快照，请等统计结束再预览。')
      if (!manager.search.ready) return send('历史索引尚未完成，请先查看索引状态。', [[{ text: '索引状态', callback: '#QQBot历史索引状态' }, back]])
      if (manager.search.skipped.has(id)) return send('本账号存在跳过的历史记录，请先核对历史索引。')
      return send('当前状态无法执行该操作，请刷新优化状态。')
    }
    pending.clear()
    task.catch(onError)
    if (operation === 'auto') return send('一键优化已启动，按确认的步骤自动执行。可随时查看进度或请求暂停。', [[status, action('暂停优化', '暂停')]])
    return send(operation === 'estimate' ? '已开始只读预估，请稍后查看优化状态。' : '请求已受理，请通过优化状态查看进度和结果。')
  }
  const confirmation = /^(确认|取消)\s+([a-f0-9]{32})$/.exec(args)
  if (confirmation) {
    const request = pending.get(owner)
    if (!request?.ready || request.token !== confirmation[2] || request.phase !== phase() ||
        (['recover', 'auto'].includes(request.operation) && request.row !== manager.state(id, scope))) return send('确认已失效，请重新预览。')
    pending.delete(owner)
    if (confirmation[1] === '取消') return send('已取消本次操作。')
    if (request.operation === 'auto' && (request.previous !== previous || request.db !== manager.db ||
        request.policy !== manager.policy(id, scope) || request.plan !== JSON.stringify(manager.automaticPlan(id, scope)))) {
      return send('计划已变化，确认已失效，请重新预览。', [[automatic, status]])
    }
    return submit(request.operation)
  }
  if (args === '暂停') {
    if (!manager.task || !job) return send('本账号没有运行中的优化任务。')
    job.paused = true
    if (job.flow) return send('已请求暂停一键优化，等待当前批次或压实段结束。停止后点「一键优化」重新确认剩余步骤。')
    if (job.maintenance) return send(job.action === 'recover' ? '已请求暂停。正在压实的段会先执行完，继续时需重新确认。' : '已请求停止只读检测。')
    return send('已请求暂停。清除旧索引中断后须再次确认。')
  }
  if (args === '继续' && !['purge', 'done'].includes(phase())) return submit('resume')
  if (args === '预估') return submit('estimate')
  if (args === '残留检测') {
    if (phase() !== 'done') return send('请先完成当前环境旧索引清除。')
    if (!recoverySupported(manager.db)) return send('当前驱动不支持原生 Level 快照与范围估算，未启动。')
    return submit('inspect')
  }
  const db = manager.db
  const disk = db.location && await statfs(db.location).catch(() => null)
  if (!current()) return true
  if (manager.job !== previous) return send('任务已变化，请刷新优化状态。')
  const row = manager.state(id, scope)
  const auto = args === '一键优化' && !manager.task
  const plan = auto && manager.automaticPlan(id, scope)
  const selectedPolicy = manager.policy(id, scope)
  const resume = row?.recovery && !row.recovery.after
  const recover = args === '空间回收' || (resume && ['继续', '继续回收'].includes(args))
  const census = manager.census(id, scope), reference = census?.result || row?.reference
  const total = row?.phase === 'build' ? reference?.total ?? row.expected : row?.total
  const lines = [`查询格式 · ${readsCompact(row) ? '紧凑索引' : 'v11'} · 运行策略 · ${manager.policy(id, scope)}`]
  if (disk) lines.push(`磁盘可用 ${sizes(disk.bavail * disk.bsize)}`)
  if (job?.flow) lines.unshift(...flowLines(job, row))
  if (args === '状态' && !manager.task && manager.search.ready && !manager.search.skipped.has(id)) {
    if (row?.recovery?.after && validRecovery(row)) lines.unshift('空间回收已完成，无需重复优化。')
    else if (row?.phase !== 'done' || (validRecovery(row) && recoverySupported(db, true))) lines.unshift('点「一键优化」预览剩余步骤，确认一次后自动执行。')
  }
  if (census?.running) lines.push(`${census.exact ? '逐条统计' : '汇总会话'}中 · 已检查 ${census.scanned} 项`)
  else if (census?.error) lines.push('统计未完成，可重新统计。')
  else if (census?.cancelled) lines.push('统计已停止。')
  if (reference) lines.push(`${reference.exact ? '快照总量' : '参考总量'} ${reference.total} 条 · ${stamp(reference.at)}`,
    `群聊 ${reference.group} 条 · 私聊 ${reference.user} 条`)
  if (row) {
    const phase = row.phase === 'build' ? '1/2 · ' : row.phase === 'verify' ? '2/2 · ' : ''
    lines.push(`${phase}${stages[row.phase]} · 本阶段已核对 ${row.count} 条${row.removed ? ` · 已清除 ${row.removed} 个旧键` : ''}`)
    if (row.phase === 'build') lines.push((row.expected ? `预估样本 ${row.expected} 条 · ` :
      !job?.flow && !reference && !census?.running ? '可点统计总量 · ' : '') + '构建后还需全量核验')
    if (['build', 'verify', 'active', 'fallback'].includes(row.phase)) lines.push('新消息同时写入 v11 和紧凑索引。')
    if (['build', 'verify', 'purge'].includes(row.phase) && Number.isSafeInteger(total)) {
      if (row.count < total) {
        const filled = Math.floor(row.count / total * 16)
        lines.push(`本阶段参考进度 ${Math.min(99.99, row.count / total * 100).toFixed(2)}% · 样本 ${total} 条`,
          `${'█'.repeat(filled)}${'░'.repeat(16 - filled)} 参考剩余 ${total - row.count} 条`)
      } else lines.push('已达到参考数量，完成以实际扫描为准。')
    }
    if (row.savedAt) lines.push(`最近断点 ${stamp(row.savedAt)}${row.elapsed ? ` · 已记录运行 ${duration(row.elapsed)}` : ''}`)
  }
  if (!job?.maintenance) lines.push(...mergeLines(job, row))
  if (row?.phase === 'done') {
    if (!validRecovery(row)) lines.push('回收断点无法核实，已停止回收。紧凑查询不受影响，请检查备份。')
    lines.push(...recoveryLines(job, validRecovery(row) && row.recovery, manager.inspection?.(id, scope)))
  }
  if (job) {
    if (job.fallback) lines.push(job.fallback)
    if (job.cleanupPending) lines.push('临时文件清理未完成，请检查磁盘权限。')
    if (manager.task && !job.maintenance) lines.push(...progress(job, row, total))
    if (!job.maintenance && (job.read || job.written || job.checkpoints)) {
      const { diff } = stageMetrics(job)
      lines.push(`${job.phase === 'verify' ? '核验 · ' : ''}本轮索引键 · 读 ${diff('read')} 个（${diff('readMs')} ms） · 写 ${diff('written')} 个（${diff('writeMs')} ms）`,
        `本轮当前阶段断点 ${diff('checkpoints')} 次（${diff('syncMs')} ms） · 主动等待 ${duration(diff('waitMs'))}`)
    }
    if (job.reason) lines.push(`停止原因 · ${job.reason} · ${stamp(job.ended)}`)
    else if (job.error) lines.push(job.error)
    else if (job.ended && job.action === 'estimate' && !job.estimate) lines.push('预估未完成，请重新预估。')
  }
  const estimate = job?.estimate || (row && row.phase !== 'build' && row)
  if (estimate) {
    lines.push(`${job?.estimate ? '预估' : '构建'}样本 ${estimate.total ?? estimate.count} 条 · 倒排键值 ${sizes(estimate.oldBytes)} → ${sizes(estimate.bytes)}`,
      '按原件对应的主索引及镜像计算，未计数据库压缩和临时文件。实际磁盘变化以存储分析为准。')
  }
  const controls = []
  if (manager.task) {
    if (job) controls.push(action('暂停优化', '暂停'))
    else lines.push('另一项优化正在进行，请稍后再试。')
  } else if (!manager.search.ready || manager.search.skipped.has(id)) {
    lines.push(!manager.search.ready ? '请等待历史索引完成。' : '本账号存在跳过的历史记录，请先核对历史索引。')
    controls.push({ text: '索引状态', callback: '#QQBot历史索引状态' })
  } else if (!row) controls.push(action('优化预估', '预估'), action('开始优化', '开始'))
  else if (row.phase === 'active') controls.push(action('清除旧索引', '清除旧索引'), action('回退索引', '回退'))
  else if (row.phase === 'purge') controls.push(action('继续清除', '清除旧索引'))
  else if (row.phase === 'fallback') controls.push(action('重新核验', '重新核验'))
  else if (row.phase === 'verify') controls.push(action('继续优化', '继续'), action('重新核验', '重新核验'))
  else if (row.phase !== 'done') controls.push(action('继续优化', '继续'))
  else if (recoverySupported(manager.db)) {
    controls.push(action('残留检测', '残留检测'))
    if (validRecovery(row) && recoverySupported(manager.db, true)) controls.push(action(resume ? '继续回收' : '空间回收', resume ? '继续回收' : '空间回收'))
  }
  const operation = auto ? 'auto' : recover ? 'recover' : args === '继续' ? 'purge' : Object.hasOwn(choices, args) && choices[args]
  if (operation) {
    if (recover && db.sqliteSpace) return send(sqliteRecovery, [[reclaim, status]])
    if (recover && !recoverySupported(manager.db, true)) return send('仅支持提供快照与分段压实的原生 Level，未执行回收。')
    const pendingAction = recover ? (resume ? '继续回收' : '空间回收') : operation === 'purge' ? '清除旧索引' : args
    if (!auto && !controls.some(item => item.callback === `${base} ${pendingAction}`)) return send('当前操作不可用，请先查看优化状态。')
    if (auto) {
      if (!manager.search.ready || manager.search.skipped.has(id)) return send('请先核对历史索引，完成且无跳过记录后再优化。', [controls, [status, back]])
      if (plan.problem) return send(plan.problem)
      if (!plan.actions.length) {
        if (resume) return send('回收断点已保留，当前驱动不支持继续压实。')
        return send(completedLines(row, plan, db).join('\n'), [[status, { text: '存储分析', callback: '#QQBot存储分析' }],
          [...(db.sqliteSpace ? [reclaim] : plan.inspect ? [action('残留检测', '残留检测')] : []), back]])
      }
      if (manager.countTask) return send('请等历史统计释放快照后再一键优化。')
      if (!disk) return send('无法核实剩余空间，请检查存储。')
      lines.length = 0
      lines.push(`一键优化 · ${row ? stages[row.phase] : 'v11'} · 策略 ${selectedPolicy}`,
        `磁盘可用 ${space(disk.bavail * disk.bsize)}`, '确认后依次自动执行：',
        ...automaticSteps(plan).map(([, label], i) => `${i + 1}. ${label}`))
      if (row?.phase === 'fallback') lines.push('此前已主动回退，本次将重新构建并切回紧凑查询。')
      if (plan.actions.includes('purge')) lines.push('仅清除本环境逐条核实的旧主索引及镜像。开始清除后不能直接回退。')
      if (!plan.recover) lines.push(db.sqliteSpace ? sqliteRecovery : plan.inspect ? '当前驱动不支持压实，跳过空间回收。' : '当前驱动不支持残留检测和空间回收，已跳过。')
      else if (plan.index < recoverySegments) lines.push('压实本号各环境共享的旧索引范围，保留可见键。单段不可中止，实际占用可能不降。')
      lines.push('保留聊天记录和原件。建议先在线全量备份，低峰执行。核验需临时空间，可能影响收发。暂停或重启后需重新确认。')
      const free = disk.bavail * disk.bsize
      const required = plan.actions.includes('start') ? job?.estimate?.bytes || 0 : 0
      if (free < required + 64 * 1024 ** 2) return send(lines.concat('可用空间不足，未启动。').join('\n'))
      if (row?.phase === 'done' && plan.recover) {
        const budget = await recoveryBudget(db, row)
        lines.push(`回收启动需可用 ${space(budget.reserve)}。`)
        if (budget.free < budget.reserve) return send(lines.concat('可用空间不足，未启动。').join('\n'))
      }
      if (manager.job !== previous || manager.state(id, scope) !== row || manager.db !== db || manager.policy(id, scope) !== selectedPolicy) return send('任务已变化，请重新预览。')
    } else if (recover) {
      if (manager.countTask) return send('请等历史统计释放快照后再回收。')
      const budget = await recoveryBudget(manager.db, row)
      lines.splice(0, lines.length, `运行策略 · ${manager.policy(id, scope)} · 磁盘可用 ${space(budget.free)}`, rangeSizes(budget.bytes), `建议先在线全量备份，低峰执行。启动需可用 ${space(budget.reserve)}，运行中另有逐段检查。`,
        `仅压实本号旧主索引与旧镜像范围 · 已完成 ${resume ? row.recovery.index : 0}/${recoverySegments} 段。`,
        '同号各环境共享范围。保留全部可见键，不清理聊天。核验需临时磁盘空间，单段不可中止，可能影响收发速度。',
        '前后按当前环境快照核验消息、原件及紧凑双份。实际占用可能不降。')
      if (budget.free < budget.reserve) return send(lines.concat('可用空间不足，未启动。').join('\n'))
      if (manager.state(id, scope) !== row || manager.job !== previous) return send('任务已变化，请重新预览。')
    } else if (operation === 'purge') lines.push('将逐条核验紧凑副本并清除对应的旧主索引和镜像。执行后不能直接回退。保留聊天原文、原件与其他环境。磁盘占用可能在后续压实后才下降。')
    else if (operation === 'fallback') lines.push('将切回 v11 查询，继续同步维护两套索引。')
    else {
      if (!disk) return send('无法核实剩余空间，请检查存储。')
      const free = disk.bavail * disk.bsize
      lines.push('请预留新索引和数据库压实空间。将分批构建并校验，成功后切换查询。确认清除前同时写入两套索引。')
      if (free < 64 * 1024 ** 2 || (job?.estimate && free < job.estimate.bytes + 64 * 1024 ** 2)) return send(lines.concat('可用空间不足，未启动。').join('\n'))
    }
    if (!available() || !current() || manager.task || phase() !== row?.phase) return send('状态已变化，请重新预览。')
    const token = randomUUID().replace(/-/g, '')
    const request = { token, phase: phase(), operation, expires: Date.now() + 120000, ...(recover && { row }) }
    if (auto) Object.assign(request, { row, previous, db, policy: selectedPolicy, plan: JSON.stringify(plan) })
    pending.set(owner, request)
    lines.push('请在本会话 2 分钟内确认。')
    const result = await send(lines.join('\n'), [[action(auto ? '确认优化' : recover ? '确认回收' : operation === 'purge' ? '确认清除' : `确认${args}`, `确认 ${token}`), action('取消', `取消 ${token}`)]])
    request.ready = current() && await delivered(result) === true
    if (request.ready) request.expires = Date.now() + 120000
    return result
  }
  if (!manager.task && ['build', 'verify', 'purge'].includes(phase())) {
    lines.push('任务已停止，保留断点。')
    if (!job) lines.push('当前进程没有该任务的停止记录。重启后需手动继续。')
  }
  if (!row && !manager.task && manager.search.ready && !manager.search.skipped.has(id)) lines.push('可先预估空间。优化保留全部聊天记录，历史清理需单独确认。')
  const summary = (!args || args === '一键优化') && manager.search.ready && !manager.search.skipped.has(id)
  return send((summary ? overview(manager, id, scope, job, row, total) : lines).join('\n'), [[automatic, status], controls,
    [policy, details], [census?.running ? action('停止统计', '停止统计') : count, runtime],
    [action('历史空间', '历史空间'), back]].filter(group => group.length))
}
