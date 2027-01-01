import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { describeApiCode } from './apiErrorPolicy.js'
import { errorAccountLabel, errorTime, formatError, normalizeError, redactErrorText } from './errorLog.js'
import { ERROR_ACCOUNT_LIMIT, ERROR_RETENTION_DAYS, MAX_ERROR_ACCOUNT_LIMIT } from './errorLogStore.js'
import { buildTextExport, exportStatus, suppressExportReply, textExports } from './textExport.js'
import { commandInput } from './commandInput.js'
import { isQQBotCompleteReply } from './passiveReplies.js'
import { historySearchReplyContext } from './historyCommands.js'
import { getQQBotAccountScope, getQQBotCommandOperator, getQQBotCommandConversation, isKnownQQBotOpenid } from './messageIdentity.js'

const PREFIX = '#qqbot错误日志'
const LIMIT_COMMAND = `${PREFIX} 条数`
const PAGE_SIZE = 15
const TTL = 10 * 60 * 1000
const MAX_SESSIONS = 32
let activeQueries = 0
const cmd = (text, label) => `>${commandInput(text, label)}`
const quote = text => String(text).split('\n').map(line => `>${line}`).join('\n')
const fence = text => `\`\`\`text\n${redactErrorText(text).replace(/```/g, '`\u200b``')}\n\`\`\``
const date = time => time ? errorTime(time) : '暂无'

export function parseErrorCommand (text) {
  let action = String(text || '').replace(/^#q+bot错误日志/i, '').trim()
  if (action === '条数') return { operation: '条数' }
  if (action.startsWith('条数')) {
    const confirmation = /^条数\s+(确认|取消)\s+([a-f0-9]{32})$/.exec(action)
    if (confirmation) return { operation: '条数', confirmation: confirmation[1], token: confirmation[2] }
    if (/^条数\s+(?:恢复)?默认$/.test(action)) return { operation: '条数', limit: ERROR_ACCOUNT_LIMIT, reset: true }
    const value = /^条数\s+(\d+)(万)?$/.exec(action)
    const limit = value && Number(value[1]) * (value[2] ? 10000 : 1)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ERROR_ACCOUNT_LIMIT) throw Error(`留存条数须为1至${MAX_ERROR_ACCOUNT_LIMIT}的整数，例如 ${LIMIT_COMMAND} 10万、${LIMIT_COMMAND} 10000 或 ${LIMIT_COMMAND} 默认。`)
    return { operation: '条数', limit }
  }
  const setting = /^统计\s+(开启|关闭)$/.exec(action)
  if (setting) return { operation: '开关', enabled: setting[1] === '开启' }
  const nonHttpSetting = /^非http\s+(开启|关闭)$/i.exec(action)
  if (nonHttpSetting) return { operation: '非HTTP开关', enabled: nonHttpSetting[1] === '开启' }
  const all = /^(?:全部|所有)(?:\s|$)/.test(action)
  if (all) action = action.replace(/^(?:全部|所有)\s*/, '')
  const match = /^(菜单|查看|统计|导出|删除)?(?:\s*(\d+(?:\.\d+)?)(天|小时))?(?:\s+(\d+))?(?:\s+(@[\w-]+|确认|取消)(?:\s+([a-f0-9]{32}))?)?$/.exec(action)
  if (!match) throw new Error('命令格式不正确，请查看 #qqbot错误日志菜单')
  const operation = match[1] || '查看', amount = match[2] ? Number(match[2]) : 1, unit = match[3] || '天'
  if (!Number.isFinite(amount) || amount <= 0 || amount > (unit === '天' ? ERROR_RETENTION_DAYS : ERROR_RETENTION_DAYS * 24)) throw new Error(`时间范围须大于0，且不超过${ERROR_RETENTION_DAYS}天。`)
  if (operation === '删除' && (all || match[2] || match[4] || match[5]?.startsWith('@'))) throw new Error('删除只支持本账号全部记录，不支持跨机器人删除。')
  if (operation !== '删除' && ['确认', '取消'].includes(match[5])) throw new Error('此操作不需要确认。')
  if (match[6] && operation !== '删除') throw new Error('命令格式不正确，请查看 #qqbot错误日志菜单')
  const page = Number(match[4] || 1)
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('页码必须为正整数。')
  return { all, operation, duration: `${amount}${unit}`, milliseconds: amount * (unit === '天' ? 86400000 : 3600000), page, token: match[5]?.startsWith('@') ? match[5].slice(1) : match[6] || '', confirmation: match[5] || '' }
}

