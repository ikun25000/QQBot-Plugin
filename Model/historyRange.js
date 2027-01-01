import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises'
import { isHistorySearchCommand } from './historySearch.js'
import { redactErrorText } from './errorLog.js'
import { getHeapStatistics } from 'node:v8'
import { statfs } from 'node:fs/promises'

const active = new Set()
const normalized = text => String(text).normalize('NFKC').toLowerCase()
const stamp = t => String(t).padStart(13, '0') + ':'
const groupId = (id, type) => type === 'user' ? `user:${id}` : String(id)
const revision = (store, id, type, scope) => store._recentDeletionRevision.get(JSON.stringify([groupId(id, type), scope])) || 0
const fail = publicMessage => { throw Object.assign(Error(publicMessage), { publicMessage }) }
const validId = value => /^[a-f0-9]{32}$/i.test(value)
const overMemory = () => {
  const { used_heap_size, heap_size_limit } = getHeapStatistics()
  return used_heap_size > heap_size_limit * 0.8
}

function guard (store, { current, scope, selfId, start, end }, db) {
  if (!db || store._diskHistory() !== db || store._timelineStopping || store.historySearch?.shutdown || !current() || !scope ||
      !/^\d+$/.test(selfId) || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end <= start) {
    fail('账号、权限或历史存储已变更，请重新发起。')
  }
}

async function dialogHeads (store, { selfId, type, openid }) {
  if (!validId(openid) || !['group', 'user'].includes(type)) fail('需要有效的群或用户 OpenID。')
  const names = await store._dialogTargets(selfId, openid, type)
  return Promise.all(names.map(async name => {
    const key = store._historyKey(selfId, name, type)
    const head = await store._queueHistoryWrite(key, () => store._historyHead(key))
    if (head.timeIndex !== 2) fail('会话时间索引尚未就绪，请先查看该会话最近发言完成旧记录索引，再重试。')
    return { name, key, seq: head.seq }
  }))
}

// Across user OpenID spellings, seq can collide. Sort ties by the physical
// spelling as well and seek each stream to its own exclusive page boundary.
async function * dialogEntries (db, heads, { start, end, cursor, type }, reverse) {
  const streams = []
  const step = async stream => {
    const row = await stream.it.next()
    if (!row) { stream.entry = null; return }
    const [key, value] = row, seq = Number(value), suffix = key.slice(stream.prefix.length)
    stream.entry = { seq, suffix, name: stream.name, key: stream.key, timeKey: key, through: stream.seq, type, order: suffix + ':' + stream.name }
  }
  try {
    for (const head of heads) {
      const prefix = `historyTime:${head.key}:`
      const max = cursor ? (head.name < cursor.name ? { lte: prefix + cursor.suffix } : { lt: prefix + cursor.suffix }) : { lt: prefix + stamp(end) }
      const it = db.iterator({ gte: prefix + stamp(start), ...max, reverse, fillCache: false, highWaterMarkBytes: 32768 })
      streams.push({ ...head, prefix, it })
    }
    await Promise.all(streams.map(step))
    while (true) {
      let next
      for (const s of streams) if (s.entry && (!next || (reverse ? s.entry.order > next.entry.order : s.entry.order < next.entry.order))) next = s
      if (!next) return
      yield next.entry
      await step(next)
    }
  } finally { await Promise.allSettled(streams.map(s => s.it.close())) }
}

function correct (store, ref, item) {
  return item && Number.isSafeInteger(ref.seq) && ref.seq > 0 && Number(item.seq) === ref.seq &&
    store._historyTimeKey(ref.key, item) === ref.timeKey && Math.floor(store._historyTimeMs(item.time, 0)) === Number(ref.suffix.slice(0, 13))
}

