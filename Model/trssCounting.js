const hook = Symbol.for('qqbot.trss.counting.v1')
const shutdownHook = Symbol.for('qqbot.trss.counting.shutdown')
export const memberNoticeAlias = Symbol.for('qqbot.trss.member-notice-alias')

function localDay (time) {
  const date = new Date(time)
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, '0')).join(':')
}

function countKeys (event, type, message, typed, date) {
  const scopes = ['total']
  for (const name of ['bot', 'user', 'group']) {
    const value = event[name === 'bot' ? 'self_id' : `${name}_id`]
    if (value) scopes.push(`${name}:${value}`)
  }
  const types = [`${type}:msg`]
  if (typed) {
    for (const part of Array.isArray(message) ? message : [message]) types.push(`${type}:${part?.type || 'text'}`)
  }
  const keys = new Map()
  for (const metric of types) {
    for (const period of [date, date.slice(0, 7), date.slice(0, 4), 'total']) {
      for (const scope of scopes) {
        const key = `Yz:count:${metric}:${scope}:${period}`
        keys.set(key, (keys.get(key) || 0) + 1)
      }
    }
  }
  return keys
}

let flushInstalledCounts, handoffInstalledCounts
export async function flushTRSSCounting (options) { await flushInstalledCounts?.(options) }

export function installTRSSCountingShutdown (bot) {
  // The TRSS Bot proxy resolves methods on the class prototype.
  const prototype = bot?.constructor?.prototype
  const original = prototype?.redisExit
  if (typeof original !== 'function' || bot.redisExit !== original) return false
  if (!original[shutdownHook]) {
    if (!Function.prototype.toString.call(original).includes('redis.save(')) return false
    const exit = async function (...args) {
      let timeout
      try {
        await Promise.race([exit[shutdownHook](), new Promise(resolve => { timeout = setTimeout(resolve, 1000) })])
      } finally { clearTimeout(timeout) }
      // Commands may finish while the first set of replies is settling.
      // Hand off those counters as well, immediately before queuing SAVE.
      void exit[shutdownHook]()
      return original.apply(this, args)
    }
    prototype.redisExit = exit
  }
  prototype.redisExit[shutdownHook] = () => handoffInstalledCounts?.().catch(() => {})
  return true
}

