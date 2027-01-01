import { randomBytes } from 'node:crypto'
import { commandInput } from './commandInput.js'
import { announcementError } from './groupAnnouncement.js'
import { historySearchReplyContext } from './historyCommands.js'
import { hasPendingQQBotReceipt, isQQBotCompleteReply, qqbotMessageOutcome } from './passiveReplies.js'

const listCommand = '#QQBot查看群公告'
const detailCommand = `${listCommand}详情`
const expired = '群公告列表已过期，请重新查询群公告。'
const absent = '查询群公告失败，机器人已离群或不在该群，请确认群 OpenID 和机器人在群状态。'
const ttl = 10 * 60 * 1000
const pageLimit = 5
const jumpLimit = 10
const safe = value => String(value ?? '').replaceAll('```', '｀｀｀').replaceAll('<', '＜').replaceAll('>', '＞')
const line = value => safe(value).replace(/\s+/g, ' ').trim().slice(0, 60)
const label = item => item.type === 'instruction' ? '入群须知' : item.type === 'announcement' ? (item.pinned ? '置顶公告' : '普通公告') : line(item.type) || '公告'
const images = item => Array.isArray(item.images) ? item.images.filter(url => typeof url === 'string' && /^https?:\/\//i.test(url)) : []
const navigate = (prev, next, unit, command) => [
  ...(prev ? [{ text: `上一${unit}`, callback: command(prev) }] : []),
  ...(next ? [{ text: `下一${unit}`, callback: command(next) }] : [])
]

function announcementPage (text, rows, button, clickable = false) {
  rows = rows.filter(row => row.length)
  const commands = rows.flat().map(item => commandInput(item.callback ?? item.input, item.text, clickable))
  const body = [text, ...commands].join('\n\n')
  let keyboard
  try { keyboard = button(...rows) } catch {} // 旧版 TRSS 仍可使用正文命令
  const data = keyboard?.type === 'button' ? keyboard.data : keyboard
  const valid = Array.isArray(data) && data.length === rows.length && data.every(Array.isArray)
  return valid ? [body, keyboard] : body
}

function incompleteReply (result) {
  const outcome = qqbotMessageOutcome(result)
  if (outcome === 'sent') return '部分成功，发送结果未确认'
  if (outcome === 'rejected') return '发送被拒绝'
  if (hasPendingQQBotReceipt(result)) return '消息待审核，发送结果未确认'
  return '发送结果未确认'
}

// The homepage instruction is additional to limit. A full final page can
// return a cursor to an empty page, so count actual rows and look ahead once.
async function appendPage (session, query, current) {
  const cursor = session.cursor
  // 只共用仍有效的游标请求。每次导航将结果写入自己的草稿。
  if (!session.pending?.current() || session.pending.failed) session.pending = { current, read: query(session.group, { cursor, limit: pageLimit }) }
  try {
    const { announces, next_cursor: next } = await session.pending.read
    if (!current()) return
    session.seen.add(cursor)
    if (announces.length || (!session.pages.length && (!next || session.seen.has(next)))) {
      session.pages.push({ start: session.count + 1, items: announces })
      session.count += announces.length
    }
    session.cursor = next
    session.done = !next || session.seen.has(next)
    if (next && session.seen.has(next)) session.warning = '官方返回重复游标，请刷新公告。'
  } catch (error) {
    // 另一份导航草稿可能仍引用这次预读。失败后各草稿都要能重试。
    session.pending.failed = true
    throw error
  } finally {
    session.pending = null
  }
}

export function createGroupAnnouncementCommand ({ now = Date.now, store, context: createContext } = {}) {
  const sessions = new Map()
  const forget = key => {
    clearTimeout(sessions.get(key)?.timer)
    sessions.delete(key)
  }
  return async function show (args) {
    const { text, owner, selfId, current, epoch, present = () => true, sameMembership = () => true, reply, log } = args
    if (!current()) return true
    // Return a receipt only for complete delivery. In particular, do not pass
    // false back to the framework, which would continue dispatching the event.
    const send = async (message, context = '[群公告提示]') => {
      let result
      try {
        result = await historySearchReplyContext.run('page', () => reply(typeof message === 'function' ? message() : message, true))
      } catch (error) {
        result = { error: [error] }
      }
      if (!isQQBotCompleteReply(result)) {
        log(`${context} ${incompleteReply(result)}`)
        return
      }
      log(`${context} 发送成功`)
      return result
    }
    const match = /^#q+bot查看群公告(详情)?\s+([a-f\d]{32})(?:\s+@([a-f\d]{32}))?(?:\s+(\d+))?(?:\s+(\d+))?$/i.exec(text.trim())
    if (!match) return send(`请输入有效群 OpenID，例如 ${listCommand} 群OpenID [页码]`)
    const [, detail, group, token, number, partNo] = match
    const n = Number(number ?? 1), part = Number(partNo ?? 1)
    if (!Number.isSafeInteger(n) || n < 1 || (!detail && partNo)) return send('页码或序号应为正整数。')
    if (detail && !number) return send(`请填写公告序号，例如 ${detailCommand} ${group} 1`)
    if (!owner) return send(expired)
    const key = JSON.stringify([selfId, owner, group])
    if (!present()) {
      forget(key)
      return send(absent)
    }
    if (!sameMembership()) return true
    const time = now()
    for (const [k, value] of sessions) if (time >= value.expires) forget(k)
    let entry = sessions.get(key)
    if (entry?.epoch !== epoch) entry = undefined
    const displayed = entry?.displayed?.expires > time ? entry.displayed : null
    if (token && displayed?.token !== token) return send(expired)
    const refresh = !token && !detail && n === 1
    const request = refresh ? 'refresh' : detail ? `detail:${n}:${part}` : `page:${n}`
    // 只合并连续点击。切换页面后再返回同一页，必须按最后一次导航处理。
    const latest = entry?.latest
    if (latest?.request === request && latest.active()) return latest.promise
    if (!entry) {
      forget(key)
      if (sessions.size >= 200) forget(sessions.keys().next().value)
      entry = { epoch }
      sessions.set(key, entry)
    }
    let base = refresh ? null : displayed
    if (!refresh && entry.progress?.request === request && entry.progress.session.expires > time) base = entry.progress.session
    if (!refresh && latest?.session.pending && latest.active() && (!displayed || latest.session.token === displayed.token)) {
      base = latest.session
    }
    const session = base
      ? { ...base, pages: base.pages.slice(), seen: new Set(base.seen) }
      : { group, token: randomBytes(16).toString('hex'), expires: time + ttl, pages: [], cursor: '', count: 0, seen: new Set(), attempt: store?.begin() }
    if (entry.expires !== session.expires) {
      clearTimeout(entry.timer)
      entry.expires = session.expires
      entry.timer = setTimeout(() => sessions.delete(key), session.expires - time).unref()
    }
    const live = () => sessions.get(key) === entry && current() && now() < session.expires
    const active = () => live() && sameMembership() && present()
    const navigation = { request, session, active }
    entry.latest = navigation
    const selected = () => entry.latest === navigation && active()
    // 官方离群回执会立即更换群关系。仅允许原会话当前页提示失败，不能再展示或保存公告。
    const unavailable = () => entry.latest === navigation && live() && !present() ? send(absent) : true
    const commit = (result, progress = false) => {
      if (result && selected()) {
        // 跳页进度仅供同一命令续查，不能让提示、失败或迟到的回执替换原列表。
        if (!progress) entry.displayed = session
        entry.progress = progress ? { request, session } : null
      }
      return result
    }
    navigation.promise = render(args, { session, active, selected, unavailable, send, commit, detail, n, part }).finally(() => {
      if (entry.latest === navigation) entry.latest = null
    })
    return navigation.promise
  }

  async function render ({ query, button, clickable, image, groupName, formatTime, selfId, log }, { session, active, selected, unavailable, send, commit, detail, n, part }) {
    const { group } = session
    const loaded = () => detail ? session.count >= n : session.pages.length >= n
    const read = async () => {
      let failure
      try { await appendPage(session, query, active) } catch (error) { failure = error; throw error }
      finally {
        if (store && selected()) {
          const status = failure || session.warning ? 'failed' : session.done ? 'success' : 'partial'
          const reason = failure ? announcementError(failure).reason : session.warning
          try {
            const ctx = createContext(selfId)
            await store.saveManual(ctx, ctx.target(group), session.attempt, status,
              status === 'success' ? session.pages.flatMap(page => page.items) : null, reason)
            if (status === 'success') session.saveFailure = null
          } catch { log(`[群公告快照] ${group} 保存失败`); session.saveFailure = '本次快照保存失败。' }
        }
      }
    }
    try {
      // 跳转和预读共用本次查询次数，空游标页也计入上限。
      let reads = 0
      while (reads < jumpLimit && !loaded() && !session.done && selected()) {
        reads++
        await read()
      }
      if (!selected()) return unavailable()
      if (!loaded() && !session.done) return commit(await send(`本次已查到第 ${session.pages.length} 页，请再次输入命令继续查询。`), true)
      if (detail && !loaded()) return send('未找到该公告序号，请查看群公告列表。')
      if (reads < jumpLimit && !session.done && (detail ? session.count === n : session.pages.length === n)) {
        // An unavailable next page should never hide the page just read.
        try { await read() } catch {}
      }
    } catch (error) {
      if (!selected()) return unavailable()
      return send(error.message?.startsWith('查询群公告失败') ? error.message : '查询群公告失败，请稍后重试。')
    }
    if (!selected()) return unavailable()
    const { pages, count, done } = session
    const p = detail ? pages.findIndex(page => n < page.start + page.items.length) + 1 : Math.min(n, pages.length)
    const { items, start } = pages[p - 1]
    const heading = `#[${selfId}] 群公告${detail || ''}\n\n>${line(groupName(group))} ${group}`
    const list = page => `${listCommand} ${group} @${session.token} ${page}`
    const view = seq => `${detailCommand} ${group} @${session.token} ${seq}`
    const refresh = { text: '刷新公告', callback: `${listCommand} ${group}` }
    const back = { text: '群管菜单', callback: '#QQBot用户管理菜单 群管菜单' }
    const describe = item => `发布人：${line(item.publisher_name) || line(item.publisher_openid) || '未知'}\n发布时间：${line(formatTime(item.publish_time))}` +
      (item.type === 'instruction' ? '' : `\n已读人数：${item.read_count ?? '未知'}`) + `  图片：${images(item).length}张`
    if (!detail) {
      const info = done ? `${p}/${pages.length}` : `第 ${p} 页 · ${p < pages.length ? '还有更多' : '下一页未确认，可点击下一页重试'}`
      const summary = items.map((item, i) => {
        const chars = Array.from(safe(item.content).replace(/\s+/g, ' '))
        return `${start + i}. ${label(item)}\n${chars.slice(0, 100).join('')}${chars.length > 100 ? '…' : ''}\n${describe(item)}`
      }).join('\n\n') || (session.warning ? '未取得完整群公告列表。' : '暂无群公告')
      const rows = [navigate(p > 1 && p - 1, (p < pages.length || !done) && p + 1, '页', list),
        [...(count ? [{ text: '查看详情', input: view('') }] : []), refresh], [{ text: '更换群', input: `${listCommand} ` }, back]]
      const hint = session.saveFailure || session.warning || (!done && store ? `本次已读 ${count} 条，导出仍使用最近完整记录。` : '')
      return commit(await send(announcementPage(`${heading}\n\n${info} ${hint}\n\n\`\`\`text\n${summary}\n\`\`\``, rows, button, clickable),
        `[群公告翻页] ${group} ${info} 返回 ${items.length} 条`))
    }
    const item = items[n - start], urls = images(item)
    const chunks = safe(item.content).match(/[\s\S]{1,800}/gu) || ['（无正文）']
    if (!Number.isSafeInteger(part) || part < 1 || part > chunks.length) return send('该公告没有这一段正文。')
    const rows = [navigate(part > 1 && part - 1, part < chunks.length && part + 1, '段', i => `${view(n)} ${i}`),
      navigate(n > 1 && n - 1, (n < count || !done) && n + 1, '条', view),
      [{ text: '返回列表', callback: list(p) }, refresh], [back]]
    const body = `${n}. ${label(item)}\n${describe(item)}\n发布人OpenID：${line(item.publisher_openid) || '-'}\n\n正文 ${part}/${chunks.length}\n${chunks[part - 1]}`
    const context = `[群公告详情] ${group} 序号 ${n} 第 ${part} 段`
    const hint = session.saveFailure ? `\n\n${session.saveFailure} 导出仍使用最近完整记录。` : ''
    const result = await send(announcementPage(`${heading}${hint}\n\n\`\`\`text\n${body}\n\`\`\``, rows, button, clickable), context)
    if (result && selected() && urls.length && part === 1) {
      const sent = await send(() => urls.map(url => image(url)), `${context} 图片共 ${urls.length} 张`)
      if (!sent) return
    }
    return commit(result)
  }
}
