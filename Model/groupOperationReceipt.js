import { apiMeaning, finalApiError, matchesMemberTarget, serverError } from './apiErrorPolicy.js'
import { normalizeError } from './errorLog.js'
import { joinIdentityConflict } from './joinRequestStore.js'
import { hasPendingQQBotReceipt } from './passiveReplies.js'

// Capture before Axios transforms the body or an SDK interceptor replaces the
// error. Never expose the response, request config or transport exception.
export function captureGroupResponse (response) {
  if (!response) return
  let data = response.data
  if (typeof data === 'string' || Buffer.isBuffer(data)) {
    const text = String(data).trim()
    try {
      const parsed = JSON.parse(text)
      // A literal JSON null/string is not an empty acknowledgement.
      if (parsed && typeof parsed === 'object') data = parsed
    } catch {}
  } else if (data && typeof data === 'object') data = structuredClone(data)
  return { status: response.status, data, headers: response.headers }
}

function matchTarget (body, group, members, flag, messageId) {
  const expected = new Set(members.map(id => id.toUpperCase()))
  let groupSeen = false, memberSeen = false, flagSeen = flag === undefined
  const pending = [body], seen = new Set()
  while (pending.length) {
    const row = pending.pop()
    if (!row || typeof row !== 'object' || seen.has(row)) continue
    seen.add(row)
    if (joinIdentityConflict(row, group, flag) || !matchesMemberTarget(row, group, expected)) return false
    groupSeen ||= row.group_openid === group || row.groupOpenid === group
    if (messageId) {
      for (const value of [row.message_id, row.msg_id]) {
        if (value === undefined) continue
        if (value !== messageId) return false
        memberSeen = true
      }
      pending.push(row.data, row.result)
      continue
    }
    flagSeen ||= [row.join_request_id, row.joinRequestId, row.flag].some(id => id != null)
    memberSeen ||= row.members != null || row.member_openids != null
    for (const value of [row.member_openid, row.user_openid, row.openid, row.applicant_openid, row.author?.member_openid, row.author?.user_openid]) {
      if (value === undefined) continue
      if (expected.size !== 1 || typeof value !== 'string' || !expected.has(value.toUpperCase())) return false
      memberSeen = true
    }
    pending.push(row.data, row.result)
  }
  return groupSeen && memberSeen && flagSeen ? true : null
}

export function inspectGroupResponse (response, target) {
  const body = response?.data
  const matched = matchTarget(body, target.group_openid, target.member_openids, target.flag, target.message_id)
  const throttleConflict = response?.status === 429 && ([body?.code, body?.err_code].some(value =>
    [11244, 40011027, 120162002, 40103005, 40103007].includes(Number(value))) ||
    [body?.message, body?.msg].some(text => /already agree|code\((?:11244|120162002)\)/i.test(text)))
  const pending = hasPendingQQBotReceipt(body) || throttleConflict
  const reason = { 409: 'conflict', 429: 'too many requests' }[response?.status]
  const plainRefusal = reason && (body == null || (typeof body === 'string' && ['', reason].includes(body.trim().toLowerCase())))
  const rejection = matched !== false && response?.status && !pending &&
    finalApiError(response, { group: target.group_openid, groupOperation: true, messageId: target.message_id,
      matchesTarget: item => item.remove_members_result !== 'success' })
  return { matched, pending, rejected: plainRefusal || (!!rejection && !serverError(rejection.code)) }
}

const labels = { success: '操作成功', partial: '踢出成功，拉黑未全部确认成功', unknown: '操作结果未确认，请在 QQ 核对，避免重复操作',
  cancelled: '提交前复核未通过，已取消操作', not_sent: '请求未发出', rejected: '官方明确拒绝操作' }

export function groupOperationResult (submission, value, error, secrets) {
  const { operation, attempts, response, evidence, cancelled, target } = submission
  const summary = normalizeError('', response ? { response } : error || {}, {}, secrets, false)
  const details = {}
  if (operation === 'recall') {
    details.message_id = target.message_id
    const code = Number(summary.err_code || summary.code)
    if (evidence?.rejected && [40064009, 40064010, 40064011].includes(code)) {
      details.already_recalled = true
      details.recalled_by = code === 40064010 ? 'self' : 'other'
    }
  }
  let outcome = !attempts ? 'not_sent' : evidence?.rejected ? 'rejected' : 'unknown'
  if (cancelled) outcome = 'cancelled'
  else if (operation === 'approval' && value) {
    details.status = value.status
    if (value.localSaved === false) details.localSaved = false
    if (value.status === 'approved' || value.status === 'declined') {
      details.alreadyApproved = value.status === 'approved' && !!value.message
      outcome = (value.status === 'approved') === target.approve ? 'success' : 'rejected'
    } else outcome = value.status === 'unprocessable' ? 'rejected' : 'unknown'
  } else if (operation === 'kick' && (value === true || Array.isArray(value) || error?.code === 'QQBOT_BLACKLIST_UNKNOWN')) {
    details.removed = true
    outcome = value === true ? 'success' : 'partial'
    if (target.black) details.blacklist = error ? { outcome: 'unknown' } : value === true ? { outcome: 'success' }
      : { outcome: value.length === target.member_openids.length ? 'failed' : 'partial', failed: value }
  } else if (value === true) outcome = 'success'
  const refusal = { 429: '官方限流，请稍后再试', 409: '操作与当前状态冲突，请先核对' }
  const message = value?.message || (outcome === 'rejected' && (apiMeaning(summary.err_code || summary.code) || refusal[summary.status])) ||
    (outcome === 'not_sent' && summary.message) || labels[outcome]
  return { operation, outcome, ok: outcome === 'success', dispatched: attempts > 0, attempts,
    targetMatched: evidence?.matched ?? null, finalFailure: outcome === 'rejected',
    resultUnknown: outcome === 'unknown' || details.blacklist?.outcome === 'unknown',
    httpStatus: summary.status || null, code: summary.code, err_code: summary.err_code, trace_id: summary.trace_id, message, ...details }
}
