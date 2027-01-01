import { createHash } from 'node:crypto'
import { lstat, readdir, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises'
import { compactCopies, legacyCopies } from './historyCompact.js'
import { checkRecoveryCopies } from './historyVerify.js'
import { discardVerification, VerificationFiles, verificationDirectories } from './historyVerifyFiles.js'

const GiB = 1024 ** 3
const perCopy = 64
export const recoverySegments = 2 * perCopy
const stop = Symbol('paused')
const endOf = prefix => prefix.slice(0, -1) + ';'
const valid = n => Number.isSafeInteger(n) && n >= 0
const range = prefix => ({ gte: prefix, lt: endOf(prefix) })
const labels = ['旧主索引', '旧镜像']

// The conversion journal remains authoritative even when a recovery record
// cannot be read. Do not use an unverified segment cursor or scratch id.
function signature (state, { seal, ...data }) {
  return createHash('sha256').update(JSON.stringify([state.bot, state.scope, state.savedAt, state.removed, data])).digest('hex')
}

export function validRecovery (state) {
  const r = state?.recovery
  return !r || (r.version === 1 && valid(r.index) && r.index <= recoverySegments &&
    (!r.index || !!r.before) && valid(r.started) && valid(r.savedAt) && r.seal === signature(state, r))
}

export function recoverySupported (db, compact = false) {
  return Boolean(db?.location && db.supports?.explicitSnapshots && db.snapshot && db.getMany && db.iterator &&
    db.approximateSize && (!compact || typeof db.compactRange === 'function'))
}

// The driver accepts byte bounds, not an account scope. Only ever construct
// them from the selected bot and a validated numeric segment, never from disk.
export function segmentBounds (bot, index) {
  if (!/^\d+$/.test(bot) || !valid(index) || index >= recoverySegments) throw Error('回收范围无效')
  const prefix = legacyCopies[Math.floor(index / perCopy)] + bot + ':'
  const boundary = n => n === 0 ? prefix : n === perCopy ? endOf(prefix) : prefix + (n * 256 / perCopy).toString(16).padStart(2, '0')
  return [boundary(index % perCopy), boundary(index % perCopy + 1)]
}

async function estimates (db, bot) {
  const bytes = []
  for (const head of [...legacyCopies, ...compactCopies]) {
    const prefix = head + bot + ':'
    const size = await db.approximateSize(prefix, endOf(prefix))
    if (!valid(size)) throw Error('索引范围估算失败')
    bytes.push(size)
  }
  return bytes
}

export async function recoveryBudget (db, state) {
  const bytes = await estimates(db, state.bot)
  const volume = await statfs(db.location)
  // One scratch tree at a time. Leave extra room for range overlap and
  // ordinary writes. LevelDB can rewrite files outside requested boundaries.
  const reserve = GiB + Math.ceil(Math.max(bytes[0] + bytes[1], state.bytes * 0.6, bytes[2] + bytes[3]))
  const free = volume.bavail * volume.bsize
  if (!valid(free) || !valid(reserve)) throw Error('无法核实可用空间')
  return { reserve, free, bytes }
}

// Account ranges are estimates. Measure the whole database independently,
// excluding scratch subdirectories, and flag concurrent file turnover.
async function physical (db, job) {
  const files = await readdir(db.location, { withFileTypes: true })
  const linked = new Set()
  let allocated = 0, changed = false
  for (let n = 0; n < files.length; n += 32) {
    await job.pulse()
    for (const entry of files.slice(n, n + 32)) {
      if (!entry.isFile()) continue
      try {
        const info = await lstat(join(db.location, entry.name))
        if (!info.isFile()) { changed = true; continue }
        if (!valid(info.blocks)) throw Error('无法统计数据库实际占用')
        if (info.nlink > 1) {
          const key = `${info.dev}:${info.ino}`
          if (linked.has(key)) continue
          linked.add(key)
        }
        allocated += info.blocks * 512
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        changed = true
      }
    }
  }
  return { allocated, changed, bytes: await estimates(db, job.bot), at: Date.now() }
}

async function * pages (db, prefix, job, snapshot, size) {
  const it = db.iterator({ ...range(prefix), snapshot, fillCache: false, valueEncoding: 'utf8' })
  try {
    while (true) {
      await job.pulse()
      const rows = await it.nextv(job.busy ? Math.max(8, size / 8) : size)
      if (!rows.length) return
      yield rows
    }
  } finally { await it.close() }
}

// Count only live v11 entries at one sequence number. Other bots are counted
// by prefix; do not read their message bodies. Same-bot environments share a
// namespace and require the original item to establish ownership.
async function inspect (manager, job, snapshot, global) {
  const db = manager.db, counts = []
  for (const [side, head] of legacyCopies.entries()) {
    const count = { own: 0, other: 0, foreign: 0, unknown: 0, total: 0 }
    counts.push(count)
    job.step = `检测${labels[side]}`
    for await (const page of pages(db, global ? head : head + job.bot + ':', job, snapshot, 512)) {
      const pending = []
      for (const [key, value] of page) {
        count.total++
        const match = /^(\d+):(?:[0-9a-f]{4}){1,4}:(\d{13}:([gu]):([^:]+):(\d{12}))$/.exec(key.slice(head.length))
        if (!match || value !== '1') { count.unknown++; continue }
        if (match[1] !== job.bot) { count.foreign++; continue }
        pending.push({ suffix: match[2], key: `historyItem:${match[3] === 'u' ? 'user:' : ''}${job.bot}:${match[4]}:${match[5]}` })
      }
      if (pending.length) {
        const items = await db.getMany(pending.map(p => p.key), { snapshot, fillCache: false, valueEncoding: 'utf8' })
        for (const [i, p] of pending.entries()) {
          let category = 'unknown'
          try {
            const scope = manager.search.legacyOwner(job.bot, p.suffix, JSON.parse(items[i]))
            if (scope === job.scope) category = 'own'
            else {
              const owner = JSON.parse(scope)
              if (Array.isArray(owner) && owner.length === 3 && owner[0] === job.bot && typeof owner[1] === 'string' && owner[1] && typeof owner[2] === 'boolean') category = 'other'
            }
          } catch { /* Missing, malformed and unscoped rows remain unknown. */ }
          count[category]++
        }
      }
      job.processed += page.length
    }
  }
  return counts
}

async function originals (manager, job, file, snapshot) {
  const { db, search } = manager, fingerprint = createHash('sha256')
  job.step = '核对原件与搜索文档'
  for (const dialog of [job.bot, 'user:' + job.bot]) {
    for await (const page of pages(db, `historyItem:${dialog}:`, job, snapshot, 128)) {
      const rows = [], lookups = []
      for (const [key, value] of page) {
        const item = JSON.parse(value)
        if ((item?.local_bot ? item.outbound_scope : item?.inbound_scope) !== job.scope) continue
        rows.push([key, item])
        const history = key.slice('historyItem:'.length, key.lastIndexOf(':'))
        lookups.push('historySearchDoc:1:' + key, search.store._historyRawKey(history, item.seq))
      }
      if (!rows.length) continue
      const values = await db.getMany(lookups, { snapshot, fillCache: false })
      let at = performance.now()
      for (const [i, [key, item]] of rows.entries()) {
        const doc = values[2 * i], raw = values[2 * i + 1]
        for (const tail of search.recoveryKeys(job, key, item, doc, raw)) {
          file.add(tail.slice(0, 2), tail + '\n')
          file.keys++
          if (file.buffered >= 6 * 1024 ** 2) await file.flush(false)
          if (!(file.keys % 4096)) await job.pulse()
        }
        fingerprint.update(JSON.stringify([key, item, doc.digest, raw]))
        job.checked++
        if (performance.now() - at >= 4) { await job.pulse(); at = performance.now() }
      }
    }
  }
  job.step = '回读紧凑主索引与镜像'
  await checkRecoveryCopies(manager, job, file, snapshot)
  return { messages: job.checked, keys: file.keys, digest: fingerprint.digest('hex') }
}

const scratchRow = (state, id) => ({ bot: state.bot, scope: state.scope, verification: { data: { id } } })
async function verify (manager, job, state, save) {
  const { db } = manager
  job.checked = 0
  job.merge = { bytes: 0, fileMs: 0, primary: 0, mirror: 0 }
  const file = new VerificationFiles(db.location, state, job)
  await save({ scratch: file.data.id })
  await file.init(false)
  try {
    const snapshot = db.snapshot()
    try {
      const counts = await inspect(manager, job, snapshot, false)
      return { counts, ...await originals(manager, job, file, snapshot) }
    } finally { await snapshot.close() }
  } finally {
    try { await discardVerification(db.location, scratchRow(state, file.data.id)) } catch (error) {
      job.cleanupPending = true
      throw error
    }
    delete job.merge
  }
}

function checkSpace (free, reserve) {
  if (!valid(free) || free < reserve) throw Object.assign(Error('空间不足'), { code: 'ENOSPC' })
}

export async function recoverHistory (manager, job, state) {
  const db = manager.db, { bot, scope } = job
  const active = () => !job.paused && !manager.search.stopped && job.current() && manager.db === db
  const ensure = () => {
    if (!active()) throw stop
    if (!manager.search.ready || manager.search.skipped.has(bot) || manager.state(bot, scope)?.phase !== 'done') throw Error('历史索引状态变更')
  }
  let gate = 0
  job.pulse = async () => {
    ensure()
    if (Date.now() >= gate) {
      if (!await manager.gate(job)) throw stop
      gate = Date.now() + (job.busy ? 40 : 150)
    } else await yieldLoop()
    ensure()
  }
  try {
    if (job.action === 'inspect') {
      job.phase = '残留检测'
      const snapshot = db.snapshot(), at = Date.now()
      let counts
      try { counts = await inspect(manager, job, snapshot, true) } finally { await snapshot.close() }
      const bytes = await estimates(db, bot)
      const dirs = verificationDirectories(await readdir(db.location, { withFileTypes: true }), state, validRecovery(state) && state.recovery?.scratch)
      ensure()
      job.inspection = { at, counts, bytes, dirs }
      return
    }
    job.phase = '空间回收'
    job.step = '检查可用空间'
    const budget = await recoveryBudget(db, state)
    checkSpace(budget.free, budget.reserve)
    ensure()
    if (!validRecovery(state)) throw Error('回收断点无效')
    const saved = state.recovery
    let record = saved && !saved.after ? saved : { version: 1, index: 0, started: job.started }
    const save = async (update, completedSegment = false) => {
      if (!completedSegment) ensure()
      const recovery = { ...record, ...update, savedAt: Date.now() }
      if (!recovery.scratch) delete recovery.scratch
      recovery.seal = signature(state, recovery)
      await manager.save({ ...state, recovery })
      record = recovery
    }
    // Only a previously committed, same-owner scratch id may be discarded.
    if (record.scratch) await discardVerification(db.location, scratchRow(state, record.scratch))
    if (record.index < recoverySegments) {
      job.phase = '回收前核验'
      job.step = '统计历史库本层占用'
      const usage = record.before || await physical(db, job)
      const checked = await verify(manager, job, state, save)
      const before = record.before || { ...checked, ...usage }
      await save({ before, scratch: undefined })
    }
    job.phase = '分段压实'
    while (record.index < recoverySegments) {
      job.step = `准备${labels[Math.floor(record.index / perCopy)]}`
      job.diskAt = 0
      if (!await manager.gate(job)) throw stop
      ensure()
      checkSpace(job.free, GiB)
      const bounds = segmentBounds(bot, record.index)
      const bytes = await db.approximateSize(...bounds)
      if (!valid(bytes)) throw Error('压实范围估算失败')
      checkSpace(job.free, GiB + bytes)
      ensure()
      job.step = `压实${labels[Math.floor(record.index / perCopy)]} · 第 ${record.index + 1} 段`
      await db.compactRange(...bounds)
      // Finish a native call before honoring pause. If the account changed
      // or the process died before sync, repeating just this range is safe.
      if (!job.current() || manager.search.stopped || manager.db !== db) throw stop
      await save({ index: record.index + 1 }, true)
      ensure()
      await delay(job.busy ? 350 : job.paced ? 100 : 10)
    }
    job.phase = '回收后核验'
    const checked = await verify(manager, job, state, save)
    job.step = '统计历史库本层占用'
    const after = { ...checked, ...await physical(db, job) }
    await save({ after, scratch: undefined })
    job.finished = true
  } catch (error) {
    if (error !== stop) throw error
  } finally { delete job.pulse }
}
