import { randomUUID } from 'node:crypto'
import { privateErrorContext } from './errorLog.js'
import { captureOutboundChatReceipt } from './historyRaw.js'
import { isQQBotDefiniteSendRejection, MESSAGE_SEND_UNCONFIRMED, qqbotAuditReceipt, qqbotMessageOutcome } from './passiveReplies.js'
import { createQuotaConsumption } from './sessionQuota.js'
import { confirmedQQBotData, qqbotProfileIdentity } from './officialAck.js'
import { getQQBotAccountScope } from './messageIdentity.js'

const WINDOW_MS = 5 * 60 * 1000
const sameReset = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 5000
const noticeNotSent = (message, cause) => Object.assign(new Error(message, { cause }), { code: 'QQBOT_WS_NOTICE_NOT_SENT' })

function noticeOutcome (result, options) {
  const outcome = qqbotMessageOutcome(result, options)
  if (outcome === 'unconfirmed' && (qqbotAuditReceipt(result) || result?.data?.some?.(qqbotAuditReceipt))) return 'audit'
  return outcome
}

export async function wsMasterNoticeOutcome (result, collectAll = false) {
  const options = { numericIds: true }
  const direct = noticeOutcome(result, options)
  if (direct !== 'unconfirmed' || !result || typeof result !== 'object' ||
      ['message_id', 'id', 'data', 'error', 'audit_id'].some(key => Object.hasOwn(result, key))) return direct
  const deliveries = Object.values(result).flatMap(users => users && typeof users === 'object' ? Object.values(users) : [])
  let confirmed
  const first = new Promise(resolve => { confirmed = resolve })
  const outcomes = await Promise.race([first, Promise.all(deliveries.map(async delivery => {
    let outcome
    try { outcome = noticeOutcome(await delivery, options) } catch (error) { outcome = isQQBotDefiniteSendRejection(error) ? 'rejected' : 'unconfirmed' }
    if (!collectAll && outcome === 'sent') confirmed(['sent'])
    return outcome
  }))])
  if (outcomes.includes('sent')) return 'sent'
  if (outcomes.includes('audit')) return 'audit'
  return outcomes.length && outcomes.every(item => item === 'rejected') ? 'rejected' : 'unconfirmed'
}

export function wsPrivateRecipient (event, separator = ':') {
  const raw = event?.raw || {}
  const author = raw.raw?.author || raw.author
  const candidates = [author?.user_openid, raw.author?.user_openid, raw.raw?.user_openid, raw.user_openid, raw.operator_id,
    author?.id, raw.author?.id, raw.sender?.user_openid, raw.sender?.user_id, event?.user_id]
  for (const value of candidates) {
    const openid = normalizeWsRecipient(value, event?.self_id, separator)
    if (openid) return openid
  }
  return ''
}

export function normalizeWsRecipient (value, id, separator = ':') {
  let result = String(value || '').trim()
  if (/^[a-f\d]{32}$/i.test(result)) return result
  for (const sep of new Set([separator, ':', ''])) {
    const prefix = `${id}${sep}`
    if (result.startsWith(prefix)) { result = result.slice(prefix.length); break }
  }
  return /^[a-f\d]{32}$/i.test(result) ? result : ''
}

export function isWsC2cPrivate (event) {
  return event?.message_type === 'private' && !event.group_id && !event.guild_id &&
    !event.raw?.guild_id && !event.raw?.src_guild_id && !event.raw?.src_channel_id &&
    !String(event.user_id || '').startsWith('qg_') && !!event.user_id && !/^(?:.*:)?unknown$/i.test(String(event.user_id)) &&
    (!event.raw?._qqbotRawEvent || event.raw._qqbotRawEvent === 'C2C_MESSAGE_CREATE')
}

