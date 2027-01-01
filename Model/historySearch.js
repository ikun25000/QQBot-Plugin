import { createHash, randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import { historyBriefText, outboundPayloadText } from './historyRaw.js'
import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises'
import { HistoryCompact, compactCopies, compactKey, compactKeys, compactOnly, compactSort, readsCompact } from './historyCompact.js'
import { readPostings } from './historyPostingRead.js'

const POST = 'historySearch:1:'
const CHECK = 'historySearch:check:1:'
const DOC = 'historySearchDoc:1:'
const DOCUMENT_VERSION = 7
const VERSION = 11
// Revisit v11 documents with flattened Bot lines, escaped URLs or lossy SDK tags.
const BRIEF_VERSION = 4
const MIGRATION = `meta:historySearch:${VERSION}`
const BLOCKED = `historySearch:${VERSION}:blocked:`
const blockedItem = key => ({ type: 'put', key: BLOCKED + key, value: 'historyItem:' })
const CLEANUP = `historySearch:${VERSION}:cleanup:`
const REVIEW = `${MIGRATION}:review:`
const REVIEW_BATCH = 1024
const CHUNK = 24
const range = prefix => ({ gte: prefix, lt: `${prefix}\uffff` })
const norm = value => value.normalize('NFKC').toLowerCase()
const names = file => [file?.filename, file?.name].filter(value => typeof value === 'string' && value !== '')

function originalFields (item, raw = item.raw) {
  const data = raw?.d || raw
  const fields = [data?.content, data?.markdown?.content, item.sent_text, historyBriefText(item, { search: true, raw })]
  if (item.nudge_action) fields.push('戳一戳', item.nudge_action)
  if (item.local_bot && data?.payload) fields.push(outboundPayloadText(data.payload, item.template_joins))
  // Keep exact wire text first. Only the displayed scheme separator gets a
  // searchable alternative, never a path, query parameter or attachment name.
  if (item.local_bot) for (const text of new Set(fields)) {
    if (typeof text !== 'string' || !text.includes(':\\/\\/')) continue
    fields.push(text.replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*):\\\/\\\//gi, '$1://'))
  }
  if (Array.isArray(data?.attachments)) for (const file of data.attachments) fields.push(...names(file))
  if (Array.isArray(item.file_names)) fields.push(...item.file_names)
  // Some old rows have only a rendered file preview.
  if (!data?.attachments?.length && item.attachment_preview) fields.push(item.attachment_preview)
  return fields.filter(value => typeof value === 'string' && value.trim())
}

function fieldsOf (item, raw) {
  return [...new Set(originalFields(item, raw).map(norm))]
}

const grams = (text, all = false) => {
  const chars = [...text], unique = new Set()
  for (let i = 0; i < chars.length; i++) {
    if (all || chars.length === 1) unique.add(chars[i])
    if (i) unique.add(chars[i - 1] + chars[i])
  }
  return unique
}
const gramKey = text => Buffer.from(text, 'utf16le').toString('hex')
const postingPrefix = (bot, gram) => `${POST}${bot}:${gramKey(gram)}:`
const mirrorKey = key => CHECK + key.slice(POST.length)
function documentGrams (doc) {
  const unique = new Set()
  const previous = Array.isArray(doc.previous?.fields) ? doc.previous.fields : []
  for (const text of [...doc.fields, ...previous]) if (typeof text === 'string') for (const gram of grams(text, true)) unique.add(gram)
  return unique
}

function postingOps (bot, doc, type = 'put', format = 'legacy') {
  const ops = []
  const short = format !== 'legacy' && compactSort(doc.sort)
  for (const gram of documentGrams(doc)) {
    const prefix = `${bot}:${gramKey(gram)}:`
    const add = key => ops.push(type === 'put' ? { type, key, value: 1 } : { type, key })
    if (format !== 'compact') { add(POST + prefix + doc.sort); add(CHECK + prefix + doc.sort) }
    if (short) for (const copy of compactCopies) add(copy + prefix + short)
  }
  return ops
}
const paddedTime = time => String(Math.max(0, Math.min(9999999999999, Math.floor(time)))).padStart(13, '0')
const suffixOf = (key, itemKey, time) => `${paddedTime(time)}:${key.startsWith('user:') ? 'u' : 'g'}:${itemKey.split(':').slice(-2).join(':')}`
const sortOf = (store, history, key, item) => suffixOf(history, key, store._historyTimeMs(item.time, 0))
const botOf = key => key.startsWith('user:') ? key.split(':')[1] : key.split(':')[0]
const historyOf = (bot, type, openid) => `${type === 'user' ? 'user:' : ''}${bot}:${openid}`
const itemRef = (bot, suffix) => {
  const [, kind, openid, seq] = suffix.split(':')
  const type = kind === 'u' ? 'user' : 'group'
  const history = historyOf(bot, type, openid)
  return { type, openid, history, key: `historyItem:${history}:${seq}` }
}

async function get (db, key) {
  try { return await db.get(key) } catch (error) {
    if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
  }
}
async function many (db, keys) { return db.getMany ? db.getMany(keys) : Promise.all(keys.map(key => get(db, key))) }
const keysFor = (db, options) => db.keys?.(options) || (async function * () {
  for await (const [key] of db.iterator(options)) yield key
})()
const compare = (a, b) => a < b ? 1 : a > b ? -1 : 0
// A reply may be represented in the SDK brief and the bot mention only
// in the original. Only skip leading markers, never a quoted command in prose.
export function isHistorySearchCommand (text, slash = true) {
  if (typeof text !== 'string') return false
  const match = /^\s*(?:(?:<reply,id=[^<>\r\n]+>|\[回复[：:][^\]\r\n]+\]|<@!?[^<>\s]+>|<at,[^<>\r\n]+>|\[@[^\]\r\n]+\])\s*)*(?:#|([＃井/])\s*)q+bot搜索(?:发言|原件|raw)(?:\s|$)/i.exec(text)
  return !!match && (slash || match[1] !== '/')
}
const searchCommand = (item, raw) => item.search_command ?? (isHistorySearchCommand(item.raw_message) || isHistorySearchCommand((raw?.d || raw)?.content))
const scopeOf = item => item?.local_bot ? item.outbound_scope : item?.inbound_scope
const inScope = (item, scope) => scope === undefined || Boolean(scope && scopeOf(item) === scope)
const visibleItem = (item, history, exclude, command, scope) => item && inScope(item, scope) &&
  !item.search_reply &&
  !(exclude && history === exclude.history && (exclude.scope === undefined || item.inbound_scope === exclude.scope) &&
    (item.message_id === exclude.messageId || item.aliases?.includes?.(exclude.messageId))) &&
  (item.local_bot || !command)
