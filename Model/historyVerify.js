import { setImmediate as yieldLoop } from 'node:timers/promises'
import { ordered } from './historyPostingRead.js'
import { VerificationFiles, discardVerification, verifySpace } from './historyVerifyFiles.js'
import { compactCopies, compactSort, legacyCopies, originalSort } from './historyCompact.js'

const MiB = 1024 ** 2
const cancelled = Symbol('stopped')
const bucket = i => i.toString(16).padStart(2, '0')
const prefixOf = (bot, part) => `historyItem:${part ? 'user:' : ''}${bot}:`
const withoutFiles = ({ verification, purgeThrough, ...row }) => row

// Keep R74's message cursor authoritative. Preparatory progress is separate
// and can be discarded in its entirety without certifying even one row.
async function prepare (manager, state, file, job, save) {
  const { data } = file
  let last = data.bytes, at = Date.now()
  job.step = '整理核验数据'
  job.merge.part = 'prepare'
  while (data.part < 2) {
    await job.pulse()
    const size = job.busy ? 16 : job.policy === '高速' ? 256 : 128
    const keys = await manager.search.readKeys(prefixOf(state.bot, data.part), data.after, size)
    const start = performance.now(), fileMs = job.merge.fileMs
    if (keys.length) await manager.search.prepareVerification(keys, state, file, job)
    job.merge.prepareMs += Math.max(0, performance.now() - start - (job.merge.fileMs - fileMs))
    job.merge.prepared = file.count
    if (keys.length < size) { data.part++; data.after = '' } else data.after = keys.at(-1)
    const sync = data.part === 2 || data.bytes + file.buffered - last >= 64 * MiB || Date.now() - at >= 30000
    if (sync || file.buffered >= 6 * MiB) await file.flush(sync)
    if (sync) {
      await save(file.checkpoint(state))
      last = data.bytes
      at = Date.now()
    }
  }
}

// The bounds refer to a single bot and a single copy. Other scopes can
// share that prefix. Only keys derived from an owned document are required.
async function compareCopy (manager, job, sorted, side, missing, legacy = false, snapshot) {
  const prefix = (legacy ? legacyCopies : compactCopies)[side] + job.bot + ':'
  const cursor = manager.db.iterator({ gte: prefix + sorted[0], lte: prefix + sorted.at(-1), valueEncoding: 'utf8', fillCache: false, ...(snapshot && { snapshot }) })
  const counter = legacy ? (side ? 'oldMirror' : 'oldPrimary') : (side ? 'mirror' : 'primary')
  let i = 0
  const absent = () => {
    if (snapshot) throw Error('紧凑索引缺失或值不符')
    const expected = sorted[i++]
    const sort = expected.slice(expected.indexOf(':') + 1)
    missing.add(legacy ? compactSort(sort) : sort)
  }
  try {
    if (!cursor.nextv) throw Object.assign(Error('驱动缺少批量读取'), { scratch: true })
    while (i < sorted.length) {
      await job.pulse()
      const start = performance.now(), before = i
      const entries = await cursor.nextv(job.busy ? 256 : job.ioSlow || job.l0Pressure ? 1024 : job.policy === '高速' ? 4096 : 2048)
      const elapsed = performance.now() - start
      const duration = elapsed + (job.readFraction || 0)
      job.readMs += Math.floor(duration)
      job.readFraction = duration % 1
      job.ioSlow = elapsed > 250 ? 4 : Math.max(0, (job.ioSlow || 0) - 1)
      job.scanned += entries.length
      for (const [key, value] of entries) {
        const actual = key.slice(prefix.length)
        while (i < sorted.length && sorted[i] < actual) {
          absent()
          if (!(i % 4096)) await job.pulse()
        }
        if (sorted[i] === actual) {
          if (legacy || value === '1') i++
          else absent()
        }
      }
      if (!entries.length) while (i < sorted.length) {
        absent()
        if (!(i % 4096)) await job.pulse()
      }
      job.read += i - before
      job.sequential += i - before
      job.merge[counter] += i - before
    }
  } finally { await cursor.close() }
}

