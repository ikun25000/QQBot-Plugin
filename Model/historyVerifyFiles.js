import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rm, statfs, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const MiB = 1024 ** 2
const limit = 16 * 1024 * MiB
const reserve = 1024 * MiB
const hash = () => createHash('sha256')
const digest = value => hash().update(JSON.stringify(value)).digest('hex')
const owner = state => digest([state.bot, state.scope]).slice(0, 24)
const seal = (row, data) => digest([row.bot, row.scope, row.count, row.part, row.after, data,
  ...(row.phase === 'purge' ? ['purge', row.removed, row.purgeThrough] : [])])
const invalid = () => Object.assign(Error('临时核验数据不完整'), { scratch: true })
const validName = id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
const directory = (location, row, id) => join(location, `.qqbot-verify-${owner(row)}-${id}`)

// Diagnostic only. Never nominate an unreferenced directory for removal.
export function verificationDirectories (entries, row, pending) {
  const prefix = `.qqbot-verify-${owner(row)}-`
  let linked = 0, unlinked = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const id = entry.name.slice(prefix.length)
    if (!validName(id)) continue
    if (id === pending) linked++
    else unlinked++
  }
  return { linked, unlinked }
}

export function partialPurge (row, through) {
  const data = row.verification?.data
  if (data?.bucket !== 256 || data.checked !== data.keys || !through) throw Error('尚未完成清除核对')
  const next = { ...row, purgeThrough: through }
  return { ...next, verification: { data, seal: seal(next, data) } }
}

// Only a journal belonging to this DB and scope can nominate a scratch tree.
export async function discardVerification (location, row) {
  const id = row?.verification?.data?.id
  if (location && validName(id)) await rm(directory(location, row, id), { recursive: true, force: true })
}

export function verifySpace (row, free) {
  const bytes = row.bytes * 0.55 + (row.total || 0) * 180
  return bytes < limit && free > reserve + Math.max(0, bytes - (row.verification?.data?.bytes || 0))
}

// Only the spool is disposable. Native database failures must never be
// mistaken for a damaged temporary file or an unsupported filesystem.
async function disk (job, operation) {
  const start = performance.now()
  try { return await operation() } catch (error) {
    error.scratch = true
    throw error
  } finally { job.merge.fileMs += performance.now() - start }
}

async function handle (path, write = false) {
  const flags = write ? constants.O_RDWR | constants.O_CREAT : constants.O_RDONLY
  const fd = await open(path, flags | (constants.O_NOFOLLOW || 0), 0o600)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw invalid()
    return fd
  } catch (error) { await fd.close(); throw error }
}

export class VerificationFiles {
  constructor (location, row, job) {
    this.job = job
    const saved = row.verification
    if (saved && (!saved.data || saved.seal !== seal(row, saved.data) || !validName(saved.data.id) ||
        Object.keys(saved.data.files || {}).some(key => !/^(?:[a-f0-9]{2}|rows|retry)$/.test(key)))) throw invalid()
    this.data = saved ? structuredClone(saved.data) : {
      id: randomUUID(), part: row.part, after: row.after, count: 0, keys: 0, bytes: 0,
      files: {}, checked: 0, bucket: 0
    }
    this.dir = directory(location, row, this.data.id)
    this.pending = new Map()
    this.hashes = new Map()
    this.dirty = new Set()
    this.opened = new Set()
    this.buffered = this.extra = 0
    this.count = this.data.count
    this.keys = this.data.keys
    if (row.phase === 'purge') this.retry = new Set()
  }

  async init (resume) {
    await disk(this.job, async () => {
      if (!resume) return mkdir(this.dir, { mode: 0o700 })
      if (!(await lstat(this.dir)).isDirectory()) throw invalid()
      await rm(join(this.dir, 'split'), { recursive: true, force: true })
    })
    this.job.merge.bytes = this.data.bytes
    if (resume && this.retry && this.data.files.retry) {
      const current = hash()
      for await (const group of this.lines('retry', this.data.files.retry, current)) {
        for (const value of group) this.retry.add(value)
      }
      this.hashes.set('retry', current)
    }
    // The last append may be ahead of the committed cursor. Check only the
    // committed prefix, truncate the tail on the next write, and rebuild the
    // incremental hashes without loading an entire file into memory.
    if (resume && this.data.part < 2) {
      for (const [name, meta] of Object.entries(this.data.files)) {
        const current = hash()
        for await (const chunk of this.blocks(name, meta, current)) await this.job.pulse()
        this.hashes.set(name, current)
      }
    }
  }

  checkpoint (row) {
    const data = structuredClone(this.data)
    return { ...row, verification: { data, seal: seal(row, data) } }
  }

  // Only exceptional message keys are needed, never a bitmap of the entire
  // posting space. On a heavily damaged store switch to the bounded slow path.
  retryPurge (key) {
    if (this.retry.has(key)) return
    if (this.retry.size >= 65536) throw invalid()
    this.retry.add(key)
    this.add('retry', key + '\n')
  }

  add (name, line) {
    let lines = this.pending.get(name)
    if (!lines) this.pending.set(name, lines = [])
    lines.push(line)
    this.buffered += line.length
  }

  async space (bytes) {
    if (this.data.bytes + this.extra + bytes > limit) throw invalid()
    const fs = await disk(this.job, () => statfs(this.dir))
    if (fs.bavail * fs.bsize < reserve + bytes) throw invalid()
  }

