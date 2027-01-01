import { randomUUID } from 'node:crypto'
import { commandInput } from './commandInput.js'
import { historySearchReplyContext } from './historyCommands.js'
import { isQQBotCompleteReply } from './passiveReplies.js'

const COMMAND = '#QQBot搜索原件'
const BACK = { text: '返回发言', callback: '#QQBot查看最近发言' }
const MENU = [
  [{ text: '群聊', input: `${COMMAND} 群 ` }, { text: '私聊', input: `${COMMAND} 私聊 ` }],
  [{ text: '说明', callback: `${COMMAND} 说明` }, BACK]
]
const TTL = 5 * 60 * 1000
const REPLY_BYTES = 3000
const OPENID = /^[a-f\d]{32}$/i

// Keep untrusted fields on a single line inside the fenced preview. In
// particular, QQ command tags must never be interpreted as part of the preview.
function preview (value, term, limit) {
  const input = String(value ?? '')
  const text = (term ? input.replaceAll(term, '…') : input).replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ')
    .replaceAll('`', '｀').replaceAll('<', '＜').replaceAll('>', '＞').replaceAll('&', '＆')
  return text.length > limit ? text.slice(0, limit).toWellFormed() + '…' : text
}

function link (command, label, clickable) {
  return clickable ? commandInput(command, label) : `${label}\n${command}`
}

function links (rows, clickable) {
  return rows.flat().map(item => link(item.callback || item.input, item.text, clickable)).join(clickable ? '  ' : '\n')
}

function renderPage (session, token, page, result, formatTime, clickable) {
  const { type, openid, start, end, term, cursors } = session
  const label = type === 'group' ? '群' : '私聊'
  const action = (text, n) => ({ text, callback: `${COMMAND} @${token} ${n}` })
  const previous = cursors.has(page - 1) ? [action('上一页', page - 1)] : []
  const options = [
    [{ text: '重新搜索', callback: COMMAND }, { text: '更改时间', input: `${COMMAND} ${label} ${openid} ` }],
    [BACK]
  ]
  const header = `搜索原件 · 第 ${page} 页\n${label} ${openid}\n时间：${formatTime(start)} 至 ${formatTime(end)}（不含结束时间）` +
    `\n本段已检查 ${result.checked} 条，跳过 ${result.skipped} 条${result.skipped ? '，结果可能不完整' : ''}${result.busy ? '\n机器人繁忙，本段提前结束。' : ''}`
  const navigation = more => {
    const buttons = more ? [...previous, action(result.rows.length ? '下一页' : '继续查找', page + 1)] : previous
    const rows = buttons.length ? [buttons, ...options] : options
    return { rows, footer: `\n\n${more ? '可继续检查更早记录' : '查找结束'}\n${links(rows, clickable)}` }
  }
  let next = result.next
  let body = header
  if (!result.rows.length) body += next ? '\n本段没有命中，可继续查找。' : '\n本段未找到匹配原件。'
  // Reserve space for navigation even if the scanner exhausted the range.
  // A clipped page must resume just after the last visible row.
  const reserve = Buffer.byteLength(navigation(true).footer)
  for (const [i, row] of result.rows.entries()) {
    const raw = `#QQBot查看${label}最近发言 ${row.openid} #${row.seq}`
    const sender = row.sender ? ` ${preview(row.sender, term, 36)}` : ''
    const line = `\n\n\`\`\`text\n#${row.seq} [${formatTime(row.time)}]${sender}\n路径：${preview(row.path, '', 120)}\n${preview(row.snippet, term, 180)}\n\`\`\`\n${link(raw, '查看raw', clickable)}`
    if (i && Buffer.byteLength(body + line) + reserve > REPLY_BYTES) {
      next = result.rows[i - 1].cursor
      break
    }
    body += line
  }
  const { rows, footer } = navigation(Boolean(next))
  return { message: body + footer, rows, next }
}

