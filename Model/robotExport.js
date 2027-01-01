import { commandInput } from './commandInput.js'
import { historyInterval, historyClock } from './historyInterval.js'
import { outboundPayloadText } from './historyRaw.js'
import { robotHistory } from './historyRange.js'
import { buildTextExport, exportStatus, suppressExportReply, textExports } from './textExport.js'

const prefix = '#QQBot导出机器人发言', menu = '#QQBot导出菜单', task = '#QQBot导出任务'
const button = (text, callback) => ({ text, callback })
const input = (text, input) => ({ text, input, send: false })
const back = button('返回菜单', menu), status = button('导出任务', task)
const scopes = { 全部: 'all', 群聊: 'group', 私聊: 'user', 群: 'group', 用户: 'user' }
const single = name => name === '群' || name === '用户'
const clean = value => String(value || '').replace(/[\r\n\t]/g, ' ')

export function formatRobotRecord ({ item, type, openid, name }, offset) {
  const raw = item.raw?.d || item.raw, payload = raw?.payload
  const body = item.sent_text || raw?.content || raw?.markdown?.content || outboundPayloadText(payload, item.template_joins) || item.raw_message || item.attachment_preview || ''
  const files = Array.isArray(raw?.attachments) ? raw.attachments.map(f => f?.filename || f?.name).filter(Boolean) : []
  if (Array.isArray(item.file_names)) for (const file of item.file_names) if (file && !files.includes(file)) files.push(file)
  const kind = raw?.markdown || payload?.markdown ? 'Markdown' : files.length ? '附件' : payload?.ark ? 'Ark' : payload?.media ? '媒体' : body ? '正文' : '未保存'
  return `[${historyClock(item.sort_time, offset)}] ${type === 'group' ? '群聊' : '私聊'} ${clean(name) || '名称未保存'}\nOpenID：${clean(openid)}\n原始序号：#${item.seq}\n消息ID：${clean(item.message_id) || '未保存'}\n内容：${kind}\n\n${body || '正文未保存'}${files.length ? `\n附件：${files.map(clean).join('、')}` : ''}\n\n----------------------------------------\n\n`
}

