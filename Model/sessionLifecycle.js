import { OpCode, SessionEvents, WebsocketCloseReason } from 'qq-official-bot/lib/constans.js'
import { toObject } from 'qq-official-bot/lib/utils.js'
import { performance } from 'node:perf_hooks'
import { createSessionProgress } from './sessionProgress.js'
import { isBusinessEvent } from './wsBusinessConfig.js'
import { qqbotAuditMessageId } from './passiveReplies.js'
import { redactWsText, wsSessionLabel, wsErrorDiagnostic } from './wsDiagnostics.js'

const fatalCodes = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915, 4925])
const abortError = () => new DOMException('Session cancelled', 'AbortError')
const auditNotice = event => event === 'MESSAGE_AUDIT_PASS' || event === 'MESSAGE_AUDIT_REJECT'
const groupStateNotices = new Set(['GROUP_BOT_PERMISSION_CHANGE', 'GROUP_BOT_PROACTIVE_MSG_CHANGE',
  'GROUP_BOT_RECV_SCOPE_CHANGE', 'GROUP_MEMBER_ROLE_CHANGE', 'GROUP_MSG_RECEIVE', 'GROUP_MSG_REJECT'])
const auditHistoryLimit = 512
function auditReceipt (frame) {
  const id = frame.d?.audit_id || frame.id || frame.d?.id || frame.d?.message_id
  const body = frame.d || {}
  if (typeof id === 'string' && id.length && id.length <= 512) return {
    key: JSON.stringify([frame.t, id, Boolean(body.audit_id), body.group_openid || body.group_id, body.channel_id,
      body.user_openid || body.user_id || body.member_openid, body.guild_id]),
    complete: frame.t !== 'MESSAGE_AUDIT_PASS' || Boolean(qqbotAuditMessageId(frame.d))
  }
}
function handledAudit (prior, audit) {
  return audit && prior?.has(audit.key) && (prior.get(audit.key) || !audit.complete)
}
const dispatchReplayReasons = { 'history-failed': '历史写入失败', 'history-capacity': '历史写入未接收',
  'history-interrupted': '本地恢复中断', 'business-capacity': '业务队列未接收', 'business-receipt': '业务回执读写失败',
  'member-persistence': '成员变更待持久化', 'group-request-persistence': '加群申请待持久化', 'dispatch-overflow': '未确认事件跟踪超限',
  'friend-relation-persistence': '好友关系待保存', 'friend-permission-persistence': '好友主动推送权限待保存',
  'chat-receipt-policy': '消息接收判定读写失败', 'robot-dau-persistence': '群变动待记账', 'robot-invite-persistence': '群邀请变动待保存',
  'robot-membership-persistence': '机器人进退群状态待保存', 'group-state-persistence': '群状态待保存' }