// A stopped gateway has aborted the SDK's token and request signals. Verify a
// fresh HTTP token against the account that owned the original C2C binding.
export async function sendStoppedWsPrivateNotice ({ id, appid, secret, sdkUserId, scope, endpoints, headers, request, getAdapter, authorize, current, recipient, message }) {
  const check = () => { if (!current()) throw new DOMException('本号通知所属账号或接收设置已变化', 'AbortError') }
  check()
  if (!/^[a-f\d]{32}$/i.test(recipient)) throw noticeNotSent('本号通知接收人无效')
  const options = { headers, timeout: 5000, _qqbotSelfId: id }
  const auth = await request.post(endpoints.tokenUrl, { appId: appid, clientSecret: secret }, options)
  check()
  const token = auth.data?.access_token
  if (!confirmedQQBotData(auth) || typeof token !== 'string' || !token.trim()) throw noticeNotSent('本号通知获取访问凭证失败')
  const authenticated = { ...options, headers: { ...headers, Authorization: `QQBot ${token}`, 'X-Union-Appid': appid } }
  const response = await request.get(`${endpoints.apiBase}/users/@me`, authenticated)
  check()
  const identity = qqbotProfileIdentity(response, id, sdkUserId)
  const sdkMatches = typeof sdkUserId === 'string' && sdkUserId.trim() && response?.data?.id === sdkUserId
  if (!identity || (!identity.robotUin && !sdkMatches)) {
    throw noticeNotSent('本号通知的 HTTP 账号身份未核实')
  }
  const payload = { msg_type: 0, content: message }
  const stoppedProfile = () => {
    check()
    return request.get(`${endpoints.apiBase}/v2/users/${recipient.toUpperCase()}/info`, authenticated)
  }
  try {
    const response = await request.post(`${endpoints.apiBase}/v2/users/${recipient}/messages`, payload, { ...authenticated,
      adapter: config => authorize(recipient, payload, () => {
        check()
        const transport = getAdapter(request.defaults.adapter, config)
        current.dispatched()
        return transport(config)
      }, stoppedProfile)
    })
    return captureOutboundChatReceipt(response, id, scope)
  } catch (error) {
    const response = privateErrorContext(error).response
    const receipt = captureOutboundChatReceipt(response, id, scope)
    if (qqbotAuditReceipt(receipt)) return receipt
    throw error
  }
}