export function createRobotExport ({ coordinator = textExports, build = buildTextExport } = {}) {
  const jobs = new Map(), claiming = new Set()
  const forget = (key, job) => {
    clearTimeout(job.timer)
    if (jobs.get(key) === job) jobs.delete(key)
  }
  const sendCommand = async ctx => {
    const { selfId, scope, operator, offset, clickable, current, running, directory, store, now, text } = ctx
    const owner = JSON.stringify(['robot', scope, operator]), options = { owner, accountScope: scope, kind: 'history', warn: ctx.warn }
    const reply = (message, rows = [[back]], more = []) => {
      if (!current()) return true
      const links = [...more, ...rows.flat()].map(b => commandInput(b.input || b.callback, b.text, clickable))
      return ctx.reply([`${message}\n\n${links.join(clickable ? '  ' : '\n')}`, ctx.button(...rows)], true)
    }
    const args = text.trim().replace(/^#q+bot导出/i, '')
    if (args === '菜单') return reply(`发言导出菜单 · ${selfId} · ${ctx.sandbox ? '沙箱' : '正式'}\n仅导出本机器人在群聊及好友私聊中发出的消息。\nTXT 分卷，主人好友私聊领取。时间偏移 ${offset} 小时。`, [
      [button('全部发言', `${prefix} 全部`), button('群聊发言', `${prefix} 群聊`)],
      [button('私聊发言', `${prefix} 私聊`), input('指定群聊', `${prefix} 群 `)],
      [input('指定私聊', `${prefix} 用户 `), button('导出说明', `${menu} 说明`)],
      [status, button('返回查询', '#QQBot用户管理菜单 查询菜单')]
    ])
    if (args === '菜单 说明') return reply('发言导出说明\n按所选时间导出已入库的本机器人正文、发送信息及附件名，不附 raw，不下载附件。正文可能含引用内容。\n后台完成后请用新文字消息领取。每卷最大 8 MiB，每次最多发 3 卷。生成完成或续传后请在 10 分钟内领取。', [[status, back]])
    const continuation = /^机器人发言\s+续传\s+([a-f0-9-]{36})$/i.exec(args)
    const action = /^任务(?:\s+(领取|取消))?$/.exec(args)
    const job = jobs.get(owner)
    if (!current()) return true
    if (claiming.has(owner)) return reply('正在处理导出文件，请稍后查看。', [[status, back]])
    if (job?.active) {
      if (action?.[1] === '取消') job.cancelled = true
      const stage = job.indexing ? `正在构建机器人发言索引，已检查 ${job.indexed || 0} 条` : '正在生成'
      return reply(`导出任务 · ${job.cancelled ? '正在取消' : job.waiting ? '等待负载回落' : stage}\n${job.summary}\n已检查 ${job.checked} 条，已选中 ${job.count} 条。`, [[status, button('取消任务', `${task} 取消`)], [back]])
    }
    if (action || continuation) {
      claiming.add(owner)
      try {
        const cancel = action?.[1] === '取消'
        const ready = await coordinator.prepared(options, cancel && current())
        if (!current()) return true
        if (cancel) {
          if (job) forget(owner, job)
          return reply(ready ? '已取消导出并清理待领取文件。' : '暂无可取消的任务。')
        }
        if (!ready && !continuation) return reply(job?.error || '暂无待领取的导出任务。')
        if (action && !action[1]) {
          const send = ready.next ? input('继续导出', `${prefix} 续传 ${ready.id}`) : input('领取文件', `${task} 领取`)
          return reply(`导出任务 · ${ready.count} 条，共 ${ready.files} 卷，已确认 ${ready.sent} 卷。\n请在 ${historyClock(ready.expiresAt, offset)} 前发送新的文字消息领取或查询回执。`, [[send, ...(ready.next ? [] : [button('取消任务', `${task} 取消`)])], [back]])
        }
        const context = ctx.exportContext()
        if (context.type !== 'user' || context.accountScope !== scope || String(context.target).toUpperCase() !== operator) return reply('领取目标已变更，请重新发起。')
        const result = await coordinator.resume(continuation?.[1] || ready.id, ctx.send, { ...context, ...options, checkpointAtTransport: true,
          validate: () => { if (!current()) throw Error('权限或账号环境已变更。') } })
        return reply(exportStatus(result, '机器人发言', `${prefix} 续传`, { clickable }), [[status, back]])
      } catch (error) {
        if (suppressExportReply(error)) return true
        return reply(error.code ? '文件领取失败，请检查存储及任务状态。' : error.message, [[status, back]])
      } finally { claiming.delete(owner) }
    }
    const match = /^机器人发言\s+(全部|群聊|私聊|群|用户)(?:\s+([\s\S]+))?$/.exec(args)
    if (!match) return reply('请先选择全部、群聊、私聊、指定群或指定用户。')
    const [, label, value = ''] = match
    const openid = single(label) ? value.split(/\s+/)[0] : ''
    if (single(label) && !/^[a-f0-9]{32}$/i.test(openid)) return reply(`请填写有效的 32 位${label} OpenID。`, [[input('填写目标', `${prefix} ${label} `), back]])
    const time = value.slice(openid.length).trim(), base = `${prefix} ${label}${openid ? ` ${openid}` : ''}`
    if (!time) {
      const preset = name => input(/^\d/.test(name) ? `最近${name}` : name, `${base} ${name}`)
      const date = historyClock(now, offset).slice(0, 10)
      return reply(`选择时间 · ${label} ${openid}\n日期包含结束日，精确区间不含结束时刻。按 ${offset} 小时偏移计算。发送文字命令开始生成。`, [
        [preset('1小时'), preset('6小时')], [preset('24小时'), preset('今天')], [preset('昨天'), preset('3天')],
        [preset('7天'), preset('30天')], [input('自定义时间', `${base} ${date}T00:00 ${date}T12:00`), back]
      ], [input('指定日期', `${base} ${date}`), input('指定月份', `${base} ${date.slice(0, 7)}`), input('全部留存', `${base} 全部`)])
    }
    let range
    try { range = historyInterval(time, null, offset, now) } catch (error) { return reply(error.message) }
    if (range.rest) return reply('时间参数过多，请检查起止日期。')
    if (ctx.callback) return reply('请发送新的文字消息开始导出。', [[input('开始导出', `${base} ${time}`), back]])
    if (job) forget(owner, job)
    if (jobs.size >= 64) return reply('导出任务较多，请稍后再试。')
    // Exclude the bot's own progress replies, even if a cold index pass takes
    // minutes and the user selected today or a future calendar endpoint.
    range.end = Math.min(range.end, now + 1)
    if (range.start >= range.end) return reply('所选时段尚未开始。')
    const summary = `${label} ${openid}\n${range.start ? historyClock(range.start, offset) : '最早留存'} 至 ${historyClock(range.end, offset)}（不含结束时刻）`
    const progress = { checked: 0, count: 0, active: true, summary }
    const valid = () => !progress.cancelled && running() && !store.historySearch?.shutdown
    const validate = () => { if (!valid()) throw Error('导出任务已取消或权限已变更。') }
    jobs.set(owner, progress)
    try {
      const prior = await coordinator.prepared(options)
      if (prior || !current() || progress.cancelled) {
        forget(owner, progress)
        return reply(prior ? '已有待领取的任务，请先领取、核对回执或取消。' : '已停止导出。', [[status, back]])
      }
    } catch {
      forget(owner, progress)
      return reply('导出进度读取失败，请检查本地存储。')
    }
    const records = async function * () {
      const names = new Map()
      for await (const row of robotHistory(store, { ...range, type: scopes[label], selfId, scope, openid, current: valid }, progress)) {
        const key = row.type + row.openid
        if (!names.has(key)) {
          if (names.size >= 1024) names.delete(names.keys().next().value)
          names.set(key, await ctx.nameFor(row.type, row.openid))
        }
        yield { ...row, name: names.get(key) }
      }
    }
    let header = `QQBot 机器人发言记录\n机器人QQ：${selfId}\nAppID：${ctx.appid} · ${ctx.sandbox ? '沙箱' : '正式'}\n时间偏移：${offset} 小时\n${summary}\n\n`
    const format = row => { const text = header + formatRobotRecord(row, offset); header = ''; return text }
    progress.done = coordinator.start(() => build(records(), format, directory, 'QQBot机器人发言', { fullHistory: true, warn: ctx.warn }), null,
      { ...options, prepareOnly: true, validate }).then(async result => {
      if (progress.cancelled && result.count) await coordinator.prepared(options, true)
      if (!result.count) progress.error = '所选时间范围没有留存的本机器人发言。'
    }).catch(error => {
      progress.error = error.publicMessage || (error.code || /磁盘/.test(error.message) ? '文件生成失败，请核对历史原件及磁盘剩余空间。' : '导出暂不可用，请检查是否还有待领取文件或其他任务。')
      if (!progress.cancelled) ctx.warn?.(error)
    }).finally(() => {
      progress.active = false
      if (progress.cancelled) progress.error = '已取消导出。'
      if (!progress.error) forget(owner, progress)
      else { progress.timer = setTimeout(() => forget(owner, progress), 600000); progress.timer.unref?.() }
    })
    return reply(`已提交机器人发言导出\n${summary}\n请查看导出任务，生成后 10 分钟内在本私聊领取。`, [[status, input('领取文件', `${task} 领取`)], [button('取消任务', `${task} 取消`), back]])
  }
  sendCommand.idle = () => Promise.allSettled([...jobs.values()].map(job => job.done))
  return sendCommand
}
