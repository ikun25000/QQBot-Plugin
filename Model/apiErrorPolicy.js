import { apiErrorCodes } from './apiErrorCodes.js'
import { isFinalQQBotError } from './officialAck.js'

// Legacy codes can still arrive by themselves, or alongside a newer err_code.
const legacy = {
  10004: 'AppID 输入错误', 11244: 'AccessToken 无效或过期', 11253: '应用无接口访问权限',
  11255: '请求资源不存在', 11265: '机器人被封禁或者已下线', 11293: '机器人非群成员', 11298: '接口访问源 IP 不在白名单',
  11300: '网关连接方式受限（只读）', 11700: '机器人已注销', 11703: '机器人不是群管理员',
  100001: '获取访问凭证过于频繁', 100007: '机器人状态异常或不存在', 100016: 'AppID 或密钥错误',
  100017: '接口调用超过频率限制', 304023: '推送消息等待审核', 304024: '推送消息异步处理中'
}

export const apiCode = body => Number(body?.err_code) || Number(body?.code) || 0
export const apiMeaning = code => apiErrorCodes[Number(code)] || legacy[Number(code)] || ''
export const serverError = code => Number.isInteger(code) && code >= 50000000 && code <= 59999999
export const apiBackoff = attempt => 1000 * 2 ** Math.min(attempt, 5) + Math.floor(Math.random() * 251)
export const groupAbsent = code => [11293, 11255, 40011026, 40011028, 40034101, 40054003, 40163001].includes(code)
export const friendAbsent = code => [40011028, 40054004, 40181001, 40184001].includes(code)
export const privateVeto = code => [40034035, 40034102, 40054013].includes(code)
export const dayEnd = at => Math.floor((at + 28800000) / 86400000 + 1) * 86400000 - 28800000

// Only known equivalent code pairs can authorize changing stored relationships.
// Preserve the entire original response (including nested pending states).
const equivalents = new Map([[11255, [40011028]], [11293, [40011026, 40034101, 40054003, 40163001]],
  [11703, [40011030]], [11244, [40011027]], [11253, [40012010]], [11298, [40023002]]])
export function finalApiCode (response, target) {
  return finalApiError(response, target)?.code || 0
}

// An echoed batch must identify the same set of users, regardless of spelling
// or order. Check every supplied alias, including a mute operation's members.
export function matchesMemberTarget (item, group, expected) {
  const ids = row => [row?.member_openid, row?.user_openid, row?.openid].filter(id => id != null)
  const identity = row => {
    if (row?.group_openid != null && row.group_openid !== group) return
    const values = ids(row), first = values[0]
    if (typeof first === 'string' && values.every(id => typeof id === 'string' && id.toUpperCase() === first.toUpperCase())) return first.toUpperCase()
  }
  if (item.group_openid != null && item.group_openid !== group) return false
  if (ids(item).length && (expected.size !== 1 || !expected.has(identity(item)))) return false
  for (const field of ['member_openids', 'members']) {
    const rows = item[field]
    if (rows == null) continue
    if (!Array.isArray(rows) || rows.length !== expected.size) return false
    const actual = new Set(rows.map(row => field === 'members' ? identity(row) : typeof row === 'string' && row.toUpperCase()))
    if (actual.size !== expected.size || [...actual].some(id => !expected.has(id))) return false
  }
  return true
}

// A legacy text-only rejection may have no numeric code. Keep it distinct
// from an unconfirmed or conflicting response for scheduled recalls.
export function finalApiError (response, { group, user, member, channel, guild, messageId, matchesTarget, groupOperation = false } = {}) {
  let body = response?.data
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    try { body = JSON.parse(body) } catch { return }
  }
  if (!body) return
  const code = apiCode(body)
  if (groupOperation && response.status === 429 && Number(body.code) === 100017 && [40011003, 40023001].includes(code)) body = { ...body, code }
  if (equivalents.get(Number(body.code))?.includes(Number(body.err_code))) body = { ...body, code }
  const same = (given, expected) => given == null || !expected || (typeof given === 'string' && given.toUpperCase() === expected.toUpperCase())
  const members = member && new Set([member.toUpperCase()])
  return isFinalQQBotError({ status: response.status, data: body }, code, item =>
    !item.audit_id && !item.message_audit && !item.id && (!item.message_id || item.message_id === messageId) &&
    (!messageId || item.msg_id == null || item.msg_id === messageId) &&
    (!(group || user) || (item.channel_id == null && item.guild_id == null)) && (!user || item.group_openid == null) &&
    (!channel || item.channel_id == null || item.channel_id === channel) && (!guild || item.guild_id == null || item.guild_id === guild) &&
    (!matchesTarget || matchesTarget(item)) &&
    (!group || item.group_openid == null || item.group_openid === group) && same(item.user_openid, user) && same(item.openid, user) &&
    (!members || matchesMemberTarget(item, group, members)), Boolean(messageId), groupOperation) ? { code } : undefined
}

function category (code) {
  if ([40034105, 40034146].includes(code)) return '群聊主动消息'
  if (privateVeto(code) || code === 40034145) return '单聊主动消息'
  if ([40034120, 304023, 304024].includes(code)) return '消息审核'
  if (serverError(code)) return '服务端内部错误'
  if (legacy[code]) return '兼容错误码'
  if (!apiMeaning(code)) return '未收录'
  const section = Math.floor(code / 1000)
  if ([40064, 40061, 40062].includes(section)) return '消息撤回'
  if ([40083, 40093].includes(section)) return '文件与富媒体'
  if ([40103, 40104].includes(section)) return '群成员与审批'
  if ([40181, 40184].includes(section)) return '好友资料'
  if ([40034, 40054, 40073, 40111, 40113].includes(section)) return '消息收发'
  if (section >= 40121 || section === 40022) return '频道与私信'
  return '请求与鉴权'
}

export function apiAdvice (code) {
  if (serverError(code)) return '服务端异常，可有限退避重试；发送结果未知时不要重复发送。'
  if ([11244, 40011027].includes(code)) return '刷新访问凭证后重试一次。'
  if ([304023, 304024, 40034120].includes(code)) return '已提交审核，等待审核通知，不要重发。'
  if (code === 40073003) return '消息已发送，请单独核对群待办，不要重发消息。'
  if (code === 40034105) return '先复核群状态；请群主或管理员在机器人资料卡开启主动发言，或使用有效被动回复。'
  if ([40034145, 40034146].includes(code)) return '今日主动发送已达上限，等待次日或使用有效被动回复。'
  if (privateVeto(code)) return '请用户在机器人资料卡中重新开启主动消息推送。'
  if (friendAbsent(code) || groupAbsent(code)) return '核实目标及当前关系，待关系恢复后再发送。'
  if ([40103001, 40104001].includes(code)) return '请核对目标成员是否已离群。'
  if ([40064008, 40103012].includes(code)) return '请群主核对机器人管理员权限及对应授权。'
  if ([40034005, 40034024, 40034025, 40034026, 40034027, 40034031, 40034036, 40034128].includes(code)) return '请使用新的有效消息或事件重新发起。'
  if ([11253, 40012010].includes(code)) return '请在开放平台检查应用接口权限。'
  return '核对请求参数及当前业务状态，必要时提供 trace_id 排查。'
}

export function describeApiCode (code) {
  const meaning = apiMeaning(code)
  const retry = serverError(code) ? '有限退避' : [11244, 40011027].includes(code) ? '刷新凭证一次' : '不直接重试'
  return `错误码：${code}\n分类：${category(code)}\n含义：${meaning || '当前错误码表未收录'}\n重试建议：${retry}\n处理建议：${apiAdvice(code)}`
}
