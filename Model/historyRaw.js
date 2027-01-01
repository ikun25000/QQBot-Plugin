import { AsyncLocalStorage } from 'node:async_hooks'
import { hasQQBotMessageId, isQQBotChatMessagePost, qqbotAuditReceipt } from './passiveReplies.js'

export const outboundHistoryReceipt = new AsyncLocalStorage()
export const outboundWireReceipts = new WeakMap()
export const qqbotChatRequestReceipt = new AsyncLocalStorage()

export function outboundPayloadText (payload, templateJoins) {
  if (!payload) return ''
  if (payload.markdown?.content || payload.content) return payload.markdown?.content || payload.content
  const params = payload.markdown?.params
  if (Array.isArray(params)) {
    // Only the renderer knows which keys continue the preceding text. Keep
    // explicit values and unmarked historical payloads on separate lines.
    const positions = templateJoins ?? params._qqbotTemplateJoins
    const joins = Array.isArray(positions) ? new Set(positions) : null
    const lines = []
    for (const [index, param] of params.entries()) {
      if (!Array.isArray(param?.values)) continue
      let continuation = joins?.has(index) && lines.length
      for (const value of param.values) {
        if (typeof value !== 'string') continue
        if (continuation) lines[lines.length - 1] += value
        else lines.push(value)
        continuation = false
      }
    }
    return lines.join('\n')
  }
  const kv = payload.ark?.kv
  if (!Array.isArray(kv)) return ''
  const values = []
  for (const entry of kv) {
    if (typeof entry?.value === 'string') values.push(entry.value)
    if (!Array.isArray(entry?.obj)) continue
    for (const object of entry.obj) {
      if (Array.isArray(object?.obj_kv)) for (const pair of object.obj_kv) if (typeof pair?.value === 'string') values.push(pair.value)
    }
  }
  return values.join('\n')
}

// Keep only the final body text with the receipt. SDK senders rebuild the
// response object, while direct and file sends retain its identity.
function deliveredText (request, history) {
  if (!isQQBotChatMessagePost(request)) return
  let payload = request.data
  if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
    try { payload = JSON.parse(payload) } catch { return }
  }
  if (!payload || typeof payload !== 'object') return
  const text = outboundPayloadText(payload, request._qqbotTemplateJoins ?? history?.templateJoins)
  if (typeof text === 'string') return text
}

export function captureOutboundChatReceipt (response, selfId, scope, request = response?.config) {
  let raw = response?.data
  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    try { raw = JSON.parse(raw) } catch { return }
  }
  const audit = qqbotAuditReceipt(raw)
  const carrier = qqbotChatRequestReceipt.getStore()
  if (!audit && carrier && !carrier.confirmed && !carrier.audit && [raw?.code, raw?.err_code].some(code => Number(code) === 40034120)) {
    // QQ accepted review without a usable correlation ID. Surface the state
    // without registering an invented delivery or scheduling a file recall.
    const pending = { pending: true, err_code: 40034120 }
    outboundWireReceipts.set(pending, { raw, scope })
    carrier.audit = { ...response, data: pending }
    globalThis.Bot?.makeLog?.('info', '[消息审核] 已提交审核，缺少唯一审核 ID，保留未确认状态', selfId)
    return
  }
  // 40073003 confirms the message, not its group task. Keep the original
  // envelope for history and only normalize a consistent, identifiable send.
  const partial = [raw?.code, raw?.err_code].some(code => Number(code) === 40073003) &&
    [raw?.code, raw?.err_code].every(code => code == null || [0, 40073003].includes(Number(code)))
  const delivered = partial ? { ...raw, code: 0, err_code: 0, group_task_error: 40073003 } : raw
  if (!audit && (!([200, 201].includes(response?.status) || (partial && response?.status === 400)) || !hasQQBotMessageId(delivered))) return
  if (outboundWireReceipts.has(raw)) return raw
  if (audit ? carrier?.audit?.data.audit_id === audit.audit_id : carrier?.confirmed?.data.id === raw.id) {
    return audit ? carrier.audit.data : carrier.confirmed.data
  }
  const receipt = audit || { ...delivered }
  if (audit && [raw?.code, raw?.err_code].some(code => Number(code) === 40034120)) globalThis.Bot?.makeLog?.('info', '[消息审核] 提交成功，等待官方审核结果', selfId)
  if (partial) globalThis.Bot?.makeLog?.('info', '[群待办] 消息已发送，设置群待办失败（40073003），不重发消息', selfId)
  if (!audit) delete receipt.message_audit
  const history = outboundHistoryReceipt.getStore()
  const owner = history?.selfId === selfId ? history : undefined
  const sentText = audit ? undefined : deliveredText(request, owner)
  outboundWireReceipts.set(receipt, { raw, scope, ...(sentText !== undefined && { sentText }) })
  if (owner) Object.assign(owner, { raw, scope, sentText })
  if (carrier) carrier[audit ? 'audit' : 'confirmed'] = { ...response, data: receipt }
  return receipt
}

