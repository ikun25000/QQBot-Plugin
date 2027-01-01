import { statfs } from 'node:fs/promises'
import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises'
import { countHistory } from './historyCompactCount.js'
import { verifyHistory } from './historyVerify.js'
import { recoverHistory, recoverySegments, recoverySupported, validRecovery } from './historyRecovery.js'
import { discardVerification, partialPurge } from './historyVerifyFiles.js'

export const legacyCopies = ['historySearch:1:', 'historySearch:check:1:']
export const compactCopies = ['hc:', 'hd:']
const journal = 'meta:compactHistory:1:'
const keyOf = (bot, scope) => journal + JSON.stringify([String(bot), scope])
const range = prefix => ({ gte: prefix, lt: prefix + '\uffff' })
const put = (key, value) => ({ type: 'put', key, value })
const reserve = 64 * 1024 ** 2

// Printable, fixed-width base 94 works with both SQLite TEXT and Level UTF-8.
// Keys sort in the same order as v11, including tied times, mixed case and
// prefix-related dialog names. There is no shared dictionary or mutable block.
function pack (n, width) {
  let out = ''
  for (; width; width--) { out = String.fromCharCode(33 + n % 94) + out; n = Math.floor(n / 94) }
  if (n) throw Error('历史索引数值超出范围')
  return out
}

function unpack (text) {
  let value = 0
  for (const char of text) value = value * 94 + char.charCodeAt(0) - 33
  return value
}

// Four base-27 symbols fit in three bytes. Escape codes sort between the
// corresponding hex ranges. Include the v11 colon when comparing short IDs.
const alphabet = ' 0123456789: ABCDEF abcdef '
function encodeId (id) {
  let out = '', block = 0, count = 0
  const emit = digit => {
    block = block * 27 + digit
    if (++count === 4) { out += pack(block, 3); count = block = 0 }
  }
  for (let i = 0; i < id.length; i++) {
    const c = id[i], digit = alphabet.indexOf(c)
    if (digit > 0) emit(digit)
    else {
      emit(c < '0' ? 0 : c < 'A' ? 12 : c < 'a' ? 19 : 26)
      const code = id.charCodeAt(i)
      for (let div = 27 ** 3; div >= 1; div /= 27) emit(Math.floor(code / div) % 27)
    }
  }
  emit(11)
  while (count) emit(0)
  return out
}

function decodeId (text) {
  let id = '', escape = 0, code = 0
  for (let i = 0; i < text.length; i += 3) {
    const block = unpack(text.slice(i, i + 3))
    for (let div = 27 ** 3; div >= 1; div /= 27) {
      const digit = Math.floor(block / div) % 27
      if (escape) {
        code = code * 27 + digit
        if (!--escape) id += String.fromCharCode(code)
      } else if (digit === 11) return id
      else if (alphabet[digit] === ' ') { escape = 4; code = 0 }
      else id += alphabet[digit]
    }
  }
  throw Error('紧凑索引会话编号无法解码')
}

export function compactSort (sort) {
  if (!/^\d{13}:[gu]:[^:]+:\d{12}$/.test(sort)) throw Error('历史索引位置无效')
  return pack(Number(sort.slice(0, 13)), 7) + sort[14] + encodeId(sort.slice(16, -13)) + pack(Number(sort.slice(-12)), 7)
}

export function originalSort (sort, dialogs) {
  const time = String(unpack(sort.slice(0, 7))).padStart(13, '0')
  const seq = String(unpack(sort.slice(-7))).padStart(12, '0')
  const code = sort.slice(8, -7)
  let id = dialogs?.get(code)
  if (id === undefined) {
    id = decodeId(code)
    if (dialogs && dialogs.size < 4096) dialogs.set(code, id)
  }
  return `${time}:${sort[7]}:${id}:${seq}`
}

// Keep the gram in its original order so maintenance can merge both formats
// using the same persisted review cursor, even across a format switch.
export function compactKey (key) {
  const side = key.startsWith(legacyCopies[0]) ? 0 : 1
  const offset = key.indexOf(':', key.indexOf(':', legacyCopies[side].length) + 1) + 1
  return compactCopies[side] + key.slice(legacyCopies[side].length, offset) + compactSort(key.slice(offset))
}