// Return the path of a field name or scalar, including new official fields.
// A literal spanning JSON delimiters matches too, without exposing nearby data.
function matchRaw (raw, encoded, needle) {
  const literal = normalized(encoded).includes(needle)
  if (!literal && !encoded.includes('\\')) return null
  // Traverse depth first. Don't allocate one path/frame per array element
  // in a large payload just to find a single match near its beginning.
  const frame = (value, path, hidden) => ({ value, path, hidden, index: 0, keys: Array.isArray(value) ? null : Object.keys(value) })
  const stack = [frame(raw, '', false)]
  while (stack.length) {
    const top = stack.at(-1), { keys } = top
    if (top.index >= (keys || top.value).length) { stack.pop(); continue }
    const key = keys ? keys[top.index++] : top.index++, value = top.value[key]
    const path = keys ? (top.path ? `${top.path}.${key}` : key) : `${top.path}[${key}]`
    if (keys && normalized(key).includes(needle)) return { path, snippet: '命中字段名' }
    const hidden = top.hidden || /token|secret|signature|cookie|authorization|url|passw|credential|file_data|file_info|union.*openid|session|private.*key/i.test(key)
    if (value !== null && typeof value === 'object') { stack.push(frame(value, path, hidden)); continue }
    const text = String(value), at = normalized(text).indexOf(needle)
    if (at < 0) continue
    const safe = hidden || /https?:\/\//i.test(text) ? '已隐藏字段值' : redactErrorText(text).slice(Math.max(0, at - 24), at + 60)
    return { path, snippet: safe }
  }
  return literal ? { path: '$', snippet: '命中原件 JSON 片段' } : null
}

const budgetBytes = 8 * 1024 ** 2
export async function scanUserRaw (store, options) {
  const { selfId, type, scope, cursor, term } = options, db = store._diskHistory()
  guard(store, options, db)
  if (active.has(scope) || active.size >= 2) fail('原件搜索繁忙，请稍后重试。')
  active.add(scope)
  try {
    const started = performance.now(), needle = normalized(term)
    if (!needle.trim() || [...needle].length > 128) fail('关键词需要 1～128 个字符。')
    const load = () => store.indexLoad?.() || {}
    const busy = () => { const state = load(); return state.backlog || state.migration || store._legacyUsersTask || overMemory() }
    if (busy()) fail('正在处理消息积压或旧数据迁移，请稍后重试。')
    const rev = () => revision(store, selfId, type, scope)
    const bounds = options.bounds || { revision: rev(), heads: await dialogHeads(store, options) }
    const check = () => {
      guard(store, options, db)
      if (rev() !== bounds.revision) fail('历史已清理，请重新搜索。')
    }
    check()
    const result = { bounds, rows: [], checked: 0, bytes: 0, skipped: 0, next: null, busy: false }
    let last = cursor, batch = []
    const consume = async () => {
      check()
      const keys = batch.map(ref => store._historyItemKey(ref.key, ref.seq))
      const items = await db.getMany(keys, { fillCache: false })
      const candidates = []
      for (const [i, ref] of batch.entries()) {
        const item = items[i]
        if (item && (item.local_bot || item.inbound_scope !== scope)) continue
        if (!correct(store, ref, item)) { result.skipped++; continue }
        if (ref.seq > ref.through || item.bot || item.search_command) continue
        candidates.push({ ref, item })
      }
      result.checked += batch.length
      // Small sub-batches bound overread for large attachments and common hits.
      for (let n = 0; n < candidates.length;) {
        const rows = candidates.slice(n, n + (result.bytes > 1024 ** 2 ? 1 : 8))
        const originals = await db.getMany(rows.map(({ ref }) => store._historyRawKey(ref.key, ref.seq)), { valueEncoding: 'utf8', fillCache: false })
        for (const [i, { ref, item }] of rows.entries()) {
          last = { suffix: ref.suffix, name: ref.name }
          const value = originals[i] ?? item.raw
          if (value == null) { result.skipped++; continue }
          const encoded = typeof value === 'string' ? value : JSON.stringify(value)
          result.bytes += Buffer.byteLength(encoded)
          try {
            const raw = store._historyItemWithRaw(ref.key, item, typeof value === 'string' ? JSON.parse(value) : value).raw
            const data = raw?.d || raw
            const excluded = data?.author?.bot === true || (item.search_command !== false && (isHistorySearchCommand(item.raw_message) || isHistorySearchCommand(data?.content)))
            const match = !excluded && matchRaw(raw, encoded, needle)
            if (match) result.rows.push({ ...match, openid: ref.name, seq: ref.seq, time: item.time,
              sender: item.member_nickname || item.official_nickname || item.nickname || item.user_openid, cursor: last })
          } catch (error) {
            if (!(error instanceof SyntaxError) && !['QQBOT_HISTORY_RAW_MISSING', 'QQBOT_HISTORY_IMPORT_CONFLICT'].includes(error.code)) throw error
            result.skipped++
          }
          if (result.rows.length >= 10 || result.bytes >= budgetBytes || performance.now() - started >= 500) {
            result.checked -= batch.length - batch.indexOf(ref) - 1
            return true
          }
        }
        n += rows.length
      }
      const ref = batch.at(-1)
      last = { suffix: ref.suffix, name: ref.name }
      batch = []
      const state = load()
      if (state.highCpu || state.busy || store.deletionJobs?.active || store.historySearch?.compact?.task) await delay(2)
      else await yieldLoop()
      result.busy = Boolean(busy())
      return result.busy || result.checked >= 2000 || performance.now() - started >= 500
    }
    for await (const ref of dialogEntries(db, bounds.heads, options, true)) {
      batch.push(ref)
      if (batch.length === 16 && await consume()) { result.next = last; break }
    }
    if (!result.next && batch.length && await consume()) result.next = last
    check()
    return result
  } finally { active.delete(scope) }
}

