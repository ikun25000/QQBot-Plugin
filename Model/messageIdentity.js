export const UNKNOWN_OPENID = 'unknown'

// Only a bare user OpenID or the exact local adapter namespace is foldable.
// Other adapters' identities and all conversation IDs keep their spelling.
export function getQQBotCommandOperator (event, value) {
  // QQ number mapping changes the framework sender, but a callback still
  // carries the official operator. Explicit comparison targets stay literal.
  if (value === undefined) {
    const raw = event.raw, author = raw?.author
    const ids = event.sub_type === 'callback' ? [raw?.operator_id]
      : [raw?.qqbot_identity?.user_openid, author?.id, author?.member_openid, author?.user_openid]
    value = ids.find(id => /^[a-f\d]{32}$/i.test(id)) || event.user_id || event.sender?.user_id || ''
  }
  const text = String(value)
  if (/^[a-f\d]{32}$/i.test(text)) return text.toUpperCase()
  const prefix = `${event.self_id}${event.bot?.adapter?.sep || ':'}`
  if (event.self_id && text.startsWith(prefix)) {
    const id = text.slice(prefix.length)
    if (/^[a-f\d]{32}$/i.test(id)) return id.toUpperCase()
  }
  return text
}

export function getQQBotCommandConversation (event, group = event.group_openid || event.raw?.group_openid || event.group_id) {
  const channel = event.channel_id || event.raw?.channel_id || event.src_channel_id
  const guild = event.guild_id || event.raw?.guild_id || event.src_guild_id
  if (channel || guild) return ['channel', guild || '', channel || '']
  return group ? ['group', group] : ['private']
}

export function isKnownQQBotOpenid (value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false
  const text = String(value).trim()
  return Boolean(text && !/(?:^|[:：])(?:unknown|undefined|null)$/i.test(text) && !/^\d+[:：]$/.test(text))
}

export function getQQBotMessageUserOpenid (event = {}, accept = isKnownQQBotOpenid) {
  const user = [event.author?.id, event.author?.member_openid, event.sender?.user_id,
    event.author?.user_openid, event.sender?.user_openid, event.user_openid, event.user_id].find(accept)?.toString().trim() || ''
  if (user || (event.message_type !== 104 && event.message_type !== '104')) return user
  const from = event.nudge?.from
  return [from?.member_openid, from?.user_openid, from?.id].find(accept)?.toString().trim() || ''
}

export function displayQQBotOpenid (value) {
  return isKnownQQBotOpenid(value) ? String(value).trim() : UNKNOWN_OPENID
}

export function getQQBotChatTarget (type, payload = {}, event = payload) {
  payload ||= {}
  event ||= payload
  if (type === 'C2C_MESSAGE_CREATE') return getQQBotMessageUserOpenid(payload) || getQQBotMessageUserOpenid(event)
  if (type !== 'GROUP_MESSAGE_CREATE' && type !== 'GROUP_AT_MESSAGE_CREATE') return ''
  const target = [payload.group_openid, event.group_openid, event.raw?.group_openid,
    /^[a-f0-9]{32}$/i.test(payload.group_id || '') ? payload.group_id : ''].find(isKnownQQBotOpenid)
  return target === undefined ? '' : String(target).trim()
}
export function getQQBotAccountScope (selfId, runtime) {
  const appid = runtime?.sdk?.config?.appid
  return appid ? JSON.stringify([String(selfId), String(appid), runtime.wsEnvironment === true]) : ''
}

export function getQQBotRecallListKey (selfId, runtime) {
  const scope = getQQBotAccountScope(selfId, runtime)
  // Unscoped legacy rows cannot authorize a send in a known account scope.
  return scope ? encodeURIComponent(scope) : String(selfId)
}