function expand (key, side) {
  const start = compactCopies[side].length, end = key.indexOf(':', key.indexOf(':', start) + 1) + 1
  return legacyCopies[side] + key.slice(start, end) + originalSort(key.slice(end))
}

function bound (key, side) {
  const upper = key.endsWith('\uffff') ? '\uffff' : ''
  const base = upper ? key.slice(0, -1) : key
  if (/^[^:]+:[a-f0-9]+:\d{13}:/.test(base.slice(legacyCopies[side].length))) return compactKey(base) + upper
  return compactCopies[side] + base.slice(legacyCopies[side].length) + upper
}

// Unscoped maintenance must visit both formats once. Ordinary scoped search
// opens just the selected pair of cursors. Both return the old public cursor.
export async function * compactKeys (db, options, mixed = false) {
  const side = (options.gte || options.gt).startsWith(legacyCopies[0]) ? 0 : 1
  const bounds = { ...options }
  for (const k of ['gt', 'gte', 'lt', 'lte']) if (bounds[k]) bounds[k] = bound(bounds[k], side)
  const recent = db.keys(bounds)[Symbol.asyncIterator]()
  let original
  try {
    if (mixed) original = db.keys(options)[Symbol.asyncIterator]()
    const next = async () => {
      const entry = await recent.next()
      return entry.done ? undefined : expand(entry.value, side)
    }
    let a = await next(), b = (await original?.next())?.value, left = options.limit ?? Infinity
    while (a || b) {
      const key = !b || (a && (options.reverse ? a > b : a < b)) ? a : b
      yield key
      if (--left === 0) break
      if (a === key) a = await next()
      if (b === key) b = (await original.next()).value
    }
  } finally { await Promise.allSettled([recent, original].map(cursor => cursor?.return?.())) }
}

export const compactOnly = state => ['purge', 'done'].includes(state?.phase)
export const readsCompact = state => compactOnly(state) || state?.phase === 'active'
const itemPrefix = (bot, part) => `historyItem:${part ? 'user:' : ''}${bot}:`
function keyFromSort (bot, short) {
  const [, kind, dialog, seq] = originalSort(short).split(':')
  return itemPrefix(bot, kind === 'u') + dialog + ':' + seq
}

function validCheckpoint (key, row) {
  if (!row?.scope || typeof row.bot !== 'string' || !row.bot || key !== keyOf(row.bot, row.scope) ||
      !['build', 'verify', 'active', 'fallback', 'purge', 'done'].includes(row.phase) || ![0, 1].includes(row.part)) return false
  if (![row.count, row.bytes, row.oldBytes].every(value => Number.isSafeInteger(value) && value >= 0)) return false
  if (compactOnly(row) && (!Number.isSafeInteger(row.removed) || row.removed < 0)) return false
  if (row.after === '') return true
  const prefix = itemPrefix(row.bot, row.part)
  return typeof row.after === 'string' && row.after.startsWith(prefix) && /^[^:]+:\d{12}$/.test(row.after.slice(prefix.length))
}

export class HistoryCompact {
  constructor (search) {
    this.search = search
    this.states = new Map()
    this.bots = new Set()
    this.policies = new Map()
    this.counts = new Map()
    this.inspections = new Map()
  }

  get db () { return this.search.store._db.db }
  state (bot, scope) { return this.states.get(keyOf(bot, scope)) }

  policy (bot, scope) { return this.policies.get(keyOf(bot, scope)) || '自动' }
  setPolicy (bot, scope, policy) {
    if (!['自动', '高速', '低负载'].includes(policy)) return false
    this.policies.set(keyOf(bot, scope), policy)
    return true
  }

  census (bot, scope) { return this.counts.get(keyOf(bot, scope)) }
  inspection (bot, scope) { return this.inspections.get(keyOf(bot, scope)) }

