import { hasQQBotBusinessError, privateErrorContext } from './errorLog.js'
import { pendingQQBotStatus, unsettledQQBotEnvelope, validQQBotUploadChildren } from './officialAck.js'
import { apiCode, finalApiCode } from './apiErrorPolicy.js'
import { isQQBotGatewayUnavailable } from './wsQuotaReader.js'

const replyLimit = 5
const retainMs = 60 * 60 * 1000
const maxTracked = 16384
const chatMessagePath = /^(?:https?:\/\/[^/]+)?(\/v2\/(?:groups|users)\/[^/?]+)\/messages(?:\?|$)/
const markdownField = '(?:markdown|模板|键盘|按钮|keyboard|template|button)'
const formatField = '(?:格式|参数|字段|语法|结构|format|syntax|schema|field|parameter)'
const formatRejection = new RegExp(
  `${markdownField}.{0,48}${formatField}.{0,20}(?:错误|不正确|无效|不合法|不支持|缺失|invalid|unsupported|required|missing|error)|` +
  `(?:invalid|malformed|unsupported|missing)\\s+(?:the\\s+)?${markdownField}(?:\\s+(?:message\\s+)?${formatField}\\b|\\s*(?:[.:,]|$))|` +
  `(?:不支持|无效的|错误的).{0,16}${markdownField}.{0,16}${formatField}`, 'i')
export const MESSAGE_SEND_UNCONFIRMED = '发送结果未确认'

export function isQQBotChatMessagePost (config) {
  return config?.method?.toLowerCase() === 'post' &&
    chatMessagePath.test(config.url || '')
}

export function isQQBotMessagePost (config) {
  return isQQBotChatMessagePost(config) || (config?.method?.toLowerCase() === 'post' &&
    /^(?:https?:\/\/[^/]+)?\/(?:channels|dms)\/[^/?]+\/messages(?:\?|$)/.test(config.url || ''))
}

function responseBody (response) {
  const data = response?.data
  if (typeof data !== 'string' && !Buffer.isBuffer(data)) return data
  try { return JSON.parse(data) } catch {}
}

const msgExpired = new Set([40034005, 40034024, 40034031, 40034036, 40034128])
const eventExpired = new Set([40034025, 40034026, 40034027, 40034128])
// A URL refused by /files can still be uploaded as bytes. Once the message
// itself was refused, changing the media encoding cannot fix its content.
const messageRefusals = new Set([40034006, 40034028, 40034103, 40034113, 40034142, 40034143, 40034144, 40054009, 40054010])
// Authentication retries belong to the request wrapper. A different media
// format or an immediate second push cannot repair these rejections.
const terminalSendCodes = new Set([
  11244, 11253, 11255, 11293, 11298, 11300, 11700, 11703, 100017, 304023, 304024, 850018,
  40011003, 40011026, 40011027, 40011028, 40011030, 40012004, 40012010, 40023001, 40023002,
  40034014, 40034035, 40034100, 40034101, 40034102, 40034105, 40034111, 40034114, 40034115, 40034116,
  40034120, 40034122, 40034128, 40034130, 40034131, 40034132, 40034133, 40034134, 40034136, 40034145, 40034146,
  40054002, 40054003, 40054004, 40054005, 40054007, 40054008, 40054013, 40054016, 40054017, 40054018,
  40073001, 40073003, 40073004, 40093005, 40163001, 40181001, 40184001
])

const isAuditPlaceholder = value => typeof value === 'string' && value.trimStart().startsWith('msg_auditid_')
const hasAuditPlaceholder = (body, batch = false) => isAuditPlaceholder(body?.id) ||
  [body?.message_id, body?.msg_id].some(value => Array.isArray(value) ? !batch && value.some(isAuditPlaceholder) : isAuditPlaceholder(value))

function isMessageId (value) {
  return typeof value === 'string' && !!value.trim() && !isAuditPlaceholder(value)
}