const unavailableRaw = error => ['QQBOT_HISTORY_RAW_MISSING', 'QQBOT_HISTORY_IMPORT_CONFLICT'].includes(error?.code)
const invalidEncoding = error => error?.name === 'SyntaxError' || error?.code === 'LEVEL_DECODE_ERROR'
const unreadableValue = Symbol('unreadable history value')
async function readSearchValues (db, keys) {
  try { return await many(db, keys) } catch (error) {
    if (!invalidEncoding(error)) throw error
    return Promise.all(keys.map(key => get(db, key).catch(error => {
      if (!invalidEncoding(error)) throw error
      return unreadableValue
    })))
  }
}
const documentDigest = doc => createHash('sha256').update(JSON.stringify([doc.sort, doc.fields, doc.searchCommand,
  doc.boot, doc.serial, doc.previous ? [doc.previous.boot, doc.previous.serial, doc.previous.fields] : null])).digest('hex')
const validLayout = (doc, bot, key) => typeof doc?.sort === 'string' && /^\d{13}:[ug]:[^:]+:\d{12}$/.test(doc.sort) &&
  itemRef(bot, doc.sort).key === key && Array.isArray(doc.fields) && doc.fields.every(text => typeof text === 'string')
// v5 through v7 share the posting layout and digest, but index different fields.
const knownPostings = (doc, bot, key) => validLayout(doc, bot, key) && [5, 6, DOCUMENT_VERSION].includes(doc.version) && doc.digest === documentDigest(doc)
const validDocument = (doc, bot, key) => doc?.version === DOCUMENT_VERSION && knownPostings(doc, bot, key)