  // Only the conversion journal and a completed recovery report establish
  // durable progress. Read-only samples can be reused within this process.
  automaticPlan (bot, scope) {
    const row = this.state(bot, scope), phase = row?.phase
    const actions = []
    const inspect = /^\d+$/.test(bot) && recoverySupported(this.db)
    const recover = inspect && recoverySupported(this.db, true)
    const record = row?.recovery
    if (row && (!validCheckpoint(keyOf(bot, scope), row) || !validRecovery(row) ||
        (record && (phase !== 'done' || (record.after && record.index !== recoverySegments))))) {
      return { problem: '优化或回收断点无法核实，请检查存储和备份。' }
    }
    if (!row) {
      if (!(this.job?.bot === bot && this.job.scope === scope && this.job.estimate)) actions.push('estimate')
      actions.push('start')
    } else if (phase === 'fallback') actions.push('recheck')
    else if (phase === 'build' || phase === 'verify') actions.push('resume')
    if (phase !== 'done') actions.push('purge')
    if (!record?.after) {
      if (inspect && !record && !this.inspection(bot, scope)) actions.push('inspect')
      if (recover) actions.push('recover')
    }
    return { actions, phase, inspect, recover, index: record?.index ?? 0 }
  }

  // An independent reader never updates the conversion cursor. Only the
  // conversion writer may attach a finished sample to its next checkpoint.
  count (bot, scope, exact, current) {
    if (this.search.store.deletionJobs?.active) return false
    const key = keyOf(bot, scope)
    if (!scope || this.search.stopped || !current() || !this.search.ready) return false
    if (this.countTask || (this.task && (this.job?.action === 'recover' || this.job?.flow))) return false
    const record = { exact, scanned: 0, running: true, result: this.counts.get(key)?.result }
    this.counts.set(key, record)
    const active = () => !this.search.stopped && !record.cancelled && current()
    this.countTask = countHistory(this.db, bot, scope, {
      exact, active, progress: n => { record.scanned = n },
      busy: () => {
        const load = this.search.store.indexLoad?.() || {}
        return load.backlog || load.busy || load.highCpu || load.migration || this.policy(bot, scope) === '低负载'
      }
    }).then(result => {
      if (result && active()) record.result = result
      else record.cancelled = true
    }).catch(() => { record.error = true }).finally(() => {
      record.running = false
      this.countTask = null
    })
    return this.countTask
  }

  async open () {
    for await (const [key, row] of this.db.iterator(range(journal))) {
      if (!validCheckpoint(key, row)) {
        throw Error('历史优化进度无效，无法确认现用索引')
      }
      this.bots.add(row.bot)
      this.states.set(key, row)
    }
  }

  save (row) { return this.commit(row, [], { sync: true }) }

  // Leave the cursor at the last complete page. A replay sees only the keys
  // still present, so the count must commit with every partial deletion.
  purgeBatch (bot, scope, deletes, through) {
    const row = this.state(bot, scope)
    if (row?.phase !== 'purge') throw Error('历史优化清除进度无效')
    // The merge manifest describes the state before deletion. A partial page
    // must not reuse it, even if the process died before receiving the ACK.
    const next = { ...row, removed: row.removed + deletes.length }
    return this.commit(through ? partialPurge(next, through) : next, deletes)
  }

  async commit (row, ops, options) {
    const key = keyOf(row.bot, row.scope)
    if (!validCheckpoint(key, row)) throw Error('无法核实历史优化断点')
    try { await this.db.batch([...ops, put(key, row)], options) } catch (error) {
      if (JSON.stringify(await this.db.get(key)) !== JSON.stringify(row)) throw error
    }
    this.bots.add(row.bot)
    this.states.set(key, row)
  }

  async gate (job) {
    await yieldLoop()
    const { store } = this.search
    while (!this.search.stopped && !job.paused && job.current()) {
      const load = store.indexLoad?.() || {}
      job.waiting = load.backlog ? '等待消息积压回落' : load.migration || store._legacyUsersTask ? '等待旧版迁移' : ''
      if (job.waiting) {
        const started = Date.now()
        await delay(100)
        const elapsed = Date.now() - started
        job.waitMs += elapsed
        job.trafficMs += elapsed
        continue
      }
      if (Date.now() >= (job.diskAt || 0)) {
        const location = this.db.location
        if (location) {
          const disk = await statfs(location)
          job.free = disk.bavail * disk.bsize
          if (job.action !== 'estimate' && job.free < reserve) throw Object.assign(Error('空间不足'), { code: 'ENOSPC' })
        }
        // L0 file count is a pressure hint, not a compaction progress meter.
        // Restrict the hint to the merge reader; never request compaction.
        if (job.merge && this.db.getProperty) {
          try {
            const files = await this.db.getProperty('leveldb.num-files-at-level0')
            job.l0Pressure = /^\d+$/.test(files) && Number(files) >= 8
          } catch { job.l0Pressure = false }
        }
        job.diskAt = Date.now() + 3000
      }
      job.policy = this.policy(job.bot, job.scope)
      job.busy = Boolean(load.busy || job.policy === '低负载')
      job.pacing = load.busy ? load.reason || '业务或事件循环繁忙' : job.busy ? '低负载策略' :
        job.merge && job.l0Pressure ? '历史库 L0 文件较多' : load.highCpu ? '进程 CPU 较高' : ''
      job.paced = Boolean(job.pacing)
      if (job.paced) {
        const started = Date.now()
        await delay(job.busy ? 20 : 5)
        const elapsed = Date.now() - started
        job.waitMs += elapsed
        if (job.busy || (job.merge && job.l0Pressure)) job.trafficMs += elapsed
        else job.cpuMs += elapsed
      }
      return !this.search.stopped && !job.paused && job.current()
    }
    return false
  }