export function createWsNotifications ({ store, id, environment, isCurrent, sendMaster, sendPrivate, resolveOwner, snapshotOwners, separator = ':', log = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let previous
  const consumption = createQuotaConsumption(WINDOW_MS)
  let quotaCycle = 0
  let identifies = []
  let pending = Promise.resolve()
  let disposed = false
  let offline
  let latestOffline
  let recovery
  let offlineEpoch = 0
  let retryTimer
  let retryReadAt = 0
  const retries = new Map()
  const releases = new Map()

  function stopDisabledNotices () {
    if (enabled('offline')) return
    // READY or another disconnect may already have detached the queued pair
    // from offline/recovery. Reopening the switch must not revive its sender.
    offlineEpoch++
    if (offline) {
      offline.notice.finished = true
      offline.deliveredRoute = undefined
      offline.deliveredOwners.clear()
    }
    recovery = undefined
    retries.delete('offline')
    retries.delete('recovery')
  }

  function retryLater (type, route, attempt) {
    const previous = retries.get(type)
    const count = (previous?.route === route ? previous.count : 0) + (attempt ? 1 : 0)
    // Keep the exhausted episode until its condition clears. Local claim and
    // release recovery does not spend the single network retry.
    const binding = previous?.binding || (attempt?.releasedQuota ? undefined : attempt)
    retries.set(type, { route, count, binding, at: count >= 2 ? Infinity : now() + 30000 })
    if (count >= 2) log('info', `WS通知 ${type} 已重试一次，本轮停止重发`)
    armRetry()
  }

  function armRetry () {
    clearTimer(retryTimer)
    retryTimer = undefined
    if (!active() || (!retryReadAt && !retries.size && !releases.size)) return
    // Pause quota retries while disabled, preserving the deadline and attempt
    // count. Outstanding storage claims still need to be released.
    const due = [...releases.values()].map(value => value.at)
    for (const [type, retry] of retries) if (enabled(type) && Number.isFinite(retry.at)) due.push(retry.at)
    if (!due.length && !retryReadAt) return
    const next = Math.max(retryReadAt, due.length ? Math.min(...due) : 0)
    retryTimer = setTimer(() => { retryTimer = undefined; void enqueue(evaluate) }, Math.max(1000, next - now()))
    retryTimer.unref?.()
  }

  async function releaseClaim (type, release) {
    if (!release) return
    try {
      await release()
      releases.delete(type)
    } catch (error) {
      releases.set(type, { release, at: now() + 30000 })
      armRetry()
      throw error
    }
  }

  async function deliver (type, message, { success, unconfirmed, current = () => true, valid = () => true, claim, release, episode } = {}) {
    const options = settings(), route = routeKey(options)
    const retry = current() ? retries.get(type) : undefined
    // A changed destination cannot start a fresh attempt for this episode.
    if (retry?.binding && retry.route !== route) return false
    if (!enabled(type) || !canRoute(options)) {
      if (current()) retries.delete(type)
      stopDisabledNotices()
      return false
    }
    if (releases.has(type)) return false
    if (retry?.route === route && now() < retry.at) return false
    if (claim) {
      try {
        if (!await claim()) return false
      } catch (error) {
        // A lost claim acknowledgement is still before transport. Clear only
        // our own claim, even if the store needs time to verify it.
        if (current()) retryLater(type, route)
        await releaseClaim(type, release)
        throw error
      }
    }
    const attempt = {}
    let outcome
    try {
      outcome = await send(message, type, { valid, options, route, episode, attempt, binding: retry?.binding })
    } catch (error) {
      if (current()) retryLater(type, route, attempt)
      await releaseClaim(type, release)
      throw error
    }
    if (outcome === 'cancelled') {
      // No original owner is eligible. Retire the retry without claiming a receipt.
      if (retry) retry.at = Infinity
      log('info', 'WS通知原接收人已不可用，本轮停止重发')
      unconfirmed?.()
      await releaseClaim(type, release)
      return false
    }
    if (!outcome) { await releaseClaim(type, release); return false }
    if (current()) retries.delete(type)
    if (outcome === 'unconfirmed') {
      unconfirmed?.()
      log('warn', 'WS通知发送结果未确认，已停止重发')
      return false
    }
    await success?.(route)
    return true
  }

  function enqueueOffline (episode) {
    const notice = episode.notice
    void enqueue(() => {
      // A queued update owns its own attempt, even when READY has already
      // detached the episode and cleared the normal retry deadline.
      if (episode.notice !== notice) return
      notice.started = true
      return deliverOffline(episode)
    })
  }

  function deliverOffline (episode) {
    const notice = episode.notice
    if (notice.finished || episode.route !== routeKey(settings())) return
    const valid = () => episode.notice === notice && notice.epoch === offlineEpoch && episode.route === routeKey(settings())
    return deliver('offline', notice.message, { episode, valid, current: () => offline === episode && valid(),
      success: route => {
        notice.finished = true
        if (notice.epoch === offlineEpoch) episode.deliveredRoute = route
      }, unconfirmed: () => { notice.finished = true } })
  }

  function deliverRecovery (episode, initial = false) {
    const current = () => recovery === episode
    const finish = () => { if (current()) recovery = undefined }
    const valid = () => episode.notice.epoch === offlineEpoch && (initial || current()) && episode.deliveredRoute === routeKey(settings())
    if (!valid()) {
      if (current()) retries.delete('recovery')
      finish()
      return
    }
    return deliver('recovery', `[${id}] 账号重连成功！`, { episode, current, valid, success: finish, unconfirmed: finish })
  }

  const active = () => !disposed && isCurrent()
  const settings = () => store.settings(id).notifications
  const settingFor = type => type === 'recovery' ? 'offline' : type
  const enabled = type => settings().enabled && settings()[settingFor(type)]
  // Compare the actual destination, while retaining the configured spelling
  // for the outgoing request. Master fan-out ignores private recipient fields.
  const routeKey = options => options.method === '本号'
    ? JSON.stringify([options.method, normalizeWsRecipient(options.recipient, id, separator).toUpperCase(), options.recipientEnvironment])
    : options.method
  const canRoute = options => options.method !== '本号' ||
    (Boolean(options.recipientEnvironment) && options.recipientEnvironment === environment && Boolean(normalizeWsRecipient(options.recipient, id, separator)))
  const enqueue = task => {
    pending = pending.catch(() => {}).then(async () => { if (active()) await task() })
    pending.catch(error => log('error', `WS通知失败：${error.message}`))
    return pending
  }

  function ownerOpenid (botId, userId, runtime) {
    if (runtime?.adapter?.id !== 'QQBot') return ''
    const sep = runtime.adapter.sep || separator
    const direct = normalizeWsRecipient(userId, botId, sep)
    if (direct || !/^\d+$/.test(userId)) return direct
    return normalizeWsRecipient(resolveOwner?.(botId, userId, runtime), botId, sep)
  }

  function ownerKey (botId, userId, runtime) {
    const openid = ownerOpenid(botId, userId, runtime)
    return JSON.stringify([botId, openid ? openid.toUpperCase() : String(userId), runtime ? getQQBotAccountScope(botId, runtime) : null])
  }

  function offlineRoute () {
    const options = settings()
    return { route: routeKey(options), owners: options.method === 'sendmastermsg' && enabled('offline') ? snapshotOwners?.(ownerKey) : undefined }
  }

  async function send (message, type, { valid, options, route, episode, attempt, binding }) {
    if (!active() || !valid() || !enabled(type) || routeKey(settings()) !== route) return false
    const ownAccount = options.method === '本号'
    const recipient = ownAccount && normalizeWsRecipient(options.recipient, id, separator)
    let timer, outcome
    let stale = false
    let masterDelivered = false, noOwners = false
    const current = () => {
      const latest = settings()
      stale ||= !active() || !valid() || !latest.enabled || !latest[settingFor(type)] || routeKey(latest) !== route
      return !stale
    }
    current.dispatched = () => { attempt.dispatched = true }
    if (!ownAccount) {
      attempt.owners = new Set()
      current.ownerKey = ownerKey
      current.ownerRecipient = (botId, userId, runtime) => {
        const sep = runtime.adapter?.sep || separator
        if (runtime.adapter?.id !== 'QQBot' || String(userId).startsWith(`${botId}${sep}`)) return userId
        // pickFriend only strips the active separator. Pass old aliases as bare OpenIDs.
        return ownerOpenid(botId, userId, runtime) || userId
      }
      // 首次连接可能因零配额长时间停在 READY 之前，只允许本机账号走独立 HTTP。
      if (type === 'zero') current.coldOwnerId = String(id)
      current.stoppedOwner = (botId, userId, runtime, cold) => {
        if (String(botId) !== String(id) || (!cold && !runtime.sdk?._sessionLifecycle?.signal?.aborted)) return
        const target = ownerOpenid(botId, userId, runtime)
        if (target) return (body, canSend) => sendPrivate(target, body, canSend, true)
      }
      current.selectOwner = owner => {
        if (attempt.owners.has(owner)) return false
        attempt.owners.add(owner)
        return true
      }
      // An account temporarily offline at READY can rejoin the one recovery
      // retry only under its original, confirmed disconnect receipt.
      const allowed = type === 'recovery' ? episode.deliveredOwners : episode?.owners ?? binding?.owners
      if (allowed) {
        // Without a runtime on the initial attempt only the exact configured
        // account and user are known. A scoped key never matches this fallback.
        current.ownerAllowed = (botId, userId, runtime) => allowed.has(ownerKey(botId, userId, runtime)) || allowed.has(ownerKey(botId, userId))
        current.noOwners = () => { noOwners = true }
      }
    }
    const epoch = offlineEpoch
    current.ownerDelivered = owner => {
      masterDelivered = true
      if (type === 'offline' && owner && !stale && epoch === offlineEpoch) episode.deliveredOwners.add(owner)
    }
    try {
      const delivery = ownAccount ? sendPrivate(recipient, message, current) : sendMaster(message, current)
      // Keep every master's dispatch guard live up to the same 5s deadline.
      // A hanging owner cannot invalidate another owner's success.
      const receipt = Promise.resolve(delivery).then(result => ownAccount ? noticeOutcome(result) :
        noOwners ? 'cancelled' : wsMasterNoticeOutcome(result, true))
      outcome = await Promise.race([receipt, new Promise((resolve, reject) => {
        timer = setTimer(() => {
          if (masterDelivered) return resolve('sent')
          if (!attempt.dispatched) {
            // Revoke the old transport before making the alert eligible again.
            // The sender checks this guard and marks dispatch synchronously.
            const canRetry = current()
            stale = true
            if (!canRetry) return resolve(false)
            // A private quota claim revoked before transport may be evaluated
            // afresh after rebinding. No offline episode or refusal is released.
            if (ownAccount && !episode) attempt.releasedQuota = true
            return reject(noticeNotSent('通知超时时尚未发出'))
          }
          reject(Object.assign(new Error('通知发送超时'), { stage: MESSAGE_SEND_UNCONFIRMED }))
        }, 5000)
        timer.unref?.()
      })])
    } catch (error) {
      const cancelled = !attempt.dispatched && !current()
      stale = true
      if (error?.code === 'QQBOT_WS_NOTICE_NOT_SENT') throw error
      if (cancelled) return false
      if (isQQBotDefiniteSendRejection(error)) throw error
      if (!attempt.dispatched) throw noticeNotSent('通知在发出前失败', error)
      return 'unconfirmed'
    } finally { clearTimer(timer) }
    if (!attempt.dispatched && outcome !== 'sent' && outcome !== 'audit' && !current()) return false
    stale = true
    if (outcome === 'rejected') throw new Error('通知接口明确拒绝发送')
    if (outcome === 'unconfirmed' && !attempt.dispatched) throw noticeNotSent('通知在发出前失败')
    return outcome === 'audit' ? 'unconfirmed' : outcome
  }

  async function mark (change) {
    let changed
    await store.update(id, record => {
      record.alerts ||= {}
      record.alerts[environment] ||= {}
      changed = change(record.alerts[environment])
      if (!Object.keys(record.alerts[environment]).length) delete record.alerts[environment]
      if (!Object.keys(record.alerts).length) delete record.alerts
    })
    return changed
  }

  const zeroHandled = (state, resetAt) => sameReset(state.zeroAttemptResetAt, resetAt) ||
    (state.deliveryVersion === 2 && state.zeroNotified && sameReset(state.zeroResetAt, resetAt))
  const zeroCurrent = resetAt => previous?.remaining === 0 && sameReset(previous.resetAt, resetAt) &&
    now() < Math.min(previous.resetAt, resetAt)
  const consumptionHandled = (state, at) => (state.consumptionAttemptAt != null && at - state.consumptionAttemptAt < WINDOW_MS) ||
    (state.deliveryVersion === 2 && state.consumptionAt != null && at - state.consumptionAt < WINDOW_MS)

  function quotaReceipt (field, value, handled, success) {
    const ownerField = `${field}Owner`, owner = randomUUID()
    const release = state => {
      if (state[ownerField] !== owner) return false
      delete state[field]
      delete state[ownerField]
      return true
    }
    return {
      // Persist the attempt before sending: a runtime restart cannot establish
      // whether an outstanding request was accepted by the platform.
      claim: () => mark(state => {
        if (!active() || handled(state, value)) return false
        state[field] = value
        state[ownerField] = owner
        return true
      }),
      release: () => mark(release),
      success: () => mark(state => {
        if (release(state)) Object.assign(state, { deliveryVersion: 2 }, success)
      })
    }
  }

  function consumptionCounts (at) {
    identifies = identifies.filter(time => at - time < WINDOW_MS)
    const official = consumption.count(at)
    return { official, count: Math.max(official, identifies.length) }
  }

  async function evaluate () {
    stopDisabledNotices()
    const errors = []
    for (const [type, { release, at }] of releases) {
      if (now() < at) continue
      try { await releaseClaim(type, release) } catch (error) { errors.push(error) }
    }
    let record
    try { record = await store.loadAccount(id) } catch (error) {
      retryReadAt = now() + 30000
      armRetry()
      throw error
    }
    retryReadAt = 0
    const state = record.alerts?.[environment] || {}
    if (zeroCurrent(previous?.resetAt) && enabled('zero') && !zeroHandled(state, previous.resetAt)) {
      const resetAt = previous.resetAt
      const current = () => zeroCurrent(resetAt)
      try {
        await deliver('zero', `[${id}] WS可用连接次数为0，暂停新连接；约${Math.max(0, Math.ceil((resetAt - now()) / 1000))}秒后复核。已在线连接不会因此断开。`,
          { ...quotaReceipt('zeroAttemptResetAt', resetAt, zeroHandled, { zeroNotified: true, zeroResetAt: resetAt }), current, valid: current })
      } catch (error) { errors.push(error) }
    }
    // Official decrease is authoritative. Local Identify count is a lower-bound
    // fallback while the API catches up, never added again to the same decrease.
    const at = now(), cycle = quotaCycle
    const { official, count } = consumptionCounts(at)
    const consumptionCurrent = () => cycle === quotaCycle &&
      (!Number.isFinite(previous?.resetAt) || now() < previous.resetAt) && consumptionCounts(now()).count >= 10
    if (enabled('consumption') && !consumptionHandled(state, at) && consumptionCurrent()) {
      try {
        await deliver('consumption', `[${id}] WS大量消耗警告：最近5分钟${official >= identifies.length ? '官方配额减少' : '本地发送Identify至少'}${count}次，请检查反复断线或其他进程共用AppID。`,
          { ...quotaReceipt('consumptionAttemptAt', at, consumptionHandled, { consumptionAt: at }), current: consumptionCurrent, valid: consumptionCurrent })
      } catch (error) { errors.push(error) }
    }
    if (offline?.notice.started && !offline.notice.finished) {
      try { await deliverOffline(offline) } catch (error) { errors.push(error) }
    }
    if (recovery) {
      try { await deliverRecovery(recovery) } catch (error) { errors.push(error) }
    }
    const options = settings(), route = routeKey(options)
    for (const [type, retry] of retries) {
      if (!canRoute(options) || retry.route !== route) {
        // An unusable, undispatched quota route may retire at its deadline.
        // A dispatched rejection remains bound until the episode ends.
        const unusedQuota = (type === 'zero' || type === 'consumption') && !retry.binding?.owners && !retry.binding?.dispatched && !canRoute(options)
        if (!retry.binding || (unusedQuota && now() >= retry.at)) { retries.delete(type); continue }
        if (now() >= retry.at) {
          retry.at = Infinity
          log('info', 'WS通知接收设置已变更，本轮停止重发')
        }
      }
      if (releases.has(type)) {
        // A failed release has its own retry time; don't wake for delivery before it.
        retry.at = Math.max(retry.at, releases.get(type).at)
        continue
      }
      if ((type === 'zero' && (!zeroCurrent(previous?.resetAt) || zeroHandled(state, previous.resetAt))) ||
          (type === 'consumption' && (!consumptionCurrent() || consumptionHandled(state, at))) ||
          (type === 'offline' && (!offline || offline.notice.finished)) ||
          (type === 'recovery' && !recovery)) retries.delete(type)
    }
    armRetry()
    if (errors.length) throw errors[0]
  }

  // The previous window may have expired without a timer (disabled or spent).
  // Check before adding samples, since several Identifies can queue together.
  function expireConsumptionRetry (at) {
    if (retries.has('consumption') && consumptionCounts(at).count < 10) retries.delete('consumption')
  }

  function observe (value) {
    if (!active() || !value || !Number.isSafeInteger(value.remaining) || value.remaining < 0) return
    const at = now()
    expireConsumptionRetry(at)
    const sample = { remaining: value.remaining, total: value.total, resetAt: value.resetAt ?? at + value.reset_after, at }
    if (sample.remaining !== 0 || !sameReset(previous?.resetAt, sample.resetAt)) retries.delete('zero')
    if (consumption.observe({ ...sample, remaining: value.officialRemaining ?? sample.remaining })) {
      identifies = []
      quotaCycle++
      retries.delete('consumption')
    }
    previous = sample
    void enqueue(evaluate)
  }

  return {
    observe,
    identify () {
      if (!active()) return
      const at = now()
      expireConsumptionRetry(at)
      identifies.push(at)
      void enqueue(evaluate)
    },
    refresh () {
      // Capture an off/on toggle even while a previous delivery is pending.
      if (active()) stopDisabledNotices()
      return enqueue(evaluate)
    },
    offline (reason, disabled = false, { terminal = false } = {}) {
      const status = terminal ? '自动重连已停止' : disabled ? '自动重连已关闭' : '正在自动重连'
      // Capture eligibility now: the queue may be blocked until after re-enable.
      const notice = { epoch: offlineEpoch, finished: !enabled('offline') }
      if (offline) {
        if ((!terminal && !disabled) || status === offline.status || offline.terminal) return
        const episode = offline
        episode.status = status
        episode.terminal = terminal
        // A switch-off retired the previous receipts. A new status after
        // re-enabling has its own recipients, without reviving that pair.
        if (episode.notice.epoch !== offlineEpoch && !notice.finished) Object.assign(episode, offlineRoute())
        episode.notice = { ...notice, message: `[${id}] 账号下线，${status}：${reason}` }
        if (notice.finished) episode.deliveredRoute = undefined
        retries.delete('offline')
        enqueueOffline(episode)
        return
      }
      recovery = undefined
      retries.delete('recovery')
      // Freeze the route before queueing. A later terminal/disabled update
      // belongs to this same outage, even if nothing has been sent yet.
      const episode = offline = latestOffline = { status, terminal, ...offlineRoute(),
        deliveredOwners: new Set(), notice: { ...notice, message: `[${id}] 账号下线：${reason}，${status}` } }
      // Capture the episode even when READY arrives before queued work runs.
      enqueueOffline(episode)
    },
    ready () {
      if (!offline) return
      const episode = offline
      offline = undefined
      retries.delete('offline')
      armRetry()
      if (!enabled('offline')) { episode.notice.finished = true; return }
      void enqueue(async () => {
        if (!episode.deliveredRoute || episode.notice.epoch !== offlineEpoch) return
        if (latestOffline === episode) recovery = episode
        await deliverRecovery(episode, true)
      })
    },
    // Probe once per minute only if quota alerts are actually opted into.
    shouldProbe () { const value = settings(); return value.enabled && (value.zero || value.consumption) },
    dispose () { disposed = true; clearTimer(retryTimer); retries.clear(); releases.clear() },
    settled () { return pending }
  }
}
