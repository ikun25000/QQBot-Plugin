import { attachErrorContext, normalizeError, protectError, privateErrorContext } from './errorLog.js'
import { apiMeaning, finalApiCode, matchesMemberTarget } from './apiErrorPolicy.js'
import { confirmedQQBotData } from './officialAck.js'

const isOpenid = value => /^[a-f0-9]{32}$/i.test(value)
function uniqueMembers (ids) {
  const members = new Map()
  for (const id of ids) {
    const key = id.toUpperCase()
    if (!members.has(key)) members.set(key, id)
  }
  return members
}

// Every reported list describes the same batch. A missing list gives no
// evidence, and differing lists cannot establish which members were blocked.
function blacklistFailures (response, members) {
  let failures
  const consistent = confirmedQQBotData(response, false, row => {
    const ids = row.add_to_member_blacklist_fail_openids
    if (ids === undefined) return true
    if (!Array.isArray(ids) || Array.from(ids).some(id => typeof id !== 'string' || !members.has(id.toUpperCase()))) return false
    const current = uniqueMembers(ids)
    failures ??= current
    return failures.size === current.size && [...current.keys()].every(id => failures.has(id))
  })
  return consistent && failures ? [...failures.values()] : null
}
const failure = (code, message) => Object.assign(new Error(message), { code })
const stripNamespace = (value, selfId, sep) => {
  const prefix = selfId && sep ? `${selfId}${sep}` : ''
  return prefix && value.startsWith(prefix) ? value.slice(prefix.length) : value
}

// A virtual number is not an OpenID. Resolve only recorded, unambiguous IDs,
// never reverse the lossy virtual-ID algorithm or guess another Bot's prefix.
export function resolveGroupMemberId (selfId, value, { sep = ':', findVirtualOpenids = () => [], legacyId = () => '' } = {}) {
  if (!['string', 'number', 'bigint'].includes(typeof value) || (typeof value === 'number' && !Number.isSafeInteger(value))) {
    throw failure('QQBOT_MEMBER_ID_INVALID', '成员ID无效，请传完整OpenID或有记录的虚拟ID；长数字请使用字符串')
  }
  let text = String(value).trim()
  if (isOpenid(text)) return text
  text = stripNamespace(text, String(selfId), sep)
  if (isOpenid(text)) return text
  if (!/^\d+$/.test(text)) throw failure('QQBOT_MEMBER_ID_INVALID', '成员ID无效，请传当前机器人的完整OpenID或有记录的虚拟ID')
  const matches = [...uniqueMembers(findVirtualOpenids(text).filter(id => typeof id === 'string' && isOpenid(id))).values()]
  if (matches.length > 1) throw failure('QQBOT_MEMBER_ID_AMBIGUOUS', '虚拟ID对应多个成员，请改用完整OpenID')
  if (matches.length === 1) return matches[0]
  const mapped = String(legacyId(text) || '')
  const raw = stripNamespace(mapped, String(selfId), sep)
  if (isOpenid(raw)) return raw
  throw failure('QQBOT_MEMBER_ID_NOT_FOUND', '未找到该虚拟ID的成员记录，请先记录对应成员或使用完整OpenID')
}

export function groupMemberRole (value = '') {
  return ['owner', 'admin', 'member'].includes(value) ? value : 'member'
}