// Reuse the bounded external sort and strict value checks, but never run
// conversion, fallback repair, or a format switch during a space audit.
export async function checkRecoveryCopies (manager, job, file, snapshot) {
  if (!snapshot) throw Error('缺少核验快照')
  await file.flush(true)
  for (let i = 0; i < 256; i++) {
    const name = bucket(i), meta = file.data.files[name]
    if (!meta) continue
    for await (const rows of file.ranges(name, meta)) {
      const sorted = await ordered(rows, job.pulse, () => true, true)
      for (const side of [0, 1]) await compareCopy(manager, job, sorted, side, null, false, snapshot)
    }
  }
  if (job.merge.primary !== file.keys || job.merge.mirror !== file.keys) throw Error('紧凑索引计数不符')
}

async function scan (manager, state, file, job, save, keyFromSort) {
  const { data } = file
  job.merge.part = 'scan'
  job.merge.total = data.keys
  job.merge.primary = job.merge.mirror = data.checked
  if (file.retry) job.merge.oldPrimary = job.merge.oldMirror = data.checked
  let last = Date.now(), previous = data.checked
  while (data.bucket < 256) {
    const name = bucket(data.bucket), meta = data.files[name]
    if (meta) {
      job.step = '分桶排序'
      for await (const rows of file.ranges(name, meta)) {
        const start = performance.now()
        const sorted = await ordered(rows, job.pulse, () => true, true)
        job.merge.sortMs += performance.now() - start
        const missing = new Set()
        for (const side of [0, 1]) {
          job.step = side ? '顺序核验镜像' : '顺序核验主索引'
          await compareCopy(manager, job, sorted, side, missing)
        }
        if (file.retry) {
          // Both formats preserve the same order for printable IDs. Reuse
          // the sorted window in place. Never accept an out-of-order range.
          const start = performance.now(), dialogs = new Map()
          for (let i = 0; i < sorted.length; i++) {
            const key = sorted[i], at = key.indexOf(':') + 1
            sorted[i] = key.slice(0, at) + originalSort(key.slice(at), dialogs)
            if (i && sorted[i] <= sorted[i - 1]) throw Object.assign(Error('旧索引顺序不一致'), { scratch: true })
            if (!(i % 4096)) await job.pulse()
          }
          job.merge.sortMs += performance.now() - start
          for (const side of [0, 1]) {
            job.step = side ? '顺序检查旧镜像' : '顺序检查旧主索引'
            await compareCopy(manager, job, sorted, side, missing, true)
          }
          // Never perform a delete during the scan. A single absent key
          // invalidates the whole message proof, including the other copy.
          let processed = 0
          for (const sort of missing) {
            file.retryPurge(keyFromSort(state.bot, sort))
            if (!(++processed % 2048)) await job.pulse()
          }
          job.merge.suspects = file.retry.size
        }
        // A legitimate replacement/deletion can remove a prepared posting.
        // Re-read the whole live message via the original locked path before
        // accepting the discrepancy. A still-required bad value stops here.
        if (!file.retry && missing.size) {
          job.merge.suspects += missing.size
          const keys = []
          let seen = 0
          for (const sort of missing) {
            keys.push(keyFromSort(state.bot, sort))
            if (++seen < missing.size && keys.length < 16) continue
            await job.pulse()
            if (!await manager.search.convertBatch(null, keys, state, job)) throw cancelled
            keys.length = 0
          }
        }
        data.checked += rows.length
        job.step = '分桶排序'
      }
    }
    data.bucket++
    if (data.bucket === 256 || data.checked - previous >= 500000 || Date.now() - last >= 15000) {
      if (file.retry && file.buffered) await file.flush(true)
      // Atomic deletion batches also write the journal. Keep only the
      // manifests needed for review, not hundreds of completed bucket hashes.
      if (file.retry && data.bucket === 256) {
        for (const key of Object.keys(data.files)) if (key.length === 2) delete data.files[key]
      }
      await save(file.checkpoint(state))
      last = Date.now()
      previous = data.checked
    }
  }
  if (data.checked !== data.keys) throw Object.assign(Error('临时索引计数不符'), { scratch: true })
}

