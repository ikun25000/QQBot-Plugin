const HISTORY_LIMIT = 512
const PRIORITY_RESERVE = 32
const stillWriting = Symbol('history still writing')

function historyError (message) {
  return Object.assign(new Error(message), { code: 'QQBOT_HISTORY_RETRY' })
}

async function waitForCommit (commit, timeout) {
  let timer
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(stillWriting), timeout) })
  try { return await Promise.race([commit, deadline]) } finally { clearTimeout(timer) }
}

export function processInboundHistory (options) {
  const { delivery } = options
  return delivery.processing ||= finishInboundHistory(options).finally(() => { delete delivery.processing })
}

async function finishInboundHistory ({ runtime, delivery, priority, writeHistory, enqueue, observe, priorityWait = 500, normalWait = 2000 }) {
  delivery.historyRequired = true
  const checkCurrent = () => {
    if (delivery.isCurrent?.() === false) throw new DOMException('消息所属 Session 已失效', 'AbortError')
  }
  let businessError = delivery.businessFailed && new Error('本条业务已开始但未确认，保留失败状态')
  const needsBusiness = () => !delivery.businessDone && !delivery.businessFailed
  const runBusiness = async (seq, stage = 'business') => {
    checkCurrent()
    delivery.stage = stage
    try {
      await enqueue(seq)
      delivery.businessDone = true
    } catch (error) {
      if (error?.code === 'QQBOT_MESSAGE_QUEUE_FULL') return historyError('高优先级消息队列已满，业务尚未开始，等待重放')
      if (error?.code === 'QQBOT_HISTORY_RETRY') return error
      // A started handler may already have sent a reply. Keep its failure for
      // this Session and do not run it again from local recovery or a duplicate.
      delivery.businessFailed = true
      businessError = error || new Error('本条业务执行失败')
      delivery.requestReplay?.()
    }
  }
  checkCurrent()

  const limit = HISTORY_LIMIT - (priority ? 0 : PRIORITY_RESERVE)
  delivery.canReplay = () => Boolean(delivery.history) || (runtime.pendingHistory || 0) < limit
  let result = delivery.history
  let late = false
  if (!result && delivery.canReplay()) {
    delivery.stage = 'history'
    runtime.pendingHistory = (runtime.pendingHistory || 0) + 1
    const finish = observe('start')
    const commit = Promise.resolve().then(async () => {
      // A failed repair may retry after history was deleted or changed.
      delete delivery.dauHistoryId
      delete delivery.dauHistoryReceipt
      const seq = await writeHistory()
      // Priority dispatch can precede verification. A cold checkpoint keeps
      // the outcome but loses the callback. Retry either repair with history.
      if (delivery.dauHistoryId) {
        if (delivery.reconcileDauHistory) await delivery.reconcileDauHistory(delivery.dauHistoryId)
        else if (delivery.dauHistoryReceipt) await runtime.dau?.recoverInboundHistory(delivery.dauHistoryReceipt, delivery.dauHistoryId)
      }
      return seq
    }).then(seq => {
      if (seq) observe('committed')
      return (delivery.history = { seq })
    }, () => {
      observe('failed')
      return { error: historyError('聊天历史写入失败，等待重放'), stage: 'history-failed' }
    }).finally(() => {
      runtime.pendingHistory--
      finish?.()
      // A different event in the same Bot may be waiting for a write slot.
      delivery.requestReplay?.()
    })
    result = await waitForCommit(commit, priority && needsBusiness() ? priorityWait : normalWait)
    if (result === stillWriting) {
      late = true
      observe('wait-timeout')
      if (priority && needsBusiness()) {
        observe('priority-before-commit')
        await runBusiness(0, 'business-before-history')
      }
      delivery.stage = 'history-late'
      result = await commit
    }
  } else if (!result) {
    observe('admission-full')
    result = { error: historyError('历史记录写入队列已满，等待重放'), stage: 'history-capacity' }
  }
  checkCurrent()
  if (result.error) {
    if (priority && needsBusiness()) {
      observe('priority-before-commit')
      await runBusiness(0, 'business-before-history')
    }
    delivery.stage = result.stage
    throw result.error
  }
  if (needsBusiness()) {
    if (late) observe('local-enqueue')
    const retry = await runBusiness(result.seq, late ? 'business-late' : 'business')
    if (retry) {
      delivery.stage = delivery.stage === 'business-receipt' ? 'business-receipt' : 'business-capacity'
      throw retry
    }
  }
  if (businessError) {
    delivery.stage = 'business-failed'
    throw businessError
  }
  checkCurrent()
  if (late) observe('local-confirmed')
}
