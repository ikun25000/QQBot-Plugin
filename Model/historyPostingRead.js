// Keep the merge window in memory. A partial read never advances the
// persistent message cursor, so cancellation needs no sort files or journal.
const compare = (a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0

export async function ordered (ops, wait, active, strings = false) {
  const size = strings ? 8192 : 4096
  const sort = part => strings ? part.sort() : part.sort(compare)
  if (ops.length <= size) return sort(ops)
  let runs = []
  for (let i = 0; i < ops.length; i += size) {
    runs.push(sort(ops.slice(i, i + size)))
    await wait()
    if (!active()) return
  }
  while (runs.length > 1) {
    const next = []
    for (let i = 0; i < runs.length; i += 2) {
      const a = runs[i], b = runs[i + 1]
      if (!b) { next.push(a); break }
      const merged = []
      let x = 0, y = 0
      while (x < a.length || y < b.length) {
        merged.push(y === b.length || (x < a.length && (strings ? a[x] <= b[y] : compare(a[x], b[y]) <= 0)) ? a[x++] : b[y++])
        if (!(merged.length % 8192)) {
          await wait()
          if (!active()) return
        }
      }
      next.push(merged)
    }
    runs = next
  }
  return runs[0]
}

// Probe one block, then stream only while the expected keys are dense.
// In a large shared database most ranges are sparse. Resume with sorted
// getMany at the first unresolved key instead of scanning unrelated rows.
async function mergeRange (db, sorted, start, end, job, active) {
  const cursor = db.iterator({ gte: sorted[start].key, lte: sorted[end - 1].key, valueEncoding: 'utf8', fillCache: false })
  let i = start
  try {
    if (!cursor.nextv) return start
    while (i < end && active()) {
      await job.throttle?.()
      if (!active()) return i
      const before = i, at = Date.now()
      const entries = await cursor.nextv(512)
      job.readMs += Date.now() - at
      job.scanned += entries.length
      if (!entries.length) { i = end; break }
      for (const [key, value] of entries) {
        while (i < end && sorted[i].key < key) i++
        while (i < end && sorted[i].key === key) sorted[i++].stored = value === '1' ? 1 : value
      }
      if (i - before < entries.length / 2) {
        job.skipProbe = 31
        break
      }
    }
    job.sequential += i - start
    job.read += i - start
    return i
  } finally { await cursor.close() }
}

export async function readPostings (db, ops, job, active, wait) {
  const sorted = await ordered(ops, wait, active)
  if (!sorted || !active()) return
  let i = 0
  if (!job.busy && sorted.length >= 512 && db.supports?.explicitSnapshots && db.iterator) {
    if (job.skipProbe) job.skipProbe--
    else while (i < sorted.length && active()) {
      // Never bridge different copies with an iterator. Other bots and
      // unrelated data (including originals) sort between these prefixes.
      const prefix = /^(?:hc|hd|historySearch:(?:check:)?1):[^:]+:/.exec(sorted[i].key)?.[0]
      if (!prefix) break
      let end = i
      while (end < sorted.length && sorted[end].key.startsWith(prefix)) end++
      // Level compares UTF-8 bytes. Non-ASCII legacy IDs need point reads
      // because the order of JS UTF-16 strings may differ.
      if (prefix.startsWith('historySearch:') && sorted.slice(i, end).some(op => /[^\x00-\x7f]/.test(op.key))) break
      i = await mergeRange(db, sorted, i, end, job, active)
      if (i !== end || job.skipProbe) break
    }
  }
  while (i < sorted.length) {
    if (i) await wait()
    await job.throttle?.()
    if (!active()) return
    // A long disk request limits the next few I/O batches only. It must
    // not turn every subsequent page into four-message dialog groups.
    const limit = job.busy ? 256 : job.ioSlow ? 512 : 1024
    const parallel = job.busy ? 1 : job.policy === '高速' && !job.ioSlow ? 3 : 2
    const reads = [], at = Date.now()
    for (let j = 0; j < parallel && i < sorted.length; j++, i += limit) {
      const part = sorted.slice(i, i + limit)
      reads.push((async () => {
        const values = await db.getMany(part.map(op => op.key), { valueEncoding: 'utf8' })
        job.read += part.length
        // Numeric JSON 1 is one byte. A quoted string is not a valid posting.
        for (let k = 0; k < part.length; k++) part[k].stored = values[k] === '1' ? 1 : values[k]
      })())
    }
    const failed = (await Promise.allSettled(reads)).find(result => result.status === 'rejected')
    const elapsed = Date.now() - at
    job.readMs += elapsed
    job.ioSlow = elapsed > 250 ? 4 : Math.max(0, (job.ioSlow || 0) - 1)
    if (failed) throw failed.reason
  }
}