export function createGroupMemberOperations ({ context, resolveMember, schedule, bindMutation, captureRemoval, onRemoved = () => {}, reportError = (id, error) => error, secrets = () => [] }) {
  const reconcile = async (id, group, members, ctx, snapshot, current, response) => {
    if (!snapshot || !current() || members.length !== 1 || ![40103001, 40104001].includes(finalApiCode(response, { group, member: members[0] }))) return
    try {
      await onRemoved(id, group, members, ctx, snapshot, current)
      globalThis.Bot?.makeLog?.('info', `[群成员复核] 群 ${group} 成员 ${members[0]} 已不在群内`, id)
    } catch (error) { reportError(id, error) }
  }
  return {
    async observeMember (id, group, member, current, request, mutation = false) {
      const ctx = context(id)
      if (!ctx || !current()) throw failure('QQBOT_GROUP_CHANGED', '群成员状态已变化')
      const members = [member], snapshot = captureRemoval?.(id, group, members, ctx)
      let response
      try {
        response = await request()
        const code = mutation && finalApiCode(response)
        if (code && apiMeaning(code)) throw attachErrorContext(new Error(apiMeaning(code)), response.config, response, secrets(id))
        return response
      } catch (error) {
        response = privateErrorContext(error).response || error.response
        const code = mutation && finalApiCode(response)
        if (code && apiMeaning(code) && !error.message?.includes(apiMeaning(code))) {
          throw attachErrorContext(new Error(`${apiMeaning(code)}：${error.message || code}`), privateErrorContext(error).config, response, secrets(id))
        }
        throw error
      } finally {
        try { await reconcile(id, group, members, ctx, snapshot, current, response) } finally { snapshot?.release?.() }
      }
    },
    async kick (selfId, groupId, userIds, reason, black, submission) {
      const ctx = context(selfId)
      if (!ctx) throw failure('QQBOT_BOT_UNAVAILABLE', '机器人不可用')
      const suppliedGroup = String(groupId || '').trim()
      const group = isOpenid(suppliedGroup) ? suppliedGroup : stripNamespace(suppliedGroup, String(selfId), ctx.sep || ':')
      if (!isOpenid(group)) throw failure('QQBOT_GROUP_ID_INVALID', '缺少有效群OpenID')
      const input = Array.isArray(userIds) ? userIds : [userIds]
      if (!input.length) throw failure('QQBOT_MEMBER_ID_INVALID', '至少需要一个成员ID')
      // Validate the whole operation before submitting anything. No chunking
      // or retries: a timeout/500 does not prove a destructive POST failed.
      const byId = uniqueMembers(Array.from(input, value => resolveMember(selfId, value)))
      const members = [...byId.values()]
      if (members.length > 20) throw failure('QQBOT_MEMBER_LIMIT', '单次最多移除20个成员')
      const blacklist = black === true || black === 1
      const body = { member_openids: members }
      if (blacklist) body.add_to_member_blacklist = true
      const path = `/v2/groups/${group}/batch_remove_members`
      const mutation = bindMutation?.(selfId, group)
      if (submission) {
        if (!mutation) throw failure('QQBOT_GROUP_NOT_SENT', '无法执行移除成员复核')
        Object.assign(submission.target, { member_openids: members, black: blacklist })
      }
      let snapshot
      const beforeSend = () => {
        if (submission) { snapshot?.release?.(); snapshot = undefined }
        snapshot ??= captureRemoval?.(selfId, group, members, ctx)
      }
      try {
        const response = await schedule(selfId, group, async () => {
          const latest = context(selfId)
          if (!latest || latest.identity !== ctx.identity || latest.generation !== ctx.generation || latest.signal !== ctx.signal || ctx.signal?.aborted) {
            throw failure('QQBOT_GROUP_CHANGED', '机器人运行状态已变更，请重新操作')
          }
          if (mutation) return mutation.post(path, body, beforeSend, submission)
          beforeSend()
          return ctx.request.post(path, body)
        })
        const data = response?.data
        const error = message => attachErrorContext(new Error(message), response?.config || { method: 'post', url: path }, response, secrets(selfId))
        if (data?.group_openid !== undefined && data.group_openid !== group) {
          throw error('群成员移除响应所属群不一致，结果未确认，请核对群成员列表')
        }
        if (!confirmedQQBotData(response, false, row => matchesMemberTarget(row, group, byId) &&
          (row.remove_members_result === undefined || row.remove_members_result === 'success')) || data.remove_members_result !== 'success') {
          throw error(data?.message || data?.msg || '群成员移除响应未确认成功')
        }
        // Removal is complete even when blacklisting is partial or unknown.
        try { if (!mutation || mutation.current()) await onRemoved(selfId, group, members, ctx, snapshot, mutation?.current) } catch (error) { reportError(selfId, error) }
        if (!blacklist) return true
        const failed = blacklistFailures(response, byId)
        if (!failed) {
          const unknown = error('踢出成功，拉黑结果未确认；请勿自动重试踢人')
          unknown.code = 'QQBOT_BLACKLIST_UNKNOWN'
          throw unknown
        }
        return failed.length ? failed : true
      } catch (error) {
        const response = privateErrorContext(error).response || error.response
        await reconcile(selfId, group, members, ctx, snapshot, mutation?.current || (() => context(selfId)?.identity === ctx.identity), response)
        const safe = protectError(reportError(selfId, error, { source: 'api', method: 'POST', path }) || error, secrets(selfId))
        const record = normalizeError(selfId, safe, {}, secrets(selfId))
        const meaning = apiMeaning(finalApiCode(response))
        if (meaning && !safe.message.includes(meaning)) safe.message = `${meaning}：${safe.message}`
        for (const key of ['status', 'code', 'err_code', 'trace_id']) {
          if ((safe[key] == null || safe[key] === '') && record[key] !== '') safe[key] = record[key]
        }
        throw protectError(safe, secrets(selfId))
      } finally {
        snapshot?.release?.()
      }
    }
  }
}
