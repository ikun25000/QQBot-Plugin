import { setTimeout as delay } from 'node:timers/promises'

// Shared by runtimes for the same AppID, including an account being replaced.
const connectionWindows = new Map()
const spacingMs = 5000
const integer = value => Number.isSafeInteger(value) && value >= 0

export function createSessionQuota ({ key, log = () => {}, onWait = () => {}, onObserve = () => {}, now = Date.now, sleep = delay }) {
  let limit
  let quotaRequestedAt = -Infinity
  let gateway
  let gatewayStamp
  let gatewayRequestedAt = now()
  let gatewayFromMain = false
  let route = new AbortController()
  let needsGateway = false
  let waiting = null
  let refreshRequired = false
  let replayRefreshAt = 0
  const window = connectionWindows.get(key) || {}
  connectionWindows.set(key, window)
  const available = budget => Math.max(0, budget.remaining - budget.held)
  const currentWindow = () => limit && window.budget === limit.budget && !refreshRequired && now() < limit.budget.resetAt
  const freshSample = () => currentWindow() && now() - limit.observedAt <= 60000

  // Only this runtime changed API. Preserve the AppID-wide budget, held
  // Identifies and pacing, but never let a quota-only sample revive its URL.
  function invalidateGateway () {
    gateway = gatewayStamp = undefined
    gatewayRequestedAt = now()
    gatewayFromMain = false
    needsGateway = true
    // A socket already opened before the change still owns its Identify.
    // New sockets must acquire a route first, even with valid quota left.
    const previous = route
    route = new AbortController()
    previous.abort()
  }

  // A request may span a reset or return after another runtime has already
  // observed the next cycle. Apply this cutoff to cached reads as well.
  function acceptsSample (requestedAt, at = now()) {
    const budget = window.budget
    return !budget || requestedAt >= (at >= budget.resetAt ? budget.resetAt : budget.startAt)
  }

  function observe (data, requestedAt = now(), { main = false } = {}) {
    const at = now(), previous = window.budget
    const currentBudget = acceptsSample(requestedAt, at)
    if (!currentBudget && !main) return false
    // 地址和分片只属于当前运行态。同毫秒优先采用主网关的确认结果，
    // 迟到的配额仍可收紧同周期预算，但不能把新网关换回旧地址。
    const newer = requestedAt > gatewayRequestedAt || (requestedAt === gatewayRequestedAt && (main || !gatewayFromMain))
    const endpoint = typeof data?.url === 'string' && URL.parse(data.url)
    if (newer && endpoint?.hostname && !endpoint.hash && ['ws:', 'wss:'].includes(endpoint.protocol)) {
      if (gateway?.url !== data.url || (Number(gateway?.shards) || 1) !== (Number(data.shards) || 1)) gatewayStamp = {}
      gateway = { url: data.url, shards: data.shards }
      needsGateway = false
      gatewayRequestedAt = requestedAt
      gatewayFromMain = main
    }
    // 跨过配额重置时仍保留主连接确认的地址，配额必须重新采样。
    if (!currentBudget) return false
    const value = data?.session_start_limit
    if (!value || !integer(value.total) || !integer(value.remaining) ||
        !integer(value.reset_after) || !integer(value.max_concurrency) || value.max_concurrency < 1 ||
        value.remaining > value.total) {
      // REST 可只返回配额。较早请求的缺失字段不能使较新的有效余额失效。
      if (requestedAt >= quotaRequestedAt) { refreshRequired = true; gatewayStamp = {} }
      return false
    }
    const resetAt = at + value.reset_after
    const shortenedToZero = previous?.resetAt > at && resetAt === at
    if (limit?.budget !== previous || !previous || at >= previous.resetAt) gatewayStamp = {}
    if (!previous || at >= previous.resetAt && resetAt > previous.resetAt) {
      // 冷启动时较早发出的同周期请求可能后返回。只有已知的重置时间才能划分周期。
      window.budget = { remaining: value.remaining, resetAt, held: 0, startAt: previous?.resetAt ?? -Infinity }
      previous?.releaseWait?.abort()
    } else {
      previous.remaining = Math.min(previous.remaining, value.remaining)
      if (resetAt < previous.resetAt) {
        previous.resetAt = resetAt
        previous.releaseWait?.abort()
        previous.releaseWait = undefined
      }
    }
    quotaRequestedAt = Math.max(quotaRequestedAt, requestedAt)
    limit = { ...value, observedAt: at, budget: window.budget }
    refreshRequired = false
    // Wake peers to refresh their own evidence, never borrow another runtime's sample.
    if (window.budget.resetAt > at || shortenedToZero) {
      window.sampleWait?.abort()
      window.sampleWait = undefined
    }
    // 零配额仍按准入预算判断，消耗统计只比较官方返回的余额。
    onObserve({ ...snapshot(), remaining: window.budget.remaining, officialRemaining: value.remaining })
    log('info', `Session 可用连接次数 ${value.remaining}/${value.total}，${Math.ceil(value.reset_after / 1000)}秒后重置，每5秒最多 ${value.max_concurrency} 次`)
    return true
  }

  // Admission spaces out preparations. A credential refresh can outlive that
  // spacing, so check the actual transport calls separately, without yielding.
  const remainingDelay = last => last == null ? 0 : Math.max(0, last + spacingMs - now())
  function waitForIdentify (signal) {
    const waitMs = remainingDelay(window.identifiedAt)
    if (waitMs) return sleep(waitMs, undefined, { signal })
  }

  function reserveIdentify (signal, probeReserve) {
    const reservedBudget = window.budget
    reservedBudget.held++
    let held = true, sending = false
    const settle = spent => {
      if (!held) return
      held = false
      signal.removeEventListener('abort', release)
      reservedBudget.held--
      if (spent) reservedBudget.remaining = Math.max(0, reservedBudget.remaining - 1)
      else if (available(reservedBudget) > 0) {
        reservedBudget.releaseWait?.abort()
        reservedBudget.releaseWait = undefined
      }
    }
    const release = () => { if (!sending) settle(false) }
    const identify = write => {
      signal.throwIfAborted()
      // The probe itself is already held. A lower sample must still leave
      // room for every other reservation and the configured main budget.
      if (!held || sending || !freshSample() || reservedBudget !== window.budget || !reservedBudget.remaining ||
          (probeReserve !== undefined && reservedBudget.remaining - reservedBudget.held < probeReserve)) throw new Error('Identify 配额已失效或不足预留次数')
      // Candidate preparation and the write are separated by a microtask.
      if (remainingDelay(window.identifiedAt)) throw new Error('Identify 发送间隔不足5秒')
      window.identifyAt = window.identifiedAt = now()
      // A synchronous close/error callback must not refund a submitted frame.
      sending = true
      try { write() } catch (error) { settle(false); throw error }
      settle(true)
    }
    signal.addEventListener('abort', release, { once: true })
    return { identify, waitForIdentify, release }
  }

  async function acquire ({ signal, refresh, afterWait, resume = false, resumeRestricted, probeReserve }) {
    let priorDeadline
    let waited = false
    try {
      for (;;) {
        signal.throwIfAborted()
        const budget = window.budget
        const remaining = budget && available(budget)
        const exhausted = remaining === 0
        const unknown = !freshSample()
        if (probeReserve !== undefined && (needsGateway || unknown || exhausted || remaining <= probeReserve)) {
          throw new Error('配额未知或不足预留次数，未建立临时连接')
        }
        if (needsGateway && !(exhausted && budget.resetAt > now())) {
          const owner = route
          await refresh()
          signal.throwIfAborted()
          if (owner === route && needsGateway) throw new Error('切换接口后未取得有效网关地址')
          continue
        }
        if (exhausted || unknown) {
          const at = now()
          // An expired budget has no usable slots to release. Only a valid
          // sample can wake its fallback wait, even across peer budget swaps.
          const liveBudget = exhausted && budget.resetAt > at
          const release = liveBudget ? (budget.releaseWait ||= new AbortController()) : (window.sampleWait ||= new AbortController())
          const waitMs = liveBudget ? budget.resetAt - at + 1000
            : priorDeadline > at ? Math.min(60000, priorDeadline - at) : 60000
          priorDeadline = undefined
          waiting = { reason: exhausted ? 'quota' : 'quota-unknown', until: at + waitMs }
          log('warn', exhausted
            ? `Session 可用连接次数为 0，暂停连接，${Math.ceil(waitMs / 1000)}秒后复核配额`
            : 'Session 可用连接次数未知，暂停连接，60秒后重新查询')
          onWait({ ...waiting, limit: snapshot() })
          waited = true
          const owner = route
          try {
            await sleep(Math.min(waitMs, 2147483647), undefined, { signal: AbortSignal.any([signal, release.signal, owner.signal]) })
          } catch (error) {
            if (owner !== route && !signal.aborted) continue
            if (!release.signal.aborted || signal.aborted) throw error
            if (freshSample()) continue
            // Keep the earlier deadline for one retry if the immediate
            // refresh still returns an expired zero-duration sample.
            if (window.budget?.resetAt <= now()) priorDeadline = at + waitMs
          }
          signal.throwIfAborted()
          await refresh()
          continue
        }
        // Conservative single-flight pacing also respects max_concurrency > 1.
        const waitMs = remainingDelay(window.connectionAt)
        if (waitMs) {
          waiting = { reason: 'concurrency', until: now() + waitMs }
          waited = true
          await sleep(waitMs, undefined, { signal })
          continue
        }
        if (waited && afterWait) {
          // Recheck the budget and pacing after asynchronous preparation,
          // before holding a slot or advancing the shared connection clock.
          waited = false
          waiting = null
          await afterWait()
          continue
        }
        // A REST sample can restore the budget without clearing a gateway
        // restriction. Resume may immediately deliver unacknowledged commands.
        if (resume && resumeRestricted?.()) {
          await refresh()
          signal.throwIfAborted()
          // A concurrent REST response or a stale gateway request may still
          // have supplied quota. Wait for another sample instead of spinning.
          if (resumeRestricted()) refreshRequired = true
          continue
        }
        window.connectionAt = now()
        const owner = route
        const reservation = resume ? { release () {} } : reserveIdentify(signal, probeReserve)
        reservation.connect = open => {
          signal.throwIfAborted()
          const waitMs = remainingDelay(window.connectedAt)
          if (waitMs) return sleep(waitMs, undefined, { signal })
          if (owner !== route || !freshSample() || budget !== window.budget || !budget.remaining || (resume && (!available(budget) || resumeRestricted?.())) ||
              (probeReserve !== undefined && budget.remaining - budget.held < probeReserve)) {
            // No transport was attempted. The main connection can requeue,
            // but a temporary probe must still fail closed without waiting.
            if (probeReserve === undefined) return false
            throw new Error('建连前配额已失效或不足预留次数')
          }
          window.connectionAt = window.connectedAt = now()
          // A status query can replace the sample during either pacing wait.
          open(gateway)
        }
        return reservation
      }
    } finally {
      waiting = null
    }
  }

  function snapshot () {
    if (!limit) return null
    const { budget, ...value } = limit
    return { ...value, remaining: available(budget), resetAt: budget.resetAt, reset_after: Math.max(0, budget.resetAt - now()),
      known: currentWindow() }
  }

  // A voluntary replay can keep serving the current socket while quota is
  // unavailable. This check neither reserves a slot nor changes pacing.
  async function canResume (refresh) {
    const budget = window.budget
    if (budget && budget.resetAt > now() && !available(budget)) return false
    if (!freshSample() && now() < replayRefreshAt) return false
    try { await refresh() } catch (error) {
      refreshRequired = true
      throw error
    } finally {
      // Local delivery retries may run sooner than the next quota lookup.
      replayRefreshAt = freshSample() ? 0 : now() + 60000
    }
    return Boolean(freshSample() && available(window.budget) > 0)
  }

  // An opaque identity ties a confirmed address to this runtime and budget.
  // A hit never re-observes quota, extends freshness or reserves a slot.
  function reusableGateway (data, leadMs = 0) {
    if (!gateway || !freshSample() || !available(window.budget) || gateway.url !== data.url ||
        (Number(gateway.shards) || 1) !== (Number(data.shards) || 1)) return
    const at = now() + leadMs
    if (at < window.budget.resetAt && at - limit.observedAt <= 60000) return gatewayStamp
  }

  async function beforeIdentify ({ signal }) {
    // Pace the actual Identify too: two sockets may receive HELLO at different
    // times, even when their creation was correctly spaced five seconds apart.
    for (;;) {
      signal.throwIfAborted()
      const waitMs = remainingDelay(window.identifyAt)
      if (!waitMs) {
        window.identifyAt = now()
        return
      }
      await sleep(waitMs, undefined, { signal })
    }
  }

  return { observe, acceptsSample, acquire, canResume, reusableGateway, beforeIdentify, snapshot, invalidateGateway,
    withRouteSignal: signal => AbortSignal.any([signal, route.signal]),
    get routeSignal () { return route.signal }, get waiting () { return waiting } }
}

// Compare snapshots within one reset cycle. Temporary upward samples can be
// caused by the REST replica catching up; count the net decline from the
// highest fresh sample instead of summing individual drops twice.
export function createQuotaConsumption (windowMs = 300000) {
  let previous
  const peaks = []
  const prune = at => {
    while (peaks.length && at - peaks[0].at >= windowMs) peaks.shift()
  }
  return {
    observe (sample) {
      const reset = previous && (sample.total !== previous.total || Math.abs(sample.resetAt - previous.resetAt) > 5000)
      if (reset) peaks.length = 0
      prune(sample.at)
      while (peaks.length && peaks.at(-1).remaining <= sample.remaining) peaks.pop()
      peaks.push(sample)
      if (peaks.length > 512) peaks.shift()
      previous = sample
      return reset
    },
    count (at) {
      prune(at)
      return peaks.length ? peaks[0].remaining - previous.remaining : 0
    }
  }
}
