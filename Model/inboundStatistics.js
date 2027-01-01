import { runQQBotMessageStep } from './messageProcessing.js'

const PAGE_SIZE = 64
const MAX_SPEECH_CHECKS = 36 // four active and 32 queued welcomes per account

// Only a join can separate two batches of pending speech. The gateway already
// bounds in-flight deliveries per runtime. Bound the additional join barriers
// independently, including the time they may hold later messages in a group.
function createSpeechOrder (waitMs = 3000) {
  const runtimes = new WeakMap()
  function append (runtime, group, scope, join) {
    let account = runtimes.get(runtime)
    if (!account) runtimes.set(runtime, account = { groups: new Map(), joins: 0 })
    if (join && account.joins >= MAX_SPEECH_CHECKS) return
    const key = JSON.stringify([scope, group])
    let queue = account.groups.get(key)
    if (!queue) account.groups.set(key, queue = { batches: new Set(), tail: null })
    const batches = queue.batches
    let batch = queue.tail
    if (join || !batch || batch.join) {
      batch = { join, count: 0, ready: Promise.withResolvers() }
      batches.add(batch)
      queue.tail = batch
      if (batches.size === 1 || (!join && !Array.from(batches).some(other => other.join))) batch.ready.resolve(true)
    }
    batch.count++
    if (join) account.joins++
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      if (join) account.joins--
      if (--batch.count) return
      const first = batches.values().next().value === batch
      batches.delete(batch)
      batch.ready.resolve(false)
      if (queue.tail === batch) queue.tail = undefined
      if (!batches.size) account.groups.delete(key)
      else if (first || join) {
        // An expired join between two speech batches no longer separates
        // them. Admit both even when an earlier history write is still hung.
        const head = batches.values().next().value
        for (const next of batches) {
          if (next === head || !next.join) next.ready.resolve(true)
          if (next.join) break
        }
      }
    }
    return { ready: batch.ready.promise, finish }
  }
  return {
    beginSpeech (runtime, group, scope) { return append(runtime, group, scope, false) },
    beginSpeechCheck (runtime, group, scope) {
      const slot = append(runtime, group, scope, true)
      if (!slot) return { check: () => false, finish () {} }
      const end = Promise.withResolvers()
      const deadline = Date.now() + waitMs
      let active = true
      const current = () => active && Date.now() < deadline
      const finish = () => {
        active = false
        clearTimeout(timer)
        end.resolve(false)
        slot.finish()
      }
      const timer = setTimeout(finish, waitMs)
      timer.unref?.()
      return { finish, async check (work) {
        try {
          if (!await slot.ready || !current()) return false
          return await Promise.race([work(current), end.promise])
        } finally { finish() }
      } }
    }
  }
}

function applyStatistic (store, row, deliveryKey, durable) {
  const { stage, selfId, user, group, at, accountScope, messageId } = row
  if (stage === 'welcome-speech') return store.recordSpeech(selfId, group, messageId, true, accountScope, at, durable, deliveryKey)
  const options = { ...row.profile, accountScope, messageId, durable, deliveryKey }
  if (stage === 'group-rank') return store.recordGroupRank(selfId, group, user, at, options)
  if (stage === 'group-chat' || stage === 'private-chat') return store.recordUserMessage(selfId, user, group ? 'group' : 'private', group || '', at, options)
  throw new Error(`未知入站统计步骤 ${stage}`)
}

export async function runInboundStatistic (store, delivery, row) {
  if (!row) return
  const speech = row.stage === 'welcome-speech'
  const key = (store.type === 'json' || (speech && delivery?.speechQueued)) && delivery?.statisticsKey
  if (key && delivery.persistStatistic) {
    if (!speech && row.at > Date.now() + 86400000) row = { ...row, at: Date.now() }
    await delivery.persistStatistic(speech ? 'speech' : 'chat', row)
  }
  // The start receipt already owns the JSON work. Chat has a bounded fast
  // path for raw.chat and rankings. Join eligibility projects pending speech.
  if (key && speech) return
  const durable = Boolean(delivery) && !key && (!speech || store.type === 'json')
  return runQQBotMessageStep(row.selfId, row.stage,
    () => applyStatistic(store, row, key || (!speech && delivery?.statisticsKey) || undefined, durable),
    { optional: true, ...(key && { timeoutMs: 50 }) })
}

