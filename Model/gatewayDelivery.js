import { diagnosticJson } from './errorLog.js'
import { rememberTRSSGatewayReceipt } from './trssEvents.js'

export const protectedGatewayMessage = Symbol('QQBot protected message')

let collecting

// SDK EventEmitter delivery is synchronous, but application processing is not.
// Collect the promises explicitly registered by our three inbound listeners.
export function trackGatewayWork (promise) {
  Promise.resolve(promise).catch(() => {})
  if (collecting) collecting.push(Promise.resolve(promise))
  return promise
}

export function collectGatewayWork (work) {
  const previous = collecting
  const pending = collecting = []
  try {
    const result = work()
    if (result?.then) pending.push(result)
    return pending.length ? Promise.all(pending) : result
  } catch (error) {
    for (const promise of pending) promise.catch(() => {})
    throw error
  } finally { collecting = previous }
}

// The SDK's original method catches parsing failures and returns normally.
// Keep its parsing/emission contract but allow lifecycle to observe failures.
function logInformationalEvent (bot, event, payload, description) {
  const secrets = [bot.config?.secret, bot.sessionManager?.access_token, bot.sessionManager?.sessionRecord?.sessionID]
  bot.logger.info(`[WS] ${event} ${description} 原始事件=${diagnosticJson(payload, secrets)}`)
}

export function dispatchSdkEvent (event, payload, eventNames, originalEvent, inbound, received, isCurrent) {
  if (!payload || typeof event !== 'string' || !event) throw new Error('网关事件缺少事件名或数据')
  const transformed = Object.hasOwn(eventNames, event) ? eventNames[event] : undefined
  if (!transformed) {
    // No frozen list: future event IDs receive the same full-JSON diagnostic.
    // This is an intentional completed skip, not an application parser failure.
    logInformationalEvent(this, event, originalEvent || payload, '未支持事件（仅记录，跳过业务处理）')
    return
  }
  if (!payload.d) throw new Error('网关事件缺少事件名或数据')
  const reactionTarget = payload.d.target?.type
  if (['MESSAGE_REACTION_ADD', 'MESSAGE_REACTION_REMOVE'].includes(event) &&
    ['ReactionTargetType_COMMENT', 'ReactionTargetType_COMMNENT', 'ReactionTargetType_REPLY'].includes(reactionTarget)) {
    // Complete known non-message reactions without emitting a synthetic message notice.
    logInformationalEvent(this, event, originalEvent || payload, `${reactionTarget}（仅记录，跳过业务处理）`)
    return
  }
  const parsed = this.processPayload(payload.id || '', transformed, payload.d)
  if (!parsed) throw new Error(`网关事件解析失败: ${event}`)
  // processPayload clones d before parsing, so a WeakMap keyed by d alone
  // cannot carry the original frame into the resulting SDK event.
  if (originalEvent) Object.defineProperty(parsed, '_qqbotOriginalEvent', { value: originalEvent, configurable: true })
  if (inbound) Object.defineProperty(parsed, '_qqbotInboundDelivery', { value: inbound })
  if (isCurrent) Object.defineProperty(parsed, '_qqbotInboundIsCurrent', { value: isCurrent })
  const receivedAt = inbound?.receivedAt ?? (received && !received.replay ? received.wall : undefined)
  if (Number.isFinite(receivedAt)) {
    if (inbound) inbound.receivedAt = receivedAt
    Object.defineProperty(parsed, '_qqbotReceivedAt', { value: receivedAt })
  }
  if (received && /^(?:(?:GROUP(?:_AT)?|C2C)_MESSAGE_CREATE|INTERACTION_CREATE)$/.test(event)) {
    rememberTRSSGatewayReceipt(parsed, originalEvent?.d?.timestamp ?? payload.d.timestamp, received)
  }
  if (inbound?.protectionDropped) return this.emit(protectedGatewayMessage, parsed)
  return this.em(transformed, parsed)
}