// This durable manifest is the before-image of the change set. Walk live
// rows again in Level byte order. An insertion, moved owner or replacement
// has no matching proof and must pass the original point verifier. A deleted
// row is never restored. No long-lived snapshot or writer log is required.
async function * documents (file) {
  const meta = file.data.files.rows
  if (meta) for await (const lines of file.lines('rows', meta)) {
    for (const line of lines) {
      try { yield JSON.parse(line) } catch (error) { error.scratch = true; throw error }
    }
  }
}

async function finish (manager, state, file, job, save) {
  const cursor = documents(file)
  const previous = job.processed
  job.merge.part = 'review'
  const purge = Boolean(file.retry)
  if (!purge) job.reviewChanges = new Set(file.data.changes)
  let through = state.purgeThrough
  let next = withoutFiles(state), saved = next.count, last = Date.now()
  try {
    let proof = (await cursor.next()).value
    while (next.part < 2) {
      job.step = purge ? '复核原件与清除旧键' : '变更与原件复核'
      await job.pulse()
      const size = job.busy ? 8 : purge && job.policy === '高速' ? 256 : 128
      const keys = await manager.search.readKeys(prefixOf(state.bot, next.part), next.after, size)
      if (keys.length) {
        const proofs = new Map()
        for (const key of keys) {
          while (proof && Buffer.compare(Buffer.from(proof[0]), Buffer.from(key)) < 0) proof = (await cursor.next()).value
          if (proof && proof[0] === key) {
            if (!file.retry?.has(key) && (!through || Buffer.compare(Buffer.from(key), Buffer.from(through)) > 0)) {
              proofs.set(key, purge ? { digest: proof[1], weight: proof[2] ?? 4096 } : proof[1])
            }
            proof = (await cursor.next()).value
          }
        }
        if (purge) {
          const last = keys.at(-1)
          if (through && Buffer.compare(Buffer.from(last), Buffer.from(through)) >= 0) through = undefined
          job.purgeThrough = through || last
        }
        const checked = await manager.search.convertBatch(null, keys.slice(), state, job, proofs)
        if (!checked) throw cancelled
        next.count += checked.count
        job.processed += checked.count
        job.merge.reviewed = job.processed - previous
        next.after = keys.at(-1)
        manager.sample(job, next)
      }
      if (keys.length < size) { next.part++; next.after = ''; through = undefined }
      if (purge) {
        next.removed = manager.state(state.bot, state.scope).removed
        if (through) next.purgeThrough = through
        else delete next.purgeThrough
        if (next.part < 2) await save(file.checkpoint(next))
      } else if (next.part < 2 && (next.count - saved >= 4096 || Date.now() - last >= 15000)) {
        if (job.reviewOverflow) throw Error('历史原件持续变更，请稍后从断点继续')
        file.data.changes = [...job.reviewChanges]
        await save(file.checkpoint(next))
        saved = next.count
        last = Date.now()
      }
    }
    while (proof) proof = (await cursor.next()).value
  } finally { await cursor.return() }
  // Entry into purge already drained all v11 writers. New writes are compact
  // only and cannot reintroduce legacy keys behind the committed cursor.
  if (purge) {
    if (manager.search.skipped.has(state.bot)) throw Error('历史索引未完成')
    await save({ ...next, part: 0, phase: 'done' })
    job.merge.part = 'done'
    return
  }
  // Catch writers to an already reviewed page as well. The persistent
  // journal always keeps dual writes enabled (including across a crash).
  // Start the switch synchronously after observing a quiet boundary. Later
  // writers use exactly the same atomic dual-write policy in active mode.
  for (let round = 0; ; round++) {
    await job.pulse()
    if (!await manager.drain(job)) throw cancelled
    if (manager.search.skipped.has(state.bot)) throw Error('历史索引未完成')
    if (job.reviewOverflow || round >= 32) throw Error('历史原件持续变更，请稍后从断点继续')
    if (!job.reviewChanges.size) break
    const keys = [...job.reviewChanges]
    job.reviewChanges.clear()
    job.merge.changes += keys.length
    for (let i = 0; i < keys.length; i += 16) {
      await job.pulse()
      if (!await manager.search.convertBatch(null, keys.slice(i, i + 16), state, job)) throw cancelled
    }
  }
  next.part = 0
  next.phase = 'active'
  await save(next)
  job.merge.part = 'done'
  return next
}