  // Persist the write policy before taking a cursor. Old writers already in
  // flight may have prepared a v11-only batch, so let just those finish first.
  async drain (job) {
    const pending = new Set(this.search.inflight)
    while (pending.size) {
      for (const id of pending) if (!this.search.inflight.has(id)) pending.delete(id)
      if (pending.size) {
        if (!await this.gate(job)) return false
        await delay(5)
      }
    }
    return true
  }

  start (bot, scope, action, current = () => true) {
    if (this.search.store.deletionJobs?.active) return false
    bot = String(bot)
    const search = this.search, row = this.state(bot, scope)
    if (!scope || !current() || this.task || !search.ready || search.stopped || !search.store._db?.db?.keys || search.skipped.has(bot)) return false
    const flow = action === 'auto' && this.automaticPlan(bot, scope)
    if (!({ start: !row, estimate: !row, resume: ['build', 'verify'].includes(row?.phase),
          auto: flow?.actions?.length && !this.countTask && this.db.location,
          purge: ['active', 'purge'].includes(row?.phase), fallback: row?.phase === 'active',
          recheck: ['fallback', 'verify'].includes(row?.phase),
          inspect: row?.phase === 'done' && /^\d+$/.test(bot) && recoverySupported(this.db),
          recover: row?.phase === 'done' && /^\d+$/.test(bot) && !this.countTask && recoverySupported(this.db, true) })[action]) return false
    const db = this.db
    const active = flow ? () => current() && search.ready && !search.skipped.has(bot) && search.store._db?.db === db : current
    const first = this.createJob(bot, scope, flow ? flow.actions[0] : action, active, flow)
    this.task = (flow ? this.runAutomatic(first, row) : this.run(first, row)).catch(error => {
      const job = this.job
      job.error = /ENOSPC|SQLITE_FULL|no space left|disk is full/i.test(`${error.code} ${error.message}`)
        ? '磁盘空间不足' : `${job.maintenance ? job.phase + ' · ' + job.step + ' · ' : ''}读写或核验失败，请检查存储及历史索引`
      throw error
    }).finally(() => {
      const job = this.job
      job.ended = Date.now()
      const saved = this.state(bot, scope)
      if ((flow && !flow.finished) || ['build', 'verify', 'purge'].includes(saved?.phase) || (job.maintenance && !job.finished && !job.inspection)) {
        job.reason = job.error || job.reason || (job.paused ? '手动暂停' : search.stopped ? '存储切换或框架退出' :
          !search.ready || search.skipped.has(bot) ? '历史索引状态已变化' : '账号连接、环境或权限已变化')
      }
      delete job.current
      delete job.throttle
      this.task = null
    })
    return this.task
  }

  createJob (bot, scope, action, current, flow) {
    const estimated = this.job?.bot === bot && this.job.scope === scope && this.job.estimate
    const { db, search } = this
    const job = this.job = { bot, scope, current, started: Date.now(), processed: 0, action, samples: [],
      flow,
      policy: this.policy(bot, scope), sequential: 0, scanned: 0, rewritten: 0, cpuMs: 0, trafficMs: 0,
      native: Boolean(db.getMany && db.approximateSize && db.valueEncoding?.().name === 'json'),
      read: 0, written: 0, waitMs: 0, readMs: 0, writeMs: 0, syncMs: 0, checkpoints: 0,
      estimatedBytes: action === 'start' ? estimated?.bytes : undefined,
      expected: action === 'start' ? estimated?.count : undefined }
    // Recheck live traffic while a large posting window is outside locks.
    job.throttle = async () => {
      if (Date.now() < job.checkAt) return
      job.checkAt = Date.now() + 250
      const load = search.store.indexLoad?.() || {}
      if (load.backlog || load.migration || load.busy || search.store._legacyUsersTask || Date.now() >= job.diskAt) await this.gate(job)
    }
    return job
  }