// Merge both descending cursors before pagination. A missing posting must not
// hide a candidate, even when the planner chose an empty primary prefix.
async function * postingCandidates (db, prefix, before, until) {
  const open = start => keysFor(db, { gte: start + until, lt: start + (before || '\uffff'), reverse: true })[Symbol.asyncIterator]()
  const check = mirrorKey(prefix), primary = open(prefix)
  let mirror
  try {
    mirror = open(check)
    let left = await primary.next(), right = await mirror.next()
    while (!left.done || !right.done) {
      const a = left.value?.slice(prefix.length), b = right.value?.slice(check.length)
      const sort = right.done || (!left.done && a > b) ? a : b
      yield { sort, missing: a === b ? '' : (sort === a ? check : prefix) + sort }
      if (a === sort) left = await primary.next()
      if (b === sort) right = await mirror.next()
    }
  } finally { await Promise.allSettled([primary, mirror].map(async cursor => cursor?.return?.())) }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function snippetOf (item, raw, term, previousFields) {
  const originals = originalFields(item, raw)
  // During reindexing a live cursor may still refer to a prior version. Do
  // not substitute an unrelated field that was added after its snapshot.
  const fields = previousFields?.map(field => originals.find(value => norm(value) === field) ?? field) ?? originals
  for (const text of fields) {
    const normalized = norm(text)
    const index = normalized.indexOf(term)
    if (index < 0) continue
    let start = Math.max(0, index - 24), end = Math.min(normalized.length, index + Math.max(term.length + 32, 76))
    // Compatibility characters may expand or contract before the match.
    // Map just the selected window back to whole original graphemes.
    if (!start && end === normalized.length) end = text.length
    else if (normalized.length !== text.length || text.normalize('NFKC') !== text) {
      let offset = 0, left = 0, right = text.length
      for (const part of graphemes.segment(text)) {
        if (offset <= start) left = part.index
        offset += norm(part.segment).length
        if (offset >= end) { right = part.index + part.segment.length; break }
      }
      start = left
      end = right
    } else {
      // Avoid scanning a long message when the match has a direct offset.
      const parts = graphemes.segment(text)
      if (start) start = parts.containing(start).index
      if (end < text.length) {
        const last = parts.containing(end - 1)
        end = last.index + last.segment.length
      }
    }
    // The command renders a fenced text block. Preserve literal angle brackets
    // in the matching text while keeping command tags and mentions inert.
    const snippet = text.slice(start, end).replace(/[\t-\r]+/g, ' ').replace(/[\u0000-\u001f\u007f`]|<(?=\/?qqbot-|@|#)/gi, ' ').toWellFormed()
    return `${start ? '…' : ''}${snippet}${end < text.length ? '…' : ''}`
  }
  return null
}

export class HistorySearch {
  constructor (store, { wait = yieldLoop, queryBudget = 8192 } = {}) {
    this.store = store
    this.wait = wait
    this.queryBudget = queryBudget
    this.boot = randomUUID()
    this.serial = 0
    this.jsonSerial = new WeakMap()
    this.inflight = new Set()
    this.skipped = new Set()
    this.compact = new HistoryCompact(this)
    this.ready = store.type !== 'level' || !store._db
  }

  beginWrite () {
    const id = ++this.serial
    this.inflight.add(id)
    return { id, done: () => this.inflight.delete(id) }
  }

  snapshot () { return { serial: this.serial, pending: new Set(this.inflight) } }
  visible (serial, snapshot) { return !serial || (serial <= snapshot.serial && !snapshot.pending.has(serial)) }
  noteJson (item) { this.jsonSerial.set(item, ++this.serial) }

  noteIncomplete (bot, owner) {
    this.skipped.add(String(bot))
    if (owner) this.skipped.add(JSON.stringify([String(bot), owner]))
  }

  format (bot, item) {
    if (!this.compact.bots.has(String(bot))) return 'legacy'
    const state = this.compact.state(bot, scopeOf(item))
    return compactOnly(state) ? 'compact' : state ? 'both' : 'legacy'
  }

  // Maintenance reads from an explicit snapshot, never from the merged
  // search cursor. A prefix identifies a bot, not an AppID/environment.
  legacyOwner (bot, suffix, item) {
    if (!item || !scopeOf(item)) return
    const { history, key } = itemRef(bot, suffix)
    if (String(item.seq).padStart(12, '0') !== suffix.slice(-12) || sortOf(this.store, history, key, item) !== suffix) return
    return scopeOf(item)
  }

  // Validate the original, position and search document together. Unlike
  // convertBatch this path must never enqueue a repair or update the journal.
  * recoveryKeys (job, key, item, doc, stored) {
    const history = key.slice('historyItem:'.length, key.lastIndexOf(':'))
    this.store._checkHistoryItemKey(history, key, item)
    const raw = this.store._historyItemWithRaw(history, item, stored).raw
    if (!validDocument(doc, job.bot, key) || doc.sort !== sortOf(this.store, history, key, item) ||
        doc.searchCommand !== searchCommand(item, raw) || JSON.stringify(doc.fields) !== JSON.stringify(fieldsOf(item, raw))) {
      throw Error('原件与搜索文档不一致')
    }
    const short = compactSort(doc.sort)
    for (const gram of documentGrams(doc)) yield gramKey(gram) + ':' + short
  }

  // The scattered posting reads are the expensive part on a cold LevelDB.
  // Group nearby keys and leave capacity for live traffic in the worker pool.
  async readConversionKeys (ops, job) {
    const db = this.store._db.db
    const active = () => job.current() && !job.paused && !this.stopped
    if (job.native) return readPostings(db, ops, job, active, () => this.wait())
    // Bound sorting work even for an unusually long message.
    const sorted = ops.length > 8192 ? ops : ops.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    for (let i = 0; i < sorted.length; i += 256) {
      if (i) await this.wait()
      if (!active()) return
      const part = sorted.slice(i, i + 256), at = Date.now()
      const values = await many(db, part.map(op => op.key))
      job.read += part.length
      for (let k = 0; k < part.length; k++) part[k].stored = values[k]
      job.readMs += Date.now() - at
    }
  }

  // Coalesce only reservations that have already entered their own queue.
  // A busy dialog or a private alias barrier must never be awaited under a
  // different dialog's lock. Each ready group releases after its own commit.
  async convertReady (rows, apply) {
    const groups = new Map()
    for (const row of rows) {
      if (!groups.has(row.history)) groups.set(row.history, [])
      groups.get(row.history).push(row)
    }
    if (groups.size === 1) return this.store._queueHistoryWrite(rows[0].history, () => apply(rows))
    let open, failure
    const retry = []
    const pending = [...groups].map(([history, entries]) => this.store._queueHistoryWrite(history, () => {
      if (!open) {
        const batch = { rows: [] }
        batch.done = Promise.resolve().then(async () => {
          open = null
          if (failure) return
          try {
            const changed = await apply(batch.rows)
            if (changed) retry.push(...changed)
          } catch (error) { failure ||= error; throw error }
        })
        open = batch
      }
      open.rows.push(...entries)
      return open.done
    }))
    const failed = (await Promise.allSettled(pending)).find(result => result.status === 'rejected')
    if (failed) throw failed.reason
    return retry
  }

  // A digest binds the item key (through sort), all current and previous
  // terms, and the writer generation. Invalid documents get no proof, so
  // the ordinary locked check can register them for repair on the final pass.
  async prepareVerification (keys, { bot, scope }, file, job) {
    const rows = await readSearchValues(this.store._db.db, keys.flatMap(key => [key, DOC + key]))
    let at = performance.now()
    for (const [i, key] of keys.entries()) {
      const item = rows[2 * i], doc = rows[2 * i + 1]
      if (item === unreadableValue) throw Error('历史消息无法读取')
      if (!item || scopeOf(item) !== scope) continue
      // Legacy UTF-8 byte order can differ from JS string order for non-ASCII
      // IDs. These rare rows will take the ordinary point path at commit.
      if (validDocument(doc, bot, key) && (job.phase !== 'purge' || !/[^\x20-\x7e]/.test(doc.sort))) {
        const short = compactSort(doc.sort)
        let generated = 0
        for (const gram of documentGrams(doc)) {
          const hex = gramKey(gram)
          file.add(hex.slice(0, 2), hex + ':' + short + '\n')
          file.keys++
          if (++generated % 4096 === 0) {
            if (file.buffered >= 6 * 1024 ** 2) await file.flush(false)
            await job.pulse()
          }
        }
        const proof = job.phase === 'purge' ? [key, doc.digest, generated * 2] : [key, doc.digest]
        file.add('rows', JSON.stringify(proof) + '\n')
      }
      file.count++
      if (file.buffered >= 6 * 1024 ** 2) await file.flush(false)
      if (performance.now() - at >= 4) {
        await job.pulse()
        at = performance.now()
      }
    }
  }

  // Prefetch outside the dialog queue. A receipt upgrade can replace the
  // document, and an audited deletion can remove an entire prefetched page.
  // Only use the lookup results after re-reading the current rows under lock.
  async convertBatch (dialog, keys, state, job, proofs) {
    const { bot, scope, phase } = state, db = this.store._db.db
    const active = () => !this.stopped && !job.paused && job.current()
    const building = phase === 'build', purge = phase === 'purge'
    // Both copies of each validated v11 posting are deterministic. On Level,
    // an idempotent overwrite also repairs missing or malformed old postings.
    const rewrite = building && job.native && job.policy !== '低负载'
    const windowed = job.native && !job.busy && (purge || phase === 'verify')
    const sparse = job.skipProbe && !job.ioSlow && job.policy !== '高速'
    const maxKeys = job.busy ? 512 : windowed && !sparse ? (job.policy === '高速' ? 49152 : 24576) : job.native ? 4096 : 2048
    job.step = '读取消息'
    const load = keys => readSearchValues(db, keys.flatMap(key => [key, DOC + key]))
    const source = proofs ? new Array(keys.length * 2) : await load(keys)
    const confirmed = proofs ? keys.length : 0
    // Load known exceptions before entering the conversation queue so a
    // missing compact copy is repaired before this group's first delete.
    if (purge && proofs && proofs.size < keys.length) {
      const missing = keys.filter(key => !proofs.has(key))
      const rows = await load(missing)
      let n = 0
      for (let i = 0; i < keys.length; i++) {
        if (proofs.has(keys[i])) continue
        source[2 * i] = rows[n++]
        source[2 * i + 1] = rows[n++]
      }
    }
    const stats = { count: 0, bytes: 0, oldBytes: 0 }
    let offset = 0, retries = 0
    const retryLimit = keys.length * 3
    while (offset < keys.length && active()) {
      const rows = [], reads = []
      let generated = 0, sliceAt = performance.now()
      do {
        if (windowed && performance.now() - sliceAt >= 4) {
          await this.wait()
          if (!active()) return
          sliceAt = performance.now()
        }
        const key = keys[offset], item = source[offset * 2], doc = source[offset * 2 + 1]
        offset++
        if (offset <= confirmed && (!purge || proofs.has(key))) {
          const history = key.slice('historyItem:'.length, key.lastIndexOf(':'))
          const seq = Number(key.slice(-12))
          const proof = proofs.get(key)
          rows.push({ history, key, doc: { digest: purge ? proof.digest : proof }, old: [], compact: [], weight: purge ? proof.weight : 0,
            purgeProof: purge, rawKey: this.store._historyRawKey(history, seq) })
          continue
        }
        if (item === unreadableValue) throw Error('历史消息无法读取')
        if (!item || scopeOf(item) !== scope) continue
        const history = dialog || key.slice('historyItem:'.length, key.lastIndexOf(':'))
        this.store._checkHistoryItemKey(history, key, item)
        if (!validDocument(doc, bot, key)) {
          // An in-flight deletion may be visible between the two lookups.
          rows.push({ history, key, rawKey: this.store._historyRawKey(history, item.seq) })
          continue
        }
        const old = [], compact = []
        // Generate each gram once for both formats. Verify needs only short keys.
        for (const op of postingOps(bot, doc, 'put', phase === 'verify' ? 'compact' : 'both')) {
          const legacy = op.key.startsWith(POST) || op.key.startsWith(CHECK)
          if (legacy) old.push(op)
          else compact.push(op)
          if (purge || (building && !rewrite && legacy) || phase === 'verify') reads.push(op)
        }
        generated += compact.length * (purge && windowed && !sparse ? 2 : 1)
        rows.push({ history, key, doc, old, compact, rawKey: this.store._historyRawKey(history, item.seq) })
      } while (offset < keys.length && generated < maxKeys)
      if (!rows.length) continue
      if (reads.length) {
        job.step = '读取索引'
        await this.readConversionKeys(reads, job)
      }
      if (!active()) return
      job.step = '等待会话写入'
      const commit = async rows => {
        if (!active()) return
        job.step = '核对原件'
        const at = performance.now()
        const current = await readSearchValues(db, rows.flatMap(row => [row.key, DOC + row.key, row.rawKey]))
        const writes = [], repairs = [], retry = []
        let blocked = false
        for (const [i, row] of rows.entries()) {
          const { key, history, old, compact } = row, item = current[i * 3], doc = current[i * 3 + 1]
          if (item === unreadableValue) throw Error('历史消息无法读取')
          if (!item || scopeOf(item) !== scope) continue
          this.store._checkHistoryItemKey(history, key, item)
          const verified = validDocument(doc, bot, key)
          if ((verified && doc.digest !== row.doc?.digest) || row.rawKey !== this.store._historyRawKey(history, item.seq)) {
            retry.push(key)
            continue
          }
          const stored = current[i * 3 + 2]
          if (stored === unreadableValue) throw Error('历史原件无法读取')
          const raw = this.store._historyItemWithRaw(history, item, stored).raw
          if (!verified || doc.sort !== sortOf(this.store, history, key, item) || doc.searchCommand !== searchCommand(item, raw) ||
              JSON.stringify(doc.fields) !== JSON.stringify(fieldsOf(item, raw))) {
            // A completed v11 migration only revisits marked rows. Record this
            // one before a later missing original can interrupt the batch.
            if (phase !== 'estimate') {
              await db.batch([blockedItem(key)], { sync: true })
              this.noteIncomplete(bot, scope)
            }
            blocked = true
            continue
          }
          stats.count++
          // A purge proof covers every current and previous gram in both
          // formats. Only regenerate legacy deletes after checking ownership,
          // digest, raw content and position under the conversation lock.
          if (row.purgeProof) for (const op of postingOps(bot, doc, 'del')) writes.push(op)
          for (const op of old) {
            if (purge) {
              if (op.stored !== undefined) writes.push({ type: 'del', key: op.key })
            } else {
              stats.oldBytes += op.key.length + 1
              if (building && (rewrite || op.stored !== 1)) writes.push(op)
            }
          }
          for (const op of compact) {
            if (building || phase === 'estimate') {
              stats.bytes += op.key.length + 1
              if (building) writes.push(op)
            } else if (op.stored !== 1) {
              if (!purge) throw Error('紧凑索引回读不一致')
              repairs.push(op)
            }
          }
        }
        if (job.merge) job.merge.originalMs += performance.now() - at
        if (blocked) throw Error('历史原件与搜索文档不一致')
        job.step = '写入索引'
        for (const ops of [repairs, writes]) {
          const deleting = purge && ops === writes
          const limit = deleting ? 511 : !job.native || job.busy ? 512 : job.policy === '高速' ? 2048 : 1024
          for (let i = 0; i < ops.length; i += limit) {
            if (i) await this.wait()
            if (!active()) return
            const part = ops.slice(i, i + limit), at = Date.now()
            if (deleting) await this.compact.purgeBatch(bot, scope, part, job.purgeThrough)
            else await db.batch(part)
            if (deleting && job.merge) job.merge.deleted += part.length
            job.written += part.length
            job.writeMs += Date.now() - at
            if (rewrite) job.rewritten += part.filter(op => op.key.startsWith('historySearch:')).length
            if (ops === repairs && (await many(db, part.map(op => op.key))).some(v => v !== 1)) throw Error('紧凑索引修复未确认')
            if (ops === repairs && job.merge) job.merge.repaired += part.length
          }
        }
        return retry
      }
      // A larger read window does not reserve all of its conversations at
      // once. Recheck in small groups and release each queue after commit.
      const changed = []
      for (let i = 0; i < rows.length;) {
        if (windowed) await job.throttle?.()
        if (!active()) return
        const from = i
        let pending = 0
        do {
          const row = rows[i++]
          pending += row.weight || row.compact?.length || 0
        }
        // A delayed queue may commit concurrently with an earlier group.
        // Purge shares one durable removed count, so serialize its dialogs.
        while (i < rows.length && (!purge || rows[i].history === rows[from].history) &&
          (!(windowed || (purge && proofs)) || (i - from < (job.busy ? 4 : 32) && pending < 4096)))
        job.step = '等待会话写入'
        const queued = performance.now()
        const retry = await this.convertReady(rows.slice(from, i), batch => {
          if (job.merge) job.merge.queueMs += performance.now() - queued
          return commit(batch)
        })
        if (retry) changed.push(...retry)
        if (i < rows.length) await this.wait()
      }
      if (changed?.length) {
        // Never wait on the same dialog queue from within its own reservation.
        retries += changed.length
        if (job.merge) job.merge.retries += changed.length
        if (retries > retryLimit) throw Error('历史原件持续变更，请稍后从断点继续')
        keys.push(...changed)
        source.push(...await load(changed))
      }
    }
    if (active()) return stats
  }

  putOps (key, itemKey, item, raw, serial, previous) {
    const fields = fieldsOf(item, raw)
    const sort = sortOf(this.store, key, itemKey, item)
    const document = { fields, sort, boot: this.boot, serial, version: DOCUMENT_VERSION, searchCommand: searchCommand(item, raw), ...(previous && { previous }) }
    document.digest = documentDigest(document)
    const bot = botOf(key)
    const job = this.compact.job
    if (job?.reviewChanges && job.bot === bot && job.scope === scopeOf(item)) {
      if (job.reviewChanges.size >= 32768) job.reviewOverflow = true
      else job.reviewChanges.add(itemKey)
    }
    return [{ type: 'put', key: `${DOC}${itemKey}`, value: document }, ...postingOps(bot, document, 'put', this.format(bot, item))]
  }

  async upgradeRawOps (key, itemKey, item, raw, serial) {
    const doc = await get(this.store._db.db, `${DOC}${itemKey}`)
    // A raw upgrade adds terms to a message that may already belong to an
    // open search. Keep the old terms visible at their original boundary.
    const previous = validDocument(doc, botOf(key), itemKey) && doc.sort === sortOf(this.store, key, itemKey, item)
      ? { boot: doc.boot, serial: doc.serial, fields: doc.fields } : undefined
    // Retain old postings for open snapshots. New searches verify the new
    // document fields before reading the row, so these cannot add false hits.
    const ops = this.putOps(key, itemKey, item, raw, serial, previous)
    return previous ? ops : [...await this.deleteOps(key, [itemKey]), ...ops]
  }

  async adoptOps (key, itemKey, item, raw, serial) {
    // An unowned row was indexed in v11 even if its new owner has finished
    // purging. Retire the stored terms (including previous fields) before
    // replacing the document, without touching another row sharing a gram.
    const next = this.putOps(key, itemKey, item, raw, serial)
    if (this.format(botOf(key), item) !== 'compact') return next
    const old = await this.deleteOps(key, [itemKey], { legacyOnly: true })
    // Some older brief upgrades left postings from both representations.
    const removed = new Set(old.map(op => op.key))
    for (const op of postingOps(botOf(key), next[0].value, 'del')) if (!removed.has(op.key)) old.push(op)
    return old.concat(next)
  }

  async deleteOps (key, itemKeys, { legacyOnly = false, deferDamaged = false } = {}) {
    if (!itemKeys.length) return []
    const db = this.store._db.db
    const docs = await readSearchValues(db, itemKeys.map(itemKey => `${DOC}${itemKey}`))
    const ops = [], bot = botOf(key), damaged = new Set()
    const both = !legacyOnly && this.compact.bots.has(bot)
    for (const [i, doc] of docs.entries()) {
      if (!legacyOnly) ops.push({ type: 'del', key: `${DOC}${itemKeys[i]}` })
      // A stale posting cannot match without its document. An unusable
      // document must not prevent deleting or rebuilding the underlying row.
      if (!knownPostings(doc, bot, itemKeys[i])) {
        damaged.add(itemKeys[i])
        continue
      }
      for (const op of postingOps(bot, doc, 'del', both ? 'both' : 'legacy')) ops.push(op)
    }
    // An audited deletion has its own durable review list. Never scan the
    // posting ranges inside the live dialog queue for every damaged batch.
    if (damaged.size && !deferDamaged) for (const prefix of [`${POST}${bot}:`, `${CHECK}${bot}:`]) {
      const postings = both ? this.allKeys(bot, range(prefix)) : keysFor(db, range(prefix))
      for await (const posting of postings) {
        const suffix = posting.slice(posting.indexOf(':', prefix.length) + 1)
        if (!damaged.has(itemRef(bot, suffix).key)) continue
        ops.push({ type: 'del', key: posting })
        if (both) ops.push({ type: 'del', key: compactKey(posting) })
      }
    }
    return ops
  }

  allKeys (bot, options) {
    const db = this.store._db.db
    return this.compact.bots.has(String(bot)) ? compactKeys(db, options, true) : keysFor(db, options)
  }

  dropPosting (bot, key) {
    const ops = [{ type: 'del', key }]
    if (this.compact.bots.has(String(bot))) ops.push({ type: 'del', key: compactKey(key) })
    return ops
  }

  // A corrupt extra timestamp is not derivable from the document. Check both
  // key spaces once per deletion request, outside the normal commit lane.
  async pruneDeleted (bot, removed, checkCurrent, checkpoint) {
    const db = this.store._db.db
    let visited = 0
    for (const prefix of [`${POST}${bot}:`, `${CHECK}${bot}:`]) {
      let after = ''
      for (;;) {
        // Close read transactions before throttling or pausing. A long-lived
        // iterator otherwise pins Level files or the SQLite WAL during cleanup.
        const page = await this.readKeys(prefix, after, REVIEW_BATCH, bot)
        const targets = new Map()
        for (const posting of page) {
          const sort = posting.slice(posting.indexOf(':', prefix.length) + 1)
          const ref = itemRef(bot, sort)
          if (!removed(ref.history, Number(sort.slice(sort.lastIndexOf(':') + 1)))) continue
          if (!targets.has(ref.history)) targets.set(ref.history, [])
          targets.get(ref.history).push([ref.key, posting])
        }
        for (const [history, postings] of targets) await this.store._queueHistoryWrite(history, async () => {
          const keys = [...new Set(postings.map(([key]) => key))]
          const values = await many(db, keys)
          const missing = new Set(keys.filter((_, n) => values[n] === undefined))
          const ops = postings.flatMap(([key, posting]) => missing.has(key) ? this.dropPosting(bot, posting) : [])
          checkCurrent?.()
          if (ops.length) await db.batch(ops)
        })
        visited += page.length
        if (page.length < REVIEW_BATCH) break
        after = page.at(-1)
        checkCurrent?.()
        await this.wait()
        await checkpoint?.(visited)
      }
    }
  }

  start () {
    if (this.ready || this.task || this.stopped || this.paused || this.diskFull) return this.task
    this.progress = { phase: '读取进度', processed: 0, startedAt: Date.now(), lastAt: Date.now(),
      targets: 0, reviewed: 0, scanned: 0, restored: 0, removed: 0, written: 0, rates: [] }
    this.task = this.backfill().catch(error => {
      this.progress.failed = true
      this.diskFull = /ENOSPC|SQLITE_FULL|no space left|disk is full/i.test(`${error.code} ${error.message}`)
      throw error
    }).finally(() => { this.progress.endedAt = Date.now(); this.task = null })
    return this.task
  }

  pause () {
    if (this.ready) return false
    this.paused = true
    return true
  }

  resume () {
    this.paused = this.diskFull = false
    if (this.progress?.waiting === '已暂停') this.progress.waiting = ''
    return this.start()
  }

  // Pause only outside a live write lane and after closing the batch cursor.
  async gate () {
    const p = this.progress, before = Date.now()
    await this.wait()
    const lag = Date.now() - before
    while (!this.stopped) {
      const load = this.store.indexLoad?.() || {}
      p.waiting = this.paused ? '已暂停' : load.backlog ? '等待消息积压回落' : load.migration ? '等待旧版迁移' : ''
      if (!p.waiting) {
        const location = this.store._db?.db?.location
        if (typeof location === 'string' && (!p.diskAt || Date.now() - p.diskAt >= 30000)) {
          p.diskAt = Date.now()
          const disk = await statfs(location).catch(() => null)
          if (disk && disk.bavail * disk.bsize < 64 * 1024 * 1024) {
            throw Object.assign(new Error('磁盘可用空间不足 64 MiB，已停止历史索引'), { code: 'ENOSPC' })
          }
        }
        p.slow = Boolean(load.busy || lag > 20)
        p.pacing = p.slow ? '业务或事件循环繁忙' : load.highCpu ? '进程 CPU 较高' : ''
        if (p.slow) await delay(Math.min(80, Math.max(10, lag)))
        else if (load.highCpu) await delay(5)
        if (!this.paused) return !this.stopped
      } else await delay(100)
    }
    return false
  }

  advance () {
    const p = this.progress, now = p.lastAt = Date.now()
    if (!p.rates.length || now - p.rates.at(-1).at >= 500) {
      p.rates.push({ at: now, scanned: p.scanned, processed: p.processed, written: p.written, targets: p.targets, reviewed: p.reviewed })
      while (p.rates.length > 1 && now - p.rates[0].at > 10000) p.rates.shift()
    }
  }

  async checkPostings (bot, prefix, postings, targets) {
    const store = this.store, db = store._db.db, matches = new Map()
    for (const [position, posting] of postings.entries()) {
      if (position && position % 256 === 0) await this.wait()
      const split = posting.indexOf(':', prefix.length), sort = posting.slice(split + 1)
      const ref = itemRef(bot, sort)
      if (!targets.has(ref.key)) continue
      if (!matches.has(ref.key)) matches.set(ref.key, { ...ref, rows: [] })
      matches.get(ref.key).rows.push({ posting, sort, gram: Buffer.from(posting.slice(prefix.length, split), 'hex').toString('utf16le') })
    }
    // Most matches are healthy. Only suspect postings require a second read
    // in the dialog queue, where concurrent raw upgrades and deletes serialize.
    const refs = [...matches.values()]
    for (let i = 0; i < refs.length; i += 32) {
      const chunk = refs.slice(i, i + 32), docs = await many(db, chunk.map(ref => DOC + ref.key))
      for (const [j, { key, history, rows }] of chunk.entries()) {
        if (this.stopped) return
        const stale = doc => {
          if (!doc) return rows
          if (!validDocument(doc, bot, key)) return []
          const fields = [...doc.fields, ...(doc.previous?.fields || [])]
          return rows.filter(({ sort, gram }) => doc.sort !== sort || !fields.some(text => text.includes(gram)))
        }
        if (!stale(docs[j]).length) continue
        await store._queueHistoryWrite(history, async () => {
          const ops = stale(await get(db, DOC + key)).flatMap(row => this.dropPosting(bot, row.posting))
          if (!ops.length) return
          await db.batch(ops)
          this.progress.removed += ops.length
          this.progress.written += ops.length
        })
      }
      await this.wait()
    }
  }

  // A corrupt document cannot identify all of its former postings. Its repair
  // marker commits with the replacement and survives an interrupted sweep.
  async pruneRebuilt () {
    const db = this.store._db.db, p = this.progress, damaged = new Map()
    p.phase = '读取复核名单'
    let after = ''
    while (await this.gate()) {
      const batch = await this.readKeys(CLEANUP, after, REVIEW_BATCH)
      for (const marker of batch) {
        const key = marker.slice(CLEANUP.length), bot = botOf(key.slice('historyItem:'.length))
        if (!damaged.has(bot)) damaged.set(bot, new Set())
        damaged.get(bot).add(key)
      }
      p.targets += batch.length
      this.advance()
      if (batch.length < REVIEW_BATCH) break
      after = batch.at(-1)
    }
    p.accounts = damaged.size
    p.account = 0
    for (const [bot, keys] of damaged) {
      if (this.stopped) return
      p.account++
      const checkpoint = REVIEW + bot, prefixes = [`${POST}${bot}:`, `${CHECK}${bot}:`]
      const saved = await get(db, checkpoint)
      let state = saved?.version === 1 && [0, 1, 2].includes(saved.part) && Number.isSafeInteger(saved.scanned) && saved.scanned >= 0 &&
        typeof saved.after === 'string' && (!saved.after || (saved.part < 2 && saved.after.startsWith(prefixes[saved.part])))
        ? saved : { version: 1, part: 0, after: '', scanned: 0 }
      p.restored += state.scanned
      p.scanned += state.scanned
      p.rates.length = 0
      this.advance()
      while (state.part < 2) {
        p.phase = state.part ? '复核索引 · 镜像' : '复核索引 · 主索引'
        if (!await this.gate()) return
        const prefix = prefixes[state.part], limit = p.slow ? 256 : REVIEW_BATCH
        const batch = await this.readKeys(prefix, state.after, limit, bot)
        await this.checkPostings(bot, prefix, batch, keys)
        if (this.stopped) return
        const end = batch.length < limit
        state = { version: 1, part: state.part + Number(end), after: end ? '' : batch.at(-1), scanned: state.scanned + batch.length }
        // Advance only after every affected dialog has committed. An interrupted
        // batch can safely be checked again, including an already removed key.
        await db.batch([{ type: 'put', key: checkpoint, value: state }])
        p.scanned += batch.length
        this.advance()
      }
      p.phase = '复核索引 · 收尾'
      const remaining = keys.values()
      while (keys.size) {
        if (!await this.gate()) return
        const ops = []
        while (ops.length < REVIEW_BATCH && keys.size) {
          const key = remaining.next().value
          ops.push({ type: 'del', key: CLEANUP + key })
          keys.delete(key)
        }
        const count = ops.length
        if (!keys.size) ops.push({ type: 'del', key: checkpoint })
        await db.batch(ops)
        p.reviewed += count
        this.advance()
      }
    }
  }

  async readKeys (prefix, after, limit, bot) {
    const keys = [], options = { ...(after ? { gt: after } : { gte: prefix }), lt: prefix + '\uffff', limit, fillCache: false }
    const cursor = bot ? this.allKeys(bot, options) : keysFor(this.store._db.db, options)
    // Native Level can collect the bounded page off the JS thread. A large
    // sequential sweep should not evict hot dialogs from the block cache.
    if (cursor.all) {
      try { return await cursor.all() } finally { await cursor.close?.() }
    }
    for await (const key of cursor) {
      keys.push(key)
      if (keys.length % 256 === 0) await this.wait()
    }
    return keys
  }

  async backfill () {
    const store = this.store, db = store._db.db
    const counters = this.progress
    const progress = await get(db, MIGRATION)
    let { phase, after } = progress?.briefVersion === BRIEF_VERSION ? progress : { phase: 'history:', after: '' }
    const skipped = this.skipped
    const index = async (key, source, retry = false) => {
      const legacy = source === 'history:'
      const history = key.slice(source.length, legacy ? undefined : key.lastIndexOf(':'))
      if (store.pendingHistoryAppends?.get(botOf(history)) >= 8) await delay(100)
      if (this.stopped) return
      await store._queueHistoryWrite(history, async () => {
        const marker = BLOCKED + key
        const owners = new Set()
        const noteOwner = item => { const owner = scopeOf(item); if (owner) owners.add(owner) }
        const indexItem = async () => {
          if (legacy) { await store._migrateHistoryArray(history, { allowPartial: true, onSkipped: noteOwner }); return }
          const item = await get(db, key)
          if (item === undefined) return
          noteOwner(item)
          store._checkHistoryItemKey(history, key, item)
          const [doc] = await readSearchValues(db, [`${DOC}${key}`])
          const canonical = validLayout(doc, botOf(history), key) && doc.sort === sortOf(store, history, key, item)
          // An old document can contain both the original content and a
          // spurious joined field, so check the retained brief itself.
          const oldBrief = !item.local_bot && canonical &&
            (String(item.raw_message || '').includes('<') || doc.fields.some(text => text.includes('<')))
          const oldBotBrief = item.local_bot && ((!item.sent_text && !item.raw_message) || /[\t-\r]/.test(item.sent_text) ||
            /[\t-\r]/.test(item.raw_message) || (canonical && doc.fields.some(text => text.includes(':\\/\\/'))))
          if (canonical && validDocument(doc, botOf(history), key) && !retry && !oldBrief && !oldBotBrief) {
            const ops = postingOps(botOf(history), doc, 'put', this.format(botOf(history), item))
            // Existing documents often already have both postings. Check in
            // bounded groups to avoid rewriting the entire healthy index.
            for (let i = 0; i < ops.length; i += 256) {
              const part = ops.slice(i, i + 256)
              const values = await readSearchValues(db, part.map(op => op.key))
              const missing = part.filter((_, j) => values[j] !== 1)
              if (missing.length) await db.batch(missing)
              counters.written += missing.length
            }
            return
          }
          const row = await store._loadHistoryRawItem(history, item)
          // Pre-v5 snapshot metadata was not protected by the digest. Prior
          // process snapshots cannot survive the restart, so discard it.
          if (!retry && canonical && [3, 4, 5].includes(doc.version) && JSON.stringify(doc.fields) === JSON.stringify(fieldsOf(item, row.raw))) {
            const upgraded = { sort: doc.sort, fields: doc.fields, version: DOCUMENT_VERSION, searchCommand: searchCommand(item, row.raw) }
            upgraded.digest = documentDigest(upgraded)
            const format = this.format(botOf(history), item)
            const old = doc.previous ? postingOps(botOf(history), doc, 'del', format) : []
            const ops = [...old, { type: 'put', key: `${DOC}${key}`, value: upgraded }, ...postingOps(botOf(history), upgraded, 'put', format)]
            await db.batch(ops)
            counters.written += ops.length - 1
            return
          }
          const write = this.beginWrite()
          const finish = globalThis[Symbol.for('trss.performance.v1')]?.begin('qqbot.history.search-backfill')
          try {
            const known = knownPostings(doc, botOf(history), key)
            // A new target can have stale postings *before* the saved cursor.
            // Invalidate that bot's checkpoint atomically with the new marker.
            const old = known ? postingOps(botOf(history), doc, 'del', this.format(botOf(history), item)) : [
              { type: 'put', key: CLEANUP + key, value: 1 }, { type: 'del', key: REVIEW + botOf(history) }]
            const ops = [...old, ...this.putOps(history, key, item, row.raw, write.id)]
            await db.batch(ops)
            counters.written += ops.length - (known ? 1 : 3)
          } finally { finish?.(); write.done() }
        }
        try { await indexItem() } catch (error) {
          if (!unavailableRaw(error) && !invalidEncoding(error) && error?.code !== 'QQBOT_HISTORY_IMPORT_INVALID') throw error
          if (!retry) await db.batch([{ type: 'put', key: marker, value: source }])
          skipped.add(botOf(history))
          for (const owner of owners) skipped.add(JSON.stringify([botOf(history), owner]))
          return
        }
        if (retry) await db.batch([{ type: 'del', key: marker }])
      })
    }
    // Revisit only previously blocked records after a restart.
    counters.phase = '复查未建索引的记录'
    let blockedAfter = ''
    while (await this.gate()) {
      const markers = await this.readKeys(BLOCKED, blockedAfter, CHUNK)
      if (!markers.length) break
      const sources = await many(db, markers)
      for (const [i, marker] of markers.entries()) {
        if (this.stopped) return
        await index(marker.slice(BLOCKED.length), sources[i], true)
        counters.processed++
        this.advance()
      }
      blockedAfter = markers.at(-1)
    }
    while (!this.stopped && phase !== 'done') {
      if (!await this.gate()) return
      counters.phase = phase === 'history:' ? '旧会话' : '历史消息'
      const batch = await this.readKeys(phase, after, counters.slow ? 4 : CHUNK)
      if (batch.length) {
        for (const key of batch) {
          if (this.stopped) return
          await index(key, phase)
          counters.processed++
          this.advance()
        }
        if (this.stopped) return
        after = batch.at(-1)
      } else { phase = phase === 'history:' ? 'historyItem:' : 'done'; after = '' }
      await db.batch([{ type: 'put', key: MIGRATION, value: { phase, after, briefVersion: BRIEF_VERSION } }])
    }
    if (phase === 'done' && !this.stopped) {
      await this.pruneRebuilt()
      this.ready = !this.stopped
      if (this.ready) { counters.phase = '已完成'; this.paused = false }
    }
  }

  async choosePrefix (db, bot, term) {
    const list = [...grams(term)]
    if (list.length === 1) return postingPrefix(bot, list[0])
    // Bound the planning cost for long keywords. Sample across the whole term.
    const selected = list.length <= 8 ? list : Array.from({ length: 8 }, (_, i) => list[Math.floor(i * (list.length - 1) / 7)])
    const scores = await Promise.all(selected.map(async gram => {
      const prefix = postingPrefix(bot, gram)
      let count = 0
      for await (const _ of keysFor(db, { ...range(prefix), limit: 24 })) count++
      const approx = db.approximateSize && count === 24 ? await db.approximateSize(prefix, `${prefix}\uffff`).catch(() => 0) : 0
      return { prefix, score: count === 24 ? count + (approx || Number.MAX_SAFE_INTEGER) : count }
    }))
    scores.sort((a, b) => a.score - b.score)
    return scores[0].prefix
  }

  async search (bot, keyword, snapshot, { before = '', until = '', prefix = '', size = 20, exclude, scope } = {}) {
    const term = norm(keyword.trim())
    if (!term || [...term].length > 128) throw new Error('请输入 1～128 个字符作为关键词。')
    const db = this.store.type === 'level' ? this.store._db?.db : null
    if (exclude?.messageId) exclude = { history: historyOf(bot, exclude.type, exclude.openid), messageId: exclude.messageId, scope: exclude.scope }
    if (!db) return this.searchJson(bot, term, snapshot, before, until, size, exclude, scope)
    const enabled = this.compact.bots.has(String(bot))
    const useCompact = enabled && readsCompact(this.compact.state(bot, scope))
    const mixed = enabled && scope === undefined
    const source = useCompact || mixed ? { keys: options => compactKeys(db, options, mixed) } : db
    const deletePair = sort => [prefix, mirrorKey(prefix)].flatMap(p => this.dropPosting(bot, p + sort))
    const repair = (item, keys) => {
      const format = this.format(bot, item), ops = []
      for (const key of keys) {
        if (format !== 'compact') ops.push({ type: 'put', key, value: 1 })
        if (format !== 'legacy') ops.push({ type: 'put', key: compactKey(key), value: 1 })
      }
      return ops
    }
    prefix ||= await this.choosePrefix(source, bot, term)
    const gram = Buffer.from(prefix.split(':').at(-2), 'hex').toString('utf16le')
    const rows = []
    const unavailable = new Set()
    let last = '', visited = 0, pending = []
    const readDialog = async candidates => {
      const docs = await readSearchValues(db, candidates.map(ref => `${DOC}${ref.key}`))
      const hits = []
      for (const [i, doc] of docs.entries()) {
        const candidate = candidates[i]
        if (doc === undefined) {
          // The posting cursor may predate an audited deletion. A retained
          // history item with a surviving posting needs its document rebuilt.
          const postings = [prefix + candidate.sort, mirrorKey(prefix) + candidate.sort]
          if (enabled) postings.push(...postings.map(compactKey))
          const [item, ...copies] = await readSearchValues(db, [candidate.key, ...postings])
          if (copies.every(value => value === undefined)) continue
          if (item === undefined) {
            await db.batch(deletePair(candidate.sort))
            continue
          }
        }
        const verified = validDocument(doc, bot, candidate.key)
        if (!verified || doc.sort !== candidate.sort) {
          // Damage can occur after the initial backfill. Persist a repair target
          // so the next cold start revisits the original retained history row.
          const ops = [blockedItem(candidate.key)]
          // A damaged posting can point to the right row at the wrong time.
          // Rebuilding from its (correct) document alone won't remove that key.
          const [item] = await readSearchValues(db, [candidate.key])
          const sort = item && item !== unreadableValue && this.store._historyItemKey(candidate.history, item.seq) === candidate.key
            ? sortOf(this.store, candidate.history, candidate.key, item) : null
          if (sort && sort !== candidate.sort) {
            ops.push(...deletePair(candidate.sort))
          }
          // The first query can belong to another environment. Never remove
          // the last discoverable posting without repairing or warning its owner.
          if (verified && sort === doc.sort) {
            if ([...doc.fields, ...(doc.previous?.fields || [])].some(text => text.includes(gram))) {
              ops.push(...repair(item, [prefix + sort, mirrorKey(prefix) + sort]))
            }
          } else if (item) this.noteIncomplete(bot, scopeOf(item))
          await db.batch(ops)
          if (inScope(item, scope)) unavailable.add(candidate.key)
          continue
        }
        if (candidate.missing) {
          const fields = [...doc.fields, ...(doc.previous?.fields || [])]
          if (!fields.some(text => typeof text === 'string' && text.includes(gram))) {
            await db.batch(deletePair(candidate.sort))
            continue
          }
          const owner = enabled ? await get(db, candidate.key) : null
          if (!enabled || owner) await db.batch(repair(owner, [candidate.missing]))
        }
        const original = doc.previous || doc
        if (original.boot === this.boot && !this.visible(original.serial, snapshot)) continue
        const beforeUpgrade = doc.previous && doc.boot === this.boot && !this.visible(doc.serial, snapshot)
        const fields = beforeUpgrade ? original.fields : doc.fields
        if (Array.isArray(fields) && fields.some(text => typeof text === 'string' && text.includes(term))) {
          const { missing, ...hit } = candidate
          hits.push({ ...hit, searchCommand: doc.searchCommand, previousFields: beforeUpgrade ? fields : undefined })
        }
      }
      const items = hits.length ? await readSearchValues(db, hits.map(hit => hit.key)) : []
      const matches = []
      for (const [i, { searchCommand: command, ...hit }] of hits.entries()) {
        const item = items[i]
        if (!inScope(item, scope)) continue
        if (item === unreadableValue || item === undefined) { unavailable.add(hit.key); continue }
        try { this.store._checkHistoryItemKey(hit.history, hit.key, item) } catch (error) {
          if (!unavailableRaw(error)) throw error
          unavailable.add(hit.key)
          continue
        }
        // A document and its posting can agree on the same incorrect time.
        if (sortOf(this.store, hit.history, hit.key, item) !== hit.sort) {
          this.noteIncomplete(bot, scopeOf(item))
          await db.batch([blockedItem(hit.key), ...deletePair(hit.sort)])
          unavailable.add(hit.key)
          continue
        }
        if (visibleItem(item, hit.history, exclude, command || (item && searchCommand(item, item.raw)), scope)) matches.push({ ...hit, item })
      }
      // Read only the raw references for the matched, visible rows, never the corpus.
      const rawKeys = matches.map(({ history, item }) => this.store._historyRawKey(history, item.seq))
      const saved = rawKeys.length ? await readSearchValues(db, rawKeys) : []
      const results = []
      for (const [i, { item, previousFields, ...hit }] of matches.entries()) {
        if (saved[i] === unreadableValue) { unavailable.add(hit.key); continue }
        let raw
        try { raw = this.store._historyItemWithRaw(hit.history, item, saved[i]).raw } catch (error) {
          if (!unavailableRaw(error)) throw error
          unavailable.add(hit.key)
          continue
        }
        if (!visibleItem(item, hit.history, exclude, searchCommand(item, raw), scope)) continue
        const snippet = snippetOf(item, raw, term, previousFields)
        if (snippet !== null) results.push({ ...hit, item, snippet, hasRaw: Boolean(raw) })
      }
      return results
    }
    const process = async () => {
      const dialogs = new Map()
      for (const { sort, missing } of pending) {
        const ref = itemRef(bot, sort)
        if (!dialogs.has(ref.history)) dialogs.set(ref.history, [])
        dialogs.get(ref.history).push({ ...ref, sort, missing })
      }
      const results = await Promise.all([...dialogs].map(([history, candidates]) =>
        this.store._queueHistoryWrite(history, () => readDialog(candidates))))
      rows.push(...results.flat().sort((a, b) => compare(a.sort, b.sort)))
      last = pending.at(-1).sort
      pending = []
    }
    for await (const candidate of postingCandidates(source, prefix, before, until)) {
      pending.push(candidate)
      visited++
      if (pending.length < CHUNK && visited < this.queryBudget) continue
      await process()
      if (rows.length > size || visited >= this.queryBudget) break
      if (visited % (CHUNK * 8) === 0) await this.wait()
    }
    if (pending.length) await process()
    const more = rows.length > size ? rows[size - 1].sort : visited >= this.queryBudget ? last : ''
    const owner = scope === undefined ? String(bot) : JSON.stringify([String(bot), scope])
    return { rows: rows.slice(0, size), next: more, prefix, ready: this.ready, visited, unavailable: unavailable.size, incomplete: this.skipped?.has(owner) === true }
  }

  async searchJson (bot, term, snapshot, before, until, size, exclude, scope) {
    const rows = [], store = this.store
    let visited = 0, unavailable = 0
    for (const history in store._jsonHistories) {
      if (botOf(history) !== bot) continue
      for (const item of store._jsonHistories[history]) {
        if (++visited % 256 === 0) await this.wait()
        const stored = store._jsonHistoryRaw[store._historyRawKey(history, item.seq)]
        const raw = stored === undefined ? item.raw : stored
        if (!visibleItem(item, history, exclude, searchCommand(item, raw), scope) || !this.visible(this.jsonSerial.get(item), snapshot)) continue
        const key = store._historyItemKey(history, item.seq), sort = sortOf(store, history, key, item)
        if (before && sort >= before || until && sort < until || rows.length > size && sort <= rows.at(-1).sort) continue
        const snippet = snippetOf(item, raw, term)
        if (snippet === null) continue
        try { store._historyItemWithRaw(history, item, stored) } catch (error) {
          if (!unavailableRaw(error)) throw error
          if (!store._jsonHistories[history]?.includes(item)) continue
          unavailable++
          continue
        }
        rows.push({ ...itemRef(bot, sort), sort, item, snippet, hasRaw: Boolean(raw) })
        rows.sort((a, b) => compare(a.sort, b.sort))
        if (rows.length > size + 1) rows.pop()
      }
    }
    const alive = rows.filter(row => store._jsonHistories[row.history]?.includes(row.item))
    return { rows: alive.slice(0, size), next: rows.length > size ? rows[size - 1].sort : '', ready: true, visited, unavailable }
  }
}
