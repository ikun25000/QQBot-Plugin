const ordinaryChat = /^(?:GROUP(?:_AT)?|C2C)_MESSAGE_CREATE$/
const missing = miss => miss && (miss.count >= 3 || (miss.count >= 2 && miss.gap > 1000))
const paused = miss => missing(miss) || miss?.idle >= 3
const replayLimit = 6
function restoredMiss (row, seq) {
  const idle = Number.isSafeInteger(row?.idle) && row.idle > 0 && row.idle <= 3 ? { idle: row.idle } : undefined
  if (!row || !Number.isSafeInteger(row.count) || row.count < 1 || row.count > 3 ||
      !Number.isSafeInteger(row.first) || row.first < 0 || !Number.isSafeInteger(row.last) || row.last < row.first ||
      !Number.isSafeInteger(row.high) || row.high <= seq) return idle
  return { count: row.count, first: row.first, last: row.last, high: row.high, gap: row.high - seq, ...idle }
}

// Keep exact completed ranges, separated by failures, in-flight work or gaps.
// A missing numeric seq is never inferred to have been received.
export function createSessionProgress (commit, { limit = 4096, overflowLimit = 8192, now = Date.now, hasReplayPath = () => true, cached = () => false } = {}) {
  let epoch = 0, cursor = 0, entries = [], overflows = [], untracked
  let staged, summary
  let requests = 0, retryCount = 0

  const firstOverflow = () => (untracked && untracked.seq < (overflows[0]?.seq ?? Infinity)) ? untracked : overflows[0]
  const suspended = entry => paused(entry.miss) || (requests >= replayLimit && !cached(entry.seq) && (entry.retryHistory || entry.status === 'overflow'))
  const bypass = head => head && !head.sealed && suspended(head) && !cached(head.seq)

  function position (seq, ranges = entries) {
    let low = 0, high = ranges.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (ranges[middle].end < seq) low = middle + 1
      else high = middle
    }
    return low
  }

  function rememberOverflow (seq, event, receiptPolicy) {
    if (seq === untracked?.seq) return
    const index = position(seq, overflows)
    const right = overflows[index], left = overflows[index - 1]
    if (right?.seq <= seq) return
    if (left?.end + 1 === seq && left.receiptPolicy === receiptPolicy) {
      left.end = seq
      if (right?.seq === seq + 1 && !right.miss && right.receiptPolicy === receiptPolicy) { left.end = right.end; overflows.splice(index, 1) }
    } else if (right?.seq === seq + 1 && !right.miss && right.receiptPolicy === receiptPolicy) {
      Object.assign(right, { seq, event, at: now() })
    } else {
      const frame = { seq, end: seq, event, at: now(), status: 'overflow', receiptPolicy }
      if (overflows.length >= overflowLimit) {
        // A partial replay that skips the known backlog can also hit the hard
        // ceiling. Fail closed rather than inferring any missing sequence.
        if (untracked) untracked = { ...(seq < untracked.seq ? frame : untracked), sealed: true }
        else untracked = frame
        return 'overflow-blocked'
      }
      overflows.splice(index, 0, frame)
      if (overflows.length === overflowLimit) return 'overflow-full'
    }
  }

  function complete (entry, version, error) {
    if (epoch !== version || entry.status !== 'pending') return
    if (error) {
      entry.status = 'failed'
      entry.retryHistory = error.code === 'QQBOT_HISTORY_RETRY'
      if (entry.retryHistory) retryCount++
      if (entry.retryHistory && entry.returned >= 3 && !cached(entry.seq)) entry.miss = { idle: 3 }
      return
    }
    entry.status = 'done'
    delete entry.work
    delete entry.retryHistory
    delete entry.returned
    const index = position(entry.seq)
    const left = entries[index - 1], right = entries[index + 1]
    if (right?.status === 'done' && entry.end + 1 === right.seq) {
      entry.end = right.end
      entries.splice(index + 1, 1)
    }
    if (left?.status === 'done' && left.end + 1 === entry.seq) {
      left.end = entry.end
      entries.splice(index, 1)
    }
    advance()
  }

  function advance () {
    const overflow = firstOverflow()
    let count = 0
    while (entries[count]?.status === 'done' && (!overflow || entries[count].end < overflow.seq)) count++
    if (count) {
      // Completed ranges after a paused refusal stay pinned until it arrives.
      cursor = entries[count - 1].end
      requests = 0
      entries.splice(0, count)
      commit(cursor)
    }
  }

  // Take exactly one known refusal. A late copy may split a compact interval,
  // but evidence about its old head must never transfer to a different seq.
  function takeRefusal (seq) {
    if (seq === untracked?.seq) {
      const row = untracked
      untracked = undefined
      return row
    }
    const index = position(seq, overflows), row = overflows[index]
    if (!row || row.seq > seq) return
    const { end, event, receiptPolicy, at } = row
    if (seq > row.seq && seq < end && overflows.length >= overflowLimit) return false
    const parts = []
    if (seq > row.seq) parts.push({ ...row, end: seq - 1 })
    if (seq < end) parts.push({ seq: seq + 1, end, event, receiptPolicy, at, status: 'overflow' })
    overflows.splice(index, 1, ...parts)
    return row.seq === seq ? row : { receiptPolicy }
  }

  function admit (seq, event, receiptPolicy) {
    if (!Number.isSafeInteger(seq) || seq <= cursor) return { status: 'done' }
    const index = position(seq)
    let entry = entries[index]
    if (!entry || entry.seq > seq) {
      const overflow = firstOverflow()
      if (untracked?.sealed && seq >= untracked.seq) return { status: 'overflow-blocked' }
      const behind = overflow && seq > overflow.seq
      if (entries.length >= limit || (behind && (!bypass(overflow) || entries.length >= limit - 1))) {
        if (overflow?.seq === seq) delete overflow.miss
        return { status: rememberOverflow(seq, event, receiptPolicy) || 'overflow' }
      }
      const refused = overflow && seq >= overflow.seq ? takeRefusal(seq) : undefined
      if (refused === false) return { status: 'overflow-blocked' }
      receiptPolicy = refused?.receiptPolicy ?? receiptPolicy
      entry = { seq, end: seq, event, at: now(), status: 'new' }
      if (refused?.returned) entry.returned = refused.returned
      if (receiptPolicy !== undefined) entry.work = { receiptPolicy }
      entries.splice(index, 0, entry)
    }
    if (entry.status === 'done') return { status: entry.status }
    if (entry.reserved) return { status: 'skip-pending' }
    if (entry.status === 'pending') return { status: entry.status, work: entry.event === event ? entry.work : undefined }
    if (entry.work?.businessFailed && !entry.retryHistory) return { status: 'business-failed' }
    const retryFailed = entry.status === 'failed', version = epoch
    if (retryFailed && entry.retryHistory) retryCount--
    // A real copy ends this gap. Later failures use their own replay budget.
    delete entry.restored
    delete entry.miss
    if (receiptPolicy !== undefined) (entry.work ||= {}).receiptPolicy ??= receiptPolicy
    entry.status = 'pending'
    let called = false
    return { status: 'accepted', retryFailed, work: entry.work ||= {}, complete (error) {
      if (called) return
      called = true
      complete(entry, version, error)
    } }
  }

  function status (seq) {
    if (seq <= cursor) return 'done'
    const entry = entries[position(seq)]
    return entry?.seq <= seq ? entry.status : undefined
  }

  const retryable = entry => entry?.status === 'failed' && entry.retryHistory && (entry.work?.canReplay?.() ?? true)

  function reset (seq, checkpoint, savedSummary) {
    epoch++
    staged = undefined
    summary = Number.isSafeInteger(savedSummary?.count) && savedSummary.count > 0 ? savedSummary : undefined
    cursor = seq
    requests = retryCount = 0
    entries = []; overflows = []; untracked = undefined
    if (!checkpoint) return
    const { tracked, refused, barrier } = checkpoint
    const valid = (rows, max) => {
      if (!Array.isArray(rows) || rows.length > max) return false
      let end = seq
      for (const row of rows) {
        if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || !Number.isSafeInteger(row[1]) || row[0] <= end || row[1] < row[0]) return false
        end = row[1]
      }
      return true
    }
    if (!valid(tracked, limit) || tracked.some(([first, last, , done]) => done !== true && first !== last) ||
        !valid(refused, overflowLimit) || (barrier && !valid([barrier], 1))) {
      untracked = { seq: seq + 1, end: seq + 1, event: 'checkpoint', at: now(), status: 'overflow', sealed: true }
      return
    }
    requests = Number.isSafeInteger(checkpoint.requests) && checkpoint.requests > 0 ? Math.min(replayLimit, checkpoint.requests) : 0
    const at = now()
    entries = tracked.map(([seq, end, event, done, protectionDropped, readOnlyDropped, receiptPolicy, outcome, receivedAt, miss]) => {
      if (done === true) return { seq, end, event, at, status: 'done' }
      const retryHistory = outcome !== 'business-failed' && outcome !== 'dispatch-failed'
      if (retryHistory) retryCount++
      const work = { stage: retryHistory ? 'history-interrupted' : outcome, protectionDropped, readOnlyDropped, receiptPolicy: receiptPolicy ?? undefined,
        businessDone: outcome === 'business-done', businessFailed: outcome === 'business-failed' || outcome === 'business-failed-history' }
      // The handler returned, but runInboundBusiness still needs to commit 'done'.
      if (outcome === 'business-finished') work.businessFinished = true
      if (Number.isSafeInteger(receivedAt) && receivedAt > 0) work.receivedAt = receivedAt
      return { seq, end, event, at, status: 'failed', retryHistory, work, restored: true, miss: restoredMiss(miss, seq) }
    })
    overflows = refused.map(([seq, end, event, receiptPolicy, miss]) => ({ seq, end, event, at, status: 'overflow', receiptPolicy, restored: true, miss: restoredMiss(miss, seq) }))
    if (barrier) untracked = { seq: barrier[0], end: barrier[1], event: barrier[2], at, status: 'overflow', sealed: barrier[3] === true, receiptPolicy: barrier[4],
      restored: barrier[3] !== true, miss: restoredMiss(barrier[5], barrier[0]) }
  }

  // Admission and receipt differ when the tracker fills during replay. New
  // in-process failures may pause, but only cold gaps qualify for expiry.
  function openWindow () {
    // Only pre-existing gaps enter either set, even on a very large Resume.
    const unseen = new Set()
    const overflow = firstOverflow()
    for (const entry of entries) {
      if (entry.seq >= (overflow?.seq ?? Infinity)) break
      if (retryable(entry) && !cached(entry.seq)) unseen.add(entry.seq)
    }
    if (overflow && !overflow.sealed && !cached(overflow.seq)) unseen.add(overflow.seq)
    const received = new Set()
    return { received, has: seq => unseen.has(seq), delete (seq) { if (unseen.delete(seq)) received.add(seq) } }
  }

  function finishWindow (requested, high, time, unseen, target) {
    let counted = 0, stopped = 0, first, idle = 0
    // The gateway can return the exact frame every time while local storage
    // keeps failing. Count this separately from missing frames, including an
    // async dispatch that fails after RESUMED. Never expire on this evidence.
    for (const seq of unseen?.received || []) {
      if (seq <= requested || cached(seq)) continue
      const entry = firstOverflow()?.seq === seq ? firstOverflow() : entries[position(seq)]
      if (entry?.seq === seq && (entry.status === 'pending' || entry.retryHistory || entry.status === 'overflow')) {
        entry.returned = Math.min(3, (entry.returned || 0) + 1)
        if (seq === target) idle = entry.returned
        if (entry.returned === 3 && entry.status !== 'pending') {
          entry.miss = { idle: 3 }
          stopped++
        }
      }
    }
    const note = entry => {
      if (entry.seq <= requested || cached(entry.seq) || (unseen && !unseen.has(entry.seq)) || paused(entry.miss)) return
      if (entry.seq >= high) {
        // A successful handshake alone cannot prove this event was delivered.
        if (entry.seq === target) {
          idle = (entry.miss?.idle || 0) + 1
          // An uncovered window does not erase valid earlier evidence. Mixed
          // equal/higher responses must not cause an unbounded retry cycle.
          entry.miss = { ...entry.miss, idle }
          if (paused(entry.miss)) stopped++
        }
        return
      }
      const prev = entry.miss
      entry.miss = { count: (prev?.count || 0) + 1, first: prev?.first ?? time,
        last: Math.max(time, prev?.last ?? 0), high, gap: high - entry.seq }
      counted++
      if (paused(entry.miss)) stopped++
      first ||= { seq: entry.seq, ...entry.miss }
    }
    const overflow = firstOverflow()
    for (const entry of entries) {
      if (entry.seq >= (overflow?.seq ?? Infinity)) break
      if (retryable(entry)) note(entry)
    }
    // A compact refusal range may contain different event types. Only its
    // head can be replayed, and no element can be classified for auto-skip.
    if (overflow && !overflow.sealed && entries.length < limit) note(overflow)
    return { counted, stopped, first, idle }
  }

  function skipAt (entry) {
    if (!missing(entry.miss) || entry.miss.idle || !entry.restored || cached(entry.seq) || !retryable(entry) || !ordinaryChat.test(entry.event) ||
        entry.work.businessFailed || entry.work.businessFinished || entry.work.businessDone) return Infinity
    return Math.max((entry.work.receivedAt ?? entry.miss.first) + 3600000, entry.miss.last + 60000)
  }

  function stageSkips (time) {
    if (staged) return
    const rows = []
    for (const entry of entries) {
      if (entry.seq >= (firstOverflow()?.seq ?? Infinity)) break
      if (skipAt(entry) > time) continue
      entry.reserved = true
      rows.push({ seq: entry.seq, event: entry.event, ...entry.miss, at: time,
        reason: entry.miss.count === 2 ? 'large-gap' : 'missing-frame' })
    }
    if (rows.length) staged = rows
    return staged
  }

  function commitSkips (rows) {
    if (!rows?.length) return
    const bySeq = new Map(rows.map(row => [row.seq, row]))
    const merged = []
    for (const entry of entries) {
      const row = bySeq.get(entry.seq)
      if (row && (entry.event !== row.event || entry.status !== 'failed' || !missing(entry.miss) || (!entry.reserved && skipAt(entry) > row.at))) throw Error('跳过记录与未确认事件不匹配')
      if (row) bySeq.delete(entry.seq)
      const next = row ? { seq: entry.seq, end: entry.end, event: entry.event, at: entry.at, status: 'done' } : entry
      const left = merged.at(-1)
      if (next.status === 'done' && left?.status === 'done' && left.end + 1 === next.seq) merged[merged.length - 1] = { ...left, end: next.end }
      else merged.push(next)
    }
    if (bySeq.size) throw Error('跳过记录已失效')
    retryCount -= rows.length
    staged = undefined
    summary = { count: (summary?.count || 0) + rows.length, last: rows.at(-1) }
    entries = merged
    advance()
  }

  return {
    reset,
    openWindow, finishWindow, stageSkips, commitSkips,
    requested (seq) {
      requests++
      const entry = firstOverflow()?.seq === seq ? firstOverflow() : entries[position(seq)]
      if (entry?.seq === seq) entry.attempts = (entry.attempts || 0) + 1
    },
    releaseSkips (rows) {
      if (!staged || rows !== staged) return false
      for (const entry of entries) delete entry.reserved
      staged = undefined
      return true
    },
    get staged () { return staged },
    get summary () { return summary },
    get nextSkipAt () {
      let next = Infinity
      if (!staged) for (const entry of entries) {
        if (entry.seq >= (firstOverflow()?.seq ?? Infinity)) break
        next = Math.min(next, skipAt(entry))
      }
      return next
    },
    checkpoint () {
      if (!entries.length && !overflows.length && !untracked) return
      return {
        ...(requests && { requests }),
        tracked: entries.map(entry => {
          const work = entry.work
          const row = [entry.seq, entry.end, entry.event, entry.status === 'done', work?.protectionDropped === true, work?.readOnlyDropped === true]
          if (work?.receiptPolicy !== undefined) row[6] = work.receiptPolicy
          if (work?.businessFailed) row[7] = entry.status === 'failed' && !entry.retryHistory ? 'business-failed' : 'business-failed-history'
          else if (work?.businessDone) row[7] = 'business-done'
          else if (work?.businessFinished === true) row[7] = 'business-finished'
          else if (entry.status === 'failed' && !entry.retryHistory) row[7] = 'dispatch-failed'
          if (Number.isSafeInteger(work?.receivedAt) && ordinaryChat.test(entry.event)) row[8] = work.receivedAt
          if (entry.miss) row[9] = { ...entry.miss }
          return row
        }),
        refused: overflows.map(entry => entry.miss ? [entry.seq, entry.end, entry.event, entry.receiptPolicy, { ...entry.miss }] :
          [entry.seq, entry.end, entry.event, ...(entry.receiptPolicy === undefined ? [] : [entry.receiptPolicy])]),
        barrier: untracked && [untracked.seq, untracked.end, untracked.event, untracked.sealed === true,
          ...(untracked.miss ? [untracked.receiptPolicy, { ...untracked.miss }] : untracked.receiptPolicy === undefined ? [] : [untracked.receiptPolicy])]
      }
    },
    get cursor () { return cursor },
    get requests () { return requests },
    get replayPaused () { return requests >= replayLimit },
    get overflow () { return firstOverflow() },
    get stalled () {
      const overflow = firstOverflow()
      if (!overflow || entries.some(entry => entry.status === 'pending')) return false
      // A refused frame can now be in the Session cache or require Resume.
      if (entries.length < limit) {
        if (bypass(overflow)) return entries.length >= limit - 1 && (overflows.length > 1 || overflow.end > overflow.seq || Boolean(untracked && overflow !== untracked))
        return !hasReplayPath(overflow.seq)
      }

      // A full tracker needs a cursor advance or a merge of adjacent ranges.
      // Two adjacent retries may succeed in either order. A temporary
      // canReplay() capacity wait still has a replay path.
      let nextSeq = entries[0]?.seq
      for (const entry of entries) {
        if (entry.seq >= overflow.seq) break
        const completable = entry.status === 'done' || entry.reserved || (suspended(entry) ? cached(entry.seq) || Number.isFinite(skipAt(entry)) : entry.retryHistory && hasReplayPath(entry.seq))
        if (completable && entry.seq === nextSeq) return false
        nextSeq = completable ? entry.end + 1 : undefined
      }
      return true
    },
    get blocking () {
      const overflow = firstOverflow()
      const entry = overflow && (entries[0]?.seq ?? Infinity) > overflow.seq ? overflow : entries[0]
      const oldest = entry && { seq: entry.seq, event: entry.event, at: entry.at, status: entry.status, stage: suspended(entry) ? 'replay-paused' : entry.work?.stage,
        cached: cached(entry.seq), gatewayAttempts: entry.attempts || 0, misses: entry.miss?.count || 0, idle: entry.miss?.idle || 0, localRetries: entry.work?.localRetries || 0 }
      const count = entries.reduce((n, item) => n + (suspended(item) ? 1 : 0), overflow && suspended(overflow) ? 1 : 0)
      return { oldest, overflow, tracked: entries.length, suspended: count, skipped: summary?.count || 0, lastSkip: summary?.last, committing: staged?.length || 0 }
    },
    localReplaySeq (sequences, eligible = () => true) {
      const head = firstOverflow(), barrier = head?.seq ?? Infinity
      if (entries.length < limit && !head?.sealed && cached(barrier) && eligible(barrier)) return barrier
      for (const seq of sequences) {
        if (seq >= barrier && !bypass(head)) continue
        const entry = entries[position(seq)]
        if (entry?.seq === seq && !entry.reserved && retryable(entry) && eligible(seq)) return seq
        if (seq > barrier && entries.length < limit - 1 && !(entry?.seq <= seq) && eligible(seq)) return seq
      }
    },
    get replayTarget () {
      if (requests >= replayLimit || (!retryCount && !overflows.length && !untracked)) return
      const overflow = firstOverflow()
      for (const entry of entries) {
        if (entry.seq >= (overflow?.seq ?? Infinity)) break
        if (!cached(entry.seq) && !paused(entry.miss) && retryable(entry)) return { seq: entry.seq, reason: entry.work?.stage || 'history-failed' }
      }
      // A failed command can pin sparse completed ranges indefinitely. Any
      // free slot can admit the first refused sequence in replay order.
      if (overflow && !cached(overflow.seq) && !paused(overflow.miss) && entries.length < limit) return { seq: overflow.seq, reason: 'dispatch-overflow' }
    },
    confirmResume (seq) {
      // The protocol can reuse the last replayed event's sequence.
      if (status(seq) || seq >= (firstOverflow()?.seq ?? Infinity) || entries.length >= limit) return
      admit(seq, 'RESUMED').complete?.()
    },
    rememberOverflow,
    trackedPolicy (seq) {
      const entry = entries[position(seq)]
      if (entry?.seq === seq) return entry.work?.receiptPolicy
    },
    refusedPolicy (seq) {
      if (untracked?.seq === seq) return untracked.receiptPolicy
      const range = overflows[position(seq, overflows)]
      if (range?.seq <= seq) return range.receiptPolicy
    },
    status,
    admit,
    add (seq, event) { return admit(seq, event).complete || (() => {}) }
  }
}
