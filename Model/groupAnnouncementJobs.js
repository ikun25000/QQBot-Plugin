import { commandInput } from './commandInput.js'
import { randomBytes } from 'node:crypto'
import { exportAnnouncements } from './groupAnnouncementExport.js'

const refresh = '#QQBot刷新所有群群公告'
const records = '#QQBot群公告刷新记录'
const menu = '#QQBot用户管理菜单 群公告'
const file = '#QQBot导出所有群群公告'
const show = '#QQBot查看群公告 '
const details = id => `#QQBot群公告刷新详情 ${id}`
const failures = id => `#QQBot群公告刷新失败 ${id}`
const retry = id => `#QQBot重试群公告刷新 ${id}`
const release = id => `#QQBot解除非法群关系${id ? ` ${id}` : ''}`
const confirmations = new Map()
const button = (text, callback) => ({ text, callback })
const releaseButton = id => ({ ...button('解除非法关系', release(id)), QQBot: { autoSend: true } })
const recheckStatus = job => [
  `解除非法关系 · ${job.id ? `任务 ${job.id}` : '当前账号'}`,
  `候选 ${job.total ?? '统计中'} 群 · 已处理 ${job.checked} 群 · 已解除 ${job.removed} 群`,
  `保留 ${job.retained} 群 · 跳过 ${job.skipped} 群 · 未确认 ${job.uncertain} 群`,
  '仅依据本地旧公告失败记录 40011028、40011026 判断，不联网。已重新入群、有更新在群记录或证据不足的群不会解除。'
]
const exportButton = { text: '导出全部', input: file }
const back = button('群公告菜单', menu)
const safe = value => Array.from(String(value || '群名未知').replace(/[\r\n<>`*_\[\]]/g, ' ')).slice(0, 14).join('')
const runStatus = run => run.paused ? '存储异常，已暂停' : run.stop ? '已停止' : run.finishedAt ? '已完成' : '进行中'
const lookup = run => [button('查看详情', `${details(run.id)} 1`), button('失败群', `${failures(run.id)} 1`)]
const nextActions = run => [run.finishedAt && run.failed ? button('重试失败', retry(run.id)) : button('刷新记录', `${records} 1`), exportButton]
const progress = (run, time) => [
  `群公告刷新  ·  任务 ${run.id}  ·  ${runStatus(run)}${run.parentId ? `  ·  原任务 ${run.parentId}` : ''}`,
  `已处理 ${run.processed}/${run.total} 群  ·  ${run.stop ? '未处理' : '剩余'} ${run.total - run.processed} 群`,
  `有公告 ${run.withContent} 群  ·  无公告 ${run.empty} 群  ·  失败 ${run.failed} 群  ·  跳过 ${run.skipped} 群`,
  `公告 ${run.announcements} 条  ·  入群须知 ${run.instructions} 条${run.latest ? `  ·  最近完成 ${safe(run.latest)}` : ''}`,
  `开始 ${time(run.startedAt)}${run.finishedAt ? `  ·  结束 ${time(run.finishedAt)}` : ''}`,
  ...(run.stop ? [run.stop] : []), ...(run.paused ? [`检查存储后请重新发送 ${refresh} 续查。`] : [])
]

function navigate (base, page, pages) {
  return [
    ...(page > 1 ? [button('上一页', `${base} ${Math.min(pages, page - 1)}`)] : []),
    ...(page < pages ? [button('下一页', `${base} ${page + 1}`)] : [])
  ]
}

export async function handleAnnouncementJobs (args) {
  const { text, store, ctx, time, reply, buttons, clickable, feedback } = args
  const link = (cmd, label) => commandInput(cmd, label, clickable)
  const send = (lines, rows, links = rows) => {
    const footer = links.flat().map(b => link(b.callback || b.input, b.text))
    const body = [...lines, '', ...footer].join('\n').trim()
    let keyboard
    try { keyboard = buttons(...rows.filter(row => row.length)) } catch {} // 旧版 TRSS 可使用正文指令
    return reply(keyboard && typeof keyboard === 'object' ? [body, keyboard] : body)
  }
  const report = run => send(progress(run, time), [lookup(run), nextActions(run), [back]])
  if (/用户管理菜单/.test(text)) {
    const query = '#QQBot用户管理菜单 查询菜单'
    return send(['群公告', '', `1. ${link(refresh, '刷新全部')}  ·  后台读取所有在群公告`,
      `2. ${link(show, '查看公告')} 群OpenID [页码]  ·  首页实时查询`,
      `3. ${link(file, '导出全部')}  ·  发送已保存的完整结果`,
      `4. ${link(release(), '解除非法关系')}  ·  仅查本地旧记录，不联网`, '',
      `${link(records, '刷新记录')}  ·  进度、详情和失败重试`, link(query, '返回查询')],
    [[button('刷新全部', refresh), { text: '查看公告', input: show }], [exportButton, button('刷新记录', records)], [releaseButton(), button('返回查询', query)]], [])
  }
  const download = /^#q+bot导出所有群群公告(?:\s+续传\s+([\da-f-]{36}))?$/i.exec(text)
  if (download) return exportAnnouncements({ ...args, continuation: download[1] })
  const fix = /^#q+bot解除非法群?关系(?:\s+([a-z]\w*))?$/i.exec(text)
  if (fix) {
    if (!ctx.current() || !args.owner || !args.authorized?.()) return reply('无法核实当前账号管理权限，请重新发起。')
    const { job, existing } = store.recheckLosses(ctx, fix[1]?.toUpperCase(), args.operator)
    const rows = [[button('刷新记录', records), back]]
    if (existing) return send(['已有本地解除任务进行中，本次未另行启动。', ...recheckStatus(job)], rows)
    const response = Promise.resolve().then(() => send(['正在核对本地旧记录。', ...recheckStatus(job)], rows))
    void job.promise.then(async () => {
      await response
      if (feedback()) await send(['本地处理结束。', ...recheckStatus(job)], rows)
    }, async error => {
      ctx.warn(error)
      await response
      if (feedback()) await send([job.stop, ...recheckStatus(job)], rows)
    }).catch(ctx.warn)
    return response
  }
  const retryMatch = /^#q+bot重试群公告刷新\s+([a-z]\w*)(?:\s+(确认|取消)\s+([a-f\d]{24}))?$/i.exec(text)
  if (retryMatch) {
    const id = retryMatch[1].toUpperCase(), action = retryMatch[2], key = retryMatch[3]
    for (const [token, entry] of confirmations) if (entry.expires <= Date.now()) confirmations.delete(token)
    if (!action) {
      let run
      try { run = await store.retryPreview(ctx, id) }
      catch (error) { return reply(error.userMessage || '群公告刷新记录读取失败。') }
      if (!args.owner || !args.authorized?.()) return reply('无法核实当前操作者，请重新发起。')
      if (run.active) return report(run.active)
      const token = randomBytes(12).toString('hex')
      if (confirmations.size >= 512) confirmations.delete(confirmations.keys().next().value)
      confirmations.set(token, { scope: ctx.scope, owner: args.owner, id, expires: Date.now() + 120000 })
      return send([`确认重试群公告刷新 · ${id}`, `该任务有 ${run.failed} 个失败群。请本人在原对话两分钟内确认。`,
        '确认重试会联网刷新。也可单独解除非法关系，仅查该任务本地旧记录中的 40011028、40011026，不联网。'],
      [[button('确认重试', `${retry(id)} 确认 ${token}`), releaseButton(id)],
        [button('取消', `${retry(id)} 取消 ${token}`), button('刷新记录', records)]])
    }
    const pending = confirmations.get(key)
    if (!pending || pending.scope !== ctx.scope || pending.id !== id || pending.owner !== args.owner || !ctx.current() || !args.authorized?.()) {
      return reply('重试确认已过期或不属于当前任务和对话，请重新发起。')
    }
    confirmations.delete(key)
    if (action === '取消') return reply(`已取消重试群公告刷新 ${id}。`)
  }
  if (retryMatch || /^#q+bot刷新所有群群公告$/i.test(text)) {
    let started
    try { started = await store.start(ctx, retryMatch?.[1].toUpperCase()) }
    catch (error) { return reply(error.userMessage || '群公告任务保存失败，请检查本地存储后重试。') }
    const { run, existing } = started
    const running = store.workers.has(ctx.scope)
    const response = Promise.resolve().then(() => report(run))
    // The worker is bound to the runtime and socket. Only this command's
    // original reply handle may announce completion, within its reply window.
    void store.resume(ctx, run.id).then(async final => {
      if (!final || final.id !== run.id || (existing && running)) return
      await response
      if (feedback()) await report(final)
    }).catch(async error => {
      ctx.warn(error)
      if (store.paused.has(ctx.scope) && feedback()) await reply(`任务 ${run.id} 存储异常已暂停，请检查存储后重新发送 ${refresh}。`)
    }).catch(ctx.warn)
    return response
  }
  const match = /^#q+bot群公告刷新(记录|详情|失败)(?:\s+([a-z]\w*))?(?:\s+(\d+))?$/i.exec(text)
  if (!match || (match[1] !== '记录' && !match[2])) return reply(`请指定任务编号，例如 ${details('A7')} 1\n${records}`)
  const id = match[2]?.toUpperCase(), page = Number(match[3] ?? 1), failed = match[1] === '失败'
  if (!Number.isSafeInteger(page) || page < 1) return reply(`请输入正整数页码。\n${records} 1`)
  let data
  try { data = await store.page(ctx.scope, id, failed, page) }
  catch (error) { return reply(`${error.userMessage || '群公告记录读取失败，请检查存储。'}\n${records} 1`) }
  const { pages } = data
  if (!id) {
    const { active, runs } = data
    const lines = active ? progress(active, time) : ['当前没有进行中的群公告刷新任务。']
    const running = store.rechecks?.get(ctx.scope), recheck = running || data.loss
    if (recheck) {
      lines.push('', recheck.finishedAt ? `最近本地处理 ${time(recheck.finishedAt)}` : running ? '本地处理中' : '本地解除已暂停', ...recheckStatus(recheck))
      if (!running && !recheck.finishedAt) lines.push(recheck.id ? '请使用「继续本地解除」恢复原任务。' : '请使用「解除非法关系」继续处理。')
    }
    lines.push('', `刷新记录  ·  第 ${page}/${pages} 页`)
    for (const run of runs) {
      lines.push('', `${run.id}  ${runStatus(run)}  ${time(run.startedAt)}${run.parentId ? `  原任务 ${run.parentId}` : ''}`,
        `已处理 ${run.processed}/${run.total} 群  ·  失败 ${run.failed} 群  ·  跳过 ${run.skipped} 群`,
        link(`${details(run.id)} 1`, '查看详情'), link(`${failures(run.id)} 1`, '查看失败'))
    }
    if (!runs.length) lines.push(page > pages ? '该页没有记录。' : '暂无刷新记录。')
    const focus = active || runs[0]
    const releaseActions = [releaseButton()]
    if (!running && recheck?.id && !recheck.finishedAt) releaseActions.push({ ...releaseButton(recheck.id), text: '继续本地解除' })
    const rows = [navigate(records, page, pages), ...(focus ? [lookup(focus), nextActions(focus)] : []), releaseActions, [button('刷新全部', refresh), back]]
    return send(lines, rows, [rows[0], ...(focus ? [nextActions(focus)] : []), rows.at(-2), rows.at(-1)])
  }
  const { run, results } = data, base = failed ? failures(id) : details(id)
  const lines = [...progress(run, time), '', `${failed ? '失败群' : '任务详情'}  ·  第 ${page}/${pages} 页`]
  for (const row of results) {
    const outcome = row.status === 'success' ? `公告 ${row.announcements} 须知 ${row.instructions}`
      : row.status === 'skipped' ? `跳过 ${row.reason}` : row.status === 'failed' ? `失败 ${row.reason}` : run.stop ? '未处理' : '待刷新'
    lines.push(`${row.index + 1}. ${safe(row.name)}  ${row.openid}`, `   ${outcome}${row.finishedAt ? `  ${time(row.finishedAt).slice(5, 16)}` : ''}`)
  }
  if (!results.length) lines.push(page > pages ? '该页没有记录。' : '暂无失败群。')
  return send(lines, [navigate(base, page, pages), lookup(run), nextActions(run), [releaseButton(id)], [button('全部记录', `${records} 1`), back]])
}
