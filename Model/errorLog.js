import { inspect } from 'node:util'
import { apiCode, apiMeaning, apiAdvice } from './apiErrorPolicy.js'

const secretKey = /^(?:config|request|response|headers|data|body|cause|socket|agent|sdk|adapter|bot|authorization|cookie|set-cookie|file_info|file_data|upload_id|presigned_url|union[_-]?(?:group[_-]?)?openid|.*(?:token|secret|password|signature|credential|session[_-]?id|private[_-]?key).*)$/i
const hidden = new WeakMap()
const protectedErrors = new WeakMap()
const requestAttempts = new WeakMap()
const errorFields = new Set(['name', 'message', 'stack', 'code', 'err_code', 'status', 'trace_id', 'stage', 'fatal', 'qqbotNotSent', '__CANCEL__', 'isAxiosError'])
const sdkRequestPath = /request\s+"([^"]+)"/i
const diagnosticKeys = 'authorization|cookie|access[_-]?token|auth[_-]?token|client[_-]?secret|app[_-]?secret|session[_-]?id|password|signature|credential|secret|token|file_info|file_data|upload_id|presigned_url|union[_-]?(?:group[_-]?)?openid'
const diagnosticKey = new RegExp(`^(?:${diagnosticKeys})$`, 'i')
const escapedField = new RegExp(String.raw`((?:${diagnosticKeys})\\+["']\s*[:=]\s*)(\\+["']).*?(\2|(?=\r?$))`, 'gim')
const quotedField = new RegExp(String.raw`((?:${diagnosticKeys})["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\\\r\n])*?(?:\2|(?=\r?$))`, 'gim')
const unquotedField = new RegExp(String.raw`((?:${diagnosticKeys})["']?\s*[:=]\s*)(?:\[redacted\]|[^\s,;}\])"']+)`, 'gi')

// Accept only the canonical identity emitted by getQQBotAccountScope. Never
// infer an old record's AppID or environment from the currently connected bot.
export function errorAccountScope (selfId, value) {
  if (typeof value !== 'string' || !value || value.length > 160) return ''
  try {
    const parts = JSON.parse(value)
    if (Array.isArray(parts) && parts.length === 3 && parts[0] === String(selfId) &&
        typeof parts[1] === 'string' && /^[\w.-]{1,80}$/.test(parts[1]) && typeof parts[2] === 'boolean' &&
        JSON.stringify(parts) === value) return value
  } catch {}
  return ''
}

function unchangedError (error, previous) {
  if (Object.getPrototypeOf(error) !== previous.prototype) return false
  const keys = Reflect.ownKeys(error)
  return keys.length === previous.fields.size && keys.every(key => {
    const before = previous.fields.get(key), after = Object.getOwnPropertyDescriptor(error, key)
    return before && ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'].every(field => before[field] === after[field])
  })
}

function rememberError (error, safe, context, secrets) {
  protectedErrors.set(error, {
    ...context, safe, secrets: new Set(secrets), responseValue: error.response,
    prototype: Object.getPrototypeOf(error), fields: new Map(Reflect.ownKeys(error).map(key => [key, Object.getOwnPropertyDescriptor(error, key)]))
  })
}