  async flush (sync) {
    const { data, job } = this
    await this.space(this.buffered * 3)
    const names = [...new Set([...this.pending.keys(), ...(sync ? this.dirty : [])])]
    const write = async name => {
      const lines = this.pending.get(name)
      const meta = data.files[name] ||= { size: 0 }
      const first = !this.opened.has(name)
      const path = join(this.dir, name)
      const fd = first ? await handle(path, true) : await open(path, constants.O_RDWR | (constants.O_NOFOLLOW || 0))
      try {
        if (lines) {
          const bytes = Buffer.from(lines.join(''))
          if (!this.hashes.has(name)) this.hashes.set(name, hash())
          const current = this.hashes.get(name)
          if (first) {
            await fd.truncate(meta.size)
            this.opened.add(name)
          }
          let offset = 0
          while (offset < bytes.length) {
            const { bytesWritten } = await fd.write(bytes, offset, bytes.length - offset, meta.size + offset)
            if (!bytesWritten) throw invalid()
            offset += bytesWritten
          }
          current.update(bytes)
          meta.size += bytes.length
          data.bytes += bytes.length
          this.dirty.add(name)
        }
        if (sync) {
          await fd.sync()
          meta.digest = this.hashes.get(name).copy().digest('hex')
        }
      } finally { await fd.close() }
      this.pending.delete(name)
    }
    for (let i = 0; i < names.length;) {
      const group = names.slice(i, i + (job.busy ? 1 : 2))
      await disk(job, async () => {
        const failed = (await Promise.allSettled(group.map(write))).find(result => result.status === 'rejected')
        if (failed) throw failed.reason
      })
      i += group.length
      await job.pulse()
    }
    if (sync) this.dirty.clear()
    this.buffered = 0
    data.keys = this.keys
    data.count = this.count
    job.merge.bytes = data.bytes
  }

  async * blocks (name, meta, current = hash()) {
    const fd = await disk(this.job, () => handle(join(this.dir, name)))
    try {
      for (let offset = 0; offset < meta.size;) {
        const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, meta.size - offset))
        const { bytesRead } = await disk(this.job, () => fd.read(buffer, 0, buffer.length, offset))
        if (!bytesRead) throw invalid()
        const chunk = buffer.subarray(0, bytesRead)
        current.update(chunk)
        offset += bytesRead
        yield chunk
      }
      if (current.copy().digest('hex') !== meta.digest) throw invalid()
    } finally { await fd.close() }
  }

  async * lines (name, meta, current) {
    let rest = Buffer.alloc(0)
    for await (const bytes of this.blocks(name, meta, current)) {
      // Posting tails are printable ASCII. Buffer the incomplete UTF-8 row
      // for the message manifest as bytes, including split multi-byte IDs.
      const end = bytes.lastIndexOf(10)
      if (end < 0) {
        if (rest.length + bytes.length > MiB) throw invalid()
        rest = Buffer.concat([rest, bytes])
        continue
      }
      const text = rest.length ? Buffer.concat([rest, bytes.subarray(0, end)]).toString() : bytes.toString('utf8', 0, end)
      rest = bytes.subarray(end + 1)
      yield text.split('\n')
      await this.job.pulse()
    }
    if (rest.length) throw invalid()
  }

  // A common gram may account for millions of rows. Split oversized ranges
  // on the first differing byte (which can be in the position suffix), not
  // just on the gram. Children are scratch only and never advance a cursor.
  async * ranges (name, meta, depth = 0) {
    if (meta.size <= 6 * MiB) {
      const rows = []
      for await (const group of this.lines(name, meta)) rows.push(...group)
      yield rows
      return
    }
    if (depth > 24) throw invalid()
    await this.space(meta.size)
    const folder = join(this.dir, 'split')
    if (!depth) await disk(this.job, () => mkdir(folder, { recursive: true, mode: 0o700 }))
    const children = new Map()
    // Nearly all gram buckets diverge on the third hex character. A skewed
    // child can have a much longer common prefix, determined while spilling.
    const at = meta.common ?? 2
    if (meta.sample && at >= meta.sample.length) throw invalid()
    let buffered = 0
    const spill = async () => {
      for (const child of children.values()) {
        if (!child.lines.length) continue
        const bytes = Buffer.from(child.lines.join('\n') + '\n')
        await disk(this.job, async () => {
          const fd = await open(join(this.dir, child.file), child.size ? 'a' : 'ax', 0o600)
          try { await fd.writeFile(bytes) } finally { await fd.close() }
        })
        child.hash.update(bytes)
        child.size += bytes.length
        this.extra += bytes.length
        this.job.merge.bytes = this.data.bytes + this.extra
        child.lines = []
      }
      buffered = 0
      await this.job.pulse()
    }
    for await (const group of this.lines(name, meta)) {
      for (const key of group) {
        const digit = key.charCodeAt(at)
        if (!children.has(digit)) children.set(digit, { file: `split/${randomUUID()}`, lines: [], size: 0, hash: hash(), sample: key, common: key.length })
        const child = children.get(digit)
        let i = at + 1
        while (i < child.common && child.sample[i] === key[i]) i++
        child.common = i
        child.lines.push(key)
        buffered += key.length + 1
      }
      if (buffered >= 3 * MiB) await spill()
    }
    await spill()
    for (const digit of [...children.keys()].sort((a, b) => a - b)) {
      const child = children.get(digit)
      child.digest = child.hash.digest('hex')
      yield * this.ranges(child.file, child, depth + 1)
      await disk(this.job, () => unlink(join(this.dir, child.file)))
      this.extra -= child.size
      this.job.merge.bytes = this.data.bytes + this.extra
    }
  }
}