// Independent, bounded pumps. The receipt DB holds the backlog, including
// while a JSON rename is hung. Close each DB iterator before doing file I/O.
export function createInboundStatisticsWorker (receipts, chat, welcome, report, { speechWaitMs } = {}) {
  let started = false
  const speechReads = new Map()
  const accountReads = new Map()
  const lanes = new Map(Object.entries({ chat, speech: welcome }).map(([sink, store]) => {
    let timer, running, after, dirty = false, failures = 0, lastFailure

    async function page () {
      dirty = false
      const rows = await receipts.readInboundStatistics(sink, after, PAGE_SIZE)
      // A concurrent insert can sort before the cursor. Always wrap around
      // after paging, even when the last page is empty.
      if (after && rows.length < PAGE_SIZE) dirty = true
      if (!rows.length) { after = undefined; return }
      const completed = []
      let failure
      for (const entry of rows) {
        const [, row] = entry
        try {
          // A JSON fallback can reopen on Level if the first JSON write never
          // landed. Level then persists the delivery marker with the update.
          await applyStatistic(store, row, row.deliveryKey, store.type !== 'json')
          completed.push(entry)
        } catch (error) { failure = error }
      }
      if (completed.length) {
        if (store.type === 'json') {
          if (sink === 'speech') await store.flushJson(true)
          else await store.flush(true)
        }
        await receipts.finishInboundStatistics(completed.map(([key]) => key))
        if (sink === 'speech') for (const [, row] of completed) {
          const read = speechReads.get(JSON.stringify([String(row.selfId), row.group, row.accountScope]))
          if (read) read.revision++
          store.forgetSpeechReceipt(row.selfId, row.group, row.deliveryKey)
        }
      }
      // Scan past an individual bad row, then revisit it on the next pass.
      after = rows.length === PAGE_SIZE ? rows.at(-1)[0] : undefined
      if (after || failure) dirty = true
      if (failure) throw failure
    }

    function drain () {
      if (running) return running
      clearTimeout(timer)
      timer = undefined
      running = page().then(() => { failures = 0; lastFailure = undefined }, error => {
        lastFailure = error
        failures++
        dirty = true
        if (failures === 1 || failures % 10 === 0) report(sink, error)
      }).finally(() => {
        running = undefined
        if (dirty) wake()
      })
      return running
    }

    function wake () {
      dirty = true
      if (!started || timer || running) return
      timer = setTimeout(drain, failures ? Math.min(30000, 250 * 2 ** Math.min(failures - 1, 7)) : 25)
      timer.unref?.()
    }
    return [sink, { wake, drain, check () { if (failures) throw lastFailure }, stop () { clearTimeout(timer); timer = undefined; return running } }]
  }))
  return {
    ...createSpeechOrder(speechWaitMs),
    start () {
      if (globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return
      started = true
      for (const lane of lanes.values()) lane.wake()
    },
    wake (sinks) { for (const sink of sinks) lanes.get(sink).wake() },
    async catchUpSpeech (selfId, group, scope, current = () => true) {
      // Read the group's rows and pre-upgrade unpartitioned rows. A join
      // needs their counts in memory even when a JSON flush is stuck.
      const key = JSON.stringify([String(selfId), group, scope])
      const account = JSON.stringify([String(selfId), scope]), active = accountReads.get(account) || 0
      // A DB iterator can outlive the join deadline. Leave at most one such
      // read per group and keep a stalled account's limit local to it.
      if (speechReads.has(key) || active >= MAX_SPEECH_CHECKS) return false
      const read = { revision: 0 }
      speechReads.set(key, read)
      accountReads.set(account, active + 1)
      try {
        for (const partition of [[selfId, group, scope], null]) {
          let after
          while (current()) {
            const revision = read.revision
            const rows = await receipts.readInboundStatistics('speech', after, PAGE_SIZE, partition)
            for (const [, row] of rows) {
              if (!row) { if (partition) return false; continue }
              // If the pump removed a receipt while the iterator was open,
              // discard its stale page before it can reapply the forgotten ID.
              if (!current() || revision !== read.revision) break
              if (String(row.selfId) === String(selfId) && row.group === group && row.accountScope === scope) {
                await applyStatistic(welcome, row, row.deliveryKey, welcome.type !== 'json')
              }
            }
            if (revision !== read.revision) continue
            if (rows.length < PAGE_SIZE) break
            after = rows.at(-1)[0]
          }
        }
        return current()
      } finally {
        speechReads.delete(key)
        const remaining = accountReads.get(account) - 1
        if (remaining) accountReads.set(account, remaining)
        else accountReads.delete(account)
      }
    },
    // Shutdown gives each file one last batch. Remaining rows survive exit.
    async flush ({ maintenance = false } = {}) {
      if (!started) return
      if (maintenance) started = false
      await Promise.all([...lanes.values()].map(lane => lane.drain()))
      if (maintenance) for (const lane of lanes.values()) lane.check()
    },
    stop () {
      started = false
      return Promise.all([...lanes.values()].map(lane => lane.stop()))
    }
  }
}
