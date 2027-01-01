import { confirmedQQBotData, confirmedQQBotSessionToken } from './officialAck.js'

export function matchesQQBotGatewayError (error, code, pattern) {
  const bodies = [error?.response?.data, error?.data, error].filter(body => body != null)
  const matches = typeof code === 'function' ? code : value => value === code
  // The SDK can repeat a legacy code in the wrapper and its message. Resolve
  // the official detail first so conflicting fields select only one policy.
  const detail = bodies.map(body => Number(body.err_code)).find(value => Number.isSafeInteger(value) && value > 0)
  if (detail) return matches(detail)
  return bodies.some(body => matches(Number(body.code)) ||
    [body.message, body.msg, body].some(text => typeof text === 'string' && pattern.test(text))
  )
}

export const isQQBotReadOnlyError = data => matchesQQBotGatewayError(data, 11300, /code\(11300\)|link type check failed/i)
export function isQQBotGatewayUnavailable (error) {
  // A terminal action requires the most specific code. The SDK sometimes
  // repeats an older, unrelated code in the error text.
  const bodies = [error?.response?.data, error?.data, error].filter(Boolean)
  for (const field of ['err_code', 'code']) {
    for (const body of bodies) {
      const code = Number(body[field])
      if (Number.isSafeInteger(code) && code > 0) return [11265, 40012008, 100007].includes(code)
    }
  }
  return bodies.some(body => [body.message, body.msg, body].some(text =>
    typeof text === 'string' && /code\((?:11265|40012008|100007)\)/i.test(text)))
}
export const isQQBotGatewaySuccess = response => confirmedQQBotData(response) && !isQQBotReadOnlyError(response.data)

export function isQQBotTokenExpiredError (data) {
  const body = data?.response?.data || data?.data || data || {}
  const detail = [body.err_code, data?.data?.err_code, data?.err_code].map(Number).find(value => Number.isSafeInteger(value) && value > 0)
  if (detail) return detail === 11244 || (detail === 40011027 && (!Number(body.code) || [11244, 40011027].includes(Number(body.code))))
  const message = String(body?.message || body?.msg || data?.message || data?.msg || data || '')
  return [body.code, data?.code].some(code => [11244, 40011027].includes(Number(code))) || /code\(11244\)/i.test(message)
}

