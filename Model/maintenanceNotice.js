import { dayEnd, finalApiError } from './apiErrorPolicy.js'
import { confirmedQQBotData, qqbotProfileIdentity } from './officialAck.js'
import { hasQQBotMessageId, isQQBotMessageRejected, MESSAGE_SEND_UNCONFIRMED } from './passiveReplies.js'

const hour = 3600000
const openid = /^[a-f\d]{32}$/i
const unavailable = '被动回复已过期或无剩余次数'
const cancelled = '账号或接收人已变更，未发送'
const restricted = '主动发送受限，未发送'

function replyFields ({ msg_id, event_id } = {}) {
  if ((msg_id != null) === (event_id != null)) return
  const value = msg_id ?? event_id
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.startsWith('msg_auditid_')) return
  return msg_id ? { msg_id } : { event_id }
}

function sameRecipient (row, recipient) {
  return row.group_openid == null && row.group_id == null && row.channel_id == null && row.guild_id == null &&
    [row.openid, row.user_openid].every(value => value == null ||
      (typeof value === 'string' && value.toUpperCase() === recipient.toUpperCase()))
}

function delivery (response, recipient, reply) {
  const { status, data } = response || {}
  if (confirmedQQBotData(response, true, row => sameRecipient(row, recipient)) && hasQQBotMessageId(data) &&
      data.id !== reply?.msg_id && data.id !== reply?.event_id) return reply ? '被动回复已送达' : '主动发送已送达'
  if (!isQQBotMessageRejected(status, data)) return MESSAGE_SEND_UNCONFIRMED
  const error = finalApiError(response, { user: recipient, matchesTarget: item => item.group_id == null &&
    (item.msg_id == null || item.msg_id === reply?.msg_id) && (item.event_id == null || item.event_id === reply?.event_id) })
  if (!error) return MESSAGE_SEND_UNCONFIRMED
  const { code } = error
  // An invalid/unauthorized ID, a content refusal or a rate limit is not expiry.
  const legacyExpiry = !code && reply?.msg_id && /^(?:msg[_ ]?id|message id)\s*(?:(?:is|has)\s+)?(?:expired|too old|(?:已经|已)?过期)[.!。！]?$/i.test(String(data.message || data.msg).trim())
  if (reply && (status === 400 || status === 200) && (code === 40034128 ||
      legacyExpiry || (reply.msg_id && [40034005, 40034036].includes(code)) || (reply.event_id && code === 40034026))) return unavailable
  return code ? `平台拒绝发送（${code}）` : '平台拒绝发送'
}

