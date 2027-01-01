import { confirmedQQBotData } from './officialAck.js'
import { privateErrorContext } from './errorLog.js'

export function announcementError (error) {
  const code = Number(error?.code)
  if ([11253, 40012010].includes(code)) return { reason: '当前机器人未开通群公告接口', stop: true }
  if (error?.status === 429 || [100017, 40011003, 40023001].includes(code)) return { reason: '查询过于频繁，已触发接口限频', stop: true }
  if (error?.status === 401 || [11244, 40011027].includes(code)) return { reason: '账号认证失效', stop: true }
  if (error?.code === 'QQBOT_ANNOUNCES_CURSOR') return { reason: '官方返回重复游标' }
  if (error?.code === 'QQBOT_ANNOUNCES_INVALID') return { reason: '未收到有效公告列表' }
  if (['ETIMEDOUT', 'ECONNABORTED'].includes(error?.code) || error?.name === 'TimeoutError') return { reason: '查询超时' }
  return { reason: error?.message?.startsWith('查询群公告失败') ? error.message : '查询失败，请稍后重试' }
}

export function validateAnnouncementPage (data, group) {
  if (!data || (data.group_openid !== undefined && data.group_openid !== group) ||
    !Array.isArray(data.announces) || !data.announces.every(row => row && typeof row === 'object' && !Array.isArray(row)) ||
    typeof data.next_cursor !== 'string') throw Object.assign(new Error('未收到有效公告列表'), { code: 'QQBOT_ANNOUNCES_INVALID' })
}

export async function queryGroupAnnouncements (group, options = {}, request, log) {
  const { cursor = '', limit = 10 } = options || {}
  if (!/^[a-f\d]{32}$/i.test(group) || !options || typeof options !== 'object' || Array.isArray(options) ||
    typeof cursor !== 'string' || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new TypeError('群公告需要有效的群 OpenID、字符串游标和 1～50 的整数条数')
  }
  let response
  try {
    response = await request(`announces?${new URLSearchParams({ cursor, limit })}`)
    const data = response?.data
    if (!confirmedQQBotData(response)) throw Object.assign(new Error('未收到有效公告列表'), { code: 'QQBOT_ANNOUNCES_INVALID' })
    validateAnnouncementPage(data, group)
    log(`[查询群公告] ${group} ${cursor ? '续页' : '首页'} 返回 ${data.announces.length} 条，${data.next_cursor ? '有后续游标' : '已到末页'}`)
    return data
  } catch (error) {
    response ||= privateErrorContext(error).response
    const status = response?.status || error.status
    const code = [response?.data?.err_code, error.err_code, response?.data?.code, error.code].find(n => /^[1-9]\d*$/.test(n))
    const errorCode = code || error.code || 'QQBOT_ANNOUNCES'
    const { reason } = announcementError({ code: errorCode, status, name: error.name })
    const message = `查询群公告失败${status ? ` HTTP ${status}` : ''}${code ? ` (${code})` : ''}，${reason}`
    log(`[查询群公告] ${group} ${message}`)
    throw Object.assign(new Error(message), { code: code || 'QQBOT_ANNOUNCES', status })
  }
}
