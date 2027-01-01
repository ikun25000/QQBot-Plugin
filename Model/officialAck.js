// Pending evidence takes precedence even when another field looks final.
export function unsettledQQBotEnvelope (body) {
  return body?.pending === true || body?.unconfirmed === true || body?.auditing === true ||
    !!body?.audit_id || !!body?.message_audit || pendingQQBotStatus(body?.audit_status) ||
    [body?.id, body?.message_id, body?.msg_id].some(id => typeof id === 'string' && id.trimStart().startsWith('msg_auditid_'))
}

function successfulEnvelope (body, allowCreated) {
  return !!body && typeof body === 'object' && !Array.isArray(body) && !unsettledQQBotEnvelope(body) &&
    (body.ok === undefined || body.ok === true) &&
    (body.success === undefined || body.success === true) &&
    [body.code, body.err_code].every(code => code == null || code === 0 || code === '0') &&
    (body.status == null || (['string', 'number'].includes(typeof body.status) &&
      (/^(?:ok|success|200|0)$/i.test(String(body.status).trim()) || (allowCreated && String(body.status) === '201'))))
}

// A data-bearing result must be final even if a failed response echoes a list or ID.
export function confirmedQQBotData (response, allowCreated = false, matchesTarget) {
  return (response?.status === 200 || (allowCreated && response?.status === 201)) &&
    response.data != null && validEnvelopes([response.data], item => successfulEnvelope(item, allowCreated) && (!matchesTarget || matchesTarget(item)))
}

// Only explicit, consistent business errors can change local relationship or inventory state.
export function isFinalQQBotError (response, code, matchesTarget = () => true, recall = false, groupOperation = false) {
  const body = response?.data
  const explicit = groupOperation && [409, 429].includes(response.status)
  const recallStatus = recall && [410, 422].includes(response.status)
  if (!body || (!explicit && !recallStatus && ![undefined, 200, 400, 401, 403, 404].includes(response.status))) return false
  const matches = value => value === code || value === String(code)
  const matchesStatus = value => value == null || /^(?:error|failed|failure|rejected)$/i.test(String(value).trim()) ||
    (explicit || recallStatus ? String(value) === String(response.status) : /^(?:400|401|403|404)$/.test(String(value).trim()))
  const textOnly = code === 0 && response.status >= 400 && typeof (body.message || body.msg) === 'string'
  return (explicit || textOnly || [body.code, body.err_code].some(matches)) && validEnvelopes([body], item =>
    item && typeof item === 'object' && !Array.isArray(item) && !unsettledQQBotEnvelope(item) &&
    (item.ok === undefined || item.ok === false) &&
    matchesTarget(item) &&
    (item.success === undefined || item.success === false) &&
    matchesStatus(item.status) &&
    (!explicit || ![item.message, item.msg].some(text => /^(?:ok|success)$/i.test(String(text).trim()))) &&
    [item.code, item.err_code].every(value => value == null || ((!explicit || code > 0) && (value === 0 || value === '0' || matches(value)))))
}

export function pendingQQBotStatus (status) {
  return /^(?:pending|auditing|processing|queued|accepted|in_progress|202)$/i.test(String(status ?? '').trim())
}

// The upload handler and the SDK retry interceptor must agree on the entire
// envelope, including errors raised before the upload handler gets control.
export function validQQBotUploadChildren (body) {
  return validEnvelopes([body?.data, body?.result], item => successfulEnvelope(item, true))
}

function validEnvelopes (pending, check) {
  const seen = new Set()
  while (pending.length) {
    const current = pending.pop()
    if (current == null || seen.has(current)) continue
    if (!check(current)) return false
    seen.add(current)
    pending.push(current.data, current.result)
  }
  return true
}

// A QR login can discover a different account from the one receiving the
// command. Resolve all supplied identities before comparing an expected QQ.
export function qqbotProfileIdentity (response, selfId, sdkId) {
  if (!confirmedQQBotData(response)) return null
  const me = response.data
  if (sdkId && me.id !== undefined && me.id !== sdkId) return null
  const ids = new Set()
  if (me.robot_uin !== undefined) {
    if (typeof me.robot_uin !== 'string' && !Number.isSafeInteger(me.robot_uin)) return null
    ids.add(String(me.robot_uin))
  }
  for (const link of [me.share_url, me.profile_url, me.robot_url]) {
    if (!link) continue
    if (typeof link !== 'string' || /[\r\n\t]/.test(link) || link !== link.trim()) return null
    let url
    try { url = new URL(link, link.startsWith('?') ? 'https://q.qq.com/' : undefined) } catch { return null }
    const values = url.searchParams.getAll('robot_uin')
    if (values.length > 1) return null
    if (values.length) ids.add(values[0])
  }
  if (ids.size > 1) return null
  const [robotUin = ''] = ids
  if (ids.size && (!/^[1-9]\d*$/.test(robotUin) || (selfId && robotUin !== String(selfId)))) return null
  return { robotUin }
}

export function confirmedQQBotProfile (response, selfId, sdkId) {
  return !!qqbotProfileIdentity(response, selfId, sdkId)
}

export function confirmedQQBotSessionToken (response) {
  if (!confirmedQQBotData(response)) return false
  const { access_token: token, expires_in: seconds } = response.data
  return typeof token === 'string' && !!token.trim() &&
    (typeof seconds === 'number' || (typeof seconds === 'string' && /^\d+$/.test(seconds))) &&
    Number.isSafeInteger(Number(seconds)) && Number(seconds) > 0 && Number.isSafeInteger(Number(seconds) * 1000)
}

// Only for mutations whose documented success response can be empty. A proxy
// page, a job acknowledgement or metadata alone cannot settle an operation.
export function confirmedQQBotMutation (response) {
  if (!response) return false
  let { status, data } = response
  if (status !== 200 && status !== 204) return false
  if (data === undefined || (status === 204 && data === null)) return true
  if (typeof data === 'string' || Buffer.isBuffer(data)) {
    const text = String(data).trim()
    if (!text) return true
    try { data = JSON.parse(text) } catch { return false }
  }
  const object = value => Object.prototype.toString.call(value) === '[object Object]'
  if (!object(data)) return false
  const entries = Object.entries(data)
  let confirmed = !entries.length
  for (const [key, value] of entries) {
    if (key === 'code' || key === 'err_code') {
      if (value !== 0 && value !== '0') return false
      confirmed = true
    } else if (key === 'success') {
      if (value !== true) return false
      confirmed = true
    } else if (key === 'message' || key === 'msg') {
      if (typeof value !== 'string' || !/^(?:ok|success)?$/i.test(value.trim())) return false
      if (value.trim()) confirmed = true
    } else if (key === 'data') {
      if (value !== null && (!object(value) || Object.keys(value).length)) return false
    } else if (key !== 'trace_id' || typeof value !== 'string') return false
  }
  return confirmed
}
