import { createSessionProgress } from './sessionProgress.js'

// Project a single synchronous Level batch without moving the live cursor.
// Even an interruption before the in-memory acknowledgement leaves a complete
// post-skip snapshot and its permanent audit in the same database.
function projectSkips (snapshot) {
  const { replaySkips, ...value } = snapshot
  const copy = createSessionProgress(() => {})
  copy.reset(value.seq, value.checkpoint, value.replaySummary)
  copy.commitSkips(replaySkips)
  return { ...value, seq: copy.cursor, checkpoint: copy.checkpoint(), replaySummary: copy.summary }
}

// A clear belongs to the storage key, including across SDK replacement.
const sessionFences = new WeakMap()
const nonBlankId = value => typeof value === 'string' && Boolean(value.trim())

// Version 2 stores only acknowledged application progress, never just received
// frames. Old snapshots used an unsafe cursor and must not be resumed.
export function createWsSession ({ store, id, appid, environment, signature, isCurrent, onError = () => {}, onReplayCommit, onReplayFailure, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const key = `${id}:${appid}:${environment}`
  let fences = sessionFences.get(store)
  if (!fences) sessionFences.set(store, fences = new Map())
  if (!fences.has(key)) fences.set(key, { generation: 0 })
  const fence = fences.get(key)
  let pending
  let timer
  let writing
  let failures = 0
  let disposed = false
  let closing
  let lastSessionID
  let saved
  let reservation, verifyTimer
  const enabled = () => store.sessionSaving?.(id) ?? store.settings(id).sessionSave
  function settle (decision, committed) {
    if (!decision || reservation !== decision) return
    reservation = undefined
    if (disposed || !isCurrent()) return
    const notify = committed ? onReplayCommit : onReplayFailure
    notify?.(decision.sessionID, decision.rows)
  }
  function cancelDecision () {
    const decision = reservation
    if (!decision || decision.clearing) return
    decision.clearing = true
    // Never await the sessions queue from its own clear listener. Let the
    // active writer classify its result before inspecting any lost ACK.
    const verify = async () => {
      if (disposed || !isCurrent() || reservation !== decision) return
      try {
        const committed = decision.uncertain && await store.reconcileClearedSkips(key, decision.sessionID, decision.rows)
        settle(decision, committed)
      } catch (error) {
        onError(error)
        if (disposed || reservation !== decision) return
        verifyTimer = setTimer(verify, 5000)
        verifyTimer.unref?.()
      }
    }
    void Promise.resolve(writing).then(verify, verify).catch(onError)
  }
  const invalidated = new Set()
  const cancelPending = () => {
    cancelDecision()
    fence.generation++
    saved = undefined
    pending = undefined
    fence.clear = undefined
    failures = 0
    clearTimer(timer)
    timer = undefined
  }
  const unsubscribeClear = store.onSessionCacheClear?.(cancelPending)

  function schedule (ms) {
    if (timer || disposed || !isCurrent() || store.sessionCacheCleared) return
    timer = setTimer(() => { timer = undefined; void flush().catch(() => {}) }, ms)
    timer.unref?.()
  }

  function flush () {
    clearTimer(timer)
    timer = undefined
    if (store.sessionCacheCleared) pending = undefined
    const tombstone = fence.clear
    if (tombstone && !disposed && isCurrent() && !store.sessionCacheCleared) return deleteInvalidated(tombstone).then(() => flush())
    if (writing) return writing.then(() => pending ? flush() : undefined)
    if (disposed || !isCurrent() || !pending) return Promise.resolve()
    const operation = pending
    const promise = Promise.resolve().then(async () => {
      if (disposed || !isCurrent() || store.sessionCacheCleared || operation.generation !== fence.generation ||
          invalidated.has(operation.value.sessionID) || !enabled()) {
        if (pending === operation) { cancelDecision(); pending = undefined }
        return
      }
      const progress = operation.readProgress?.()
      const record = progress ? { ...operation.value, ...progress } : operation.value
      const rows = record.replaySkips
      // Re-enabling saving cannot race the outstanding audit verification
      // with another submission of the same decision.
      if (reservation?.clearing && rows === reservation.rows) throw Error('跳过记录正在核对，暂缓提交 Session')
      const snapshot = rows?.length ? projectSkips(record) : record
      // Some callers supply only a lazy progress reader.
      if (rows?.length && reservation?.rows !== rows) reservation = { sessionID: snapshot.sessionID, rows }
      const decision = rows?.length ? reservation : undefined
      let stored
      try { stored = await store.saveSession(key, snapshot, rows) } catch (error) {
        if (error?.code === 'QQBOT_SKIP_NOT_WRITTEN') settle(decision, false)
        else if (decision) decision.uncertain = true
        throw error
      }
      if (stored !== false && !store.sessionCacheCleared && operation.generation === fence.generation) {
        saved = { sessionID: snapshot.sessionID, seq: snapshot.seq, generation: fence.generation }
      }
      if (stored !== false) settle(decision, true)
      else if (decision) cancelDecision()
      if (pending === operation) pending = undefined
      failures = 0
    }).catch(error => {
      if (store.sessionCacheCleared) return
      onError(error)
      if (!pending || operation.generation !== fence.generation) throw error
      // A newer snapshot may have armed the normal two-second timer while
      // this write was pending. Back off from the failure, keeping that snapshot.
      clearTimer(timer)
      timer = undefined
      failures++
      schedule(Math.min(60000, 5000 * 2 ** Math.min(failures - 1, 4)))
      throw error
    }).finally(() => { if (writing === promise) writing = undefined })
    writing = promise
    promise.catch(() => {})
    return promise.then(() => pending ? flush() : undefined)
  }

  function deleteInvalidated (operation, onDeleteReported) {
    const deletion = operation.deletion ||= Promise.resolve(operation.writing).catch(() => {}).then(() => {
      if (!store.sessionCacheCleared) return store.saveSession(key, null)
    }).then(() => {
      if (fence.clear === operation) fence.clear = undefined
    }).finally(() => { operation.deletion = undefined })
    return deletion.catch(error => {
      // clear, READY and flush may all await the same deletion. Only its
      // current owner replaces the normal checkpoint timer, once per attempt.
      if (fence.clear === operation && operation.reported !== deletion && !store.sessionCacheCleared && !disposed && isCurrent()) {
        operation.reported = deletion
        clearTimer(timer)
        timer = undefined
        schedule(5000)
        onError(error)
      }
      if (operation.reported === deletion) onDeleteReported?.()
      throw error
    })
  }

  function update (record, { immediate = false, readProgress, replaySkips = record?.replaySkips } = {}) {
    if (closing || disposed || !isCurrent() || store.sessionCacheCleared || !enabled()) return
    if (!nonBlankId(record?.sessionID) || (record.user != null && !nonBlankId(record.user.id)) || !Number.isSafeInteger(record.seq) || record.seq < 0) return
    if (invalidated.has(record.sessionID)) return
    lastSessionID = record.sessionID
    if (replaySkips?.length && reservation?.rows !== replaySkips) reservation = { sessionID: record.sessionID, rows: replaySkips }
    const user = record.user ? { id: record.user.id, username: record.user.username, status: record.user.status || 0 } : undefined
    const value = { version: 2, sessionID: record.sessionID, seq: record.seq, user, signature, updatedAt: now() }
    if (record.checkpoint) value.checkpoint = record.checkpoint
    if (record.replaySummary) value.replaySummary = record.replaySummary
    if (record.replaySkips) value.replaySkips = record.replaySkips
    if (record.consumed?.length) value.consumed = record.consumed
    if (Number.isSafeInteger(record.cleanThrough) && record.cleanThrough >= record.seq) value.cleanThrough = record.cleanThrough
    pending = { value, readProgress, generation: fence.generation }
    if (immediate) void flush().catch(() => {})
    else schedule(2000)
  }

  function clear ({ force = false, invalidated: rejectOld = false, onDeleteReported } = {}) {
    cancelDecision()
    fence.generation++
    if (rejectOld && lastSessionID) {
      invalidated.add(lastSessionID)
      if (invalidated.size > 64) invalidated.delete(invalidated.values().next().value)
    }
    if (store.sessionCacheCleared) { cancelPending(); return writing || Promise.resolve() }
    pending = undefined
    if (!force && !store.settings(id).sessionSave) return writing || Promise.resolve()
    clearTimer(timer); timer = undefined
    // New snapshots and restores must wait for the deletion, including when
    // Session saving is turned back on while the deletion is still pending.
    const operation = fence.clear ||= { writing }
    return deleteInvalidated(operation, onDeleteReported)
  }

  async function restore ({ onDeleteReported } = {}) {
    if (closing || disposed || !isCurrent() || store.sessionCacheCleared || !store.settings(id).sessionSave) return null
    const generation = fence.generation
    // Multiple controllers can overlap while replacing an SDK for this key.
    // Serialize the read and consumption so only one sees a clean boundary.
    const read = () => readSnapshot(generation, onDeleteReported)
    const operation = fence.restoring ? fence.restoring.catch(() => {}).then(read) : read()
    fence.restoring = operation
    try { return await operation } finally { if (fence.restoring === operation) fence.restoring = undefined }
  }

  async function readSnapshot (generation, onDeleteReported) {
    if (fence.clear) await deleteInvalidated(fence.clear, onDeleteReported)
    const value = await store.loadSession(key)
    const current = () => generation === fence.generation && store.settings(id).sessionSave && !closing && !disposed && isCurrent() && !store.sessionCacheCleared && !fence.clear
    if (!current()) return null
    if (value?.version === 2 && value.signature === signature && nonBlankId(value.sessionID) && nonBlankId(value.user?.id) &&
        Number.isSafeInteger(value.seq) && value.seq >= 0 && Number.isFinite(value.updatedAt) && Math.abs(value.updatedAt) <= 8.64e15 && !invalidated.has(value.sessionID)) {
      if (Object.hasOwn(value, 'cleanThrough')) {
        // Consume the proof before this owner can receive its first frame. A
        // second process crash may precede even the first throttled checkpoint.
        const active = { ...value }
        delete active.cleanThrough
        if (await store.saveSession(key, active) === false || !current()) return null
      }
      lastSessionID = value.sessionID
      saved = { sessionID: value.sessionID, seq: value.seq, generation }
      return value
    }
    if (value) await clear({ onDeleteReported })
    return null
  }

  function dispose (snapshot) {
    if (closing) return closing
    if (snapshot?.user) update(snapshot)
    closing = flush().finally(() => { disposed = true; clearTimer(timer); clearTimer(verifyTimer); timer = undefined; unsubscribeClear?.() })
    return closing
  }

  return { restore, update, clear, flush, dispose,
    confirmedSeq: sessionID => saved?.generation === fence.generation && saved.sessionID === sessionID ? saved.seq : undefined }
}
export function restoreWsIdentity (sm, saved) {
  if (!nonBlankId(saved?.sessionID) || !nonBlankId(saved.user?.id)) return false
  sm.bot.self_id = saved.user.id
  sm.bot.nickname = saved.user.username || ''
  sm.bot.status = saved.user.status || 0
  sm.sessionRecord = { sessionID: saved.sessionID, seq: saved.seq }
  sm._qqbotRestoredSession = { checkpoint: saved.checkpoint, consumed: saved.consumed, cleanThrough: saved.cleanThrough, replaySummary: saved.replaySummary }
  sm.heartbeatParam.d = saved.seq
  return true
}