// Capture the original account before shutdown. Neither the SDK request chain
// nor the ordinary friend permission service is safe to call after sealing.
export function createMaintenanceNotice ({ id, bot, actor, recipient, replyContext, receivedAt, headers, endpoints,
  http, getAdapter, limitReply, current, activeState, now = Date.now }) {
  const sdk = bot?.sdk, sandbox = bot?.wsEnvironment, sdkUserId = sdk?.self_id
  const { appid, secret } = sdk?.config || {}
  const { tokenUrl, apiBase } = endpoints
  const source = { replyContext: { ...replyContext }, receivedAt }
  const options = { headers: { ...headers }, timeout: 5000, maxRedirects: 0 }
  const limitedUntil = activeState?.proactive_limit?.expires_at
  const activeBlocked = activeState?.friend === false || activeState?.delivery_veto === true
  // current() checks mapped QQ numbers. Literal and prefixed OpenIDs must
  // also match the original account and official operator.
  const owner = String(actor || '').toUpperCase()
  const aliases = [bot?.adapter?.sep, ':', ''].filter(Boolean)
  const literal = openid.test(owner) || (openid.test(owner.slice(-32)) && aliases.some(sep => owner.slice(0, -32).endsWith(sep)))
  const target = typeof recipient === 'string' ? recipient.toUpperCase() : ''
  const matchesOwner = !literal || owner === target || aliases.some(sep => owner === `${id}${sep}${target}`)
  const valid = () => current() === true && bot.sdk === sdk && sdk.self_id === sdkUserId && bot.wsEnvironment === sandbox &&
    sdk.config?.appid === appid && sdk.config?.secret === secret && !bot.readOnlyMode && !bot.disabledRuntime &&
    [bot.uin, sdk.config.real_self_id].every(value => value == null || String(value) === String(id))
  const activeAllowed = () => {
    const at = now()
    // Platform quiet hours are 00:00–05:59 Beijing time, independent of display settings.
    return !activeBlocked && !(limitedUntil > at) && dayEnd(at) - at <= 18 * hour
  }

  return async function send (text, context = source, allowActive = true) {
    try {
      if (!id || !appid || !secret || !valid()) return cancelled
      if (!openid.test(target) || !matchesOwner) return '接收人无效，未发送'
      const reply = replyFields(context?.replyContext), at = context?.receivedAt
      if (!reply || !Number.isSafeInteger(at) || at <= 0 || at > now() || typeof text !== 'string' || !text.trim()) return '回复信息无效，未发送'
      const fresh = () => {
        const age = now() - at
        if (!Number.isFinite(age) || age < 0) throw Object.assign(Error('接收时间无效'), { qqbotNotSent: true })
        return age < hour
      }
      if (!fresh()) {
        if (allowActive !== true) return unavailable
        if (!activeAllowed()) return restricted
      }

      const auth = await http.post(tokenUrl, { appId: appid, clientSecret: secret }, options)
      if (!valid()) return cancelled
      const token = auth.data?.access_token
      if (!confirmedQQBotData(auth) || typeof token !== 'string' || !token.trim()) return '获取访问凭证失败，未发送'
      const authenticated = { ...options, headers: { ...options.headers, Authorization: `QQBot ${token}`, 'X-Union-Appid': appid } }
      const me = await http.get(`${apiBase}/users/@me`, authenticated)
      if (!valid()) return cancelled
      const identity = qqbotProfileIdentity(me, id, sdkUserId)
      const sdkMatches = typeof sdkUserId === 'string' && sdkUserId.trim() && me.data?.id === sdkUserId
      if (!identity || (!identity.robotUin && !sdkMatches)) return '账号身份未核实，未发送'

      async function post (passive) {
        const path = `/v2/users/${recipient}/messages`
        const body = { msg_type: 0, content: text, ...(passive && { ...passive, msg_seq: 1 }) }
        let dispatched = false, blocked
        const dispatch = config => {
          const transport = getAdapter(http.defaults.adapter, config)
          if (!valid()) blocked = cancelled
          else if (passive && !fresh()) blocked = unavailable
          else if (!passive && !activeAllowed()) blocked = restricted
          if (blocked) throw Object.assign(Error(blocked), { qqbotNotSent: true })
          dispatched = true
          return transport(config)
        }
        // Match the SDK's conversation key even when apiBase is a proxy URL.
        const route = { method: 'post', url: path, adapter: dispatch }
        if (passive) {
          limitReply(route, getAdapter, {})
          if (route.adapter === dispatch) return '被动回复额度未核实，未发送'
        }
        let response
        try {
          response = await http.post(apiBase + path, body, { ...authenticated, adapter: route.adapter })
        } catch (error) {
          if (!dispatched) {
            if (passive && error?.qqbotNotSent && error.code === 'QQBOT_PASSIVE_REPLY_LIMIT') return unavailable
            return blocked || '通知未发出'
          }
          if (error?.stage === MESSAGE_SEND_UNCONFIRMED) return MESSAGE_SEND_UNCONFIRMED
          response = error?.response
        }
        return delivery(response, recipient, passive)
      }

      const result = fresh() ? await post(reply) : unavailable
      if (result !== unavailable || allowActive !== true) return result
      if (!valid()) return cancelled
      if (!activeAllowed()) return restricted
      const profile = await http.get(`${apiBase}/v2/users/${target}/info`, authenticated)
      if (!valid()) return cancelled
      if (!confirmedQQBotData(profile, false, row => sameRecipient(row, target) && row.allow_proactive_msg !== false) ||
          profile.data.allow_proactive_msg !== true) return '未确认主动消息权限，未发送'
      return await post()
    } catch { return '通知发送失败' }
  }
}