export async function verifyHistory (manager, state, job, keyFromSort) {
  const { location } = manager.db
  const active = () => job.current() && !manager.search.stopped && !job.paused
  const started = job.processed, base = state.count
  const save = async row => {
    if (!active()) throw cancelled
    await manager.checkpoint(job, row)
    state = row
  }
  let tick = 0, gate = 0, owned = state
  job.merge = { prepared: 0, primary: 0, mirror: 0, reviewed: 0, total: 0, fileMs: 0, sortMs: 0,
    originalMs: 0, queueMs: 0, prepareMs: 0, retries: 0, changes: 0, suspects: 0, bytes: 0,
    oldPrimary: 0, oldMirror: 0, repaired: 0, deleted: 0 }
  job.pulse = async () => {
    if (!active()) throw cancelled
    const now = performance.now()
    if (now >= gate) {
      if (!await manager.gate(job)) throw cancelled
      gate = now + (job.busy ? 50 : 250)
    } else if (now >= tick) await yieldLoop()
    if (now >= tick) tick = now + 4
    if (!active()) throw cancelled
    const m = job.merge
    const count = m.part === 'scan' ? m.primary + m.mirror + m.oldPrimary + m.oldMirror : m.part === 'prepare' ? m.prepared : m.reviewed
    const at = Date.now()
    if (!job.rates || job.ratePart !== m.part) {
      job.rates = []
      job.ratePart = m.part
    }
    if (!job.rates.length || at - job.rates.at(-1).at >= 1000) {
      job.rates.push({ count, at })
      while (job.rates.length > 1 && job.rates[0].at < at - 600000) job.rates.shift()
    }
    if (count !== job.lastUnits || job.ratePart !== job.lastPart) job.lastAt = at
    job.lastPart = m.part
    job.lastUnits = count
  }
  try {
    if (!verifySpace(state, job.free)) throw Object.assign(Error('临时空间预算不足'), { scratch: true })
    const file = new VerificationFiles(location, state, job)
    if (!state.verification) {
      owned = file.checkpoint(state)
      await save(owned)
      await file.init(false)
    } else await file.init(true)
    job.merge.prepared = file.count
    if (file.retry) job.merge.suspects = file.retry.size
    await prepare(manager, state, file, job, save)
    await scan(manager, state, file, job, save, keyFromSort)
    // Validate the entire digest manifest before allowing any page to
    // advance the durable message cursor, including after a restart.
    job.step = '检查变更清单'
    const rows = file.data.files.rows
    if (rows) for await (const chunk of file.blocks('rows', rows)) await job.pulse()
    await finish(manager, state, file, job, save)
    await discardVerification(location, owned).catch(() => { job.cleanupPending = true })
    job.merge.bytes = 0
    return state
  } catch (error) {
    if (error === cancelled || !active()) return
    if (!error.scratch) throw error
    job.fallback = '临时空间、清单或驱动不可用，已回到逐页核验'
    // A partial delete can have advanced removed after the last page save.
    state = manager.state(state.bot, state.scope)
    job.processed = started + state.count - base
    if (state.verification) await save(withoutFiles(state))
    await discardVerification(location, owned).catch(() => { job.cleanupPending = true })
    delete job.merge
    return state
  } finally {
    delete job.pulse
    delete job.purgeThrough
    delete job.reviewChanges
  }
}
