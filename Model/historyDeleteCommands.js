import { createHash, randomUUID } from 'node:crypto'
import { commandInput } from './commandInput.js'

const MENU = '#QQBot用户管理菜单 删除菜单'
const options = new Map(), active = new Set()
const ttl = 120000
const labels = { group: { kind: '群聊', one: '单群', all: '全部群聊', pattern: '群' }, user: { kind: '私聊', one: '单好友', all: '全部好友', pattern: '私聊' } }
const action = (text, callback) => ({ text, callback })
const printable = value => String(value || '').replace(/[^\w.:-]/g, '').slice(0, 100) || '-'
const userId = value => /^[a-f\d]{32}$/i.test(value) ? value.toUpperCase() : value

export async function handleHistoryDeletion ({ store, event, operator, conversation, scope, current = () => true, running = current,
  reply = value => value, buttons = (...rows) => rows, formatTime, clickable = true, onAuditError }) {
  const text = String(event.msg || '').trim(), selfId = String(event.self_id || '')
  const privateId = /^private:([a-f\d]{32})$/i.exec(conversation)?.[1]
  const ownerOf = (actor, dialog) => JSON.stringify(scope === undefined ? [selfId, actor, dialog] : [selfId, actor, dialog, scope])
  const owner = ownerOf(userId(operator), privateId ? `private:${userId(privateId)}` : conversation)
  const checkCurrent = () => {
    if (!current()) throw Object.assign(new Error('删除操作所属事件或账号已失效'), { code: 'QQBOT_HISTORY_DELETE_STALE' })
  }
  const back = [action('删除菜单', MENU)]
  const respond = async (title, body, ...rows) => reply([`#[${selfId}] ${title}\n\n${body}`, buttons(...rows, back)], true)
  const menu = /^#q+bot用户管理菜单\s*(?:删除菜单|删除群聊缓存发言(?:\s+确认)?)(?:\s+([\s\S]+))?$/i.exec(text)
  let branch = menu?.[1] || ''
  if (menu && /删除群聊缓存发言/.test(text)) branch = '群聊'
  const single = /^#q+bot删除(群|私聊)最近发言\s+([a-f0-9]{32})(?:\s+([1-9]\d*|全部)(?:\s+(发言页))?)?$/i.exec(text)
  if (!menu && !single) return respond('删除发言', '>请输入有效 OpenID 和正整数条数，或输入「全部」。')
  const jobs = store.deletionJobs
  const jobLinks = [action('删除任务', '#QQBot删除任务'), action('空间分析', '#QQBot空间分析')]
  if (menu && !branch) return respond('删除菜单', '>请选择要管理的聊天记录类型。删除任务、空间分析与回收请到主人好友私聊操作。', [action('私聊', `${MENU} 私聊`), action('群聊', `${MENU} 群聊`)], [action('删除日志', `${MENU} 删除日志`), action('返回管理', '#QQBot用户管理菜单')], jobLinks, [action('空间回收', '#QQBot空间回收')])
  if (!operator || !conversation || scope === '' || !current()) return respond('删除发言', '>无法确认当前操作者、对话或账号环境。')
  const list = /^删除日志(?:\s+(\d+))?$/.exec(branch)
  if (list) {
    const page = Number(list[1]) || 1
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) return respond('删除日志', '>页码无效。')
    const { list: entries, more } = await store.listHistoryAudit(selfId, page, 8, scope)
    checkCurrent()
    const rows = []
    if (page > 1) rows.push(action('上一页', `${MENU} 删除日志 ${page - 1}`))
    if (more) rows.push(action('下一页', `${MENU} 删除日志 ${page + 1}`))
    const body = entries.map(row => `>${formatTime(row.time)} | ${labels[row.type].kind} | ${row.source}\n>操作者 ${printable(row.operator)} | ${row.target || '全部'}\n>请求 ${row.requested} | 已删 ${row.deleted} 条／${row.conversations} 个对话 | ${row.status}${row.index_cleanup_pending ? '（搜索索引待清理）' : ''}`).join('\n\n')
    return respond(`删除日志 · 第 ${page} 页`, body || '>本页暂无记录。', ...(rows.length ? [rows] : []))
  }
  const prepare = async (type, openid) => {
    if (!/^[a-f0-9]{32}$/i.test(openid)) return respond('删除发言', '>请输入有效的 OpenID。')
    const count = await store.countRecentHistory(selfId, openid, type, 20, scope)
    checkCurrent()
    if (!count) return respond(`删除${labels[type].one}`, '>该对话暂无可删除的记录。')
    const prefix = `#QQBot删除${labels[type].pattern}最近发言 ${openid} `
    const inputs = [{ text: '填写条数', input: prefix + count }, { text: '删除全部', input: prefix + '全部', send: false }]
    const commands = inputs.map(({ text, input }) => commandInput(input, text, clickable)).join('\n')
    return respond(`删除${labels[type].one}`, `>默认删除最近 ${count} 条。发送前可修改条数，或改为「全部」。\n\n${commands}`, inputs)
  }
  if (single && !single[3]) return prepare(single[1] === '群' ? 'group' : 'user', single[2])
  const picked = /^(单群|单好友)(?:\s+(\S+))?$/.exec(branch)
  if (picked) return prepare(picked[1] === '单群' ? 'group' : 'user', picked[2] || '')
  const type = single ? single[1] === '群' ? 'group' : 'user' : /群/.test(branch) ? 'group' : 'user'
  const label = labels[type]
  if (branch === label.kind) return respond(`${label.kind}删除`, '>单个对话默认删 20 条；也可以清空此 Bot 的全部对应对话。', [{ text: label.one, input: `${MENU} ${label.one} ` }, action(label.all, `${MENU} ${label.all}`)])
  const confirm = /^(全部群聊|全部好友)(?:\s+(确认|取消)\s+([a-f0-9]{32}))?$/.exec(branch)
  if (!single && !confirm) return respond('删除菜单', '>请选择私聊或群聊。')
  for (const [key, value] of options) if (value.expires <= Date.now()) options.delete(key)
  if (confirm && !confirm[2]) {
    if (active.has(selfId) || active.size >= 2) return respond('删除发言', '>正在处理其他历史删除，请稍后再试。')
    active.add(selfId)
    try {
      const plan = await store.planHistoryDeletion(selfId, type, scope, checkCurrent)
      if (!current()) return respond('删除发言', '>账号环境已变更，请重新发起。')
      if (!plan.count) return respond(`删除${label.all}`, '>没有可删除的记录。')
      if (options.size >= 16) options.delete(options.keys().next().value)
      const token = randomUUID().replace(/-/g, '')
      options.set(token, { owner, type, plan, expires: Date.now() + ttl })
      if (jobs) setTimeout(() => options.delete(token), ttl).unref?.()
      const actions = [action('确认删除', `${MENU} ${label.all} 确认 ${token}`), action('取消', `${MENU} ${label.all} 取消 ${token}`)]
      const commands = actions.map(({ callback, text }) => `\n\n${commandInput(callback, text, clickable)}`).join('')
      return respond(`确认删除${label.all}`, `>将删除 ${plan.targets.length} 个对话中的 ${plan.count} 条记录。确认范围之外的新消息保留。请在 2 分钟内确认。${commands}`, actions)
    } finally { active.delete(selfId) }
  }
  const callback = event.sub_type === 'callback'
  const eventId = callback ? event.raw?.notice_id : event.message_id
  if (!eventId) return respond('删除发言', '>未取得本次操作的消息 ID，请重新发起。')
  const frame = event.raw?._qqbotOriginalEvent || event._qqbotOriginalEvent
  // The SDK can also parse a complete literal tag as a non-text segment.
  // A deletion command has no attachment arguments. Reject ambiguous input
  // even if the framework has already discarded that segment from event.msg.
  const original = frame?.d?.content ?? event.raw?._rawContent
  if (!callback && typeof original === 'string' && /<(?:[\w.+-]+,|(?:image|video|audio|file|application)(?:>|$)|attachmentType\s*=)/i.test(original)) {
    return respond('删除发言', '>命令中含有附件标记，请使用纯文本重新发起。')
  }
  const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  const transport = callback ? 'interaction' : 'message'
  const savedTarget = event.raw?._qqbotInboundDelivery?.historyTarget
  const privateSource = privateId && savedTarget && userId(savedTarget) === userId(privateId) ? savedTarget : privateId
  const beforeAliases = []
  if (single && !callback) {
    if (['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'].includes(frame?.t)) {
      const ownIndex = frame.d?.message_scene?.ext?.find?.(part => typeof part === 'string' && part.startsWith('msg_idx='))
      beforeAliases.push(frame.d?.id, frame.d?.message_id, frame.d?.msg_id, frame.id, ownIndex?.slice(8))
    }
    // The adapter can expose additional own-message IDs only on its stored row.
    const source = /^(group|private):(.+)$/.exec(conversation)
    if (source) {
      // Resolve the entire source message before claiming it, even when the
      // gateway supplied some aliases or the deletion targets another chat.
      const stored = await store.historyDeletionMessageAliases?.(selfId, privateSource || source[2], source[1] === 'private' ? 'user' : 'group', eventId, event.seq, scope, beforeAliases)
      if (stored) for (const alias of stored) beforeAliases.push(alias)
    }
  }
  const ids = [...new Set([eventId, ...beforeAliases].filter(id => id && ['string', 'number'].includes(typeof id)).map(String))]
  const target = type === 'user' ? userId(single?.[2]) : single?.[2]
  const singleId = (who, name, id) => hash([who, transport, type, name, single[3], single[4] || '', id])
  const requestIds = single && !callback ? ids.map(id => singleId(owner, target, id)) : [hash([owner, transport, eventId])]
  // Keep the original operator and dialog spelling in the audit and in the
  // physical deletion plan. Probe older claims without adding alias audits.
  const legacy = new Set()
  if (single && !callback) {
    const spellings = new Set([operator, userId(operator)])
    if (/^[a-f\d]{32}$/i.test(operator)) {
      spellings.add(operator.toLowerCase())
      for (const name of await store.listUserOpenidAliases?.(selfId, operator, 'history') || []) spellings.add(name)
    }
    const owners = new Set([owner, ownerOf(operator, conversation)])
    for (const actor of spellings) owners.add(ownerOf(actor, privateId && userId(privateId) === userId(actor) ? `private:${actor}` : conversation))
    const targets = new Set([single[2]])
    if (type === 'user') {
      targets.add(target)
      targets.add(target.toLowerCase())
      for (const name of await store.listUserOpenidAliases?.(selfId, target, 'history') || []) targets.add(name)
    }
    for (const who of owners) for (const id of ids) {
      legacy.add(hash([who, transport, id]))
      for (const name of targets) legacy.add(singleId(who, name, id))
    }
    for (const id of requestIds) legacy.delete(id)
  }
  const [requestId, ...aliases] = requestIds
  const cleanupNotice = row => row?.index_cleanup_pending ? '\n>已提交批次的搜索索引待清理，勿重复删除。' : ''
  const previousResult = row => respond('删除请求已受理', `>不会重复执行。\n>状态：${row.status}；已从 ${row.conversations} 个对话删除 ${row.deleted} 条。${cleanupNotice(row)}`, [action('删除日志', `${MENU} 删除日志`)])
  const unconfirmed = row => respond('删除进度待核实', `>存储暂时无法核实本次提交。请在删除日志核对实际进度。${cleanupNotice(row)}`)
  let existing
  // Message copies may introduce new aliases. Link those even on a replay.
  if (!single || callback) {
    try { existing = await store.getHistoryDeletionRequest(selfId, requestId) } catch { return unconfirmed() }
  }
  if (!current()) return respond('删除发言', '>账号环境已变更，请重新发起。')
  if (existing) return previousResult(existing)
  const pending = confirm && options.get(confirm[3])
  if (confirm && (!pending || pending.expires <= Date.now() || pending.owner !== owner || pending.type !== type)) return respond('删除发言', '>确认已过期或不属于当前操作者、Bot 与对话。')
  if (pending?.claiming) return respond('删除发言', '>删除确认正在处理，无法取消或重复提交。')
  if (pending?.unconfirmedRequest) {
    pending.claiming = true
    try { existing = await store.getHistoryDeletionRequest(selfId, pending.unconfirmedRequest) } catch { return unconfirmed() } finally { pending.claiming = false }
    if (!current()) return respond('删除发言', '>账号环境已变更，请重新发起。')
    if (existing) {
      options.delete(confirm[3])
      return previousResult(existing)
    }
    if (pending.expires <= Date.now() || options.get(confirm[3]) !== pending) return respond('删除发言', '>确认已过期。')
    delete pending.unconfirmedRequest
  }
  if (confirm?.[2] === '取消') { options.delete(confirm[3]); return respond('删除发言', '>已取消。') }
  if (active.has(selfId) || active.size >= 2) return respond('删除发言', '>正在处理其他历史删除，请稍后再试。')
  const total = pending?.plan.count || Number(single?.[3]) || undefined
  const job = jobs?.begin(selfId, scope, '删除历史', running, total)
  if (jobs && !job) return respond('删除发言', '>历史库正在维护或账号状态已变化，请稍后重试。', jobLinks)
  active.add(selfId)
  if (pending) pending.claiming = true
  const audit = { id: randomUUID(), selfId, ...(scope && { account_scope: scope }), operator, time: Date.now(), type, target: single?.[2] || '', requested: single?.[3] || '全部', source: single ? single[4] ? '发言页' : '单对话命令' : '删除菜单', deleted: 0, conversations: 0, status: '处理中／中断待核实' }
  const checkClaim = () => {
    checkCurrent()
    if (pending && (pending.expires <= Date.now() || options.get(confirm[3]) !== pending)) {
      throw Object.assign(new Error('删除确认已过期，请重新发起。'), { code: 'QQBOT_HISTORY_DELETE_EXPIRED' })
    }
  }
  let claimed = false
  let detached = false
  const release = () => {
    if (pending) pending.claiming = false
    active.delete(selfId)
    return jobs?.finishDeletion(job, audit.status)
  }
  try {
    const claim = await store.claimHistoryDeletion(audit, requestId, checkClaim, { aliases, legacy })
    if (!claim.claimed) { audit.status = '重复请求，未执行'; return previousResult(claim.existing) }
    claimed = true
    if (confirm) options.delete(confirm[3])
    checkCurrent()
    const execute = async () => {
      if (single) {
        const sameMessage = (type === 'user' ? conversation.toUpperCase() === `PRIVATE:${audit.target.toUpperCase()}` : conversation === `group:${audit.target}`) && !callback
        const through = sameMessage && Number.isSafeInteger(Number(event.seq)) && Number(event.seq) > 0 ? Number(event.seq) - 1 : undefined
        await store.deleteRecentHistory(selfId, audit.target, audit.requested, type, { audit, through, beforeMessageId: sameMessage && eventId,
          beforeAliases, beforeScope: scope, beforeTarget: sameMessage && (privateSource || conversation.slice(conversation.indexOf(':') + 1)), scope, checkCurrent })
      } else await store.clearHistories(selfId, type, pending.plan, audit, checkCurrent)
    }
    if (jobs && (!total || total > 256)) {
      detached = true
      void execute().then(() => {
        audit.status = '完成'
      }, error => {
        if (error?.code === 'QQBOT_HISTORY_DELETE_UNCONFIRMED') return
        audit.status = error?.code === 'ENOSPC' ? '空间不足，已停止' : audit.deleted ? '部分完成' : '失败'
        jobs.onError(error)
      }).then(() => {
        if (audit.status !== '处理中／中断待核实') return store.saveHistoryAudit(audit)
      }).catch(error => { audit.status = '最终审计待核实'; onAuditError?.(error) }).finally(release).catch(jobs.onError)
      return respond('已提交后台删除', '>请在主人好友私聊发送 #QQBot删除任务 查看进度、暂停或继续。重启后按删除日志核对，未提交部分须重新确认。', jobLinks)
    }
    await execute()
    audit.status = '完成'
  } catch (error) {
    if (error?.code === 'QQBOT_HISTORY_DELETE_UNCONFIRMED') {
      if (!claimed && pending) pending.unconfirmedRequest = requestId
      return unconfirmed(audit)
    }
    audit.status = audit.deleted ? '部分完成' : '失败'
    if (claimed) try { await store.saveHistoryAudit(audit) } catch {}
    const interrupted = (title, text) => respond(title, text + cleanupNotice(audit))
    if (error?.code === 'QQBOT_HISTORY_DELETE_EXPIRED') return interrupted('删除发言中止', `>${error.message}`)
    if (error?.code === 'QQBOT_HISTORY_DELETE_STALE') return interrupted('删除发言中止', `>${error.message}，已提交 ${audit.deleted} 条删除。`)
    if (error?.code === 'QQBOT_HISTORY_DELETE_BOUNDARY_UNKNOWN') return interrupted('删除发言失败', `>${error.message} 未删除任何记录。`)
    if (error?.code === 'QQBOT_HISTORY_RAW_MISSING') return interrupted('删除发言中止', `>历史记录缺少有效的 raw，已保留该批记录。已删除 ${audit.deleted} 条，可在删除日志核对。`)
    if (error?.code === 'QQBOT_HISTORY_IMPORT_CONFLICT') return interrupted('删除发言中止', `>历史序号、回执或 raw 冲突，已保留该批记录。已删除 ${audit.deleted} 条，可在删除日志核对。`)
    return interrupted('删除发言失败', `>已提交 ${audit.deleted} 条删除。可在删除日志核对实际进度。`)
  } finally {
    if (!detached) await release()
  }
  // Each successful batch already includes its progress. A missing final
  // status must never turn those committed deletions into a failed request.
  audit.status = '完成'
  let message = `>已从 ${audit.conversations} 个对话删除 ${audit.deleted} 条记录。${cleanupNotice(audit)}`
  if (jobs && audit.deleted) message += '\n>索引残留将在后台复核。实际磁盘占用请查看 #QQBot空间分析。'
  try { await store.saveHistoryAudit(audit) } catch (error) {
    onAuditError?.(error)
    message += '\n>最终审计状态未确认，请核对删除日志，勿重复删除。'
  }
  const navigation = single && type === 'group'
    ? [action('最近发言', `#QQBot查看群最近发言 ${audit.target} 1`), action('返回群列', '#QQBot查看所有群 1')] : []
  for (const item of navigation) message += `\n${commandInput(item.callback, item.text, clickable)}`
  return respond('删除发言', message, [action('删除日志', `${MENU} 删除日志`)], ...(navigation.length ? [navigation] : []))
}
