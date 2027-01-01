import { errorEndpoint, hasQQBotBusinessError } from './errorLog.js'
import { confirmedQQBotData, confirmedQQBotMutation, confirmedQQBotProfile, confirmedQQBotSessionToken, pendingQQBotStatus, unsettledQQBotEnvelope } from './officialAck.js'
import { hasQQBotMessageId, isQQBotMessagePost, qqbotAuditReceipt } from './passiveReplies.js'
import { isQQBotGatewaySuccess, isQQBotReadOnlyError, isQQBotTokenExpiredError } from './wsQuotaReader.js'

const officialHosts = new Set(['api.bot.qq.com', 'bots.qq.com', 'api.sgroup.qq.com', 'sandbox.api.sgroup.qq.com'])
const targetTypes = { groups: 'group', users: 'user', channels: 'channel', dms: 'direct' }
// Unrecognized segments must never become dimensions containing raw IDs.
const routes = new Set(('v2 app getAppAccessToken gateway bot @me groups users channels guilds dms members messages reactions ' +
  'interactions info files upload_prepare upload_part_finish bot_state announces join_request_list approval_join_request ' +
  'restrict_chat_setting batch_remove_members media-images prepare complete delete mute roles permissions pins schedules ' +
  'threads posts replies feeds api_permission demand audio mic online_nums voice_channels setting guides message ' +
  'messages_setting guilds_member mute_members multipart upload_finish').split(' '))

function qqPath (url, baseURL) {
  if (!/^(?:[a-z]+:)?\/\//i.test(url)) {
    if (baseURL && !qqPath(baseURL)) return
    return `/${url.replace(/^\//, '').split(/[?#]/)[0]}`
  }
  let parsed = new URL(url, 'https://invalid.local')
  if (parsed.pathname === '/proxy' && parsed.searchParams.has('url')) parsed = new URL(parsed.searchParams.get('url'))
  if (officialHosts.has(parsed.hostname)) return parsed.pathname
}

export function callRoute (request) {
  const method = String(request.method || 'get').toUpperCase()
  if (!/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) return
  if (!request.url || (request._qqbotFileStage && method === 'PUT')) return
  const url = qqPath(request.url, request.baseURL)
  if (!url) return
  const message = isQQBotMessagePost({ url, method })
  const match = /^\/(?:v2\/)?(groups|users|channels|dms)\/([^/]+)/.exec(url)
  const path = errorEndpoint(url).replace(/\/interactions\/[^/]+/, '/interactions/{interaction_id}')
    .split('/').map(part => !part || routes.has(part) || /^\{(?:[a-z]+_id|(?:group|user|member)_openid)\}$/.test(part) ? part : '{id}').join('/')
  return { method, path, message, type: match && targetTypes[match[1]], target: match && decodeURIComponent(match[2]) }
}

// The Axios transport runs before transforms, error redaction and SDK fallbacks.
export function callOutcome (route, response) {
  if (!response) return { state: 'pending' }
  let { status, data } = response
  if (typeof data === 'string' || Buffer.isBuffer(data)) {
    try { data = JSON.parse(String(data)) } catch {}
  }
  response = { status, data }
  const { message, method, path, target, type } = route
  const audit = message && qqbotAuditReceipt(data)
  if (audit) return { state: 'pending', auditId: audit.audit_id }
  let pending = false
  const stack = [data], seen = new Set()
  while (stack.length) {
    const row = stack.pop()
    if (!row || typeof row !== 'object' || seen.has(row)) continue
    seen.add(row)
    const reviewing = message && [row.code, row.err_code].some(code => [304023, 304024, 40034120].includes(Number(code)))
    if (!reviewing && (hasQQBotBusinessError(row) || row.ok === false || row.success === false ||
      /^(?:error|failed|failure|rejected|[45]\d\d)$/i.test(row.status) || row.remove_members_result === 'failed')) return { state: 'error' }
    pending ||= reviewing || unsettledQQBotEnvelope(row) || pendingQQBotStatus(row.status)
    stack.push(row.data, row.result)
  }
  if (pending || status === 202) return { state: 'pending' }
  if (status >= 400 || isQQBotTokenExpiredError(data) || (path === '/gateway/bot' && isQQBotReadOnlyError(data))) return { state: 'error' }
  const final = () => {
    if (message) return (status === 200 || status === 201) && hasQQBotMessageId(data)
    if (path === '/app/getAppAccessToken') return confirmedQQBotSessionToken(response)
    if (path === '/gateway/bot') return isQQBotGatewaySuccess(response) && !!data.url
    if (path === '/users/@me') return confirmedQQBotProfile(response) && !!(data.id || data.robot_uin)
    if (method === 'DELETE' || (method === 'POST' && (path.endsWith('/restrict_chat_setting') || path.includes('/approval_join_request/')))) return confirmedQQBotMutation(response)
    if (path.startsWith('/interactions/')) return status === 200 && confirmedQQBotMutation(response)
    if (path.endsWith('/upload_part_finish') && confirmedQQBotMutation(response)) return true
    if (method === 'GET' && status === 200 && Array.isArray(data)) return true
    if (!confirmedQQBotData(response, method === 'POST', row => type !== 'group' || !row.group_openid || row.group_openid === target)) return false
    if (path.endsWith('/files')) return typeof data.file_info === 'string' && data.file_info.trim()
    if (path.endsWith('/upload_prepare')) return !!data.upload_id
    if (path.endsWith('/announces')) return Array.isArray(data.announces) && typeof data.next_cursor === 'string'
    if (path.endsWith('/batch_remove_members')) return data.remove_members_result === 'success'
    return true
  }
  return { state: final() ? 'success' : 'pending' }
}

const installed = new WeakSet()

// Wrap only a private client's innermost adapter. Guards, queues and token
// refreshes all resolve this adapter *after* deciding whether to dispatch.
export function installCallTransport (client, getAdapter, store, owner) {
  if (installed.has(client)) return
  const adapter = client.defaults.adapter
  client.defaults.adapter = function (request) {
    const send = getAdapter(adapter, request)
    let route, scope, time
    try {
      scope = owner(request)
      if (scope && !request.signal?.aborted) {
        time = store.now()
        route = callRoute(request)
      }
    } catch {}
    if (!route) return send(request)
    const result = send(request)
    let finish
    try { finish = store.begin(scope, route, time) } catch { return result }
    const observe = response => {
      // Even an unexpected, unreadable envelope leaves the dispatch pending.
      try { finish(callOutcome(route, response)) } catch {}
    }
    return Promise.resolve(result).then(response => {
      observe(response)
      return response
    }, error => {
      observe(error?.response)
      throw error
    })
  }
  installed.add(client)
}