// Old databases have only the mixed timeline. A wide export builds a compact
// directory of bot rows in primary-key order, once per physical timeline.
// New writes, late attribution and confirmed deletions maintain it atomically.
const builds = new WeakMap()
async function ensureRobotTimeline (store, id, options, checkpoint, progress) {
  const db = store._diskHistory(), marker = `meta:groupTimeline:robot:1:${id}`
  const saved = await store._historyGet(marker)
  if (saved?.done === true) return true
  // For a small window use an existing mixed index directly, avoiding a cold
  // full-history walk when the owner requests only recent messages.
  if (options.end - options.start <= 86400001 && (await store._historyGet(`meta:groupTimeline:7:${id}`))?.phase === 'done') return false
  if (!builds.has(db)) builds.set(db, new Set())
  const active = builds.get(db)
  if (active.has(id)) fail('发言时间索引正在准备，请稍后重新发起。')
  active.add(id)
  const prefix = `historyItem:${id}:`
  let after = saved?.after, count = saved?.count || 0, lastSaved = count
  if (after && !after.startsWith(prefix)) { active.delete(id); fail('历史索引断点无效。') }
  progress.indexing = true
  try {
    // A legacy array may be the only copy of a conversation. Adopt it first
    // through the existing per-dialogue migration and never mark a failed pass.
    const arrays = `history:${id}:`
    for await (const name of db.keys({ gte: arrays, lt: arrays + '\uffff', fillCache: false })) {
      await checkpoint()
      const dialog = name.slice('history:'.length)
      await store._queueHistoryWrite(dialog, () => store._migrateHistoryArray(dialog))
    }
    for (;;) {
      await checkpoint()
      if (db.location) {
        const free = await statfs(db.location)
        if (free.bavail * free.bsize < 128 * 1024 ** 2) fail('磁盘可用空间不足，暂缓构建机器人发言索引。')
      }
      const cursor = db.iterator({ ...(after ? { gt: after } : { gte: prefix }), lt: prefix + '\uffff', fillCache: false, highWaterMarkBytes: 256 * 1024 })
      let end = false
      try {
        while (!end && count - lastSaved < 32768) {
          await checkpoint()
          const batch = []
          if (cursor.nextv) {
            const chunk = await cursor.nextv(512)
            for (const row of chunk) batch.push(row)
          } else {
            while (batch.length < 128) {
              const row = await cursor.next()
              // SQLite can restart a finished statement on another next().
              // Process the short final batch once without stepping it again.
              if (!row) { end = true; break }
              batch.push(row)
            }
          }
          if (!batch.length) { end = true; break }
          const work = new Map()
          for (const [key, item] of batch) {
            if (item?.local_bot !== true) continue
            const dialog = key.slice('historyItem:'.length, key.lastIndexOf(':'))
            if (!work.has(dialog)) work.set(dialog, [])
            work.get(dialog).push(key)
          }
          for (const [dialog, keys] of work) {
            if (work.size > 16) await checkpoint()
            // Recheck under the writer lock so a concurrent delete cannot
            // resurrect a sparse reference, even after an interrupted build.
            await store._queueHistoryWrite(dialog, async () => {
              const items = await db.getMany(keys, { fillCache: false }), ops = []
              const target = dialog.slice(id.length + 1)
              for (const [i, item] of items.entries()) if (item?.local_bot === true) {
                store._checkHistoryItemKey(dialog, keys[i], item)
                ops.push(...store._robotTimelineOps(id, target, item))
              }
              if (ops.length) await db.batch(ops)
            })
          }
          after = batch.at(-1)[0]
          count += batch.length
          progress.indexed = count
        }
      } finally { await cursor.close() }
      await checkpoint()
      await db.batch([{ type: 'put', key: marker, value: end ? { done: true } : { after, count } }], { sync: true })
      if (end) return true
      lastSaved = count
    }
  } finally { active.delete(id); progress.indexing = false }
}