  // One outer task owns the lock through every hand-off. A normal return
  // from run() may also mean pause/exit, so require a positive completion
  // marker and read back the committed cursor before moving on.
  async runAutomatic (job, row) {
    const { flow, bot, scope, current } = job
    const key = keyOf(bot, scope)
    const active = () => !job.paused && !this.search.stopped && current()
    flow.started = job.started
    for (const action of flow.actions) {
      if (!active()) return
      if (job.action !== action) {
        job.ended = Date.now()
        job = this.createJob(bot, scope, action, current, flow)
      }
      job.step = '核实优化断点'
      const saved = await this.db.get(key)
      if (!active()) return
      if (JSON.stringify(saved) !== JSON.stringify(row) || this.state(bot, scope) !== row) {
        job.reason = '库内断点与当前进度不一致，请重新打开存储后核对'
        return
      }
      await this.run(job, row)
      row = this.state(bot, scope)
      if (!active()) return
      if (job.cleanupPending) { job.reason = '临时文件清理未完成'; return }
      const complete = action === 'estimate' ? job.estimate : action === 'purge' ? row?.phase === 'done' :
        action === 'inspect' ? job.inspection : action === 'recover' ? job.finished && row?.recovery?.after : row?.phase === 'active'
      if (!complete) { job.reason = '未能确认本阶段完成，请核对优化状态'; return }
    }
    flow.finished = true
  }

  sample (job, state) {
    const at = Date.now()
    if (job.phase !== state.phase && !['active', 'done'].includes(state.phase)) {
      job.phase = state.phase
      job.samples.length = 0
      job.stage = { at, processed: job.processed, read: job.read, written: job.written, readMs: job.readMs,
        writeMs: job.writeMs, waitMs: job.waitMs, syncMs: job.syncMs, sequential: job.sequential,
        cpuMs: job.cpuMs, trafficMs: job.trafficMs, scanned: job.scanned, checkpoints: job.checkpoints }
    }
    job.lastAt = at
    job.stageCount = state.count
    if (!job.samples.length || at - job.samples.at(-1).at >= 1000) job.samples.push({ at, count: job.processed })
    while (job.samples.length > 1 && job.samples[1].at < at - 60000) job.samples.shift()
  }

  async checkpoint (job, next) {
    const at = Date.now()
    next.savedAt = at
    const current = this.state(job.bot, job.scope)
    next.elapsed = (current?.elapsed || 0) + Math.max(0, at - (job.previousAt || job.started))
    job.previousAt = at
    const reference = this.census(job.bot, job.scope)?.result
    if (reference) next.reference = reference
    await this.save(next)
    job.syncMs += Date.now() - at
    job.checkpoints++
  }