const PAGE_BYTES = 3500

// The gateway frame is a JSON object. Never serialize the SDK instance itself.
export function captureHistoryRaw (event) {
  if (!event || typeof event !== 'object') return null
  const original = event._qqbotOriginalEvent || event.raw?._qqbotOriginalEvent
  if (original?.d && typeof original.d === 'object') return original
  if (event.raw && typeof event.raw === 'object') return event.raw
  const proto = Object.getPrototypeOf(event)
  return !proto || Object.getPrototypeOf(proto) === null ? event : null
}

export function formatHistoryRaw (value, page = 1) {
  if (value == null) return { text: '', page: 1, pageCount: 1 }
  // Escape Markdown control characters as JSON escapes (the decoded values are unchanged).
  const escape = text => text.replace(/[<>`]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
  const compact = escape(JSON.stringify(value))
  if (Buffer.byteLength(compact) <= PAGE_BYTES) {
    const pretty = escape(JSON.stringify(value, null, 2))
    return { text: Buffer.byteLength(pretty) <= PAGE_BYTES ? pretty : compact, page: 1, pageCount: 1 }
  }
  const bytes = Buffer.from(compact)
  const boundaries = [0]
  while (boundaries.at(-1) < bytes.length) {
    let end = Math.min(bytes.length, boundaries.at(-1) + PAGE_BYTES)
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
    boundaries.push(end)
  }
  const pageCount = boundaries.length - 1
  const current = Math.max(1, Math.min(pageCount, Math.floor(Number(page)) || 1))
  return { text: bytes.toString('utf8', boundaries[current - 1], boundaries[current]), page: current, pageCount }
}

export function historyAttachmentPreview (value) {
  const attachments = (value?.d || value)?.attachments
  if (!Array.isArray(attachments) || !attachments.length) return ''
  const filename = file => [file?.filename, file?.name].find(value => typeof value === 'string' && value.trim())
  const files = attachments.filter(file => {
    const mime = typeof file?.content_type === 'string' ? file.content_type.trim() : ''
    return mime ? !/^(?:image|audio|video)(?:$|[/;])/i.test(mime) : Boolean(filename(file))
  })
  if (!files.length) return '[附件]'
  return formatFilePreview(files, file => {
    return `${previewFileName(filename(file))}${Number.isSafeInteger(file.size) && file.size >= 0 ? `（${file.size} 字节）` : ''}`
  })
}

function previewFileName (name) {
  return String(name ?? '').replace(/[\u0000-\u001f\u007f<>`\u2028\u2029]/g, ' ').trim().slice(0, 100).toWellFormed() || '未命名'
}

function formatFilePreview (files, label) {
  const labels = files.slice(0, 3).map(label)
  return `[文件] ${labels.join('、')}${files.length > labels.length ? ` 等 ${files.length} 个` : ''}`
}