export function errorTarget (value = '') {
  let path = String(value || '')
  try { if (/^https?:/i.test(path)) path = new URL(path).pathname } catch { return null }
  const match = /^\/v2\/(groups|users)\/([a-f0-9]{32})(?:\/|$)/i.exec(path.split(/[?#]/)[0])
  return match ? { target_type: match[1].toLowerCase() === 'groups' ? 'group' : 'user', target_openid: match[2] } : null
}

function requestSecrets (error) {
  const config = error?.config || error?.response?.config || hidden.get(error)?.config || {}
  const headers = config.headers || {}
  const authorization = headers.Authorization || headers.authorization || headers.get?.('Authorization') || ''
  let body = config.data
  try { if (typeof body === 'string' && body.length < 20000) body = JSON.parse(body) } catch {}
  return [
    authorization, String(authorization).replace(/^(?:QQBot|Bearer)\s+/i, ''),
    requestAttempts.get(config)?.mediaFileInfo, body?.media?.file_info,
    ...Object.entries(body && typeof body === 'object' ? body : {}).filter(([key]) => /secret|token|password|signature|^(?:file_info|upload_id|presigned_url)$/i.test(key)).map(([, value]) => value)
  ].filter(value => typeof value === 'string' && value.length >= 4)
}

export function redactErrorText (value, secrets = []) {
  let text = String(value ?? '')
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[redacted]')
  return text
    .replace(/\b(?:QQBot|Bearer)\s+[A-Za-z0-9._~+\/-]+=*/gi, '[redacted]')
    .replace(escapedField, '$1$2[redacted]$3')
    .replace(quotedField, '$1"[redacted]"')
    .replace(unquotedField, '$1[redacted]')
    .replace(/request\s+"([^"]+)"/gi, (_, path) => `request "${errorEndpoint(path)}"`)
    .replace(/\/dms\/[^/?#\s"'<>]+\/messages(?:\/[^/?#\s"'<>]+)?(?:[?#][^\s"'<>]*)?/g, path => errorEndpoint(path))
    .replace(/https?:(?:\\*\/){2}[^\s"'<>\\]+/gi, url => {
      // Display-link escaping and its JSON serialization both keep the URL query intact.
      try { const parsed = new URL(url.replace(/^(https?):(?:\\*\/){2}/i, '$1://')); return `${parsed.origin}${parsed.pathname}${parsed.search ? '?[redacted]' : ''}` } catch { return '[URL]' }
    })
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u001b]/g, '')
}

export function diagnosticJson (value, secrets = []) {
  return JSON.stringify(value, (key, item) => diagnosticKey.test(key) ? '[redacted]'
    : typeof item === 'string' ? redactErrorText(item, secrets) : item)
}

export function errorEndpoint (value = '') {
  let path = String(value || '')
  try { if (/^https?:/i.test(path)) path = new URL(path).pathname } catch { return '' }
  path = path.split(/[?#]/)[0]
  if (!path.startsWith('/')) return ''
  return path.replace(/\/(groups|users|channels|dms|guilds|messages|members|media-images|approval_join_request)\/([^/]+)/g, (all, type, id) => {
    if (type !== 'dms' && (id === '@me' || ['prepare', 'complete'].includes(id))) return all
    return `/${type}/{${({ groups: 'group_openid', users: 'user_openid', channels: 'channel_id', dms: 'guild_id', guilds: 'guild_id', messages: 'message_id', members: 'member_openid', 'media-images': 'image_id', approval_join_request: 'request_id' })[type]}}`
  }).slice(0, 240)
}

const scalar = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /^[A-Z0-9_.-]{1,80}$/i.test(value) ? value : ''

function sentMessage (config, previous, safe) {
  const endpoint = errorEndpoint(config.url)
  const message = String(config.method || '').toUpperCase() === 'POST' && /\/(?:groups|users|channels|dms)\/\{\w+\}\/messages$/.test(endpoint)
  const fileAttempt = typeof config._qqbotFileStage === 'string'
  let value = previous
  if (message || fileAttempt) {
    let body = config.data
    if (message && Buffer.isBuffer(body) && body.length <= 256 * 1024) body = body.toString()
    if (message && typeof body === 'string' && body.length <= 256 * 1024) { try { body = JSON.parse(body) } catch { body = null } }
    if (message && typeof FormData !== 'undefined' && body instanceof FormData) {
      const form = body
      body = { content: form.get('content'), msg_type: form.get('msg_type'), image: form.has('file_image') }
      for (const key of ['markdown', 'keyboard']) {
        const text = form.get(key)
        if (typeof text === 'string' && text.length <= 256 * 1024) { try { body[key] = JSON.parse(text) } catch {} }
      }
    }
    const markdown = body?.markdown
    const buttons = Array.isArray(body?.keyboard?.content?.rows)
      ? body.keyboard.content.rows.slice(0, 5).flatMap(row => Array.isArray(row?.buttons) ? row.buttons.slice(0, 2).map(button => button?.render_data?.label) : []) : []
    const parameters = Array.isArray(markdown?.params) ? markdown.params.slice(0, 20).flatMap(param => Array.isArray(param?.values) ? param.values.slice(0, 8).filter(text => typeof text === 'string').map(text => text.slice(0, 4000)) : []) : []
    value = {
      kind: fileAttempt ? '文件/媒体' : markdown ? 'Markdown' : body?.media || body?.image ? '媒体' : typeof body?.content === 'string' ? '文本' : '消息',
      type: body?.msg_type,
      text: markdown?.content || (parameters.length ? parameters.join('\n') : body?.content), buttons,
      file: config._qqbotFileName, stage: config._qqbotFileStage
    }
  }
  if (!value || typeof value !== 'object') return null
  const str = (input, limit) => typeof input === 'string' ? safe(input, limit) : ''
  const type = scalar(value.type)
  return {
    kind: str(value.kind, 24), type: /^\d{1,3}$/.test(type) ? type : '', text: str(value.text, 4000),
    buttons: Array.isArray(value.buttons) ? value.buttons.slice(0, 10).map(label => str(label, 100)).filter(Boolean) : [],
    file: str(typeof value.file === 'string' ? value.file.split(/[\\/]/).at(-1) : '', 180), stage: str(value.stage, 32)
  }
}

export function normalizeError (selfId, error = {}, context = {}, secrets = [], captureSent = true) {
  secrets = [...secrets, ...requestSecrets(error)]
  const saved = hidden.get(error)
  const response = saved?.response || error?.response || {}
  const data = response.data || error?.data || {}
  const config = saved?.config || error?.config || error?.response?.config || {}
  const headers = response.headers || error?.headers || {}
  const text = String(data.message || data.msg || error?.message || error || '未知错误')
  const fallbackPath = saved?.path || sdkRequestPath.exec(text)?.[1] || sdkRequestPath.exec(error?.message)?.[1]
  const safe = (value, limit) => redactErrorText(value, secrets).slice(0, limit)
  const safeScalar = value => typeof scalar(value) === 'string' ? safe(scalar(value), 80) : scalar(value)
  const status = Number(response.status ?? error?.status ?? context.status)
  const target = errorTarget(context.path || config.url || fallbackPath) || (
    ['group', 'user'].includes(context.target_type || error?.target_type) && /^[a-f0-9]{32}$/i.test(context.target_openid || error?.target_openid || '')
      ? { target_type: context.target_type || error.target_type, target_openid: context.target_openid || error.target_openid } : null)
  const sent = captureSent ? sentMessage(config, context.sent_message || error?.sent_message, safe) : null
  const accountScope = errorAccountScope(selfId, context.account_scope ?? context.accountScope)
  return {
    self_id: String(selfId || ''), time: Number(context.time) || Date.now(),
    ...(accountScope && { account_scope: accountScope }),
    source: safe(context.source || 'plugin', 40),
    method: safe(context.method || config.method || '', 12).toUpperCase(),
    path: errorEndpoint(context.path || config.url || fallbackPath || ''),
    ...(target ? { ...target, target_name: safe(context.target_name || error?.target_name || '', 200).replace(/[\r\n]/g, ' ') } : {}),
    ...(sent ? { sent_message: sent } : {}),
    status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : '',
    code: safeScalar(data.code ?? error?.code ?? /code\((\d+)\)/i.exec(text)?.[1]),
    err_code: safeScalar(data.err_code ?? error?.err_code),
    trace_id: safe(data.trace_id || data.traceId || error?.trace_id || headers['x-tps-trace-id'] || headers['X-Tps-Trace-Id'] || headers['x-trace-id'] || headers.get?.('x-tps-trace-id') || '', 160),
    message: safe(text, 2000),
    stack: safe(String(error?.stack || '').split('\n').filter((line, index) => index === 0 || /^\s+at /.test(line)).slice(0, 9).join('\n'), 3000)
  }
}

export function errorTime (time) { return new Date(Number(time) + 8 * 3600000).toISOString().replace('T', ' ').replace('Z', ' +08:00') }

export function errorAccountLabel (record) {
  const scope = errorAccountScope(record.self_id, record.account_scope)
  if (!scope) return String(record.self_id)
  const [id, appid, sandbox] = JSON.parse(scope)
  return `${id} AppID:${appid} ${sandbox ? '沙箱' : '正式'}`
}

export function formatError (record, { compact = false, includeSent = false } = {}) {
  const date = errorTime(record.time)
  const code = apiCode(record), meaning = apiMeaning(code)
  const fields = [
    `[${date}] 机器人:${errorAccountLabel(record)}`,
    ...(record.target_openid ? [`${record.target_type === 'group' ? '目标群' : '私聊用户'}:${record.target_name ? `${record.target_name}(${record.target_openid})` : record.target_openid}`] : []),
    `${record.method || '-'} ${record.path || '(非HTTP错误)'} HTTP:${record.status || '未提供'}`,
    `code:${record.code === '' ? '未提供' : record.code} err_code:${record.err_code === '' ? '未提供' : record.err_code}`,
    ...(meaning ? [`平台含义:${meaning}`, ...(!compact ? [`处理建议:${apiAdvice(code)}`] : [])] : []),
    `说明:${String(record.message || '').slice(0, compact ? 240 : 2000)}`,
    `trace_id:${record.trace_id || '未提供'}`
  ]
  if (!compact && record.stack) fields.push(record.stack)
  if (includeSent) {
    const sent = record.sent_message
    if (sent) {
      fields.push(`对应待发消息：${sent.kind || '消息'}${sent.type == null || sent.type === '' ? '' : ` (msg_type=${sent.type})`}`)
      if (sent.text) fields.push(`正文：${sent.text}`)
      if (sent.buttons?.length) fields.push(`按钮：${sent.buttons.join('、')}`)
      if (sent.file) fields.push(`文件：${sent.file}`)
      if (sent.stage) fields.push(`阶段：${sent.stage}`)
    } else fields.push('对应待发消息：未记录或不适用')
  }
  return redactErrorText(fields.join('\n'))
}

// Keep the actual request context private, not enumerable and not serializable.
// Internal cancellation and SDK conversion use privateErrorContext. No config
// property is exposed on the error, including to getter-based logger inspection.
export function protectError (error, secrets = []) {
  if (!error || typeof error !== 'object') return error
  secrets = [...secrets, ...requestSecrets(error)]
  const previous = protectedErrors.get(error)
  const saved = hidden.get(error)
  const exposedConfig = error.config || error.response?.config
  const config = exposedConfig || saved?.config
  const context = {
    config, response: previous && error.response === previous.responseValue ? saved?.response : error.response || saved?.response,
    attempt: exposedConfig ? requestAttempts.get(config) || saved?.attempt : saved?.attempt || requestAttempts.get(config),
    path: saved?.path || (!config?.url ? sdkRequestPath.exec(error.message)?.[1] : undefined)
  }
  if (previous && previous.config === context.config && previous.response === context.response && secrets.every(value => previous.secrets.has(value)) && unchangedError(error, previous)) {
    return previous.safe === error ? error : protectError(previous.safe, secrets)
  }
  hidden.set(error, context)
  const record = normalizeError('', error, {}, secrets, false)
  const summary = Object.fromEntries(['status', 'code', 'err_code', 'trace_id', 'method', 'path'].filter(key => record[key] !== '').map(key => [key, record[key]]))
  try {
    // Native cause, AggregateError.errors and symbol properties are not enumerable.
    for (const key of Reflect.ownKeys(error)) {
      if (!errorFields.has(key)) delete error[key]
      else {
        const value = error[key]
        Object.defineProperty(error, key, { value: typeof value === 'string' ? redactErrorText(value, secrets) : ['number', 'boolean'].includes(typeof value) ? value : undefined, configurable: true, writable: true, enumerable: Object.getOwnPropertyDescriptor(error, key).enumerable })
      }
    }
    const name = redactErrorText(typeof error.name === 'string' ? error.name : 'Error', secrets)
    for (const flag of ['__CANCEL__', 'isAxiosError']) if (error[flag] === true) Object.defineProperty(error, flag, { value: true, configurable: true, writable: true })
    // Custom prototypes may expose inherited config/getters even after own-key
    // cleanup. Keep the name and recovery flags, not a foreign inspection surface.
    Object.setPrototypeOf(error, Error.prototype)
    Object.defineProperty(error, 'name', { value: name, configurable: true, writable: true, enumerable: false })
    const response = context.response
    const safeResponse = response ? Object.freeze({ status: record.status, data: Object.freeze({ message: record.message, code: record.code, err_code: record.err_code, trace_id: record.trace_id }), headers: Object.freeze({ 'x-tps-trace-id': record.trace_id }) }) : undefined
    Object.defineProperty(error, 'response', { value: safeResponse, enumerable: false, configurable: true, writable: true })
    if (typeof error.message === 'string') error.message = redactErrorText(error.message, secrets)
    if (typeof error.stack === 'string') error.stack = record.stack
    Object.defineProperty(error, 'toJSON', { value: Object.freeze(() => ({ name, message: record.message, ...summary, stack: record.stack })), configurable: true, enumerable: false })
    Object.defineProperty(error, inspect.custom, { value: Object.freeze(() => `${name}: ${record.message}\n${JSON.stringify(summary)}${record.stack ? `\n${record.stack.split('\n').slice(1).join('\n')}` : ''}`), configurable: true, enumerable: false })
  } catch {
    // Frozen foreign errors are represented by a new safe Error at the boundary.
    const replacement = Object.assign(new Error(record.message), summary)
    replacement.name = typeof error.name === 'string' ? redactErrorText(error.name, secrets) : 'Error'
    for (const key of ['stage', 'fatal', 'qqbotNotSent', '__CANCEL__', 'isAxiosError']) if (typeof error[key] === 'boolean' || typeof error[key] === 'string') replacement[key] = typeof error[key] === 'string' ? redactErrorText(error[key], secrets) : error[key]
    replacement.stack = record.stack
    hidden.set(replacement, context)
    const safe = protectError(replacement, secrets)
    rememberError(error, safe, context, secrets)
    return safe
  }
  rememberError(error, error, context, secrets)
  return error
}

export function attachErrorContext (error, config, response, secrets = []) {
  if (!error || typeof error !== 'object') error = new Error(String(error))
  const saved = hidden.get(error)
  const owner = hidden.get(config)?.config || config || saved?.config || error.config
  hidden.set(error, { config: owner, response: response || saved?.response || error.response, attempt: requestAttempts.get(owner) || saved?.attempt, path: saved?.path })
  return protectError(error, secrets)
}

// Only request/recovery integration should use this; never pass it to a logger.
export function privateErrorContext (error) { return hidden.get(error) || { config: error?.config, response: error?.response } }

export function safeLogValue (value, secrets = [], depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return redactErrorText(value, secrets)
  if (!value || typeof value !== 'object') return typeof value === 'function' ? '[Function]' : value
  if (value instanceof Error || (typeof value.message === 'string' && (value.config || value.response || value.stack))) return protectError(value, secrets)
  if (depth > 5 || seen.has(value)) return '[省略]'
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`
  seen.add(value)
  if (Array.isArray(value)) return value.slice(0, 30).map(item => safeLogValue(item, secrets, depth + 1, seen))
  const result = {}
  for (const [key, item] of Object.entries(value).slice(0, 60)) if (!secretKey.test(key)) result[key] = safeLogValue(item, secrets, depth + 1, seen)
  return result
}

export function createErrorReporter ({ store, secrets = () => [], enabled = () => false, nonHttpEnabled = () => false, accountScope = () => '', targetName = () => '', onFailure = () => {} }) {
  // A request attempt deduplicates SDK conversions; standalone shared Errors only
  // deduplicate the current turn, never all future occurrences or other bots.
  const captured = new WeakMap(), capturedRequests = new WeakMap()
  return (selfId, error, context = {}) => {
    selfId = String(selfId)
    const credentials = secrets(selfId)
    const safe = protectError(error, credentials)
    if (!/^\d{5,20}$/.test(String(selfId)) || !enabled(selfId) || error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') return safe
    try {
      const owner = hidden.get(safe) || hidden.get(error)
      const scope = owner?.attempt?.accountScope ?? context.account_scope ?? context.accountScope ?? accountScope(selfId)
      const record = normalizeError(selfId, safe, { ...context, account_scope: scope }, credentials)
      // A failed HTTP request may have no response/status (DNS, timeout, etc.).
      // Use private request metadata and the HTTP capture source as evidence too.
      const http = record.path || record.status || owner?.config?.url || safe?.isAxiosError === true || context.source === 'api'
      if (!http && !nonHttpEnabled(selfId)) return safe
      // Filter before deduplication so enabling collection can capture a shared
      // Error that was previously skipped, without changing redaction behavior.
      if (error && typeof error === 'object') {
        const request = owner?.attempt || owner?.config
        const key = request && typeof request === 'object' ? request : error
        const cache = request && typeof request === 'object' ? capturedRequests : captured
        let accounts = cache.get(key)
        if (!accounts) cache.set(key, accounts = new Set())
        const identity = record.account_scope || selfId
        if (accounts.has(identity)) return safe
        accounts.add(identity)
        if (cache === captured) {
          if (safe !== error) captured.set(safe, accounts)
          queueMicrotask(() => accounts.delete(identity))
        }
      }
      if (record.target_openid) record.target_name = redactErrorText(targetName(selfId, record.target_type, record.target_openid, record.account_scope) || '', credentials).replace(/[\r\n]/g, ' ').slice(0, 200)
      void store.append(record).catch(onFailure)
    } catch { onFailure() }
    return safe
  }
}

export function hasQQBotBusinessError (body) {
  return !!body && typeof body === 'object' && [body.code, body.err_code].some(value =>
    value !== undefined && value !== null && value !== '' && Number(value) !== 0 && Number.isFinite(Number(value)))
}

// Install on a private Axios instance only. Observe before SDK error conversion.
export function installErrorCapture (request, { selfId, report, accountScope, rejectBusiness = false }) {
  const timings = new WeakMap()
  request.interceptors.request.use(config => {
    const scope = typeof accountScope === 'function' ? accountScope(config) : accountScope
    requestAttempts.set(config, { mediaFileInfo: config.data?.media?.file_info, accountScope: scope })
    const metric = globalThis[Symbol.for('trss.performance.v1')]
    if (metric) {
      const bot = typeof selfId === 'function' ? selfId(config) : selfId
      const method = String(config.method || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 12)
      const path = errorEndpoint(config.url)
      const route = /^\/v2\/(groups|users)\/\{(?:group|user)_openid\}\/(messages|files|bot_state|info|announces)(?:\/\{message_id\})?$/.test(path) ? path : 'other'
      const name = `qqbot.${bot || 'other'}.http.${method}.${route}`
      timings.set(config, { metric, name, finish: metric.begin(name) })
    }
    return config
  })
  function finish (config, status, code) {
    const timing = config && timings.get(config)
    if (!timing) return
    timings.delete(config)
    timing.finish()
    const result = /^\d{3,8}$|^(?:ECONNABORTED|ETIMEDOUT|ERR_CANCELED|ECONNRESET)$/.test(String(code)) ? code : status || 'unknown'
    timing.metric.observe(`${timing.name}.result.${result}`, 0)
  }
  const handler = {
    fulfilled: response => {
      const body = response.data
      finish(response.config, response.status, body?.err_code || body?.code)
      if (response.status >= 400 || hasQQBotBusinessError(body)) {
        const error = Object.assign(new Error(body?.message || body?.msg || '官方接口失败'), { config: response.config, response })
        const safe = report(typeof selfId === 'function' ? selfId(response.config) : selfId, error, { source: 'api' })
        if (typeof rejectBusiness === 'function' ? rejectBusiness(response.config, body, response.status) : rejectBusiness) throw safe
      }
      return response
    },
    rejected: error => {
      const { config, response } = privateErrorContext(error)
      finish(config, response?.status, response?.data?.err_code || response?.data?.code || error?.code)
      throw report(typeof selfId === 'function' ? selfId(config) : selfId, error, { source: 'api' })
    },
    synchronous: false, runWhen: null
  }
  request.interceptors.response.handlers.unshift(handler)
  return handler
}