export function qqbotAuditMessageId (body) {
  const auditId = typeof body?.audit_id === 'string' ? body.audit_id.trim() : ''
  const ids = [body?.message_id, body?.msg_id].filter(id => isMessageId(id) && id.trim() !== auditId)
  return conflictingMessageIds(ids) ? '' : ids[0] || ''
}

const numericMessageId = value => Number.isSafeInteger(value) && value > 0

function conflictingMessageIds (ids, numericIds = false) {
  let first
  for (const id of ids) {
    if (!isMessageId(id) && !(numericIds && numericMessageId(id))) continue
    const value = String(id).trim()
    first ??= value
    if (first !== value) return true
  }
  return false
}

// A contradictory envelope can echo a request ID. It proves neither delivery
// nor a definitive rejection, so it must not trigger an automatic retry.
function canConfirmDelivery (body, batch = false) {
  if (unsettledQQBotEnvelope(body) || (body?.ok !== undefined && body.ok !== true)) return false
  if (body?.success !== undefined && body.success !== true) return false
  if ([body?.code, body?.err_code].some(code => code != null && code !== '' && code !== 0 && code !== '0')) return false
  if (body?.status != null && (!['string', 'number'].includes(typeof body.status) || !/^(?:ok|success|sent|delivered|passed|200|201|0)$/i.test(String(body.status).trim()))) return false
  return !hasAuditPlaceholder(body, batch) && !directAuditId(body)
}

const isEnvelope = value => value === false || (value !== null && typeof value === 'object')

function messagePackets (data) {
  return Array.isArray(data) ? data : isEnvelope(data) ? [data] : []
}

function packetChildren (body) {
  if (Array.isArray(body)) return body
  const packets = messagePackets(body.data)
  return isEnvelope(body.result) ? packets.concat(messagePackets(body.result)) : packets
}

// Treat each top-level packet as one receipt. A failure further down its
// envelope invalidates every echoed ID in that packet, not its siblings.
function inspectPacket (packet, audits, numericIds = false, recallTarget) {
  const stack = [packet], seen = new Set(), ids = []
  let valid = true, pending = false, deliveryEvidence = false
  while (stack.length) {
    const body = stack.pop()
    if (!body || typeof body !== 'object' || seen.has(body)) { valid = false; continue }
    seen.add(body)
    // msg_id may identify the original passive request. id and message_id
    // identify a delivery and contradict a rejection even without success.
    deliveryEvidence ||= body.ok === true || body.success === true || /^(?:ok|success|sent|delivered|passed|200|201|0)$/i.test(String(body.status ?? '').trim()) ||
      [body.id, ...messageAliases(body)].some((id, index) => (index === 0 || id !== recallTarget) && (isMessageId(id) || (numericIds && numericMessageId(id))))
    if (!canConfirmDelivery(body)) {
      valid = false
      // Even a contradictory envelope can signal an audit without providing
      // a unique audit ID that we could register for settlement.
      pending ||= unsettledQQBotEnvelope(body) || hasAuditPlaceholder(body) ||
        [body.code, body.err_code].some(code => [304023, 304024, 40034120, 40073003].includes(Number(code))) ||
        pendingQQBotStatus(body.status)
      for (const id of [body.message_audit?.audit_id, body.audit_id]) if (auditIdValue(id)) audits?.add(id)
    }
    if (body.id != null) ids.push(body.id)
    for (const id of messageAliases(body)) if (id != null) ids.push(id)
    for (const id of [body.msg_id].flat()) if (id != null) ids.push(id)
    for (const child of packetChildren(body)) stack.push(child)
  }
  const conflict = conflictingMessageIds(ids, numericIds)
  return { valid: valid && !conflict, ids, conflict, pending, deliveryEvidence }
}

const messageAliases = body => Array.isArray(body?.message_id) ? body.message_id : [body?.message_id]
export const hasQQBotMessageId = body => isMessageId(body?.id) && inspectPacket(body).valid

