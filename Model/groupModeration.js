import { createHash } from 'node:crypto'
import { getQQBotJoinApplicant, isQQBotJoinRequestId } from './joinRequestStore.js'
import { createGroupSubmission } from './groupSubmissionGuard.js'
import { groupOperationResult } from './groupOperationReceipt.js'

function requestRevision (scope, row) {
  // The store allocates a new order for a replacement or renewed request.
  // Read receipts and extra metadata on the same application leave it intact.
  const identity = [scope, row.group_openid, row.join_request_id, getQQBotJoinApplicant(row), row.store_order]
  // Keep existing revisions for ordinary applicants across the upgrade.
  if (row.bot_account === true) identity.push('bot')
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

function officialId (flag) {
  if (!isQQBotJoinRequestId(flag)) throw new Error('缺少有效申请 ID')
  return String(flag)
}

export function createGroupModeration ({ selfId, group, scope, checkAccount, store, refreshList, approve, kick, mute, recall, refreshState, log, secrets }) {
  const check = () => {
    checkAccount()
    if (!scope || !/^[a-f\d]{32}$/i.test(group)) throw new Error('无法确认账号环境或群 OpenID')
  }
  async function run (operation, options, work) {
    const submission = createGroupSubmission(operation, selfId, group, options)
    let value, error
    try {
      check()
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('无效群管参数')
      value = await work(submission)
    } catch (err) { error = err }
    const result = groupOperationResult(submission, value, error, secrets())
    const label = { approval: '加群审批', kick: '移除成员', mute: '禁言设置', recall: '撤回消息' }[operation]
    log(`[群管${label}] 群 ${group} 提交 ${result.attempts} 次，${result.targetMatched === false ? '回执目标冲突，' : ''}${result.message}`)
    return result
  }
  return Object.freeze({
    version: 1,
    async getJoinRequest (flag, { refresh = false } = {}) {
      check()
      const id = officialId(flag)
      let row
      if (refresh) {
        const rows = await refreshList()
        check()
        row = rows.find(item => item?.join_request_id === id)
      } else row = store.get(selfId, group, id, scope)
      log(`[群管申请查询] 群 ${group} ${refresh ? '官方' : '本地'}查询${row ? '命中' : '未找到'}，未主动标记已读`)
      if (!row) return null
      return { flag: id, join_request_id: id, sequence: row.store_order, revision: requestRevision(scope, row),
        group_openid: group, member_openid: getQQBotJoinApplicant(row), status: row.status, unread: row.unread === true,
        bot_account: row.bot_account === true, auto_approved: !!row.auto_approved, approval_inflight: !!row.approval_inflight, application_time: row.application_time,
        username: row.username, verify_info: row.verify_info, raw: row.raw }
    },
    approveJoinRequest (flag, options) {
      return run('approval', options, submission => {
        const id = officialId(flag)
        const { approve: accept, reason = '', block = false, expectedRevision, allowBot = false } = options
        if (typeof accept !== 'boolean' || typeof block !== 'boolean' || typeof allowBot !== 'boolean' || typeof reason !== 'string') throw new Error('无效审批参数')
        const initial = store.get(selfId, group, id, scope)
        const expected = expectedRevision === undefined && initial ? requestRevision(scope, initial) : expectedRevision
        submission.bindRequest = row => {
          const revision = requestRevision(scope, row)
          if (expected !== undefined && expected !== revision) {
            throw Object.assign(new Error('申请版本已变更，请重新查看'), { code: 'QQBOT_JOIN_APPROVAL_STALE' })
          }
          const bot = row.bot_account === true
          if (bot && !allowBot) throw Object.assign(new Error('申请人为机器人，请明确确认后再审批'), { code: 'QQBOT_JOIN_BOT_APPLICANT' })
          Object.assign(submission.target, { flag: id, approve: accept, block: !accept && block, bot_account: bot, revision, member_openids: [getQQBotJoinApplicant(row)] })
        }
        return approve(id, accept, reason, block, submission)
      })
    },
    kickMember (members, options = {}) {
      return run('kick', options, submission => {
        const { black = false } = options
        if (typeof black !== 'boolean') throw new Error('拉黑参数应为布尔值')
        return kick(members, black, submission)
      })
    },
    setMemberMuteState (member, options) {
      return run('mute', options, submission => mute(member, options.op, options.until, submission))
    },
    recallMsg (messageId, options = {}) {
      return run('recall', options, submission => {
        if (typeof messageId !== 'string' || !messageId.trim() || messageId.trim() !== messageId || messageId.startsWith('msg_auditid_')) throw new Error('请提供一条有效消息 ID')
        Object.assign(submission.target, { input_message_id: messageId, member_openids: [] })
        return recall(messageId, submission)
      })
    },
    async refreshBotState () {
      check()
      const result = await refreshState()
      check()
      log(`[群管权限刷新] 群 ${group} ${result.ok ? '成功' : '未确认'}，本次${result.received.admin_permissions ? '已取得' : '未取得'}管理员权限列表`)
      return result
    }
  })
}