export function createRawSearchCommand ({ now = Date.now } = {}) {
  const sessions = new Map()
  return async ({ text, owner, selfId, scope, reply, button, clickable = true, formatTime, parseTime, scan, current }) => {
    if (!current()) return true
    const respond = async (message, rows = MENU) => {
      if (!current()) return true
      const result = await historySearchReplyContext.run(true, () => reply([message, button(...rows)], true))
      return result === false ? true : result
    }
    const help = (hint, label = '群', id) => {
      const target = id || (label === '群' ? '群openid' : '用户openid')
      const example = link(`${COMMAND} ${label} ${target} 1小时 图片`, '搜索示例', clickable)
      return respond(`${hint}\n${COMMAND} 群 群openid [时间] 关键词\n${COMMAND} 私聊 用户openid [时间] 关键词\n默认最近 1 小时。关键词为 1～128 个字符，若以时间开头可在关键词前加 -- 和空格。\n${example}\n${links(MENU, clickable)}`)
    }
    for (const [key, value] of sessions) if (value.expires <= now()) sessions.delete(key)
    const args = String(text).replace(/^#q+bot搜索(?:原件|raw)/i, '').trim()
    if (!args || args === '说明') return help(args
      ? '搜索原件说明 · 仅在指定群聊或私聊内查找用户发言。\n支持任意字段名、字段值和 JSON 片段，按普通文本匹配。可填 3天、昨天、2026-12-01 或两个日期。仅查看已保存的原件，敏感值预览会隐藏。\n每段按时间、条数和字节数限制读取。未查完请在 5 分钟内继续。'
      : '搜索原件 · 请选择群聊或私聊。仅主人本人好友私聊可用。')
    if (!owner || !selfId || !scope) return respond('无法确认当前操作者或机器人环境。')
    const paging = /^@([a-f\d]{32})\s+(\d+)$/i.exec(args)
    const token = paging ? paging[1] : randomUUID().replaceAll('-', '')
    const page = paging ? Number(paging[2]) : 1
    let session = sessions.get(token)
    if (paging) {
      if (!session || session.owner !== owner || session.selfId !== selfId || session.scope !== scope || !session.cursors.has(page)) {
        return respond('搜索已过期，或不属于当前操作者与对话，请重新搜索。')
      }
      if (session.loading) return respond('正在查找，请稍后重试。')
    } else {
      const match = /^(群|私聊)(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/.exec(args)
      if (!match) return help('请指定群或私聊及对应的 OpenID。')
      const [, label, openid, input] = match
      const target = label === '群' ? '群openid' : '用户openid'
      if (!openid) return help(`缺少${target} 和关键词。`, label)
      if (!OPENID.test(openid)) return help(`${target} 必须是 32 位十六进制字符。`, label)
      if (!input) return help('缺少关键词。', label, openid)
      let parsed
      try { parsed = parseTime(input, '1小时') } catch (error) { return help(error.message, label, openid) }
      const { start, end, rest } = parsed
      const term = rest.trim()
      if (!term || [...term].length > 128) return help('请输入 1～128 个字符作为关键词。', label, openid)
      session = { owner, selfId, scope, type: label === '群' ? 'group' : 'user', openid, start, end, term,
        expires: now() + TTL, cursors: new Map([[1, undefined]]) }
    }

    session.loading = true
    try {
      const { type, openid, start, end, term, bounds, cursors } = session
      let result
      try {
        result = await scan({ selfId, scope, type, openid, start, end, term, cursor: cursors.get(page), bounds, current })
      } catch (error) {
        return respond(error?.publicMessage || '搜索原件失败，请稍后重试。')
      }
      if (!current()) return true
      if (result.busy && !result.checked) return respond('搜索繁忙，请稍后重试。')
      if (result.rows.some(row => !OPENID.test(row.openid) || (type === 'group' ? row.openid !== openid : row.openid.toLowerCase() !== openid.toLowerCase()) || !/^\d+$/.test(row.seq))) {
        return respond('原件记录与查询范围或序号不符，请重新搜索。')
      }
      const { message, rows, next } = renderPage(session, token, page, result, formatTime, clickable)
      const receipt = await respond(message, rows)
      if (isQQBotCompleteReply(receipt) && current() && session.expires > now()) {
        session.bounds = result.bounds
        for (const key of cursors.keys()) if (key < page - 100 || key > page) cursors.delete(key)
        if (next) cursors.set(page + 1, next)
        if (!paging) {
          if (sessions.size >= 64) sessions.delete(sessions.keys().next().value)
          sessions.set(token, session)
        }
      }
      return receipt
    } finally { session.loading = false }
  }
}