export const hasQQBotMessageReceipt = body => hasQQBotMessageId(body) || !!qqbotAuditReceipt(body)

export function isQQBotExplicitSendRejection (error) {
  const { config, response = error?.response } = privateErrorContext(error)
  const body = responseBody(response)
  if (/\/v2\/(?:groups|users)\/[^/?]+\/(?:files|upload_prepare|upload_part_finish)(?:\?|$)/.test(config?.url || '') &&
      !validQQBotUploadChildren(body)) return false
  return error?.stage !== MESSAGE_SEND_UNCONFIRMED &&
    isQQBotMessageRejected(Number(response?.status || error?.status), body)
}

export function qqbotMessageOutcome (result, { numericIds = false } = {}) {
  const packets = messagePackets(result?.data)
  const audits = new Set([directAuditId(result)].filter(Boolean))
  // A single envelope has one identity, including its outer aliases. Only
  // independent packets (or a bare aggregate ID array) can have distinct IDs.
  // A result branch belongs to the same wire envelope, never a separate success.
  const single = isEnvelope(result?.result) || packets.length === 1 || (!packets.length && (result?.id != null || result?.msg_id != null))
  const checked = (single ? [result] : packets).map(packet => inspectPacket(packet, audits, numericIds))
  const uncertain = checked.filter(packet => !packet.valid)
  const key = id => String(id).trim()
  const blocked = new Set([...audits, ...uncertain.flatMap(packet => packet.ids)].map(key))
  const validId = id => (isMessageId(id) || (numericIds && numericMessageId(id))) && !blocked.has(key(id))
  const confirmedPacket = packets.some((packet, i) => checked[single ? 0 : i].valid && validId(packet?.id))
  if (!single && packets.length > 1 && canConfirmDelivery(result, true) && confirmedPacket) return 'sent'
  if (canConfirmDelivery(result)) {
    // Mixed batches can still contain an independent, confirmed message.
    // Aggregate aliases alone cannot identify which packet succeeded.
    if (confirmedPacket) return 'sent'
    if (!uncertain.length && (validId(result?.id) || messageAliases(result).some(validId))) return 'sent'
  }
  // Errors describe failed attempts only; a separate packet may still be pending.
  if (audits.size || uncertain.length || !canConfirmDelivery(result)) return 'unconfirmed'
  if (result === false || (result?.error?.length && result.error.every?.(isQQBotDefiniteSendRejection))) return 'rejected'
  return 'unconfirmed'
}

// Advancing a menu or sending dependent media requires every packet. The
// general outcome deliberately also reports partially delivered batches.
export function isQQBotCompleteReply (result) {
  const failed = packet => Array.isArray(packet?.error) ? packet.error.length > 0 : Boolean(packet?.error)
  if (failed(result) || qqbotMessageOutcome(result) !== 'sent') return false
  if (Array.isArray(result.message_id) && !result.message_id.every(isMessageId)) return false
  return !Array.isArray(result.data) || result.data.every(packet => !failed(packet) && qqbotMessageOutcome(packet) === 'sent')
}

export function isQQBotDefiniteSendRejection (error) {
  return error?.qqbotNotSent === true || error?.name === 'QQBotPrivatePermissionError' || error?.code === 'QQBOT_GROUP_SEND_BLOCKED' || isQQBotExplicitSendRejection(error)
}

const auditIdValue = id => typeof id === 'string' && id.trim()
const directAuditId = body => [body?.message_audit?.audit_id, body?.audit_id].find(auditIdValue)