// Own every recovery path here. Never emit DISCONNECT to the SDK's anonymous
// EVENT_WS listener: it reconnects immediately and only resumes code 4009.
export function installSessionLifecycle (sm, {
  isCurrent,
  onError = error => sm.bot.logger.error(error),
  getHeartbeatTimeout = () => 60000,
  shouldReconnect = () => true,
  beforeStart,
  beforeConnect = async () => {},
  canResume = () => true,
  beforeIdentify = () => {},
  onHeartbeatTimeout = () => {},
  onReconnect = () => {},
  onReady = () => {},
  onReadyProfile = () => {},
  onSession = () => {},
  canSaveSession = () => true,
  onSessionInvalidated = () => {},
  onIdentify = () => {},
  onRawDispatch = () => false,
  chatReceiptPolicy = () => undefined,
  resolveChatReceiptPolicy,
  onDispatchReplay = () => {},
  onStop = () => {}
}) {
  let abort = new AbortController()
  let generation = 0
  let disposed = false
  let maintenanceReader
  let ingressSealed = false
  let retiring = false
  let clearSealedCheckpoint = false
  let terminal = false
  let pausedByPolicy = false
  let retryExhausted = false
  let attemptPromise
  let readyPromise
  let resolveReady
  let rejectReady
  let retryTimer
  let recovery
  let failures = 0
  let readySince = null
  let listening
  let readySocket = null
  let wasOnline = false
  let identity
  let readyProfilePending = false
  let expectedRecovery
  let sessionEpoch = 0
  let resumeRecovery
  let resumeClock
  let replayTimer
  let localTimer, localDeadline, expiryRetryAt = 0, expiryFailures = 0
  // Session-scoped, memory only. Socket replacement must not discard a
  // recoverable message. No payload is included in a checkpoint or log.
  const retryFrames = new Map()
  let retryChars = 0
  function forgetFrame (seq) {
    const frame = retryFrames.get(seq)
    if (frame) { retryChars -= frame.text.length; retryFrames.delete(seq) }
  }
  function cacheFrame (seq, data, detail) {
    if (retryFrames.has(seq) || retryFrames.size >= 512) return
    const text = String(data)
    if (retryChars + text.length > 4 * 1024 * 1024 || !/^\s*\{/.test(text)) return
    retryFrames.set(seq, { text, ...detail })
    retryChars += text.length
  }
  function resetFrames () {
    clearTimeout(localTimer)
    localTimer = undefined
    retryFrames.clear()
    retryChars = expiryRetryAt = expiryFailures = 0
  }
  let nextReplayAt = 0
  let dispatchReplay
  let lastFilterLogAt = -Infinity
  let filteredSinceLog = 0
  // Candidate-internal and previously handled frames must stay suppressed if
  // an earlier buffered frame forces this adopted Session to Resume.
  const restored = sm._qqbotRestoredSession
  delete sm._qqbotRestoredSession
  let coldResume = Boolean(restored)
  let coldReplayThrough
  const adoptedConsumed = new Set((Array.isArray(restored?.consumed) ? restored.consumed.slice(0, 512) : [])
    .filter(seq => Number.isSafeInteger(seq) && seq > sm.sessionRecord.seq))
  // Audit notices can overlap across Sessions without proving that the old
  // business path recovered. Only completed dispatches suppress a new copy.
  const recentAudits = new Map()
  let auditCount = 0, priorAudits
  const dispatchErrors = new Map()
  const connectionErrors = new Map()
  const dispatches = new Set()
  const progress = createSessionProgress(seq => {
    sm.sessionRecord.seq = seq
    nextReplayAt = 0
    for (const consumed of adoptedConsumed) if (consumed <= seq) adoptedConsumed.delete(consumed)
    confirmDispatchReplay(seq)
    saveSession()
  }, {
    // An initial or in-flight Resume may still deliver the missing frame.
    cached: seq => retryFrames.has(seq),
    hasReplayPath: seq => !readySocket || gatewayReplayEnabled() || retryFrames.has(seq)
  })
  function confirmDispatchReplay (seq) {
    if (dispatchReplay && (seq >= dispatchReplay.seq || progress.status(dispatchReplay.seq) === 'done')) {
      log('info', `[WS] 业务补发已确认 目标seq=${dispatchReplay.seq} 请求seq=${dispatchReplay.requested} 当前seq=${seq} 目标帧=${dispatchReplay.received ? '已收到' : '未看到'}`)
      dispatchReplay = undefined
      clearTimeout(replayTimer)
      replayTimer = undefined
    }
  }
  progress.reset(sm.sessionRecord.seq, restored?.checkpoint, restored?.replaySummary)
  const restoredCheckpoint = restored && progress.checkpoint()
  const restoredThrough = Math.max(sm.sessionRecord.seq, restoredCheckpoint?.tracked.at(-1)?.[1] || 0,
    restoredCheckpoint?.refused.at(-1)?.[1] || 0, restoredCheckpoint?.barrier?.[1] || 0, ...adoptedConsumed)
  if (Number.isSafeInteger(restored?.cleanThrough) && restored.cleanThrough >= restoredThrough && !restoredCheckpoint?.barrier?.[3]) coldReplayThrough = restored.cleanThrough
  const health = { state: 'idle', eventState: 'unverified', lastFrameAt: 0, lastAckAt: 0, lastDispatchAt: 0, lastHeartbeatAt: 0, nextRetryAt: 0, attempts: 0,
    rawDispatchCount: 0, filteredDispatchCount: 0, pendingDispatchCount: 0, completedDispatchCount: 0, dispatchErrorCount: 0 }
  const isCurrentSession = () => !disposed && !abort.signal.aborted && !sm.userClose && isCurrent()
  const isActive = () => !retiring && !ingressSealed && isCurrentSession()
  const log = (level, message) => sm.bot.logger[level](message)
  const report = error => { Promise.resolve().then(() => { if (!disposed && isCurrent()) return onError(error) }).catch(() => {}) }
  const notify = (callback, detail) => {
    const version = generation
    Promise.resolve().then(() => {
      if (!disposed && isCurrent() && version === generation) return callback(detail)
    }).catch(report)
  }
  const hasSession = () => !!sm.sessionRecord.sessionID && Number.isSafeInteger(sm.sessionRecord.seq) && sm.sessionRecord.seq >= 0
  const canSealStopped = () => (pausedByPolicy || retryExhausted) && hasSession() && !disposed && isCurrent()
  const notifyReconnect = detail => notify(onReconnect, { ...detail, wasOnline })
  const secrets = () => [sm.access_token, sm.bot.config.secret, sm.sessionRecord.sessionID]
  const redact = value => redactWsText(value, secrets())

  function connectionError (error, stage) {
    const diagnostic = wsErrorDiagnostic(error, stage, secrets())
    health.lastError = diagnostic.message
    const key = diagnostic.message
    const previous = connectionErrors.get(key)
    if (previous && Date.now() - previous.at < 60000) { previous.suppressed++; return }
    if (connectionErrors.size >= 64) connectionErrors.delete(connectionErrors.keys().next().value)
    connectionErrors.set(key, { at: Date.now(), suppressed: 0 })
    if (previous?.suppressed) diagnostic.stack += `\n（期间抑制重复${previous.suppressed}次）`
    report(diagnostic)
  }

  function pauseResumeClock () {
    if (!resumeClock) return
    clearTimeout(resumeClock.timer)
    const elapsed = Date.now() - resumeClock.at
    resumeRecovery.idleMs += elapsed
    resumeRecovery.totalMs += elapsed
    resumeClock = undefined
  }

  function discardResume (reason) {
    log('warn', `[WS] ${reason}，丢弃当前Session ${wsSessionLabel(sm.sessionRecord.sessionID)} seq=${sm.sessionRecord.seq}；回退Identify（仍检查配额及限速）`)
    forgetSession()
    try { Promise.resolve(onSessionInvalidated()).catch(report) } catch (error) { report(error) }
  }

  function watchResume (madeProgress = false) {
    pauseResumeClock()
    if (madeProgress) { resumeRecovery.idleMs = 0; resumeRecovery.attempts = 0 }
    const clock = resumeClock = { at: Date.now() }
    clock.timer = setTimeout(() => {
      if (resumeClock !== clock || !isActive()) return
      pauseResumeClock()
      const reason = resumeRecovery.totalMs >= 300000 ? 'Resume补发累计超过5分钟' : 'Resume累计60秒无进展'
      void reconnect(reason, { clearSession: true })
    }, Math.max(0, Math.min(60000 - resumeRecovery.idleMs, 300000 - resumeRecovery.totalMs)))
    clock.timer.unref?.()
  }

  function clearExpectedRecovery () {
    clearTimeout(expectedRecovery?.timer)
    expectedRecovery = undefined
  }

  function watchExpectedRecovery (reason) {
    if (expectedRecovery) return
    expectedRecovery = { reason, deadline: Date.now() + 60000 }
    armExpectedRecovery()
  }

  function armExpectedRecovery () {
    const episode = expectedRecovery
    episode.timer = setTimeout(() => {
      if (expectedRecovery !== episode || !isActive()) return
      expectedRecovery = undefined
      notifyReconnect({ reason: `${episode.reason}后60秒仍未恢复`, attempt: failures, expected: false })
    }, Math.max(0, episode.deadline - Date.now()))
    episode.timer.unref?.()
  }

  function reportDispatchError (error, event, seq) {
    // Never include the gateway payload or credentials in dispatch diagnostics.
    const eventName = String(event || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 100)
    const detail = redact(error?.message || error || '未知异常').replace(/[\r\n]/g, ' ').slice(0, 500)
    const at = Date.now()
    health.lastDispatchError = { event: eventName, seq: Number.isSafeInteger(seq) ? seq : null, message: detail, at }
    const key = `${eventName}:${detail}`
    const previous = dispatchErrors.get(key)
    if (previous && at - previous.at < 60000) { previous.suppressed++; return }
    if (!previous && dispatchErrors.size >= 64) dispatchErrors.delete(dispatchErrors.keys().next().value)
    dispatchErrors.set(key, { at, suppressed: 0 })
    const diagnostic = new Error(`网关事件分发失败 event=${eventName} seq=${Number.isSafeInteger(seq) ? seq : 'unknown'}：${detail}${previous?.suppressed ? `（期间抑制重复${previous.suppressed}次）` : ''}`)
    diagnostic.stage = 'dispatch'
    const frames = redact(error?.stack).split('\n').filter(line => /^\s+at /.test(line)).slice(0, 8).map(line => line.slice(0, 500))
    diagnostic.stack = `${diagnostic.name}: ${diagnostic.message}${frames.length ? `\n${frames.join('\n')}` : ''}`
    report(diagnostic)
  }

  function forgetSession () {
    resetFrames()
    clearTimeout(replayTimer)
    replayTimer = undefined
    nextReplayAt = 0
    dispatchReplay = undefined
    pauseResumeClock()
    resumeRecovery = undefined
    sessionEpoch++
    coldResume = false
    coldReplayThrough = undefined
    adoptedConsumed.clear()
    priorAudits = undefined
    progress.reset(0)
    health.pendingDispatchCount = 0
    health.session = '无'
    health.receivedSeq = null
    health.authMode = health.resumeRequestedSeq = health.resumedSeq = null
    health.eventState = 'unverified'
    sm.sessionRecord = { sessionID: '', seq: 0 }
    sm.heartbeatParam.d = null
    sm.isReconnect = false
  }

  function readProgress () {
    const snapshot = { seq: progress.cursor, checkpoint: progress.checkpoint(), consumed: adoptedConsumed.size ? [...adoptedConsumed] : undefined }
    if (progress.summary) snapshot.replaySummary = progress.summary
    if (progress.staged) snapshot.replaySkips = progress.staged
    // An interrupted first Resume from a crash still has an unknown upper bound.
    if (ingressSealed && (!coldResume || coldReplayThrough !== undefined)) {
      snapshot.cleanThrough = Math.max(progress.cursor, sm.heartbeatParam.d ?? 0, coldReplayThrough ?? 0)
    }
    return snapshot
  }

  function saveSession (immediate = false) {
    if (disposed || !isCurrent()) return
    const epoch = sessionEpoch
    const details = { immediate, replaySkips: progress.staged, readProgress: () => epoch === sessionEpoch ? readProgress() : undefined }
    try { Promise.resolve(onSession({ ...sm.sessionRecord, user: identity }, details)).catch(report) } catch (error) { report(error) }
  }

  function waitReady () {
    if (!readyPromise) {
      readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
      // Internal recovery has no caller awaiting readiness.
      readyPromise.catch(() => {})
    }
    return readyPromise
  }

  function settleReady (error) {
    const settle = error ? rejectReady : resolveReady
    readyPromise = resolveReady = rejectReady = undefined
    settle?.(error)
  }

  function closeSocket (socket) {
    if (!socket) return
    if (listening?.socket === socket) listening.cleanup()
    if (sm.bot.ws === socket) sm.bot.ws = undefined
    if (socket.readyState === 3) return
    const ignoreError = () => {}
    socket.on('error', ignoreError)
    socket.once('close', () => socket.off('error', ignoreError))
    // terminate also handles a half-open connection without waiting for a
    // closing handshake. CONNECTING sockets need close() instead.
    try {
      if (socket.readyState === 1 && socket.terminate) socket.terminate()
      else socket.close()
    } catch (error) { connectionError(error, 'close') }
  }

  function stop (error = abortError(), policyPause = false) {
    pausedByPolicy = policyPause
    clearExpectedRecovery()
    recovery = undefined
    health.nextRetryAt = 0
    stopTransport()
    // A policy pause stops the clock but keeps the same Session's budget.
    if (!policyPause) resumeRecovery = undefined
    settleReady(error)
  }

  function stopTransport () {
    try { Promise.resolve(onStop()).catch(report) } catch (err) { report(err) }
    generation++
    sm.userClose = true
    sm.alive = false
    abort.abort()
    pauseResumeClock()
    clearTimeout(retryTimer)
    clearTimeout(replayTimer)
    replayTimer = undefined
    retryTimer = undefined
    attemptPromise = undefined
    health.state = terminal ? 'terminal' : 'stopped'
    closeSocket(listening?.socket || sm.bot.ws)
    readySocket = null
    readySince = null
  }

  function halt (error, stage = 'terminal') {
    terminal = true
    connectionError(error, stage)
    const reason = redact(error?.message).replace(/[\r\n]/g, ' ').slice(0, 500)
    stop(new Error(reason))
    notifyReconnect({ reason, terminal: true, expected: false })
    sm.emit(SessionEvents.DEAD, { eventType: SessionEvents.ERROR, msg: reason })
  }

  function retryAllowed (attempt) {
    const configured = sm.bot.config.maxRetry
    const max = configured === Infinity || configured === '.inf' ? Infinity
      : Number.isFinite(configured) && configured >= 0 ? configured : 10
    if (attempt <= max) return true
    retryExhausted = true
    halt(new Error(`WebSocket 重连失败已达上限 (${max})`))
    return false
  }

  function allowCurrentAttempt () {
    if (!failures) return true
    if (shouldReconnect()) return retryAllowed(failures)
    void reconnect('连接恢复尚未完成')
    return false
  }

  function schedule () {
    if (!recovery || retryTimer || attemptPromise || !isActive()) return
    // Host recovery may have interrupted an already charged backoff.
    if (health.nextRetryAt) {
      if (allowCurrentAttempt()) armRetry()
      return
    }
    const { reason, expected } = recovery
    if (!retryAllowed(failures + 1)) return
    const delayMs = Math.min(60000, 5000 * (2 ** Math.min(failures, 4)))
    failures++
    health.attempts = failures
    health.nextRetryAt = Date.now() + delayMs
    log(expected ? 'info' : 'warn', `[WS] ${reason}，${delayMs / 1000}秒后重连 (第 ${failures} 次，${hasSession() ? 'Resume' : 'Identify'})`)
    notifyReconnect({ reason, delayMs, attempt: failures, expected })
    armRetry()
  }

  function armRetry () {
    // Both a paused credential lookup and host recovery can leave the clock
    // stopped. Count the remaining backoff against the same Resume budget.
    if (resumeRecovery && !resumeClock) watchResume()
    health.state = 'retry-wait'
    const version = generation
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      health.nextRetryAt = 0
      if (!isActive() || version !== generation) return
      if (!allowCurrentAttempt()) return
      const handoff = recovery?.handoff
      recovery = undefined
      beginAttempt(handoff)
    }, Math.max(0, health.nextRetryAt - Date.now()))
  }

  function reconnect (reason = '连接已断开', { code, clearSession = false, expected = false, handoff } = {}) {
    if (!isActive() || terminal) return Promise.resolve(false)
    if (clearSession) discardResume(reason)
    if (!expected || clearSession) sm.invalidateWsUrl?.()
    if (code) health.lastCloseCode = code
    const promise = waitReady()
    // A briefly successful READY must not turn a flapping connection into an
    // endless series of five-second Identify attempts.
    if (readySince !== null) {
      if (Date.now() - readySince >= 60000) failures = 0
      readySince = null
    }
    // Close first: transport failure must never leave an OPEN but unmonitored ws.
    closeSocket(listening?.socket || sm.bot.ws)
    if (!shouldReconnect()) {
      log('warn', `[WS] ${reason}，自动重连已关闭`)
      stop(new Error(`${reason}，自动重连已关闭`), true)
      notifyReconnect({ reason, disabled: true, expected: false })
      return promise
    }
    if (expected) watchExpectedRecovery(reason)
    else clearExpectedRecovery()
    if (recovery?.expected && !expected) {
      recovery = { reason, expected }
      // A real failure must not inherit an already-scheduled quiet OpCode 7.
      notifyReconnect({ reason, attempt: failures, expected: false })
    } else recovery ||= { reason, expected, handoff }
    schedule()
    return promise
  }

  const gatewayReplayEnabled = () => shouldReconnect() && sm.bot.config.maxRetry !== 0
  function scheduleLocal () {
    if (!retryFrames.size || !readySocket || !isActive()) return
    const now = Date.now(), owner = listening
    let deadline = Infinity
    const seq = progress.localReplaySeq(retryFrames.keys(), seq => {
      const due = retryFrames.get(seq).due || 0
      deadline = Math.min(deadline, due)
      return due <= now
    })
    if (!Number.isFinite(deadline) || (localTimer && localDeadline <= deadline)) return seq !== undefined
    clearTimeout(localTimer)
    localDeadline = deadline
    localTimer = setTimeout(() => {
      localTimer = undefined
      if (listening !== owner || !isActive() || !readySocket) return
      const next = progress.localReplaySeq(retryFrames.keys(), s => (retryFrames.get(s).due || 0) <= Date.now())
      if (next !== undefined) owner.retryLocal(next)
      scheduleDispatchReplay()
    }, Math.max(0, deadline - now))
    localTimer.unref?.()
    return seq !== undefined
  }
  function stopStalledDispatch () {
    if (!progress.stalled) return false
    const { oldest, overflow } = progress.blocking
    saveSession(true)
    halt(new Error(`Session 未确认事件追踪触及上限后无法安全补发，停止接收。处理seq=${progress.cursor}，阻塞seq=${oldest.seq}，首个拒收seq=${overflow.seq}`), 'dispatch')
    return true
  }

  function scheduleDispatchReplay () {
    if (maintenanceReader) return
    // During handoff the checkpoint also lists frames still in the candidate's
    // buffer. Synchronous READY handlers and completions can call us mid-drain.
    if (listening?.drainingCandidate) return
    if (isActive() && stopStalledDispatch()) return
    const active = readySocket && isActive()
    const repairing = active && scheduleLocal()
    if (!active || repairing || !progress.replayTarget || !gatewayReplayEnabled()) {
      clearTimeout(replayTimer)
      replayTimer = undefined
      return
    }
    // A policy change can supersede an outstanding gateway check. Its eventual
    // result is fenced by the timer identity below, even on the same socket.
    if (replayTimer) return
    const socket = readySocket
    const timer = replayTimer = setTimeout(async () => {
      let permitted = false, handoff
      try {
        permitted = gatewayReplayEnabled() && await canResume(async () => {
          if (sm.reuseWsUrl?.({ preflight: true })) return
          await sm.getWsUrl()
          handoff = sm.confirmedGateway
        })
      } catch (error) {
        if (replayTimer === timer && isActive()) connectionError(error, 'replay-quota')
      }
      // A duplicate may have repaired the write, or a different socket may
      // have taken over while the gateway request was outstanding.
      if (replayTimer !== timer) return
      replayTimer = undefined
      if (readySocket !== socket || !isActive()) return
      if (!permitted || !gatewayReplayEnabled() || (sm.reuseWsUrl && (!sm.confirmedGateway || sm.resumeRestricted?.()))) {
        nextReplayAt = Date.now() + 5000
        scheduleDispatchReplay()
        return
      }
      const target = progress.replayTarget
      if (!target) return
      const requested = progress.cursor
      const sameTarget = dispatchReplay?.seq === target.seq && dispatchReplay.requested === requested
      if (sameTarget) log('info', `[WS] 业务补发未确认 目标seq=${target.seq} 请求seq=${requested} 当前seq=${progress.cursor} 目标帧=${dispatchReplay.received ? '已收到' : '未看到'}`)
      const replayDelay = Math.min(300000, 5000 * 2 ** progress.requests)
      dispatchReplay = { seq: target.seq, requested, received: false }
      progress.requested(target.seq)
      if (progress.replayPaused) log('warn', `[WS] 处理seq=${requested} 未推进，完成本次请求后暂停主动补发，保留本地重试、迟到原帧和网络断线恢复`)
      saveSession()
      nextReplayAt = Date.now() + replayDelay
      // Business replay has a separate backoff. A live, healthy socket should
      // not exhaust the transport failure budget because storage is offline.
      failures = 0
      notify(onDispatchReplay, { ...target, requested, retryIntervalMs: replayDelay })
      void reconnect(`存在未确认业务事件 seq=${target.seq}（${dispatchReplayReasons[target.reason]}），使用当前 Session 补发，请求seq=${requested}，同进度退避=${replayDelay / 1000}s`, { expected: true, handoff })
    }, Math.max(0, nextReplayAt - Date.now()))
    replayTimer.unref?.()
  }

  function beginAttempt (handoff) {
    if (attemptPromise || !isActive()) return
    const signal = abort.signal
    const version = generation
    const valid = () => signal === abort.signal && version === generation && isActive()
    const check = () => { if (!valid()) throw abortError() }
    health.state = 'starting'
    const promise = Promise.resolve().then(async () => {
      check()
      if (stopStalledDispatch() || !allowCurrentAttempt()) return
      const preparation = beforeStart?.()
      if (preparation) { await preparation; check() }
      if (clearSealedCheckpoint) {
        await onSession(controller.sessionSnapshot, { immediate: true, requireCommit: true })
        check()
        clearSealedCheckpoint = false
      }
      pauseResumeClock()
      if (resumeRecovery && (resumeRecovery.attempts >= 3 || resumeRecovery.idleMs >= 60000 || resumeRecovery.totalMs >= 300000)) {
        discardResume('同一Session连续恢复无进展，停止重复Resume')
      }
      await sm.getAccessToken()
      check()
      if (!hasSession() || !sm.reuseWsUrl?.({ handoff })) await sm.getWsUrl()
      check()
      health.state = 'quota-check'
      const acquire = () => beforeConnect({ signal, resume: hasSession(), resumeRestricted: sm.resumeRestricted, refresh: () => sm.getWsUrl(),
        // A REST status sample can wake the wait without running getWsUrl
        // (and its token interceptor) on the main SDK.
        afterWait: async () => { check(); await sm.getAccessToken(); check() } })
      let reservation = await acquire()
      try {
        for (;;) {
          check()
          // REST can invalidate the upgrade token during either pacing wait.
          if (sm.needsAccessTokenRefresh?.()) {
            await sm.getAccessToken()
            check()
            if (sm.needsAccessTokenRefresh()) throw new Error('WebSocket 连接凭证已失效')
          }
          if (!allowCurrentAttempt()) return
          closeSocket(listening?.socket || sm.bot.ws)
          sm.isReconnect = hasSession()
          if (!reservation?.connect) { sm.connect(); break }
          const wait = reservation.connect(gateway => {
            if (gateway) sm.applyGateway?.(gateway)
            sm.connect()
          })
          if (wait === false) {
            reservation.release()
            reservation = await acquire()
            continue
          }
          if (!wait) break
          await wait
        }
        if (!valid()) { closeSocket(sm.bot.ws); check() }
        health.transportState = 'connecting'
        if (resumeRecovery) watchResume()
        health.state = 'connecting'
        sm.startListen(undefined, reservation)
      } finally {
        if (!listening || listening.reservation !== reservation) reservation?.release()
      }
    }).catch(error => {
      if (!valid()) return
      if (error?.fatal) { halt(error, 'connect'); return }
      connectionError(error, 'connect')
      void reconnect('连接建立失败')
    }).finally(() => {
      if (attemptPromise !== promise) return
      attemptPromise = undefined
      if (valid()) schedule()
    })
    attemptPromise = promise
  }

  const controller = {
    stop,
    reconnect,
    requestReplay: scheduleDispatchReplay,
    refreshPolicy () {
      listening?.scheduleExpiry()
      if (pausedByPolicy && shouldReconnect() && !ingressSealed && !terminal && !disposed && isCurrent()) {
        void start(true).catch(report)
      } else if (isActive() && !readySocket) allowCurrentAttempt()
      else scheduleDispatchReplay()
    },
    health,
    get hasPendingDispatches () { return dispatches.size > 0 },
    drainDispatches () { return Promise.allSettled(dispatches) },
    // Keep protocol handling and the existing owner connection. Do not send
    // new business events to the SDK or advance persisted business progress.
    maintain (reader) {
      if (typeof reader !== 'function' || disposed) throw new Error('维护连接不可用')
      maintenanceReader = reader
      clearTimeout(replayTimer)
      replayTimer = undefined
      resetFrames()
    },
    get canSealStopped () { return canSealStopped() },
    sealIngress ({ retire = false } = {}) {
      // An account replacement also fences idle/stopped SDKs. Only a real
      // ingress seal can certify cleanThrough for the current Session.
      if (retire) retiring = true
      if (ingressSealed || health.state === 'idle' || (!isCurrentSession() && !canSealStopped())) return
      ingressSealed = true
      clearTimeout(retryTimer)
      if (expectedRecovery) {
        clearTimeout(expectedRecovery.timer)
        expectedRecovery.timer = undefined
      }
      closeSocket(listening?.socket || sm.bot.ws)
    },
    resumeIngress () {
      if (!ingressSealed || retiring || disposed || !isCurrent()) return false
      ingressSealed = false
      clearSealedCheckpoint = true
      // A failed host restart must not log a stopped account back in. Its
      // next permitted start still consumes the proof before opening a socket.
      if (terminal || !isCurrentSession()) {
        if (pausedByPolicy && shouldReconnect()) controller.refreshPolicy()
        return false
      }
      // Replace the sealed transport, keeping any pending start() and its
      // recovery budget. A previously READY socket is a fresh host login.
      if (readySince !== null) failures = 0
      stopTransport()
      abort = new AbortController()
      return true
    },
    get sessionSnapshot () { return { ...sm.sessionRecord, user: identity, ...readProgress() } },
    get dispatchProgress () { return progress.blocking },
    confirmReplayCommit (sessionID, rows) {
      if (disposed || !isCurrent() || sm.sessionRecord.sessionID !== sessionID || !rows || rows !== progress.staged) return
      progress.commitSkips(rows)
      expiryRetryAt = expiryFailures = 0
      for (const row of rows) forgetFrame(row.seq)
      log('warn', `[WS] 已持久化跳过过期消息 数量=${rows.length} 首个seq=${rows[0].seq} 最后seq=${rows.at(-1).seq} 处理seq=${progress.cursor}`)
      listening?.scheduleExpiry()
      scheduleDispatchReplay()
    },
    rejectReplayCommit (sessionID, rows) {
      if (disposed || !isCurrent() || sm.sessionRecord.sessionID !== sessionID || !progress.releaseSkips(rows)) return
      expiryRetryAt = Date.now() + Math.min(60000, 5000 * 2 ** Math.min(expiryFailures++, 4))
      saveSession()
      listening?.scheduleExpiry()
      scheduleDispatchReplay()
    },
    get auditCount () { return auditCount },
    adoptConnection ({ socket, record, heartbeatInterval, receivedSeq, frames = [], expectedSocket, initialAuditCount = auditCount, commitProtection }) {
      if (!isActive() || terminal || !socket || socket.readyState !== 1 || sm.bot.ws !== expectedSocket || !readySocket ||
          progress.blocking.oldest || auditCount - initialAuditCount > auditHistoryLimit ||
          typeof record?.sessionID !== 'string' || !record.sessionID.trim() || record.sessionID === sm.sessionRecord.sessionID ||
          !Number.isSafeInteger(record.seq) || record.seq < 0 || typeof record.user?.id !== 'string' || !record.user.id.trim() ||
          record.user.id !== sm.bot.self_id || !Number.isFinite(heartbeatInterval) || heartbeatInterval <= 0) return false
      // Keep the SDK/runtime and in-flight REST/business work. Only replace the
      // transport, fence old callbacks/checkpoints, and adopt the already READY
      // candidate. There is no second Identify or account logout here.
      generation++
      clearTimeout(retryTimer)
      retryTimer = recovery = undefined
      attemptPromise = undefined
      failures = 0
      // The old Session can still Resume if the process stops before the
      // candidate checkpoint's atomic put. Only discardResume deletes it.
      forgetSession()
      priorAudits = new Map(recentAudits)
      closeSocket(listening?.socket || sm.bot.ws)
      identity = { ...record.user }
      sm.bot.nickname = identity.username || sm.bot.nickname
      sm.bot.status = identity.status || 0
      sm.sessionRecord = { sessionID: record.sessionID, seq: record.seq }
      sm.heartbeatParam.d = Math.max(record.seq, receivedSeq || 0)
      progress.reset(record.seq)
      commitProtection?.()
      sm.bot.ws = socket
      sm.startListen({ heartbeatInterval, frames })
      return isActive() && !terminal
    },
    dispose () { disposed = true; stop(); resetFrames() },
    isActive,
    get pausedByPolicy () { return pausedByPolicy },
    get terminal () { return terminal },
    get busy () { return !!(attemptPromise || retryTimer || recovery) || health.state === 'connecting' },
    get signal () { return abort.signal },
    get generation () { return generation },
    get readySocket () { return isActive() && readySocket === sm.bot.ws ? readySocket : null }
  }
  sm.stop = stop
  sm.start = () => start(false)
  function start (policyRecovery) {
    if (disposed || retiring || ingressSealed || !isCurrent()) return Promise.reject(abortError())
    pausedByPolicy = false
    retryExhausted = false
    if (abort.signal.aborted) {
      abort = new AbortController()
      // An immediate policy restart uses the first automatic attempt.
      health.attempts = failures = policyRecovery ? 1 : 0
      if (!policyRecovery) wasOnline = false
    }
    if (terminal) failures = 0
    terminal = false
    if (!identity && sm.bot.self_id) identity = { id: sm.bot.self_id, username: sm.bot.nickname, status: sm.bot.status || 0 }
    sm.userClose = false
    if (controller.readySocket && sm.bot.ws?.readyState === 1) return Promise.resolve()
    const promise = waitReady()
    if (expectedRecovery && !expectedRecovery.timer) armExpectedRecovery()
    if (recovery) schedule()
    else if (!retryTimer && !listening) beginAttempt()
    return promise
  }

  sm.startListen = function (adopted, reservation) {
    const socket = sm.bot.ws
    const gateway = !adopted && sm.confirmedGateway
    if (!isActive() || !socket || listening?.socket === socket) return
    listening?.cleanup()
    const version = generation
    let timer
    let ackTimer
    let handshakeTimer
    let expiryTimer
    let pendingHeartbeat = false
    let interval
    let authenticated = false
    let authSent = false
    let helloReceived = false
    let authMode
    let requestedSeq
    let replayCount = 0
    let firstAck = false
    let businessVerified = false
    const socketAbort = new AbortController()
    let windowTarget, unseen
    const state = { socket, cleanup, reservation, retryLocal, scheduleExpiry }
    const current = () => listening === state && version === generation && isActive() && sm.bot.ws === socket
    const send = payload => {
      if (!current() || socket.readyState !== 1) return false
      if (payload.op === OpCode.HEARTBEAT) {
        clearTimeout(timer)
        timer = undefined
      }
      if (payload.op === OpCode.HEARTBEAT && !pendingHeartbeat) {
        pendingHeartbeat = true
        health.lastHeartbeatAt = Date.now()
        const configured = Number(getHeartbeatTimeout())
        const timeoutMs = Number.isFinite(configured) && configured > 0 ? configured : 60000
        // Node turns delays above INT32_MAX into 1 ms. Keep long configured
        // deadlines cancellable by the same ACK and socket cleanup paths.
        const deadline = performance.now() + timeoutMs
        const checkAck = () => {
          if (!current() || !pendingHeartbeat) return
          const remaining = deadline - performance.now()
          if (remaining > 0) {
            ackTimer = setTimeout(checkAck, Math.min(2147483647, remaining))
            return
          }
          log('warn', `[WS] 心跳超时 (${timeoutMs / 1000}s 无 ACK)，判定为掉线`)
          notify(onHeartbeatTimeout, { socket, timeoutMs })
          void reconnect('心跳 ACK 超时')
        }
        ackTimer = setTimeout(checkAck, Math.min(2147483647, timeoutMs))
      }
      try {
        const text = JSON.stringify(payload)
        const write = () => socket.send(text, error => {
          if (error && current()) { connectionError(error, 'send'); void reconnect('WebSocket 发送失败') }
        })
        if (payload.op === OpCode.IDENTIFY && reservation) reservation.identify(write)
        else write()
        return true
      } catch (error) { connectionError(error, 'send'); void reconnect('WebSocket 发送失败'); return false }
    }
    function clearHeartbeat () {
      clearTimeout(timer)
      clearTimeout(ackTimer)
      timer = ackTimer = undefined
      pendingHeartbeat = false
    }
    function cleanup () {
      reservation?.release()
      socketAbort.abort()
      clearTimeout(localTimer)
      localTimer = undefined
      clearHeartbeat()
      clearTimeout(handshakeTimer)
      clearTimeout(expiryTimer)
      socket.off('message', message)
      socket.off('close', close)
      socket.off('error', error)
      if (listening === state) {
        clearTimeout(replayTimer)
        replayTimer = undefined
        listening = undefined
        readySocket = null
        sm.alive = false
        health.transportState = 'disconnected'
        health.eventState = 'unverified'
      }
    }
    function close (code, reason) {
      if (!current()) return
      const detail = code === 4925 ? '官方 websocket 不可用，请解绑元器'
        : code === 4011 ? `网关要求多分片${sm.shards > 1 ? `（建议 ${sm.shards} 片）` : ''}，当前插件仅支持单分片，已停止自动重连`
        : WebsocketCloseReason.find(item => item.code === code)?.reason || '网关关闭连接'
      // Log metadata only, never credentials or full gateway payloads.
      log('warn', `[WS] 连接关闭 code=${code} stage=${authenticated ? 'ready' : authMode || 'hello'} ${detail} ${redact(reason).replace(/[\r\n]/g, ' ').slice(0, 200)}；收到=${health.rawDispatchCount} 过滤=${health.filteredDispatchCount} 完成=${health.completedDispatchCount} 失败=${health.dispatchErrorCount}`)
      health.lastCloseCode = code
      if (fatalCodes.has(code)) { halt(new Error(`WebSocket ${code}: ${detail}`)); return }
      const clearSession = [4006, 4007].includes(code) || (code >= 4900 && code <= 4913)
      void reconnect(code === 4903 ? '网关返回 4903，重新核查 Session 配额（不判定为回收）' : `连接关闭 (${code})`, { code, clearSession })
    }
    function error (err) {
      if (!current()) return
      connectionError(err || new Error('WebSocket transport error'), 'transport')
      void reconnect('WebSocket 传输错误')
    }
    function scheduleExpiry () {
      clearTimeout(expiryTimer)
      if (!current() || !authenticated || !coldResume || !canSaveSession()) return
      const deadline = Math.max(expiryRetryAt, progress.nextSkipAt)
      if (!Number.isFinite(deadline)) return
      expiryTimer = setTimeout(() => {
        if (!current() || readySocket !== socket || !canSaveSession()) return
        // Freeze precisely this decision until the sync batch is acknowledged.
        // Ordinary checkpoint retry/backoff also carries a pending decision.
        const rows = progress.stageSkips(Date.now())
        if (rows) saveSession(true)
        else scheduleExpiry()
      }, Math.min(2147483647, Math.max(0, deadline - Date.now())))
      expiryTimer.unref?.()
    }
    function markReady (resumed) {
      clearTimeout(handshakeTimer)
      clearExpectedRecovery()
      pauseResumeClock()
      resumeRecovery = undefined
      authenticated = true
      sm.isReconnect = false
      sm.alive = true
      sm.retry = 0
      readySince = Date.now()
      health.state = 'ready'
      health.attempts = 0
      health.nextRetryAt = 0
      readySocket = socket
      wasOnline = true
      health.protocolReadyAt = Date.now()
      health.eventState = 'unverified'
      health.session = wsSessionLabel(sm.sessionRecord.sessionID)
      health.receivedSeq = sm.heartbeatParam.d
      log('info', `[WS] ${resumed ? 'Session 恢复成功 (RESUMED)' : '鉴权成功 (READY)'} SessionID=${health.session} 处理seq=${sm.sessionRecord.seq} 接收seq=${sm.heartbeatParam.d} 补发=${replayCount}；业务事件待验证`)
      sm.emit(SessionEvents.EVENT_WS, { eventType: SessionEvents.READY })
      notify(ready => onReady(ready, gateway), socket)
      // A replacement socket cannot accept the old READY profile response.
      // Carry an interrupted check through one Resume, never a settled one.
      if (!resumed) readyProfilePending = Boolean(identity?.username)
      if (readyProfilePending) notify(async ready => {
        if (resumed) readyProfilePending = false
        try { await onReadyProfile(ready) } finally {
          if (current() && readySocket === ready) readyProfilePending = false
        }
      }, socket)
      settleReady()
      scheduleExpiry()
      scheduleDispatchReplay()
    }
    function recoverOverflow (status) {
      saveSession()
      if (status === 'overflow-blocked') halt(new Error('Session 补发未清理积压，达到精确序号追踪上限'), 'dispatch')
      else if (status === 'overflow-full') void reconnect('达到稀疏事件追踪上限，暂停接收并使用当前 Session 补发', { expected: true })
      else scheduleDispatchReplay()
    }
    function message (data) { receiveFrame(data) }

    function retryLocal (seq) {
      const frame = retryFrames.get(seq)
      if (!frame || !current()) return
      const { text, internal, receivedWall } = frame
      let payload
      try { payload = toObject(text) } catch {}
      if (!payload || payload.s !== seq || payload.op !== OpCode.DISPATCH) {
        forgetFrame(seq)
        reportDispatchError(new Error('本地缓存帧无效，保留原处理位置'), 'local-retry', seq)
        return
      }
      const delivery = progress.admit(seq, payload.t)
      if (delivery.status === 'overflow-blocked') { recoverOverflow(delivery.status); return }
      if (delivery.status !== 'accepted') return
      delivery.work.localRetries = (delivery.work.localRetries || 0) + 1
      dispatchFrame(text, payload, delivery, { local: true, internal, audit: auditNotice(payload.t) && auditReceipt(payload), receivedAt: performance.now(), receivedWall })
    }

    function receiveFrame (data, buffered = false, bufferedWall) {
      if (!current()) return
      const receivedAt = performance.now()
      health.lastFrameAt = Date.now()
      const receivedWall = buffered ? bufferedWall : health.lastFrameAt
      if (health.transportState !== 'acknowledged') health.transportState = 'open'
      let payload
      try { payload = toObject(data) } catch (err) {
        // JSON.parse errors may include message text or credentials. Log only
        // the phase and safe stack locations, not the malformed frame fragment.
        connectionError({ message: 'WebSocket帧不是有效JSON', stack: err.stack }, 'frame')
        void reconnect('网关消息解析失败')
        return
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
      const { op, t, d, s } = payload
      if (op === OpCode.HELLO) {
        if (helloReceived || !Number.isFinite(d?.heartbeat_interval) || d.heartbeat_interval <= 0) return
        helloReceived = true
        interval = sm.heartbeatInterval = d.heartbeat_interval
        const resume = sm.isReconnect && hasSession()
        const authenticate = async () => {
          for (;;) {
            if (!current()) return
            // Resume skips pacing but needs the same token check.
            if (sm.needsAccessTokenRefresh?.()) {
              if (resume) pauseResumeClock()
              await sm.getAccessToken()
              if (!current()) return
              if (sm.needsAccessTokenRefresh()) throw new Error('WebSocket 鉴权凭证已失效')
            }
            const wait = !resume && reservation?.waitForIdentify?.(socketAbort.signal)
            if (!wait) break
            await wait
          }
          authSent = true
          authMode = resume ? 'resume' : 'identify'
          requestedSeq = sm.sessionRecord.seq
          health.authMode = authMode
          health.resumeRequestedSeq = resume ? requestedSeq : null
          health.resumedSeq = null
          if (resume) {
            windowTarget = progress.replayTarget?.seq
            unseen = progress.openWindow()
            resumeRecovery ||= { attempts: 0, idleMs: 0, totalMs: 0, maxSeq: requestedSeq }
            resumeRecovery.maxSeq = Math.max(resumeRecovery.maxSeq, requestedSeq)
            resumeRecovery.attempts++
            clearTimeout(handshakeTimer)
            watchResume()
          }
          const intents = resume ? undefined : sm.getValidIntends()
          log('info', `[WS] 发送 ${resume ? `Resume SessionID=${wsSessionLabel(sm.sessionRecord.sessionID)} 请求seq=${requestedSeq}` : `Identify intents=${intents} shard=0/1`}`)
          const sent = send({
            op: resume ? OpCode.RESUME : OpCode.IDENTIFY,
            d: resume
              ? { token: `QQBot ${sm.access_token}`, session_id: sm.sessionRecord.sessionID, seq: requestedSeq }
              : { token: `QQBot ${sm.access_token}`, intents, shard: [0, 1] }
          })
          if (sent && !resume) {
            try { Promise.resolve(onIdentify()).catch(report) } catch (error) { report(error) }
          }
        }
        const failed = err => {
          if (!current()) return
          if (err?.fatal) { halt(err, 'authenticate'); return }
          connectionError(err, 'authenticate')
          void reconnect('WebSocket 鉴权准备失败')
        }
        try {
          const permit = !resume && beforeIdentify({ signal: socketAbort.signal })
          const attempt = permit?.then ? permit.then(authenticate) : authenticate()
          attempt.catch(failed)
        } catch (err) { failed(err) }
        return
      }
      if (op === OpCode.RECONNECT) { void reconnect('服务端要求重连 (OpCode 7)', { expected: true }); return }
      if (op === OpCode.INVALID_SESSION) {
        void reconnect('Session 无效 (OpCode 9)，回退 Identify', { clearSession: true })
        return
      }
      if (op === OpCode.HEARTBEAT) { if (authSent) send(sm.heartbeatParam); return }
      if (op === OpCode.DISPATCH && t === SessionEvents.READY) {
        const user = d?.user
        if (authenticated || authMode !== 'identify' || typeof d?.session_id !== 'string' || !d.session_id.trim() ||
            typeof user?.id !== 'string' || !user.id.trim() || !Number.isSafeInteger(s) || s < 0) return
        clearHeartbeat()
        identity = { id: user.id, username: user.username, status: user.status || 0 }
        sm.bot.self_id = user.id
        sm.bot.nickname = user.username
        sm.bot.status = user.status || 0
        sm.sessionRecord.sessionID = d.session_id
        sm.sessionRecord.seq = sm.heartbeatParam.d = s
        sessionEpoch++
        coldResume = false
        coldReplayThrough = undefined
        adoptedConsumed.clear()
        priorAudits = undefined
        dispatchReplay = undefined
        nextReplayAt = 0
        resetFrames()
        progress.reset(s)
        health.pendingDispatchCount = 0
        saveSession(true)
        markReady(false)
        sm.emit(SessionEvents.READY, { eventType: SessionEvents.READY, msg: d })
        send(sm.heartbeatParam)
        return
      }
      if (op === OpCode.DISPATCH && t === SessionEvents.RESUMED) {
        if (!hasSession() || !authSent || authMode !== 'resume' || authenticated) return
        if (!Number.isSafeInteger(s) || s < requestedSeq) {
          void reconnect(`RESUMED序号异常：请求seq=${requestedSeq} 返回seq=${Number.isSafeInteger(s) ? s : 'invalid'}`, { clearSession: true })
          return
        }
        health.resumedSeq = s
        log('info', `[WS] 收到RESUMED 请求seq=${requestedSeq} 返回seq=${s} 补发事件=${replayCount}`)
        sm.heartbeatParam.d = Math.max(sm.heartbeatParam.d || 0, s)
        // A process may have stopped between receipt and its last checkpoint.
        // After cold restore, only actual replayed work can move this cursor.
        if (!coldResume) progress.confirmResume(s)
        // Only the initial cold replay can add to the uncertain window. Frames
        // first delivered during a later disconnect use the current policy.
        if (coldResume && coldReplayThrough === undefined) coldReplayThrough = Math.max(s, resumeRecovery.maxSeq, restoredThrough)
        if (dispatchReplay) log('info', `[WS] 业务补发窗口结束 目标seq=${dispatchReplay.seq} 请求seq=${requestedSeq} 当前seq=${progress.cursor} 目标帧=${dispatchReplay.received ? '已收到' : '未看到'}`)
        if (unseen) {
          const { counted, stopped, first, idle } = progress.finishWindow(requestedSeq, s, Date.now(), unseen, windowTarget)
          if (counted || idle) {
            if (counted) log(stopped ? 'warn' : 'info', `[WS] 历史补发未命中 ${counted}条 首个seq=${first.seq} 次数=${first.count}/3 差值=${first.gap} 阈值=1000 本轮暂停主动补发=${stopped}条`)
            if (idle) log(idle === 3 ? 'warn' : 'info', `[WS] 目标seq=${windowTarget} ${unseen.has(windowTarget) ? '恢复序号未超过目标' : '已收到但本地未完成'} 连续无进展=${idle}/3${idle === 3 ? ' 暂停主动补发，保留原进度' : ''}`)
            saveSession(true)
          }
        }
        unseen = undefined
        markReady(true)
        if (!firstAck && !pendingHeartbeat) send(sm.heartbeatParam)
        return
      }
      if (op === OpCode.HEARTBEAT_ACK) {
        if ((!authenticated && authMode !== 'resume') || !pendingHeartbeat) return
        health.lastAckAt = Date.now()
        health.transportState = 'acknowledged'
        if (!firstAck) {
          firstAck = true
          log('info', `[WS] 首次心跳ACK正常；${authenticated ? '协议已就绪' : '仍等待RESUMED'}，${businessVerified ? '业务事件已验证' : '业务事件待验证'}`)
        }
        clearHeartbeat()
        timer = setTimeout(() => send(sm.heartbeatParam), interval)
        return
      }
      if (op === OpCode.DISPATCH && (authenticated || authMode === 'resume')) {
        if (maintenanceReader) {
          if (Number.isSafeInteger(s)) sm.heartbeatParam.d = Math.max(s, sm.heartbeatParam.d || 0)
          if (authenticated && t === 'C2C_MESSAGE_CREATE') {
            try { maintenanceReader(payload) } catch (error) { report(error) }
          }
          return
        }
        const audit = auditNotice(t) && auditReceipt(payload)
        let internal = adoptedConsumed.has(s) || handledAudit(priorAudits, audit)
        if (!internal) {
          try { internal = onRawDispatch(payload, { live: authenticated, newSeq: Number.isSafeInteger(s) && !progress.status(s) }) === true } catch (error) { report(error) }
        }
        health.lastRawDispatchAt = Date.now()
        health.rawDispatchCount++
        health.receivedSeq = Number.isSafeInteger(s) ? s : null
        if (!authenticated && authMode === 'resume') {
          replayCount++
          if (Number.isSafeInteger(s) && s > resumeRecovery.maxSeq) {
            resumeRecovery.maxSeq = s
            watchResume(true)
          }
        }
        const filtered = reason => {
          health.filteredDispatchCount++
          filteredSinceLog++
          if (Date.now() - lastFilterLogAt < 60000) return
          lastFilterLogAt = Date.now()
          log(authenticated && reason === '已确认seq' ? 'warn' : 'info', `[WS] 网关事件过滤：${reason} event=${String(t || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 100)} seq=${Number.isSafeInteger(s) ? s : 'invalid'} 处理seq=${sm.sessionRecord.seq} 本段过滤=${filteredSinceLog} 累计过滤=${health.filteredDispatchCount}`)
          filteredSinceLog = 0
        }
        if (!Number.isSafeInteger(s) || s < 0) { filtered('无效seq'); return }
        if (dispatchReplay?.seq === s && !dispatchReplay.received) {
          dispatchReplay.received = true
          log('info', `[WS] 收到业务补发目标帧 seq=${s} 请求seq=${dispatchReplay.requested} 当前seq=${progress.cursor}`)
        }
        // Receipt and processing are independent, including duplicate frames.
        if (s >= (sm.heartbeatParam.d || 0)) sm.heartbeatParam.d = s
        // The first replay frame beyond the requested cursor proves the server
        // has accepted Resume. ACKs can then keep this socket alive even before
        // the replay ends; they do not mark the application connection ready.
        if (!authenticated && authMode === 'resume' && s > requestedSeq && !firstAck && !pendingHeartbeat) send(sm.heartbeatParam)
        if (s <= sm.sessionRecord.seq) { filtered('已确认seq'); return }
        const existing = progress.status(s)
        const uncertain = coldResume && (coldReplayThrough === undefined || s <= coldReplayThrough)
        const needsPolicy = !existing || (uncertain && existing === 'failed' && progress.trackedPolicy(s) === undefined)
        const receiptPolicy = !internal && needsPolicy ? (progress.refusedPolicy(s) ?? chatReceiptPolicy(payload, { uncertain })) : undefined
        unseen?.delete(s)
        const overflow = progress.overflow
        const delivery = progress.admit(s, t, receiptPolicy)
        if (overflow?.miss && delivery.status === 'accepted') scheduleExpiry()
        if (delivery.status !== 'accepted') {
          if (delivery.status === 'skip-pending' || delivery.status === 'overflow' || delivery.status === 'overflow-full') {
            cacheFrame(s, data, { internal, receivedWall })
          }
          if (delivery.status.startsWith('overflow')) {
            filtered('未确认事件已达上限，等待重放')
            recoverOverflow(delivery.status)
          } else filtered(delivery.status === 'skip-pending' ? '跳过决定待落盘' : '已有处理中或已完成副本')
          return
        }
        dispatchFrame(data, payload, delivery, { internal, audit, receivedAt, receivedWall })
      }
    }

    function dispatchFrame (data, payload, delivery, { internal, audit, receivedAt, receivedWall, local }) {
      const { t, s } = payload
      const replay = !authenticated || delivery.retryFailed || local === true
      const liveEvent = !local && !internal && !replay && isBusinessEvent(payload)
      forgetFrame(s)
      if (authenticated && !delivery.retryFailed && /^(?:GROUP(?:_AT)?|C2C)_MESSAGE_CREATE$/.test(t)) delivery.work.receivedAt ??= receivedWall
      health.pendingDispatchCount++
      saveSession()
      const epoch = sessionEpoch
      const signal = abort.signal
      // A retry within the same Session only supersedes this sequence's old dispatch.
      if (delivery.work.dispatchValidity) delivery.work.dispatchValidity.active = false
      const validity = delivery.work.dispatchValidity = { active: true }
      const isDispatchCurrent = () => validity.active && epoch === sessionEpoch && !signal.aborted && isCurrentSession()
      const cacheRetry = () => {
        if (!disposed && /MESSAGE_CREATE$/.test(t)) cacheFrame(s, data, { receivedWall,
          due: local ? Date.now() + 5000 : 0 })
      }
      let settled = false
      const done = error => {
        if (settled || epoch !== sessionEpoch) return
        settled = true
        health.pendingDispatchCount--
        if (!isDispatchCurrent()) {
          const work = delivery.work
          if (work.historyRequired && (!work.businessFailed || !work.history)) {
            work.stage = 'history-interrupted'
            delivery.complete({ code: 'QQBOT_HISTORY_RETRY' })
            cacheRetry()
            scheduleDispatchReplay()
          } else delivery.complete(abortError())
          saveSession()
          return
        }
        const cursor = progress.cursor
        if (error?.code === 'QQBOT_HISTORY_RETRY') cacheRetry()
        delivery.complete(error)
        if (cursor === progress.cursor) {
          confirmDispatchReplay(cursor)
          saveSession()
        }
        if (error) { health.dispatchErrorCount++; reportDispatchError(error, t, s) }
        else {
          if (audit && !internal) {
            auditCount++
            const complete = audit.complete || recentAudits.get(audit.key) === true
            recentAudits.delete(audit.key)
            recentAudits.set(audit.key, complete)
            if (recentAudits.size > auditHistoryLimit) recentAudits.delete(recentAudits.keys().next().value)
          }
          health.completedDispatchCount++
          health.lastProcessedAt = Date.now()
          if (liveEvent && !businessVerified && current()) {
            businessVerified = true
            health.eventState = 'verified'
            log('info', `[WS] 首次业务事件处理完成 event=${String(t || '').replace(/[^\w.-]/g, '_').slice(0, 100)} seq=${s}；处理seq=${sm.sessionRecord.seq}`)
          }
        }
        scheduleDispatchReplay()
      }
      health.lastDispatchAt = Date.now()
      if (internal) { done(); return }
      try {
        const detail = { retryFailed: delivery.retryFailed, isCurrent: isDispatchCurrent }
        detail.received = { monotonic: receivedAt, wall: receivedWall, replay }
        if (groupStateNotices.has(t) ||
            /^(?:(?:GROUP(?:_AT)?|C2C|DIRECT|AT)_MESSAGE_CREATE|MESSAGE_CREATE|MESSAGE_AUDIT_(?:PASS|REJECT)|INTERACTION_CREATE|GROUP_MEMBER_(?:ADD|REMOVE)|GROUP_(?:(?:ADD|DEL)_ROBOT|JOIN_REQUEST)|FRIEND_(?:ADD|DEL)|C2C_MSG_(?:RECEIVE|REJECT))$/.test(t)) {
          detail.inbound = delivery.work
          detail.inbound.replay = replay
          detail.inbound.requestReplay = scheduleDispatchReplay
          detail.inbound.isCurrent = isDispatchCurrent
          if (!/MESSAGE_CREATE$/.test(t)) detail.inbound.historyRequired = true
        }
        const dispatch = () => sm.bot.dispatchEvent(t, payload, detail)
        const work = resolveChatReceiptPolicy && (detail.inbound?.receiptPolicy & 4)
          ? Promise.resolve().then(async () => {
            detail.inbound.historyRequired = true
            detail.inbound.stage = 'chat-receipt-policy'
            const policy = await resolveChatReceiptPolicy(payload, detail.inbound.receiptPolicy)
            if (!isDispatchCurrent()) throw abortError()
            detail.inbound.receiptPolicy = policy
            return dispatch()
          })
          : dispatch()
        if (work?.then) {
          const pending = Promise.resolve(work).then(() => done(), error => done(error || new Error('事件处理Promise被拒绝')))
          dispatches.add(pending)
          pending.finally(() => dispatches.delete(pending)).catch(report)
        }
        else done()
      } catch (err) { done(err || new Error('事件处理失败')) }
    }
    listening = state
    readySocket = null
    sm.alive = false
    health.eventState = 'unverified'
    socket.on('close', close)
    socket.on('error', error)
    socket.on('message', message)
    if (adopted) {
      interval = sm.heartbeatInterval = adopted.heartbeatInterval
      authSent = helloReceived = true
      health.authMode = authMode = 'identify'
      health.resumeRequestedSeq = health.resumedSeq = null
      // Register every known sequence before READY listeners or socket writes
      // can interrupt the drain. RESUMED alone cannot acknowledge this backlog.
      for (const { seq, event, consumed, receiptPolicy, text } of adopted.frames) {
        if (event === SessionEvents.READY || event === SessionEvents.RESUMED || !Number.isSafeInteger(seq) || seq <= progress.cursor) continue
        progress.rememberOverflow(seq, event, receiptPolicy)
        if (consumed || (auditNotice(event) && handledAudit(priorAudits, auditReceipt(toObject(text))))) adoptedConsumed.add(seq)
      }
      state.drainingCandidate = true
      try {
        saveSession(true)
        markReady(false)
        for (const { text, receivedWall } of adopted.frames) receiveFrame(text, true, receivedWall)
      } finally {
        state.drainingCandidate = false
        if (current()) scheduleDispatchReplay()
      }
      if (!current()) return
      log('warn', '[WS] 旧路径不可靠，已由业务检测候选连接接管（未再次Identify）')
      send(sm.heartbeatParam)
      return
    }
    handshakeTimer = setTimeout(() => {
      if (!current() || authenticated) return
      void reconnect('WebSocket READY/RESUMED 握手超时 (60s)')
    }, 60000)
  }
  return controller
}