export function exportErrorFiles (records, sendFile, directory = fileURLToPath(new URL('../db/errorLog-export', import.meta.url)), options = {}) {
  return textExports.start(
    () => buildTextExport(records, record => `${formatError(record, { includeSent: true })}\n\n`, directory, 'QQBot错误日志', options),
    sendFile, { ...options, kind: 'error', keepFailure: true })
}

export async function handleErrorLogCommand ({ event, store, reply, buttons, sendFile, exportContext, sessions, confirmations, current = () => true, isEnabled = () => false, isNonHttpEnabled = () => false, setEnabled = async () => {}, enabledAccounts = () => [], resolveTargetName = async () => '', now = Date.now, exporter = exportErrorFiles, clickableExport = true }) {
  const selfId = String(event.self_id || '')
  // toQQUin changes the framework sender, while buttons retain the OpenID.
  const author = event.raw?.author
  const openid = event.sub_type === 'callback' ? event.raw?.operator_id
    : event.raw?.qqbot_identity?.user_openid || author?.id || author?.member_openid || author?.user_openid
  const operator = getQQBotCommandOperator(event, /^[a-f\d]{32}$/i.test(openid) ? openid : undefined)
  const accountScope = getQQBotAccountScope(selfId, event.bot)
  const owner = JSON.stringify([selfId, accountScope, operator, getQQBotCommandConversation(event)])
  const back = [{ text: '日志菜单', callback: `${PREFIX}菜单` }, { text: '查错误码', input: '#QQBot错误码 ', send: false }]
  const header = title => `>[${selfId}] ${title}`
  const expired = '操作权限、事件或账号环境已失效，请重新发起。'
  const active = () => accountScope && accountScope === getQQBotAccountScope(selfId, event.bot) && current()
  const checkCurrent = () => { if (!active()) throw new Error(expired) }
  const respond = (text, rows = [], last = back) => active()
    ? reply([text, buttons(...rows.slice(0, 4), last)], true)
    : reply([`${header('错误日志操作已停止')}\n${quote(expired)}`, buttons(back)], true)
  const notice = (title, text) => respond(`${header(title)}\n${quote(text)}`)
  const enableCommand = cmd(`${PREFIX}统计 开启`, '开启错误日志统计')
  const empty = (all, session) => {
    const retained = session.accounts.reduce((sum, row) => sum + row.count, 0)
    const history = retained && session.duration !== `${ERROR_RETENTION_DAYS}天`
      ? `\n${quote(`留存 ${retained} 条，可扩大查询范围。`)}\n${cmd(`${PREFIX}${all ? ' 全部' : ''} 查看 ${ERROR_RETENTION_DAYS}天`, '查看一年')}` : ''
    return `${quote('指定范围内暂无错误日志。')}${history}${(all ? enabledAccounts().length > 0 : isEnabled(selfId)) ? '' : `\n${quote('需要先开启错误日志统计，开启后仅记录新产生的错误。')}\n\n${enableCommand}`}`
  }
  let replyReservation
  const getExportContext = options => ({ ...(exportContext?.(options) || { owner, messageId: event.message_id }), selfId, replyReservation, checkCurrent })
  const exportReply = (heading, result) => {
    checkCurrent()
    const status = exportStatus(result, '错误日志', `${PREFIX} 续传`, { failureDirectory: 'QQBot-Plugin/db/errorLog-export/', clickable: clickableExport })
    const summary = result.error ? `${status}\n原因：${redactErrorText(result.error.message || '未知错误').slice(0, 1200)}` : status
    return clickableExport ? respond(`${heading}\n${quote(summary)}`) : reply(`${heading}\n${summary}`, true)
  }
  let acquired = false
  try {
    checkCurrent()
    const lookup = /^#q+bot错误码\s*(.*)$/i.exec(event.msg)
    if (lookup) {
      const code = lookup[1].trim()
      if (!/^\d{4,9}$/.test(code)) return notice('错误码查询', '请输入数字错误码，例如 #QQBot错误码 40034105')
      globalThis.Bot?.makeLog?.('info', `[官方错误码查询] 本地查询 ${code}`, selfId)
      return notice('官方错误码', describeApiCode(Number(code)))
    }
    if (/^#q+bot错误日志\s*(?:(?:全部|所有)\s+)?(?:导出|续传)/i.test(event.msg) && event.sub_type !== 'callback') {
      replyReservation = textExports.reserve(getExportContext({ validate: false }))
    }
    const continuation = /^#q+bot错误日志\s+续传\s+([\da-f-]{36})$/i.exec(event.msg)
    if (continuation) {
      const result = await textExports.resume(continuation[1], sendFile, { ...getExportContext(), kind: 'error' })
      return exportReply(header('错误日志导出'), result)
    }
    const parsed = parseErrorCommand(event.msg)
    for (const [key, value] of sessions) if (value.expires <= now()) sessions.delete(key)
    for (const [key, value] of confirmations) if (value.expires <= now()) confirmations.delete(key)
    if (parsed.operation === '开关') {
      if (!current()) return notice('错误日志操作失败', '设置所属事件或账号环境已失效，请重新发起。')
      await setEnabled(selfId, parsed.enabled)
      return notice(`错误日志统计已${parsed.enabled ? '开启' : '关闭'}`, `${parsed.enabled ? '下次错误起开始记录' : '不再新增记录，已有记录保留'}。\n安全脱敏始终生效。`)
    }
    if (parsed.operation === '非HTTP开关') {
      if (!current()) return notice('错误日志操作失败', '设置所属事件或账号环境已失效，请重新发起。')
      await setEnabled(selfId, parsed.enabled, true)
      return notice(`非HTTP错误采集已${parsed.enabled ? '开启' : '关闭'}`, `${parsed.enabled ? '仅在统计采集开启时记录新产生的非HTTP错误' : '不再新增非HTTP错误记录，已有记录保留'}。\n安全脱敏始终生效。`)
    }
    if (parsed.operation === '菜单') {
      const snapshot = await store.snapshot(selfId, accountScope), account = snapshot.accounts[0]
      return respond([
        header('错误日志菜单'), '',
        quote(`统计采集：${isEnabled(selfId) ? '开启' : '关闭（默认）'}`),
        quote(`非HTTP：${isNonHttpEnabled(selfId) ? '开启' : '关闭（默认）'}`),
        cmd(`${PREFIX}统计 ${isEnabled(selfId) ? '关闭' : '开启'}`, isEnabled(selfId) ? '关闭统计采集' : '开启统计采集'),
        cmd(`${PREFIX}非HTTP ${isNonHttpEnabled(selfId) ? '关闭' : '开启'}`, isNonHttpEnabled(selfId) ? '关闭非HTTP采集' : '开启非HTTP采集'),
        quote('非HTTP需同时开启统计采集；关闭开关不删除历史记录，凭证脱敏始终生效。'), '',
        quote(`仅收集本插件及QQBot SDK错误，不读取框架全局日志。\n按机器人、AppID 和环境隔离，保留${ERROR_RETENTION_DAYS}天，当前环境最多${snapshot.limit ?? ERROR_ACCOUNT_LIMIT}条。\n超限清理最旧记录，实际留存可能不足${ERROR_RETENTION_DAYS}天。\n留存记录：${account?.count || 0}条\n最早：${date(account?.first)}\n最近：${date(account?.last)}\n默认范围：过去24小时；每页${PAGE_SIZE}条，最新在上。\n全部账号查询包含有留存记录的离线账号和其他环境。`), '',
        quote(`留存占比 ${((account?.count || 0) * 100 / (snapshot.limit ?? ERROR_ACCOUNT_LIMIT)).toFixed(2)}%`),
        cmd(LIMIT_COMMAND, '留存条数'), quote(`手动设置入口 ${LIMIT_COMMAND}`),
        cmd(`${PREFIX} 查看`, '查看一天'), cmd(`${PREFIX} 查看 3天`, '查看三天'),
        cmd(`${PREFIX} 查看 12小时`, '指定小时'), cmd(`${PREFIX} 全部 查看`, '全部机器人'),
        cmd(`${PREFIX} 统计`, '错误统计'), cmd(`${PREFIX} 统计 3天`, '三天统计'),
        cmd(`${PREFIX} 导出`, '导出一天'), cmd(`${PREFIX} 导出 3天`, '导出三天'),
        cmd(`${PREFIX} 全部 统计 3天`, '全部统计'), cmd(`${PREFIX} 全部 导出 3天`, '全部导出'),
        cmd(`${PREFIX} 删除`, '删除本机记录'), cmd('#QQBot错误码 40034105', '错误码查询')
      ].join('\n'), [
        [{ text: '查看日志', callback: `${PREFIX} 查看` }, { text: '全部机器', callback: `${PREFIX} 全部 查看` }],
        [{ text: '错误统计', callback: `${PREFIX} 统计` }, { text: '导出日志', input: `${PREFIX} 导出` }],
        [{ text: '更多时间', input: `${PREFIX} 查看 3天` }, { text: '删除日志', callback: `${PREFIX} 删除` }],
        [{ text: isEnabled(selfId) ? '关闭采集' : '开启采集', callback: `${PREFIX}统计 ${isEnabled(selfId) ? '关闭' : '开启'}` },
          { text: isNonHttpEnabled(selfId) ? '非HTTP关' : '非HTTP开', callback: `${PREFIX}非HTTP ${isNonHttpEnabled(selfId) ? '关闭' : '开启'}` }]
      ])
    }
    if (!operator) return notice('错误日志操作失败', '缺少操作者身份，无法执行错误日志操作。')
    if (parsed.operation === '条数') {
      const label = errorAccountLabel({ self_id: selfId, account_scope: accountScope })
      const actionText = button => `>${commandInput(button.callback || button.input, button.text, clickableExport)}`
      if (!parsed.confirmation && !parsed.limit) {
        const snapshot = await store.snapshot(selfId, accountScope)
        const actions = ['1万', '3万', '5万', '10万', '20万', '30万', '50万'].map(text => ({ text, callback: `${LIMIT_COMMAND} ${text}` }))
        actions.push({ text: '自定义', input: `${LIMIT_COMMAND} `, send: false },
          { text: '恢复默认', callback: `${LIMIT_COMMAND} 默认` }, { text: '返回日志', callback: `${PREFIX}菜单` })
        const rows = Array.from({ length: 5 }, (_, i) => actions.slice(i * 2, i * 2 + 2))
        return respond([
          header('错误日志留存条数'), quote(label),
          quote(`当前上限 ${snapshot.limit} 条，已留存 ${snapshot.accounts[0]?.count || 0} 条。\n可设置1至${MAX_ERROR_ACCOUNT_LIMIT}条，默认${ERROR_ACCOUNT_LIMIT}条，最长保留${ERROR_RETENTION_DAYS}天。\n超限清理最旧记录。需要删除已有记录时会先请你确认。`),
          quote(`自定义示例 ${LIMIT_COMMAND} 10000 或 ${LIMIT_COMMAND} 10万\n恢复默认 ${LIMIT_COMMAND} 默认`),
          ...actions.map(actionText)
        ].join('\n'), rows.slice(0, 4), rows[4])
      }
      const key = `limit:${owner}`
      const pending = parsed.confirmation && confirmations.get(key)
      const guard = () => {
        checkCurrent()
        if (!isKnownQQBotOpenid(operator) || JSON.stringify([String(event.self_id), accountScope, getQQBotCommandOperator(event), getQQBotCommandConversation(event)]) !== owner) throw Error(expired)
        if (pending && pending.expires <= now()) throw Error('留存条数确认已过期，请重新预览。')
      }
      guard()
      if (parsed.confirmation && (!pending || pending.token !== parsed.token)) return notice('留存条数', '确认不存在或已过期，请重新预览。')
      confirmations.delete(key)
      if (parsed.confirmation === '取消') return notice('留存条数', '已取消调整，留存条数不变。')
      const reset = pending ? pending.reset : parsed.reset
      const result = await store.setLimit(selfId, accountScope, pending ? pending.preview.limit : parsed.limit, { preview: pending?.preview, checkCurrent: guard })
      checkCurrent()
      if (result.saved) {
        if (result.remove) {
          for (const [id, session] of sessions) if (session.all || session.accountScope === accountScope) sessions.delete(id)
        }
        return notice('错误日志留存条数', `${label}\n${reset ? '已恢复默认' : '已设置'}，最多留存 ${result.limit} 条。${result.remove ? `已清理最旧的 ${result.remove} 条。` : '未删除已有记录。'}`)
      }
      if (confirmations.size >= 1000) return notice('留存条数', '待确认操作过多，请稍后重新预览。')
      const token = randomUUID().replace(/-/g, '')
      confirmations.set(key, { token, preview: result, reset, expires: now() + 120000 })
      const actions = [{ text: '确认调整', callback: `${LIMIT_COMMAND} 确认 ${token}` }, { text: '取消调整', callback: `${LIMIT_COMMAND} 取消 ${token}` }]
      return respond([
        header('错误日志留存条数确认'), quote(label),
        quote(`上限从 ${result.previous} 条${reset ? '恢复默认' : '调整为'} ${result.limit} 条，将删除最旧的 ${result.remove} 条。\n当前留存 ${result.limit + result.remove} 条，预计保留 ${result.limit} 条。\n删除时间范围 ${date(result.first)} ～ ${date(result.through)}\n删除后无法恢复。请由本人在当前对话两分钟内确认或取消。`),
        ...actions.map(actionText), actionText({ text: '导出日志', input: `${PREFIX} 导出 365天` })
      ].join('\n'), [actions, [{ text: '导出日志', input: `${PREFIX} 导出 365天`, send: false }]])
    }
    if (parsed.operation === '删除') {
      if (parsed.confirmation) {
        const pending = confirmations.get(owner)
        if (!pending || pending.expires <= now() || pending.token !== parsed.token) return notice('错误日志删除', '删除确认不存在或已过期，请重新发起。')
        confirmations.delete(owner)
        if (parsed.confirmation === '取消') return notice('错误日志删除', '已取消删除错误日志。')
        const count = await store.deleteThrough(selfId, pending.endId, accountScope, checkCurrent, pending.revision)
        for (const [key, value] of sessions) if (value.all || value.accountScope === accountScope) sessions.delete(key)
        return notice('错误日志删除完成', `已删除 ${count} 条错误日志；发起确认后新增的记录保留。`)
      }
      const snapshot = await store.snapshot(selfId, accountScope), count = snapshot.accounts[0]?.count || 0
      checkCurrent()
      if (!count) return notice('错误日志删除', '暂无错误日志。')
      if (confirmations.size >= 1000) confirmations.delete(confirmations.keys().next().value)
      const token = randomUUID().replace(/-/g, '')
      confirmations.set(owner, { endId: snapshot.endId, revision: snapshot.revision, token, expires: now() + 120000 })
      const confirm = `${PREFIX} 删除 确认 ${token}`
      return respond(`${header('错误日志删除确认')}\n${quote(`将删除本机器人当前 AppID 和环境的全部错误日志，共 ${count} 条。\n不影响框架日志及其他机器人。\n请由本人在当前对话两分钟内确认。`)}\n\n${cmd(confirm, '确认删除')}`, [[{ text: '确认删除', callback: confirm }, { text: '取消删除', callback: `${PREFIX} 删除 取消 ${token}` }]])
    }

    const target = parsed.all ? { selfId: '', accountScope: '' } : { selfId, accountScope }
    let session = parsed.token ? sessions.get(parsed.token) : null
    if (parsed.token && (!session || session.owner !== owner || session.all !== parsed.all || session.duration !== parsed.duration || session.operation !== parsed.operation || session.expires <= now() || session.revision !== store.revisionFor(target.selfId, target.accountScope))) return notice('错误日志查询', '查询已过期或不属于当前对话，或留存记录发生清理，请重新查询。')
    if (activeQueries >= 2) return notice('错误日志查询', '错误日志查询繁忙，请稍后重试。')
    activeQueries++; acquired = true
    if (!session) {
      const snapshot = await store.snapshot(target.selfId, target.accountScope)
      checkCurrent()
      session = { ...snapshot, selfId, accountScope, owner, all: parsed.all, duration: parsed.duration, operation: parsed.operation, start: snapshot.end - parsed.milliseconds, expires: now() + TTL }
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
      sessions.set(snapshot.token, session)
    } else {
      // Flush/prune first, including cached statistics pages with no record scan.
      await store.snapshot(target.selfId, target.accountScope)
    }
    const query = { ...target, start: Math.ceil(session.start), end: session.end, endId: session.endId, revision: session.revision }
    // Keep the original query revision, but use the event that is sending this volume.
    const validate = async (check = checkCurrent) => {
      check()
      await store.checkQuery(query)
      check()
    }
    await validate()
    async function * records () {
      if (!session.endId) return
      for await (const record of store.records(query)) {
        checkCurrent()
        yield record
      }
    }
    const names = new Map()
    const enrich = async record => {
      if (!record.target_openid || record.target_name || !record.account_scope) return record
      const key = `${record.account_scope}:${record.target_type}:${record.target_openid}`
      if (!names.has(key)) {
        if (names.size >= 2000) names.delete(names.keys().next().value)
        names.set(key, await resolveTargetName(record.self_id, record.target_type, record.target_openid, record.account_scope))
        checkCurrent()
      }
      return normalizeError(record.self_id, record, { ...record, target_name: names.get(key) || '' })
    }
    const title = `${parsed.all ? '全部机器人' : ''}错误日志${parsed.operation === '查看' ? '' : parsed.operation}`
    const timeRange = quote(`过去${parsed.duration}：${date(session.start)} ～ ${date(session.end)}`)
    if (parsed.operation === '导出') {
      const scope = { ...getExportContext(), validate }
      const result = await exporter((async function * () { for await (const record of records()) yield await enrich(record) })(), sendFile, undefined, scope)
      const heading = `${header(title)}\n${timeRange}\n`
      return result.count ? exportReply(heading, result) : respond(`${heading}\n${empty(parsed.all, session)}`)
    }
    let total = 0, list = [], startIndex = (parsed.page - 1) * PAGE_SIZE
    if (parsed.operation === '统计') {
      if (!session.statistics) {
        // Retain at most two aggregates, never an unbounded cache per user.
        for (const value of sessions.values()) if (value !== session && value.statistics) delete value.statistics
        const groups = new Map()
        let bytes = 0
        for await (const item of records()) {
          const key = JSON.stringify([item.method, item.path, item.status, String(item.code), String(item.err_code), item.message])
          if (!groups.has(key)) {
            bytes += Buffer.byteLength(key) * 2 + 256
            if (bytes > 8 * 1024 * 1024 || groups.size >= 50000) throw new Error('错误类型过多，请缩小时间范围或分机器人统计。')
          }
          const group = groups.get(key) || { method: item.method, path: item.path, status: item.status, code: item.code, err_code: item.err_code, message: item.message, count: 0, accounts: new Set(), latest: 0, trace_id: '' }
          group.count++; group.accounts.add(parsed.all ? errorAccountLabel(item) : item.self_id)
          // Records arrive newest first, including ties within one millisecond.
          if (group.count === 1 || item.time > group.latest) { group.latest = item.time; group.trace_id = item.trace_id }
          groups.set(key, group)
        }
        session.statistics = [...groups.values()].sort((a, b) => b.count - a.count || b.latest - a.latest)
      }
      const ordered = session.statistics
      total = ordered.length
      list = ordered.slice(startIndex, startIndex + PAGE_SIZE)
    } else {
      const result = await store.listPage(query, session, parsed.page, PAGE_SIZE)
      checkCurrent()
      total = result.total
      list = await Promise.all(result.list.map(enrich))
    }
    await validate()
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
    if (parsed.page > pageCount) return notice('错误日志查询', `页码超出范围，共 ${pageCount} 页，请重新查询。`)
    const base = `${PREFIX}${parsed.all ? ' 全部' : ''} ${parsed.operation} ${parsed.duration}`
    const pageRow = []
    if (parsed.page > 1) pageRow.push({ text: '上一页', callback: `${base} ${parsed.page - 1} @${session.token}` })
    if (parsed.page < pageCount) pageRow.push({ text: '下一页', callback: `${base} ${parsed.page + 1} @${session.token}` })
    const heading = `${header(`${title} ${parsed.page}/${pageCount}，共${total}${parsed.operation === '统计' ? '类' : '条'}`)}\n${timeRange}\n`
    // Reserve room for three records per passive reply even when a statistic
    // spans many accounts. Only shorten previews, never codes or trace IDs.
    const maxBlock = Math.floor((3300 - heading.length) / Math.ceil(PAGE_SIZE / 5)) - 2
    const preview = (value, limit) => value?.length > limit ? value.slice(0, limit - 1).toWellFormed() + '…' : value
    const blocks = list.map((item, index) => {
      const number = startIndex + index + 1
      if (parsed.operation !== '统计') {
        const render = row => fence(`${number}. ${formatError(row, { compact: true })}`)
        const text = render(item)
        return text.length <= maxBlock ? text : render({ ...item, target_name: preview(item.target_name, 36), path: preview(item.path, 100), message: preview(item.message, 100) })
      }
      const accounts = [...item.accounts]
      const render = names => fence(`${number}. ${item.count}次\n机器人:${names}\n${item.method || '-'} ${item.path || '(非HTTP错误)'} HTTP:${item.status || '未提供'}\ncode:${item.code === '' ? '未提供' : item.code} err_code:${item.err_code === '' ? '未提供' : item.err_code}\n说明:${item.message.slice(0, 240)}\n最近:${date(item.latest)}\n最近trace_id:${item.trace_id || '未提供'}`)
      const text = render(accounts.join(', '))
      return text.length <= maxBlock ? text : render(`${accounts[0]} 等${accounts.length}个账号环境`)
    })
    let chunk = heading
    const sendPage = async (text, last) => {
      await validate()
      try {
        const receipt = await historySearchReplyContext.run('page', () =>
          last ? respond(text, pageRow.length ? [pageRow] : []) : reply(text, true))
        if (isQQBotCompleteReply(receipt)) return receipt
      } catch {
        // A thrown transport error does not prove that no packet arrived.
      }
      globalThis.Bot?.makeLog?.('info', `错误日志${parsed.operation}第${parsed.page}页发送未完整确认，停止分段并保留查询`, selfId)
      return false
    }
    for (const block of blocks.length ? blocks : [empty(parsed.all, session)]) {
      if (chunk.length + block.length + 2 > 3300) {
        if (!await sendPage(chunk, false)) return false
        chunk = heading
      }
      chunk += `\n${block}\n`
    }
    return await sendPage(chunk, true)
  } catch (error) {
    if (suppressExportReply(error)) return true
    return notice('错误日志操作失败', redactErrorText(error.message || '未知错误'))
  }
  finally { if (acquired) activeQueries-- }
}