export function qqbotAuditReceipt (packet) {
  // data and result describe the same envelope. A batch, even with equal
  // audit IDs, cannot establish which of its packets owns the receipt.
  let auditId
  const seen = new Set(), stack = [packet]
  while (stack.length) {
    const body = stack.pop()
    if (body === false) return
    if (!body || typeof body !== 'object') continue
    if (seen.has(body)) return
    seen.add(body)
    if (Array.isArray(body)) {
      if (body.length > 1) return
      if (body.length) stack.push(body[0])
      continue
    }
    if (body.success !== undefined && body.success !== true) return
    if (body.status != null && !pendingQQBotStatus(body.status) && !/^(?:ok|success|200|201|0)$/i.test(String(body.status).trim())) return
    if ([body.code, body.err_code].some(code => code != null && code !== '' && ![0, '0', 304023, '304023', 304024, '304024', 40034120, '40034120'].includes(code))) return
    for (const id of [body.message_audit?.audit_id, body.audit_id]) {
      if (!auditIdValue(id)) continue
      if (auditId && auditId !== id) return
      auditId = id
    }
    if (isEnvelope(body.data)) stack.push(body.data)
    if (isEnvelope(body.result) && body.result !== body.data) stack.push(body.result)
  }
  if (auditId) return { audit_id: auditId }
}

export function isQQBotMessageRejected (status, body, recallTarget) {
  if (Number(status) === 202) return false
  if (typeof body === 'string' || Buffer.isBuffer(body)) body = responseBody({ data: body })
  // Even a rejection code cannot authorize a retry of a contradictory receipt.
  if (body && typeof body === 'object') {
    // DELETE can echo its target. POST never supplies a recall target.
    const { conflict, pending, deliveryEvidence } = inspectPacket(body, undefined, true, recallTarget)
    if (conflict || pending || deliveryEvidence) return false
  }
  return (status >= 400 && status < 500 && status !== 408) ||
    (status >= 200 && status < 300 && hasQQBotBusinessError(body))
}

export function hasPendingQQBotReceipt (body) {
  return !!body && typeof body === 'object' && inspectPacket(body).pending
}

export function isQQBotTerminalSendError (error) {
  const context = privateErrorContext(error)
  const response = context.response || error?.response
  const body = responseBody(response)
  if (hasPendingQQBotReceipt(body)) return true
  // Resolve the official detail before legacy codes repeated by the SDK.
  if (isQQBotGatewayUnavailable({ data: body, err_code: error?.err_code, code: error?.code, message: error?.message })) return true
  const config = context.config || response?.config
  if ((!config?.url || isQQBotMessagePost(config)) && messageRefusals.has(apiCode(body))) return true
  const codes = [body?.code, body?.err_code, error?.code, error?.err_code, /code\((\d+)\)/i.exec(error?.message)?.[1]].map(Number)
  const status = Number(response?.status || error?.status)
  return error?.name === 'QQBotPrivatePermissionError' || error?.name === 'AbortError' || error?.stage === MESSAGE_SEND_UNCONFIRMED ||
    ['ERR_CANCELED', 'QQBOT_GROUP_SEND_BLOCKED', 'QQBOT_PASSIVE_REPLY_LIMIT', 'QQBOT_PASSIVE_REPLY_CAPACITY'].includes(error?.code) || [202, 401, 403, 429].includes(status) ||
    codes.some(code => msgExpired.has(code) || eventExpired.has(code) || terminalSendCodes.has(code))
}

export function canRetryQQBotMarkdown (error) {
  if (isQQBotTerminalSendError(error) || !isQQBotExplicitSendRejection(error)) return false
  const body = responseBody(error?.response)
  const status = Number(error?.response?.status || error?.status)
  const detail = String(body?.message || body?.msg || error?.message || '')
  if (status !== 400 && status !== 200) return false
  if (apiCode(body) >= 10000000) return [40034007, 40034008, 40034009, 40034010, 40034011, 40034013, 40034029, 40034124, 40034125].includes(apiCode(body))
  if (/审核|审查|违规|敏感|拦截|风控|禁用|频率|频控|权限|quota|rate.?limit|audit|moderation|policy|forbidden|permission|blocked|restricted/i.test(detail)) return false
  return formatRejection.test(detail)
}

