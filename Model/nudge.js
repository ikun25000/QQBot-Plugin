import { getQQBotChatTarget, isKnownQQBotOpenid } from './messageIdentity.js'

const sources = new Set(['C2C_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'])
const clean = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) : ''
const same = (a, b) => !!a && typeof b === 'string' && a.toUpperCase() === b.trim().toUpperCase()
const person = (value, group) => [group ? value?.member_openid : value?.user_openid, value?.id]
  .find(id => typeof id === 'string' && isKnownQQBotOpenid(id))?.trim()

export function nudgeAction (type, payload) {
  if ((payload?.message_type !== 104 && payload?.message_type !== '104') || !sources.has(type)) return ''
  return clean(payload.nudge?.action) || '戳一戳'
}

// The SDK normally parses names embedded in content as commands, mentions or
// segments. Build its message envelope directly and keep the gateway frame intact.
export function parseNudge (sdk, classes, payload, ownMember = () => undefined) {
  const type = payload._qqbotRawEvent, action = nudgeAction(type, payload)
  if (!action) return
  const group = type !== 'C2C_MESSAGE_CREATE'
  const { from, to } = payload.nudge || {}
  const author = payload.author || {}
  const actor = person(author, group), sender = person(from, group), target = person(to, group)
  const groupId = group && getQQBotChatTarget(type, payload)
  const consistent = (record, id) => !isKnownQQBotOpenid(record?.id) || same(id, record.id)
  const valid = !!(sender && target && (!actor || same(actor, sender)) && (!group || groupId) &&
    consistent(author, sender) && consistent(from, sender) && consistent(to, target) &&
    typeof payload.id === 'string' && payload.id.trim() && payload.id !== payload.event_id &&
    !/^(?:[A-Z_]+_CREATE:|REFIDX_|TMP_|event_)/i.test(payload.id))
  // C2C has neither bot nor is_you in the official samples. A bot flag alone
  // cannot identify the recipient in a group with several bots.
  const directed = valid && !same(sender, target) && from.is_you !== true && author.is_you !== true && to.bot !== false &&
    to.is_you !== false && (!group || to.is_you === true || (to.is_you == null && same(target, ownMember(groupId))))
  const user = actor || sender
  const profile = { ...author }
  if (valid) {
    profile.id = user
    profile.username = clean(from.username) || clean(author.username)
    if (group) profile.member_nickname = clean(from.member_nickname) || clean(author.member_nickname)
    if (from.bot === true) profile.bot = true
  }
  const numeric = Number(payload.timestamp)
  const stamp = numeric > 0 ? (numeric < 1e10 ? numeric : numeric / 1000) : Date.parse(payload.timestamp) / 1000
  const attrs = {
    ...payload, author: profile, user_id: user, message_id: payload.id,
    sender: { user_id: user, user_openid: user, nickname: profile.username, card: profile.member_nickname || profile.username },
    ...(group && { group_id: groupId, group_openid: groupId }),
    _qqbotFullMessageCreate: type === 'GROUP_MESSAGE_CREATE',
    _rawTimestamp: payload.timestamp, timestamp: stamp, time: Number.isFinite(stamp) ? stamp : 0,
    raw_message: typeof payload.content === 'string' ? payload.content : '', message: []
  }
  const parsed = group ? new classes.GroupMessageEvent(sdk, attrs) : new classes.PrivateMessageEvent(sdk, 'friend', attrs)
  Object.defineProperty(parsed, '_qqbotNudge', { value: { action, valid, directed } })
  return parsed
}

export function nudgeLabel (event, sender, botName) {
  const nickname = sender.nickname, card = sender.card
  const who = card && nickname && card !== nickname ? `${card}-(${nickname})` : card || nickname || '空昵称用户'
  const to = event.nudge.to
  return `${who} => ${clean(to.member_nickname) || clean(to.username) || botName || '当前机器人'}`
}

// Convert only at the framework boundary. DAU, scoped send handles and history
// still need the SDK conversation type and the official message ID.
export function asPokeNotice (data, event) {
  const group = data.message_type === 'group'
  const frame = event._qqbotOriginalEvent
  delete data.message
  delete data.message_type
  data.sender.nickname ||= data.sender.card || '空昵称用户'
  data.sender.card ||= data.sender.nickname
  Object.assign(data, {
    post_type: 'notice', notice_type: group ? 'group' : 'friend', sub_type: 'poke',
    isGroup: group, isPrivate: !group, operator_id: data.user_id, target_id: data.self_id,
    event_id: frame?.id || event.event_id || '', time: event.time,
    action: event._qqbotNudge.action, nudge: event.nudge
  })
}

export function emitPokeNotice (bot, data) {
  bot.em(`notice.${data.notice_type}.poke`, data)
  // The loader listens on 'notice'. Only direct EventEmitter subscribers need
  // this alias. Copy descriptors so non-enumerable framework handles survive.
  if (bot.listenerCount?.('notice.notify.poke')) {
    const alias = Object.create(Object.getPrototypeOf(data), Object.getOwnPropertyDescriptors(data))
    alias.notice_type = 'notify'
    bot.emit('notice.notify.poke', alias)
  }
}