// SDK briefs in legacy history may contain a generated file tag. The gateway
// content and attachment names are indexed separately, the original stays intact.
export function stripSdkAttachmentTags (text, { command = false } = {}) {
  // Message.parse uses the MIME top-level type and emits attributes in wire order.
  const cleaned = text.replace(/<([\w.+-]+)(,[^<>]*)?(?:>|$)/g, (tag, type, attrs = '') => {
    // Legacy previews may end midway through a tag. Never repair an
    // incomplete command or interpret a bare MIME type as an attachment.
    if (command && (!tag.endsWith('>') || !/,url=https?:\/\/[^,\s]+/i.test(attrs))) return tag
    // SDK media attachments carry attributes. A bare <video> (or a
    // truncated literal ending in <video) is part of the message text.
    if (/^(?:image|video|audio)$/i.test(type)) return attrs ? '' : tag
    if (/^(?:application|file)$/i.test(type) && /^,[\w.-]+=/.test(attrs)) return ''
    if (/^(?:link|at|face|reply|button|markdown|ark|embed)$/i.test(type)) return tag
    return /,url=/i.test(attrs) ? '' : tag
  })
  return cleaned === text ? text : cleaned.trimEnd()
}

export function historyBriefText (item, { search = false, raw = item.raw } = {}) {
  const text = String(item.raw_message || '')
  if (item.local_bot) {
    const sent = typeof item.sent_text === 'string' ? item.sent_text : ''
    // Older writes stripped line breaks before taking the 4000-character
    // preview. Only replace a matching generated brief or an empty one.
    if (!text || /[\t-\r]/.test(sent)) {
      const summary = sent.replace(/[\t-\r]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '')
      if (!text || text === summary.slice(0, 4000) || text === sent.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 4000)) {
        return search ? summary : summary.slice(0, 4000)
      }
    }
    return text.replace(/[\t-\r]+/g, ' ')
  }
  const data = raw?.d || raw
  // Message.parse can turn <video> into <video,>, or omit an unknown
  // tag entirely. The gateway caption excludes SDK reply/attachment segments.
  const content = item.literal_preview ?? data?.content
  if (typeof content === 'string' && /<(?!@|emoji:\d+>|faceType=)[^<>]+>/.test(content)) {
    return content.replace(/[\t-\r]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 4000)
  }
  if (!text.includes('<')) return text
  const brief = data?.attachments?.length || item.attachment_preview ? stripSdkAttachmentTags(text) : text
  if (search) {
    // Only the SDK brief has an automatic prefix. The gateway content is
    // indexed separately, including any literal reply tags in the body.
    const id = data?.message_reference?.message_id
    const prefix = /^\s*<reply,id=([^<>\s]+)>/.exec(brief)
    return prefix && id != null && String(id) === prefix[1] ? brief.slice(prefix[0].length).trimStart() : brief
  }
  // Message.parse emits a reply prefix even when the file has no caption.
  // Keep literal tags in text messages and leave the canonical brief intact.
  const marker = /^\s*<reply,id=([^<>\s]+)>\s*$/.exec(brief)
  if (!marker) return brief
  if (data && (data.content?.trim?.() || String(data.message_reference?.message_id) !== marker[1])) return brief
  const preview = item.attachment_preview && item.attachment_preview !== '[附件]' ? item.attachment_preview : historyAttachmentPreview(item.raw)
  return typeof preview === 'string' && preview.startsWith('[文件]') ? '' : brief
}

export function historyMessagePreview (item = {}) {
  const text = historyBriefText(item)
  if (item.nudge_action) return `[戳一戳] ${text || item.nudge_action}`.replace(/```/g, '`\u200b``')
  if (text.trim()) return text.replace(/```/g, '`\u200b``')
  if (Array.isArray(item.file_names) && item.file_names.length) return formatFilePreview(item.file_names, previewFileName)
  if (item.attachment_preview && item.attachment_preview !== '[附件]') return item.attachment_preview
  return historyAttachmentPreview(item.raw) || item.attachment_preview || text
}