export function createQQBotPassiveReplies ({ now = Date.now } = {}) {
  const messages = new Map(), events = new Map()

  return function limitReply (config, getAdapter, packet) {
    if (!isQQBotChatMessagePost(config)) return
    const path = chatMessagePath.exec(config.url)[1]
    const conversation = /^\/v2\/users\/[a-f0-9]{32}$/i.test(path) ? path.toUpperCase() : path
    const original = config.adapter
    config.adapter = async request => {
      const transport = getAdapter(original, request)
      const data = responseBody(request)
      const event = !data?.msg_id && Boolean(data?.event_id)
      const msgId = event ? data.event_id : data?.msg_id
      if (typeof msgId !== 'string' || !msgId.trim()) return transport(request)
      const entries = event ? events : messages
      const at = now()
      for (const [key, entry] of entries) {
        if (entry.expiresAt > at) break
        if (!entry.pending) entries.delete(key)
      }
      const key = JSON.stringify([conversation, msgId])
      let record = entries.get(key)
      if (!record) {
        // Keep existing reply budgets intact even when the tracker is full.
        if (entries.size >= maxTracked) {
          throw Object.assign(new Error('被动回复额度追踪已满'), { code: 'QQBOT_PASSIVE_REPLY_CAPACITY', qqbotNotSent: true, config: request })
        }
        record = { sent: 0, pending: 0, sequences: new Set(), expiresAt: at + retainMs }
        entries.set(key, record)
      }
      if (record.closed || (!event && record.sent + record.pending >= replyLimit)) {
        throw Object.assign(new Error('该消息的被动回复额度已用尽或已被并发回复占用'), { code: 'QQBOT_PASSIVE_REPLY_LIMIT', qqbotNotSent: true, config: request })
      }
      // One requestWithTokenRetry invocation owns one packet, not the entire
      // inbound command. Reserve before any await, including concurrent sends.
      let seq = packet?.replySequence
      if (!seq) {
        seq = Number.isSafeInteger(data.msg_seq) && data.msg_seq > 0 ? data.msg_seq : 1
        while (record.sequences.has(seq)) seq = seq >= 2147483647 ? 1 : seq + 1
        if (packet) packet.replySequence = seq
      }
      record.sequences.add(seq)
      // QQ defaults an omitted sequence to one. Keep a custom sender's first
      // packet intact, including its wire format, and reserve that default.
      if (seq !== data.msg_seq && !(seq === 1 && data.msg_seq === undefined)) {
        const payload = { ...data, msg_seq: seq }
        request.data = typeof request.data === 'string' || Buffer.isBuffer(request.data) ? JSON.stringify(payload) : payload
        request.headers?.delete?.('Content-Length')
      }
      record.pending++
      const account = (status, body) => {
        if (!isQQBotMessageRejected(status, body)) {
          record.sent++
          return
        }
        // A rejection frees a slot, but the sequence was already on the wire.
        // Only this packet's authentication retry can reuse it.
        if ([11244, 40011027].includes(apiCode(body))) return
        const expired = event ? eventExpired : msgExpired
        if (!expired.has(apiCode(body))) return
        const [, , kind, target] = path.split('/')
        const code = finalApiCode({ status, data: body }, {
          ...(kind === 'groups' ? { group: target } : { user: target }),
          matchesTarget: item => (item.msg_id == null || item.msg_id === data.msg_id) &&
            (item.event_id == null || item.event_id === data.event_id)
        })
        if (expired.has(code)) record.closed = true
        else record.sent++ // No confirmation for this packet. Keep its slot reserved.
      }
      try {
        const response = await transport(request)
        account(response.status, responseBody(response))
        return response
      } catch (error) {
        const response = privateErrorContext(error).response || error.response
        if (!error.qqbotNotSent) account(Number(response?.status || error.status), responseBody(response))
        throw error
      } finally {
        record.pending--
      }
    }
  }
}