// Read-only REST access for offline/configured accounts. This must never start
// an SDK or a WebSocket, and must not mutate lifecycle/reconnect state.
export function createWsQuotaReader ({ request, now = Date.now }) {
  const queries = new Map()
  const tokens = new Map()
  return async function read ({ id, appid, secret, endpoints, headers = {}, accessToken, tokenExpireTime, onTokenRejected, onUnavailable, fresh = false, signal, routeSignal, checkCurrent }) {
    const check = () => { signal?.throwIfAborted(); checkCurrent?.() }
    check()
    // A command-owned request must never borrow or become someone else's flight.
    const guarded = Boolean(signal || checkCurrent || onUnavailable)
    const previous = queries.get(id)
    const same = !previous?.routeSignal?.aborted && previous?.appid === appid && previous?.secret === secret && previous?.base === endpoints.apiBase && previous?.tokenUrl === endpoints.tokenUrl
    if (!guarded && same && previous.pending) {
      const result = await previous.pending
      // A login can change during a shared read. Each caller owns its own
      // SDK cache and must apply a matching rejection before observing quota.
      const saved = tokens.get(appid)
      if (accessToken && saved?.secret === secret && saved?.url === endpoints.tokenUrl && saved?.rejectedExternal === accessToken) onTokenRejected?.()
      return result
    }
    const unexpired = value => value && value.at + value.data.session_start_limit.reset_after > now()
    if (!fresh && same && now() - previous.attemptAt < 15000) {
      if (!previous.value) return null
      if (unexpired(previous.value)) return { ...previous.value, cached: true, failed: previous.failed }
    }
    const entry = { appid, secret, routeSignal, base: endpoints.apiBase, tokenUrl: endpoints.tokenUrl, value: same && unexpired(previous.value) ? previous.value : null, attemptAt: now() }
    if (!guarded) queries.set(id, entry)
    let saved = tokens.get(appid)
    if (!saved || saved.secret !== secret || saved.url !== endpoints.tokenUrl) {
      saved = { secret, url: endpoints.tokenUrl, until: 0 }
      tokens.set(appid, saved)
    }
    const getToken = () => {
      check()
      if (saved.token && saved.until > now()) return saved.token
      const fetchToken = () => request.post(endpoints.tokenUrl, { appId: appid, clientSecret: secret }, { headers, timeout: 5000, signal }).then(response => {
        check()
        if (isQQBotGatewayUnavailable(response)) throw Object.assign(new Error('当前机器人不可用'), { response })
        if (!confirmedQQBotSessionToken(response)) throw new Error('查询WS配额：获取访问凭证失败')
        saved.token = response.data.access_token
        const seconds = Number(response.data.expires_in)
        saved.until = now() + (seconds - Math.min(60, seconds / 10)) * 1000
        return saved.token
      })
      if (onUnavailable) return fetchToken()
      if (guarded) return saved.pending || fetchToken()
      return saved.pending ||= fetchToken().finally(() => { saved.pending = null })
    }
    const readGateway = async token => {
      check()
      entry.requestedAt = now()
      const response = await request.get(`${endpoints.apiBase}/gateway/bot`, {
        timeout: 5000, signal,
        headers: { ...headers, Authorization: `QQBot ${token}`, 'X-Union-Appid': appid }
      })
      if (isQQBotGatewayUnavailable(response)) throw Object.assign(new Error('当前机器人不可用'), { response })
      check()
      if (isQQBotTokenExpiredError(response)) throw Object.assign(new Error('查询WS配额：访问凭证被拒绝'), { code: 11244 })
      if (!isQQBotGatewaySuccess(response)) throw new Error('查询WS配额：网关响应未确认成功')
      return response
    }
    const invalidate = token => {
      check()
      if (token === accessToken) {
        saved.rejectedExternal = token
        onTokenRejected?.()
      }
      if (token === saved.token) saved.until = 0
    }
    entry.pending = Promise.resolve().then(async () => {
      check()
      if (accessToken && accessToken === saved.rejectedExternal) onTokenRejected?.()
      let token = accessToken && accessToken !== saved.rejectedExternal && tokenExpireTime > now() ? accessToken : await getToken()
      let response
      try {
        response = await readGateway(token)
      } catch (error) {
        if (isQQBotGatewayUnavailable(error)) throw error
        if (!isQQBotTokenExpiredError(error)) throw error
        invalidate(token)
        token = await getToken()
        try { response = await readGateway(token) } catch (retryError) {
          if (isQQBotTokenExpiredError(retryError)) invalidate(token)
          throw retryError
        }
      }
      const limit = response.data?.session_start_limit
      if (!limit || !Number.isSafeInteger(limit.remaining) || limit.remaining < 0 ||
          !Number.isSafeInteger(limit.total) || limit.total < limit.remaining ||
          !Number.isSafeInteger(limit.reset_after) || limit.reset_after < 0 ||
          !Number.isSafeInteger(limit.max_concurrency) || limit.max_concurrency < 1) throw new Error('查询WS配额：网关未返回有效Session配额')
      entry.value = { data: response.data, at: now(), requestedAt: entry.requestedAt, cached: false }
      return entry.value
    }).catch(error => {
      check()
      if (isQQBotGatewayUnavailable(error)) {
        entry.value = null
        onUnavailable?.()
        return null
      }
      entry.failed = true
      if (unexpired(entry.value)) return { ...entry.value, cached: true, failed: true }
      return null
    }).finally(() => { entry.pending = null })
    return entry.pending
  }
}