function isTRSSCounter (loader, count) {
  if (typeof count !== 'function') return false
  const source = Function.prototype.toString.call(count)
  if (!source.includes('msg_type_count')) return false
  // Newer TRSS keeps saveCount as a wrapper. Check the writer count actually calls.
  const batched = /this\.saveCounts\s*\(/.test(source)
  if (!batched && !/this\.saveCount\s*\(/.test(source)) return false
  const writer = batched ? loader.saveCounts : loader.saveCount
  if (typeof writer !== 'function') return false
  const save = Function.prototype.toString.call(writer)
  if (!save.includes('Yz:count:')) return false
  return batched
    ? save.includes('redis.multi(') && save.includes('multi.incrBy(') && save.includes('multi.exec(')
    : save.includes('redis.incr(')
}

export function installTRSSCounting (loader, { adapter, config, client, warn, now = Date.now, batchMs = 25, limit = 8192 }) {
  const installed = loader?.[hook]
  if (installed && installed.count === loader.count) {
    installed.adapters.add(adapter)
    flushInstalledCounts = installed.drain
    handoffInstalledCounts = installed.handoff
    return true
  }
  const original = loader?.count
  if (!isTRSSCounter(loader, original)) return false

  const adapters = new WeakSet([adapter])
  const pending = new Map()
  const supported = new WeakMap()
  let active, timer, lastWarning = -Infinity
  let stopping = false, failed = false
  const meter = () => globalThis[Symbol.for('trss.performance.v1')]
  const problem = reason => {
    meter()?.observe(`trss.redis.batch.${reason}`, 0)
    const time = now()
    if (time - lastWarning < 60000) return
    lastWarning = time
    warn?.(reason)
  }
  function schedule (delay = batchMs) {
    if (stopping || timer || active || !pending.size) return
    timer = setTimeout(() => { timer = undefined; void submit() }, delay)
    timer.unref?.()
  }
  function submit () {
    if (active) return active
    const redis = client()
    if (!redis?.multi || redis.isReady === false || !pending.size) { schedule(1000); return }
    active = flush(redis).then(ok => {
      if (stopping && !ok) failed = true
      active = undefined
      schedule(ok ? batchMs : 1000)
    })
    return active
  }
  async function flush (redis) {
    let finish
    try {
      const batch = redis.multi()
      const execute = batch.execAsPipeline || batch.exec
      if (!execute || typeof batch.incrBy !== 'function') throw new Error('Unsupported Redis batch')
      const staged = []
      for (const [key, entry] of pending) {
        batch.incrBy(key, entry.value)
        staged.push(key)
        if (staged.length === 512) break
      }
      const oldestMs = now() - pending.get(staged[0]).since
      // Building a pipeline sends nothing. Only release the keys on handoff.
      for (const key of staged) pending.delete(key)
      meter()?.gauge('trss.redis.batch.pendingKeys', pending.size)
      meter()?.gauge('trss.redis.batch.oldestMs', pending.size ? now() - pending.values().next().value.since : 0)
      meter()?.observe('trss.redis.batch.wait', oldestMs, staged.length)
      finish = meter()?.begin('trss.redis.batch.reply', staged.length)
      const results = await execute.call(batch)
      if (results?.some(result => result instanceof Error)) { problem('error'); return false }
      return true
    } catch {
      // A disconnected client can lose the reply after applying the increments.
      // Reissuing that batch would double-count it.
      problem('error')
      return false
    } finally {
      finish?.()
    }
  }
  async function drain ({ maintenance = false } = {}) {
    if (maintenance) {
      stopping = true
      clearTimeout(timer)
      timer = undefined
    }
    await active
    while (pending.size && client()?.isReady !== false) {
      clearTimeout(timer)
      timer = undefined
      const size = pending.size
      const task = submit()
      if (!task) break
      await task
      if (pending.size >= size && size) break
    }
    if (maintenance && (pending.size || failed)) throw Error('消息计数尚未全部保存')
  }
  async function handoff () {
    clearTimeout(timer)
    timer = undefined
    const redis = client()
    const submissions = [active]
    // Queue every batch on the same Redis client before SAVE is queued. A
    // delayed reply to the first pipeline must not hold back the others.
    while (pending.size && redis?.multi && redis.isReady !== false) {
      const size = pending.size
      submissions.push(flush(redis))
      if (pending.size >= size) break
    }
    await Promise.allSettled(submissions)
  }
  function supportsBatch (redis) {
    if (typeof redis?.incrBy !== 'function' || typeof redis?.multi !== 'function') return false
    if (!supported.has(redis)) {
      try {
        const batch = redis.multi()
        supported.set(redis, typeof batch.incrBy === 'function' && typeof (batch.execAsPipeline || batch.exec) === 'function')
      } catch { return false }
    }
    return supported.get(redis)
  }

  async function count (event, type, message) {
    if (!adapters.has(event?.bot?.adapter) || (type !== 'receive' && type !== 'send')) return original.call(this, event, type, message)
    if (stopping || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return
    if (type === 'receive' && event[memberNoticeAlias]) { meter()?.observe('trss.redis.member-alias-skipped', 0); return }
    // Both TRSS versions count undefined as a text segment when type counters
    // are enabled. Keep the receive counter without inventing a text message.
    if (type === 'receive' && event.post_type === 'notice' && event.sub_type === 'poke' && event.nudge) message = []
    if (!supportsBatch(client())) return original.call(this, event, type, message)
    const time = now()
    const keys = countKeys(event, type, message, config.bot?.msg_type_count, localDay(time))
    let added = 0
    for (const key of keys.keys()) if (!pending.has(key)) added++
    if (pending.size + added > limit) { problem('capacity'); return }
    for (const [key, value] of keys) {
      const entry = pending.get(key)
      if (entry) entry.value += value
      else pending.set(key, { value, since: time })
    }
    const metric = meter()
    metric?.gauge('trss.redis.batch.pendingKeys', pending.size)
    metric?.gauge('trss.redis.batch.oldestMs', time - pending.values().next().value.since)
    schedule()
  }
  loader.count = count
  Object.defineProperty(loader, hook, { value: { adapters, count, drain, handoff }, configurable: true })
  flushInstalledCounts = drain
  handoffInstalledCounts = handoff
  return true
}
