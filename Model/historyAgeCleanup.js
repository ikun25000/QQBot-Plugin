import { randomUUID } from 'node:crypto'
import { panel } from './storageCommands.js'
import { isQQBotCompleteReply } from './passiveReplies.js'

const base = '#QQBot历史清理'
const periods = ['6～24个月', '超过24个月']
const kinds = { 群聊: ['group'], 私聊: ['user'], 全部: ['group', 'user'] }
const back = { text: '返回', callback: '#QQBot其他菜单 2' }
const audit = { text: '删除日志', callback: '#QQBot用户管理菜单 删除菜单 删除日志 1' }
const navigation = [{ text: '历史清理', callback: base }, back]
const pending = new WeakMap()
const ttl = 120000
const offset = 8 * 3600000

function monthsAgo (now, months) {
  const date = new Date(now + offset)
  const day = date.getUTCDate()
  date.setUTCMonth(date.getUTCMonth() - months + 1, 0)
  date.setUTCDate(Math.min(day, date.getUTCDate()))
  return date.getTime() - offset
}

function beijing (time) {
  return new Date(time + offset).toISOString().slice(0, -1).replace('T', ' ')
}

// sort_time may be the ingestion clock for an unparseable original date.
// Only accept a real calendar date or an unambiguous Unix timestamp.
function messageTime (value) {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN
  const text = String(value).trim()
  if (/^[1-9]\d{9}(?:\.\d+)?$/.test(text)) return Number(text) * 1000
  if (/^[1-9]\d{12}$/.test(text)) return Number(text)
  const fields = /^(\d{4})-(\d\d)-(\d\d)(?:[T ]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d+)?(Z|[+-]\d\d:?\d\d)?)?$/.exec(text)
  if (!fields) return NaN
  const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '', zone = '+08:00'] = fields
  const calendar = new Date(Date.UTC(+year, +month - 1, +day))
  if (calendar.toISOString().slice(0, 10) !== text.slice(0, 10)) return NaN
  const time = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}${zone}`)
  return time > 0 ? time : NaN
}

function selection (args) {
  const text = args.replace(/\s+/g, '').replace(/^预览/, '').replace(/^((?:6[～~至-]24|超过24)个月)(群聊|私聊|全部)$/, '$2$1')
  const match = /^(群聊|私聊|全部)?(6[～~至-]24个月|超过24个月)?$/.exec(text)
  if (match) return { kind: match[1], period: match[2]?.replace(/[~至-]/, '～') }
}

function environment (scope, event) {
  let sandbox = event?.bot?.wsEnvironment
  try { sandbox = JSON.parse(scope)[2] ?? sandbox } catch {}
  return sandbox === true ? '沙箱环境' : sandbox === false ? '正式环境' : '环境未知'
}

async function withProgress (work, notify) {
  let sending
  const timer = setTimeout(() => { sending = Promise.resolve().then(notify).catch(() => {}) }, 1500)
  try { return await work() } finally {
    clearTimeout(timer)
    await sending
  }
}

async function remove (store, request, checkCurrent) {
  const { id, scope, operator, conversation, plans, period, kind, from, through } = request
  const db = store._diskHistory()
  let deleted = 0, pendingIndex = false
  for (const plan of plans) {
    if (!plan.count) continue
    checkCurrent()
    const audit = {
      id: randomUUID(), time: Date.now(), selfId: id, account_scope: scope, operator, source: '历史清理',
      type: plan.type, target: '', requested: period, range: kind, conversation, from, through,
      planned: plan.count, deleted: 0, conversations: 0, status: '处理中／中断待核实'
    }
    await store.saveHistoryAudit(audit)
    try {
      checkCurrent()
      await store.clearHistories(id, plan.type, plan, audit, checkCurrent)
    } catch (error) {
      // An uncertain commit may have advanced the durable counters.
      if (store._diskHistory() === db && error?.code !== 'QQBOT_HISTORY_DELETE_UNCONFIRMED') {
        audit.status = audit.deleted ? '部分完成' : '失败'
        await store.saveHistoryAudit(audit).catch(() => {})
      }
      throw error
    }
    if (store._diskHistory() !== db || audit.deleted !== plan.count) throw new Error('删除进度待核实')
    audit.status = '完成'
    await store.saveHistoryAudit(audit)
    deleted += audit.deleted
    pendingIndex ||= audit.index_cleanup_pending
  }
  return `历史清理完成 · ${kind} · ${period}\n已删除 ${deleted} 条。${pendingIndex ? '部分搜索索引待清理。' : ''}`
}

export async function historyAgeCleanup ({ store, id, scope, operator, conversation, msg, current, running = current, raw, reply, event, delivered = isQQBotCompleteReply, onError }) {
  const respond = (text, rows = [navigation]) => reply(panel(text, rows, raw))
  const args = String(msg).replace(/^#q+bot历史清理/i, '').trim()
  const selected = selection(args)
  if (selected && !selected.period) {
    if (!selected.kind) {
      const [group, user, all] = Object.keys(kinds).map(text => ({ text, callback: `${base} ${text}` }))
      return respond('历史清理 · 请选择会话范围\n全部包含当前账号的群聊和私聊。下一步选择时段预览。', [[group, user], [all, audit], [{ text: '删除任务', callback: '#QQBot删除任务' }, { text: '空间分析', callback: '#QQBot空间分析' }], [back]])
    }
    return respond(`历史清理 · ${selected.kind}\n请选择预览时段。6～24个月含两端，超过24个月需单独确认。`, [
      periods.map(text => ({ text, callback: `${base} ${selected.kind} ${text}` })), navigation
    ])
  }
  const db = store._diskHistory()
  if (!db || !id || !scope || !operator || !conversation || store._timelineStopping || !current()) {
    return respond('账号、操作者、会话或存储状态无法确认，请稍后重新预览。')
  }
  const checkCurrent = () => {
    if (store._diskHistory() !== db || store._timelineStopping || !current()) throw new Error('账号或存储已变更')
  }
  const owner = JSON.stringify([String(id), scope, operator, conversation])
  if (!pending.has(db)) pending.set(db, new Map())
  const requests = pending.get(db)
  const prior = requests.get(owner)
  // toCallback 沿用原消息 ID，每次点击由 notice_id 区分。
  const callback = event?.sub_type === 'callback'
  const sourceId = callback ? event.raw?.notice_id : event?.message_id || event?.raw?.id
  const eventId = sourceId && `${callback ? 'interaction' : 'message'}:${sourceId}`
  if (callback && !eventId) return respond('未取得本次交互 ID，请重新预览。')
  const action = /^(确认|取消)\s+([a-f0-9]{32})$/.exec(args)
  if (action) {
    if (prior?.token !== action[2] || !prior.expires || Date.now() >= prior.expires || (eventId && eventId === prior.eventId)) {
      return respond('确认已失效或不属于当前操作者、会话和账号，请重新预览。')
    }
    requests.delete(owner)
    clearTimeout(prior.timer)
    if (action[1] === '取消') return respond('已取消本次历史清理。')
    const jobs = store.deletionJobs, total = prior.plans.reduce((sum, plan) => sum + plan.count, 0)
    const job = jobs?.begin(id, scope, '按时段删除历史', running, total)
    if (jobs && !job) return respond('历史库正在维护或账号发生变化，请稍后重新预览。')
    if (jobs && total > 256) {
      void remove(store, prior, () => jobs.check(job)).then(() => jobs.finishDeletion(job, '完成'), async error => {
        await jobs.finishDeletion(job, error.code === 'ENOSPC' ? '空间不足，已停止' : '已中断，请核对删除日志')
        onError?.(error)
      }).catch(jobs.onError)
      return respond('已提交后台删除。通过删除任务查看进度、暂停或继续。重启后未提交部分须重新预览。', [[{ text: '删除任务', callback: '#QQBot删除任务' }, audit], navigation])
    }
    let result
    try {
      result = await withProgress(() => remove(store, prior, checkCurrent), () => {
        checkCurrent()
        return respond(`历史清理进行中 · ${prior.kind} · ${prior.period}\n正在分批删除，完成后会报告结果，请勿重复确认。`)
      })
      await jobs?.finishDeletion(job, '完成')
    } catch (error) {
      await jobs?.finishDeletion(job, '已中断，请核对删除日志')
      onError?.(error)
      result = '历史清理已中断，记录或存储状态可能已变更。已提交的批次保留删除结果，请核对删除审计，剩余记录须重新预览并确认。'
    }
    return respond(result, [[audit], navigation])
  }
  if (!selected) return respond('请选择群聊、私聊或全部，以及 6～24个月或超过24个月中的一个时段。')
  const { kind = '全部', period } = selected
  const now = Date.now(), boundary = monthsAgo(now, 24)
  const from = period === periods[0] ? boundary : 0
  const through = from ? monthsAgo(now, 6) : boundary - 1
  const request = { id: String(id), scope, operator, conversation, eventId, kind, period, from, through }
  clearTimeout(prior?.timer)
  requests.set(owner, request)
  const discard = () => { if (requests.get(owner) === request) requests.delete(owner) }
  try {
    request.plans = await withProgress(() => store.planHistoryAgeDeletion(id, kinds[kind], scope, row => {
      const time = messageTime(row.time)
      return time >= from && time <= through
    }, () => {
      checkCurrent()
      if (requests.get(owner) !== request) throw new Error('已有更新的预览')
    }), () => {
      checkCurrent()
      if (requests.get(owner) === request) return respond(`正在统计${kind} · ${period}的历史记录，未执行删除。请等待预览结果。`)
    })
    checkCurrent()
    if (requests.get(owner) !== request) return true
  } catch (error) {
    if (requests.get(owner) !== request) return true
    discard()
    onError?.(error)
    return respond('历史清理预览中断，未执行删除。请检查账号及记录状态后重新预览。')
  }
  const detail = request.plans.map(plan => `${plan.type === 'group' ? '群聊' : '私聊'} ${plan.targets.length} 个会话 · ${plan.count} 条`)
  const range = from ? `${beijing(from)} 至 ${beijing(through)}（含两端）` : `早于 ${beijing(boundary)}`
  const bytes = request.plans.reduce((total, plan) => total + plan.bytes, 0)
  const text = [`历史清理预览 · ${kind} · ${period}`, `机器人 ${id} · ${environment(scope, event)}`, `北京时间 ${range}`, ...detail,
    `预计删除正文记录 ${bytes} 字节（JSON，未计 raw 和索引）。实际可释放的磁盘空间无法预测。`,
    '仅当前账号，日期或归属不明的记录已跳过。'].join('\n')
  if (!request.plans.some(plan => plan.count)) {
    discard()
    return respond(`${text}\n没有符合条件的记录。`)
  }
  request.token = randomUUID().replace(/-/g, '')
  const buttons = ['确认', '取消'].map(action => ({ text: action === '确认' ? '确认删除' : '取消', callback: `${base} ${action} ${request.token}` }))
  try {
    const result = await respond(`${text}\n删除后无法恢复。请同一主人在 2 分钟内于本会话确认。`, [buttons, navigation])
    if (await delivered(result) === true && requests.get(owner) === request && current() && store._diskHistory() === db) {
      request.expires = Date.now() + ttl
      request.timer = setTimeout(discard, ttl)
      request.timer.unref()
    } else discard()
    return result
  } catch (error) {
    discard()
    throw error
  }
}
