import { userAvatar } from './userInfoService.js'

const name = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) : ''

// A card belongs to one group. Never use it as the user's global nickname.
export function messageProfile (event = {}) {
  const original = event._qqbotOriginalEvent?.d || event.raw?._qqbotOriginalEvent?.d || {}
  const author = event._qqbotNudge ? event.author || {} : { ...(event.raw?.author || {}), ...(event.author || {}), ...(original.author || {}) }
  const username = name(author.username)
  const memberNickname = name(author.member_nickname)
  return {
    nickname: username || name(event.sender?.nickname || event.sender?.user_name),
    member_nickname: memberNickname,
    card: memberNickname || username || name(event.sender?.card || event.sender?.nickname),
    official_nickname: username,
    avatar: userAvatar(author.avatar || event.sender?.avatar),
    role: author.member_role || '',
    bot: author.bot === true
  }
}

export function groupAuthorLabel (profile) {
  if (profile.member_nickname && profile.nickname) return `${profile.member_nickname}-(${profile.nickname})`
  return profile.member_nickname || profile.nickname || '未知用户'
}

export function historyNickname (item = {}, group = false, fallback = '') {
  if (item.local_bot) return item.nickname || item.user_openid || ''
  const profile = messageProfile(item.raw || {})
  const unknown = item.nudge_action ? '空昵称用户' : item.user_openid || ''
  if (group) return profile.member_nickname || item.member_nickname || profile.official_nickname || fallback || item.nickname || unknown
  const nickname = item.nudge_action && item.nickname === item.user_openid ? '' : item.nickname
  return profile.official_nickname || item.official_nickname || fallback || nickname || unknown
}
