import { userInfoOpenid } from './userInfoService.js'
import { commandInput } from './commandInput.js'

export function userInfoInline (value, markdown = true) {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ')
  if (!markdown) return text
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[`*_\[\]]/g, '\\$&')
}
export const userPushStatus = state => typeof state?.allow_proactive_msg !== 'boolean' ? '未知' : `${state.allow_proactive_msg ? '允许' : '禁止'}${state.permission_fresh ? '' : '（已过期）'}`
export const userRelationStatus = state => typeof state?.friend !== 'boolean' ? '未确认' : `${state.friend ? '已确认好友' : '无好友关系'}${state.relation_fresh ? '' : '（待复核）'}`

export async function handleUserInfoCommand ({ event, service, reply, button, formatTime, clickable = true, markdown = clickable, isCurrent }) {
  const match = /^#q+bot好友资料(刷新)?(?:\s+(\S+))?$/i.exec(String(event.msg || ''))
  if (!match) return false
  const selfId = event.self_id
  const heading = `>[${selfId}] 好友资料`
  const openid = userInfoOpenid(match[2], selfId, event.bot?.adapter?.sep || ':').toUpperCase()
  if (!openid) {
    await reply([
      heading, '>请填写当前机器人下的用户 OpenID。',
      `>${commandInput('#QQBot好友资料 ', '查询好友资料', clickable)}`,
      `>${commandInput('#QQBot好友资料刷新 ', '强制刷新好友资料', clickable)}`
    ].join('\n'), true)
    return true
  }
  const state = await service.refresh(selfId, openid, { force: Boolean(match[1]), permission: true, isCurrent })
  if (isCurrent?.() === false) return true
  const time = value => value ? formatTime(value) : '未获取'
  const lines = [heading, `>昵称：${userInfoInline(state?.username, markdown) || '未获取'}`, `>OpenID：${openid}`,
    `>好友关系：${userRelationStatus(state)}`, `>主动推送：${userPushStatus(state)}`,
    `>头像：${state?.avatar ? '已获取' : '未获取'}`, `>资料更新：${time(state?.profile_at)}`,
    `>权限更新：${time(state?.permission_at)}`, `>最近查询：${time(state?.checked_at)}`]
  if (state?.proactive_limit?.expires_at > Date.now()) lines.push(`>今日主动消息已达上限，解除时间：${time(state.proactive_limit.expires_at)}`)
  if (state?.delivery_veto) lines.push('>用户已拒收普通主动消息，等待重新授权。')
  if (state?.error) {
    const error = state.error
    const field = value => value == null || value === '' ? '未提供' : value
    lines.push(error.source === 'send' ? '>最近一次私信发送时，官方返回好友关系已失效。' : '>查询未成功，已有资料保留；环境/访问异常不会被当作无好友关系。',
      '```text', `HTTP:${error.status || '未提供'} code:${field(error.code)} err_code:${field(error.err_code)}`,
      String(error.message || '').replace(/```/g, '`\u200b``').slice(0, 500), `trace_id:${error.trace_id || '未提供'}`, '```')
  }
  await reply([lines.join('\n'), button(
    [{ text: '刷新资料', callback: `#QQBot好友资料刷新 ${openid}` }, { text: '私聊发言', callback: `#QQBot查看私聊最近发言 ${openid} 1` }],
    [{ text: '返回好友', callback: '#QQBot查看所有好友 1' }, { text: '查询菜单', callback: '#QQBot用户管理菜单 查询菜单' }]
  )], true)
  return true
}
