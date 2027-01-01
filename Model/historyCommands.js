import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { commandInput } from './commandInput.js'
import { historyBriefText, outboundPayloadText } from './historyRaw.js'
import { isQQBotCompleteReply } from './passiveReplies.js'

const TTL = 5 * 60 * 1000
const REPLY_BYTES = 3000
const MENU = { text: '返回发言', callback: '#QQBot查看最近发言' }
const SEARCH = { text: '搜索发言', input: '#QQBot搜索发言 ' }
const clean = (value, limit) => String(value || '').replace(/[\x00-\x1f<>`]/g, ' ').slice(0, limit).toWellFormed()
// Only true marks searchable-history exclusions. Other query pages share the
// rendering rules without changing their stored message classification.
export const historySearchReplyContext = new AsyncLocalStorage()

export function createHistorySearchCommand ({ now = Date.now } = {}) {
  const sessions = new Map()
  let active = 0
  return async ({ text, owner, selfId, messageId, conversation, search, reply, button, formatTime, nameFor, clickable = true }) => {
    const args = String(text).replace(/^#q+bot搜索发言/i, '').trim()
    const respond = async (message, pages = []) => {
      const result = await historySearchReplyContext.run(true, () => reply([message, button(...(pages.length ? [pages] : []), [SEARCH, MENU])], true))
      return result === false ? true : result
    }
    if (!args) return respond(`请输入要搜索的正文或文件名。\n\n${commandInput(`${SEARCH.input}群规`, '搜索示例', clickable)}`)
    if (!owner) return respond('缺少当前操作者身份，无法搜索。')
    if (!search || active >= 2) return respond('搜索暂不可用，请稍后重试。')
    for (const [token, session] of sessions) if (session.expires <= now()) sessions.delete(token)
    const pageArgs = /^@([a-f0-9]{32})\s+(\d+)$/i.exec(args)
    const token = pageArgs ? pageArgs[1] : randomUUID().replace(/-/g, '')
    const page = pageArgs ? Number(pageArgs[2]) : 1
    let session = sessions.get(token)
    if (pageArgs) {
      if (!session || session.owner !== owner || session.selfId !== selfId || !session.cursors.has(page)) return respond('搜索已过期，或不属于当前操作者与对话，请重新搜索。')
      if (session.loading) return respond('正在加载搜索结果，请稍后重试。')
    } else {
      if ([...args.normalize('NFKC')].length > 128) return respond('关键词最多 128 个字符。')
      const exclude = messageId && conversation?.openid ? { ...conversation, messageId } : undefined
      session = { owner, selfId, exclude, term: args, snapshot: search.snapshot(), building: !search.ready, expires: now() + TTL, cursors: new Map([[1, '']]) }
    }

    active++
    session.loading = true
    let sending = false
    try {
      const result = await search.search(selfId, session.term, session.snapshot, { before: session.cursors.get(page), until: session.cursors.get(page + 1), prefix: session.prefix, exclude: session.exclude, scope: conversation?.scope })
      const cursors = new Map(session.cursors)
      for (const key of cursors.keys()) if (key < page - 100) cursors.delete(key)
      const cmd = n => `#QQBot搜索发言 @${token} ${n}`
      const title = `#[${selfId}] 搜索发言 · 第 ${page} 页\n>关键词：${clean(session.term, 80)}${session.building ? '\n>发起查询时历史索引尚未完成，结果可能不完整；可重新搜索。' : ''}`
      let body = title
      let next = result.next, lastDisplayed = ''
      if (!result.rows.length) body += result.next ? '\n>本段没有命中，可继续查找更早记录。' : '\n>未找到匹配发言。'
      if (result.unavailable) body += '\n>部分索引命中的原件缺失或冲突，已跳过。'
      if (result.incomplete) body += '\n>部分旧记录因存储异常未能建立索引，搜索范围不完整。'
      const sources = new Map()
      for (const row of result.rows) {
        const { type, openid, item, snippet } = row
        const label = type === 'group' ? '群' : '私聊'
        if (!sources.has(row.history)) sources.set(row.history, clean(await nameFor(type, openid), 24) || openid)
        const source = sources.get(row.history)
        const sender = clean(item.member_nickname || item.nickname || (item.nudge_action ? '空昵称用户' : item.user_openid), 24)
        const rawLink = row.hasRaw ? `\n>${commandInput(`#QQBot查看${label}最近发言 ${openid} #${item.seq}`, '查看raw', clickable)}` : '\n>该记录未保存 raw'
        const line = `\n\n\`\`\`text\n${label} ${source} #${item.seq} [${clean(formatTime(item.time), 25)}] ${item.bot ? '[BOT] ' : ''}${sender}\n${item.nudge_action ? '[戳一戳] ' : ''}${snippet}\n\`\`\`${rawLink}`
        if (lastDisplayed && Buffer.byteLength(body + line) > REPLY_BYTES) { next = lastDisplayed; break }
        body += line
        lastDisplayed = row.sort
      }
      if (next && cursors.get(page + 1) !== next) {
        // A larger display name can shrink a revisited page. Its descendants
        // must then use the new exact boundary rather than skipping unseen rows.
        for (const key of cursors.keys()) if (key > page) cursors.delete(key)
        cursors.set(page + 1, next)
      }
      const buttons = [...(cursors.has(page - 1) ? [{ text: '上一页', callback: cmd(page - 1) }] : []), ...(cursors.has(page + 1) ? [{ text: '下一页', callback: cmd(page + 1) }] : [])]
      if (!clickable) for (const { text, callback } of buttons) body += `\n\n${text}\n${callback}`
      sending = true
      const receipt = await respond(body, buttons)
      if (isQQBotCompleteReply(receipt) && session.expires > now()) {
        session.prefix = result.prefix
        session.cursors = cursors
        if (!pageArgs) {
          if (sessions.size >= 64) sessions.delete(sessions.keys().next().value)
          sessions.set(token, session)
        }
      }
      return receipt
    } catch (error) {
      if (sending) throw error
      if (error.message === '请输入 1～128 个字符作为关键词。') return respond(error.message)
      return respond('搜索失败，请稍后重试。')
    } finally { session.loading = false; active-- }
  }
}

export function formatHistoryExport (item) {
  const header = `#${item.seq} ${item.time} ${item.local_bot ? '[本Bot] ' : item.bot ? '[BOT] ' : ''}${item.member_nickname || item.nickname || (item.nudge_action ? '空昵称用户' : '')} (${item.user_openid || '-'})\n消息ID: ${item.message_id || '-'}\n`
  const payload = item.raw?.d || item.raw
  const brief = item.local_bot ? item.raw_message : historyBriefText(item)
  const content = (item.local_bot && item.sent_text) || payload?.content || payload?.markdown?.content || item.sent_text || brief || (item.local_bot && outboundPayloadText(payload?.payload, item.template_joins)) || item.attachment_preview || ''
  const attachments = Array.isArray(payload?.attachments) ? payload.attachments : []
  const files = attachments.map(file => file?.filename || file?.name).filter(name => typeof name === 'string' && name.trim())
  if ((!files.length || files.length < attachments.length) && Array.isArray(item.file_names)) {
    const named = new Set(files)
    for (const name of item.file_names) if (typeof name === 'string' && name.trim() && !named.has(name)) files.push(name)
  }
  return `${header}${item.nudge_action ? '[戳一戳] ' : ''}${content || item.nudge_action || ''}${files?.length ? `\n文件：${files.join('、')}` : ''}\nraw: ${item.raw == null ? '未保存' : JSON.stringify(item.raw)}\n\n`
}