async function * timelineEntries (store, type, options, checkpoint, robot) {
  const { selfId, scope, start, end } = options, id = groupId(selfId, type)
  const interval = { lower: stamp(start), upper: stamp(end), checkpoint, robot }
  for await (const ref of store._verifiedTimeline(id, scope, Infinity, undefined, interval)) {
    const name = ref.group_openid, key = `${id}:${name}`, seq = ref.seq
    const suffix = stamp(ref.time_ms) + String(seq).padStart(12, '0')
    yield { key, name, seq, type, suffix, order: suffix + ':' + name, timeKey: `historyTime:${key}:${suffix}` }
  }
}

async function * mergeTimelines (sources) {
  // Start both pairs of iterators before yielding to a concurrent append.
  try {
    const heads = await Promise.all(sources.map(source => source.next()))
    while (heads.some(h => !h.done)) {
      const n = heads.length === 1 || heads[1].done || (!heads[0].done && heads[0].value.order <= heads[1].value.order) ? 0 : 1
      yield heads[n].value
      heads[n] = await sources[n].next()
    }
  } finally { await Promise.allSettled(sources.map(source => source.return())) }
}

export async function * robotHistory (store, options, progress) {
  const db = store._diskHistory(), { scope, selfId, type, openid } = options
  const types = type === 'all' ? ['group', 'user'] : [type]
  const revisions = types.map(t => revision(store, selfId, t, scope))
  const check = () => {
    guard(store, options, db)
    if (types.some((t, i) => revisions[i] !== revision(store, selfId, t, scope))) fail('导出期间历史发生清理，已停止生成，请重新发起。')
  }
  let slow = false
  const checkpoint = async () => {
    for (;;) {
      check()
      const load = store.indexLoad?.() || {}
      slow = Boolean(load.busy || load.highCpu || store.deletionJobs?.active || store.historySearch?.compact?.task)
      if (!load.backlog && !load.migration && !store._legacyUsersTask && !overMemory()) break
      progress.waiting = true
      await delay(150)
    }
    progress.waiting = false
    if (slow) await delay(progress.indexing ? 3 : 5)
    else await yieldLoop()
  }
  check()
  if (!types.every(t => ['group', 'user'].includes(t))) fail('请选择正确的导出范围。')
  await checkpoint()
  let source
  if (openid) {
    const heads = await dialogHeads(store, options)
    source = dialogEntries(db, heads, options, false)
  } else {
    const sources = []
    for (const t of types) {
      const id = groupId(selfId, t)
      const robot = await ensureRobotTimeline(store, id, options, checkpoint, progress)
      check()
      const prefix = `meta:groupTimelineBlocked:${id}:`
      for await (const _ of db.iterator({ gte: prefix, lt: prefix + '\uffff', limit: 1 })) fail('部分旧会话时间索引不完整，请先核对历史存储。')
      sources.push(timelineEntries(store, t, options, checkpoint, robot))
    }
    source = mergeTimelines(sources)
  }
  let batch = []
  async function * consume () {
    check()
    const items = await db.getMany(batch.map(r => store._historyItemKey(r.key, r.seq)), { fillCache: false })
    progress.checked += items.length
    const matches = []
    for (const [i, item] of items.entries()) {
      const ref = batch[i]
      if (item && (item.local_bot ? item.outbound_scope : item.inbound_scope) !== scope) continue
      if (!correct(store, ref, item)) fail('历史时间索引与原记录不一致，已停止生成。')
      if (item.local_bot === true && (ref.through == null || ref.seq <= ref.through)) matches.push({ item, ref })
    }
    for (let n = 0; n < matches.length; n += 8) {
      check()
      const group = matches.slice(n, n + 8)
      const saved = await db.getMany(group.map(({ ref }) => store._historyRawKey(ref.key, ref.seq)), { fillCache: false })
      for (const [i, { ref, item }] of group.entries()) {
        const row = store._historyItemWithRaw(ref.key, item, saved[i])
        progress.count++
        yield { item: row.sort_time == null ? { ...row, sort_time: Number(ref.suffix.slice(0, 13)) } : row, type: ref.type, openid: ref.name }
      }
    }
    batch = []
    await checkpoint()
  }
  for await (const entry of source) {
    batch.push(entry)
    if (batch.length >= (slow ? 32 : 96)) yield * consume()
  }
  if (batch.length) yield * consume()
  check()
}