  async run (job, previous) {
    job.maintenance = ['inspect', 'recover'].includes(job.action)
    if (job.maintenance) { job.phase = job.action === 'inspect' ? '残留检测' : '空间回收'; job.step = '准备' }
    if (!await this.gate(job)) return
    const { bot, scope, action } = job
    if (job.flow && action === 'start' && !(job.free >= reserve + job.estimatedBytes)) {
      throw Object.assign(Error('构建空间不足'), { code: 'ENOSPC' })
    }
    if (job.maintenance) {
      const key = keyOf(bot, scope)
      const row = await this.db.get(key)
      if (!validCheckpoint(key, row) || row.phase !== 'done' || (job.flow && JSON.stringify(row) !== JSON.stringify(previous))) throw Error('无法确认清除完成状态')
      this.states.set(key, row)
      await recoverHistory(this, job, row)
      if (job.inspection) this.inspections.set(key, job.inspection)
      return
    }
    if (action === 'fallback') return this.save({ ...previous, phase: 'fallback' })
    if (action === 'purge' && previous.phase === 'purge') {
      // Both the acknowledgement and its read-back may have failed. Refresh
      // once on resume, never once per page or per group of postings.
      const key = keyOf(bot, scope)
      previous = await this.db.get(key)
      if (!validCheckpoint(key, previous) || !compactOnly(previous)) throw Error('无法核实历史优化断点')
      this.states.set(key, previous)
      if (previous.phase === 'done') return
    }
    let state = previous
    const estimate = action === 'estimate'
    if (action === 'start' || action === 'recheck' || estimate) {
      state = { bot, scope, phase: estimate ? 'estimate' : 'build', part: 0, after: '', count: 0, bytes: 0, oldBytes: 0 }
      if (job.expected) state.expected = job.expected
    } else if (action === 'purge' && previous.phase !== 'purge') {
      state = { ...previous, phase: 'purge', part: 0, after: '', count: 0, removed: 0 }
    }
    if (!estimate && state !== previous) {
      await this.save(state)
      if (previous?.verification) await discardVerification(this.db.location, previous).catch(() => { job.cleanupPending = true })
    }
    if (!await this.drain(job)) return
    if (!job.flow && state.phase === 'build' && !this.countTask && !this.census(bot, scope)?.result?.exact) {
      this.count(bot, scope, false, () => !job.paused && !job.ended && job.current?.())
    }
    this.sample(job, state)
    while (await this.gate(job)) {
      if ((state.phase === 'verify' || state.phase === 'purge') && !job.fallback && job.native && this.db.location && this.db.supports?.explicitSnapshots &&
          (state.verification || (job.policy !== '低负载' && state.bytes >= 16 * 1024 ** 2 && state.total - state.count >= 4096))) {
        state = await verifyHistory(this, state, job, keyFromSort)
        if (!state || state.phase === 'active' || state.phase === 'done') return
        this.sample(job, state)
        continue
      }
      job.step = '读取消息列表'
      const prefix = itemPrefix(bot, state.part)
      // A small first page gives an early durable cursor. Thereafter bulk
      // Level reads share a page across dialogs. Keep synchronous SQLite and
      // destructive purge batches short, including on upgrades from v11.
      const bulk = job.native && !job.busy
      const reading = state.phase === 'verify' || state.phase === 'purge'
      const window = reading && job.ioSlow ? 32 : reading && job.policy === '高速' ? 256 : 128
      const pageSize = bulk && state.after ? window - ((job.pageOffset || 0) % window) : 32
      const batch = await this.search.readKeys(prefix, state.after, pageSize)
      const next = { ...state }
      const started = Date.now()
      let consumed = 0
      for (let i = 0; i < batch.length;) {
        if (this.search.stopped || job.paused || !job.current()) return
        const start = i, head = batch[i].slice(0, batch[i].lastIndexOf(':') + 1)
        const history = head.slice('historyItem:'.length, -1)
        const limit = bulk ? (reading ? window : 32) : job.busy ? 4 : 16
        do { i++ } while (i < batch.length && i - start < limit && (bulk || batch[i].startsWith(head)))
        const stats = await this.search.convertBatch(bulk ? null : history, batch.slice(start, i), state, job)
        if (!stats) return
        next.count += stats.count
        job.processed += stats.count
        if (state.phase === 'build' || estimate) { next.bytes += stats.bytes; next.oldBytes += stats.oldBytes }
        if (state.phase === 'purge') next.removed = this.state(bot, scope).removed
        next.after = batch[i - 1]
        consumed = i
        this.sample(job, next)
        if (bulk && i < batch.length) {
          const load = this.search.store.indexLoad?.()
          if (load?.busy || load?.backlog || load?.migration || Date.now() - started >= 2000) break
        }
        if (i < batch.length) await yieldLoop()
      }
      if (this.search.stopped || job.paused || !job.current()) return
      job.pageOffset = ((job.pageOffset || 0) + consumed) % window
      if (consumed === batch.length && batch.length < pageSize) {
        job.pageOffset = 0
        next.after = ''
        if (++next.part === 2) {
          if (estimate) { job.estimate = next; return }
          next.part = 0
          if (state.phase === 'build') { next.phase = 'verify'; next.total = next.count; next.count = 0 }
          else next.phase = state.phase === 'verify' ? 'active' : 'done'
        }
      }
      job.step = '保存断点'
      if (!estimate) await this.checkpoint(job, next)
      state = next
      this.sample(job, state)
      if (readsCompact(state) && state.phase !== 'purge') return
    }
  }
}
