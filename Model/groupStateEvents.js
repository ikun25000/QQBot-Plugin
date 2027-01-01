import { pendingRobotMembership } from './groupRobotEvents.js'

const subtypes = {
  GROUP_BOT_PERMISSION_CHANGE: 'bot.permission_change',
  GROUP_BOT_PROACTIVE_MSG_CHANGE: 'bot.proactive_msg_change',
  GROUP_BOT_RECV_SCOPE_CHANGE: 'bot.recv_scope_change',
  GROUP_MEMBER_ROLE_CHANGE: 'member.role_change'
}

const fields = ['bot_openid', 'member_openid', 'op_member_openid', 'changes', 'allow_proactive_msg', 'previous_allow_proactive_msg',
  'recv_msg_setting', 'previous_recv_msg_setting', 'member_role', 'previous_member_role', 'admin_permissions']

export function installGroupStateEvents ({ QQEvent, EventParserMap }) {
  // All of these notices share the existing GROUP_AND_C2C_EVENT subscription.
  for (const [name, sub] of Object.entries({ ...subtypes, GROUP_MSG_RECEIVE: 'receive_open', GROUP_MSG_REJECT: 'receive_close' })) {
    const key = QQEvent[name] = `notice.group.${sub}`
    EventParserMap.set(key, function (event, payload) {
      const value = Number(payload.timestamp)
      const time = value > 0 && Number.isFinite(value) ? Math.floor(value > 1e10 ? value / 1000 : value) : Math.floor(Date.now() / 1000)
      const eventId = payload.event_id || payload.id || ''
      const group = payload.group_openid || ''
      const details = Object.fromEntries(fields.filter(k => Object.hasOwn(payload, k)).map(k => [k, payload[k]]))
      return { bot: this, raw: payload, post_type: 'notice', notice_type: 'group', sub_type: sub, event_id: eventId, notice_id: eventId,
        group_id: group, group_openid: group, operator_id: payload.op_member_openid || '', time, _rawTimestamp: payload.timestamp,
        ...details, _qqbotGroupState: details, _qqbotGroupSetting: name }
    })
  }
}

const items = { remove_member: '移除群成员', recall_others_message: '撤回他人消息', at_all_members: '@全体成员' }
const roles = { member: '普通成员', admin: '管理员', owner: '群主' }
const ranges = { all: '全部消息', only_mention: '仅@机器人', mention_and_context: '@机器人及上下文' }
const enabled = b => b === true ? '开启' : b === false ? '关闭' : '未知'
const text = value => String(value || '').replace(/[\r\n\t]/g, ' ').slice(0, 120)
const describe = (names, value) => Object.hasOwn(names, value) ? names[value] : text(value) || '未知'
const changes = (list, field) => Array.isArray(list) && list.length
  ? list.map(item => `${describe(items, item?.permission)}：${enabled(item?.[field])}`).join('，') : '未知'

export function groupStateLog (event, name) {
  const target = (type, id) => {
    if (!id) return '未知'
    const value = text(name(type, id))
    return value ? `${value}(${text(id)})` : text(id)
  }
  const context = `群：${target('group', event.group_openid)} 操作人：${target('user', event.operator_id)}`
  const d = event._qqbotGroupState
  switch (event.sub_type) {
    case 'bot.permission_change': return `[群管理员配置变更] ${context} ${changes(d.changes, 'enabled')}`
    case 'bot.proactive_msg_change': return `[群主动消息开关变更] ${context} ${enabled(d.previous_allow_proactive_msg)} → ${enabled(d.allow_proactive_msg)}`
    case 'bot.recv_scope_change': return `[群接收消息范围变更] ${context} ${describe(ranges, d.previous_recv_msg_setting)} → ${describe(ranges, d.recv_msg_setting)}`
    case 'member.role_change': return `[群成员角色变更] ${context} 目标：${target('user', d.member_openid)} ${describe(roles, d.previous_member_role)} → ${describe(roles, d.member_role)} 管理员配置：${changes(d.admin_permissions, 'group_authorized')}`
    default: return `[群消息接收${event.sub_type === 'receive_open' ? '开启' : '关闭'}] ${context}`
  }
}

// Persist state before marking external business as started. A failed write
// can then use normal Resume without repeating an already dispatched notice.
export async function deliverGroupState ({ id, event, store, proof, current, business, syncMemberRole, emit }) {
  const name = event._qqbotGroupSetting, frame = event._qqbotOriginalEvent
  const group = event.group_openid, delivery = event._qqbotInboundDelivery
  const epoch = store.membershipEpoch(id, group, proof.scope)
  const isCurrent = () => current() && epoch === store.membershipEpoch(id, group, proof.scope)
  let accepted = true
  const prepare = async () => {
    if (!isCurrent() || !group) { accepted = false; return }
    try {
      if (epoch?.pending) {
        await pendingRobotMembership(epoch)
        if (!isCurrent()) { accepted = false; return }
        // A failed membership write leaves the epoch pending until Resume.
        if (epoch.pending) throw new Error('群成员状态尚未保存')
      }
      if (!Object.hasOwn(subtypes, name)) return
      accepted = await store.applyGroupStateEvent(id, group, name, frame?.d || event.raw, { ...proof, isCurrent, replayBusiness: Boolean(business) })
      if (accepted && name === 'GROUP_MEMBER_ROLE_CHANGE' && isCurrent()) await syncMemberRole?.(isCurrent)
    } catch (error) {
      if (delivery) delivery.stage = 'group-state-persistence'
      throw Object.assign(new Error('群状态尚未保存，等待重放', { cause: error }), { code: 'QQBOT_HISTORY_RETRY' })
    }
  }
  const run = () => accepted && isCurrent() && emit()
  if (business) return business(run, prepare)
  await prepare()
  return run()
}
