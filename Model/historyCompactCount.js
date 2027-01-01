import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises'

const pageSize = 128
const range = prefix => ({ gte: prefix, lt: prefix + '\uffff' })
const pad = seq => String(seq).padStart(12, '0')
const decode = value => typeof value === 'string' ? JSON.parse(value) : value

// Only the current layout maintains both the per-owner counts and checksums.
// A checksum here is a format check. Verifying its contents requires a full scan.
function summary (value, scope) {
  let head
  try { head = decode(value) } catch { return }
  const { timeIndex, count, seq, scopeCounts: counts } = head || {}
  if (timeIndex !== 2 || !Number.isSafeInteger(seq) || seq > 999999999999 ||
      !Number.isSafeInteger(count) || count < 1 || count > seq ||
      !counts || typeof counts !== 'object' || Array.isArray(counts)) return
  let total = 0
  for (const [key, n] of Object.entries(counts)) {
    if (key.startsWith('checksum:') && Object.hasOwn(counts, 'scope:' + key.slice(9))) continue
    if (!key.startsWith('scope:') || key.length === 6 || !Number.isSafeInteger(n) || n <= 0) return
    const checksum = counts['checksum:' + key.slice(6)]
    if (typeof checksum !== 'string' || !/^\d{1,39}$/.test(checksum) ||
        (checksum.length === 39 && checksum > '340282366920938463463374607431768211455')) return
    total += n
  }
  if (total === count) return { seq, count, owned: counts[`scope:${scope}`] || 0 }
}

function matches (key, value, scope) {
  const item = decode(value)
  if (!item || (item.local_bot ? item.outbound_scope : item.inbound_scope) !== scope) return 0
  const seq = Number(item.seq)
  if ((typeof item.seq !== 'number' && !(typeof item.seq === 'string' && /^\d+$/.test(item.seq))) ||
      !Number.isSafeInteger(seq) || seq < 0 ||
      seq > 999999999999 || !key.endsWith(':' + pad(seq))) {
    throw Error('历史消息序号与存储键不符')
  }
  return 1
}

export async function countHistory (db, bot, scope, { exact = false, active = () => true, progress, busy } = {}) {
  if (!active()) return
  if (!bot || String(bot).includes(':') || !scope) throw Error('缺少有效的历史统计账号或环境')
  if (busy?.()) await delay(15)
  if (!active()) return
  const at = Date.now()
  const snapshot = db.supports?.explicitSnapshots === false ? null : db.snapshot?.()
  const options = { fillCache: false, valueEncoding: 'utf8', ...(snapshot && { snapshot }) }
  const keysOnly = Boolean(!exact && snapshot && db.keys && db.getMany)
  const itemKey = row => keysOnly ? row : row?.[0]
  let shared, scanned = 0

  async function pace () {
    progress?.(scanned)
    if (active()) await (busy?.() ? delay(15) : yieldLoop())
  }

  async function part (dialog) {
    const items = 'historyItem:' + dialog, heads = 'historyHead:' + dialog
    const known = new Map(), pending = []
    let count = 0, after = heads, start = items, cursor, headers
    async function flush () {
      if (!pending.length) return
      const values = await db.getMany(pending, options)
      if (!active()) return
      for (const [i, key] of pending.entries()) {
        if (values[i] === undefined) throw Error('历史消息无法读取')
        count += matches(key, values[i], scope)
      }
      pending.length = 0
    }
    async function next (header = false) {
      if (!active()) return
      const row = await (header ? headers : cursor).next()
      if (row === undefined || !(header ? row[0].startsWith(heads) : itemKey(row).startsWith(items))) return
      if (++scanned % pageSize === 0 && active()) await pace()
      if (active()) return row
    }
    try {
      cursor = shared || (keysOnly ? db.keys({ ...options, ...range(items) }) : db.iterator({ ...options, ...range(items) }))
      if (!exact) headers = shared || db.iterator({ ...options, ...range(heads) })
      do {
        // Bound the map by a page of heads. A shorter name (A) may sort
        // before A0 as a head but after it as an item (A: vs A0:).
        let end
        if (headers) {
          if (shared) headers.seek(after)
          for (let i = 0; i < pageSize; i++) {
            const row = await next(true)
            if (!row) break
            const name = row[0].slice(heads.length)
            const info = summary(row[1], scope)
            if (info) known.set(items + name + ':', info)
            if (i === pageSize - 1) {
              after = row[0] + '\x01'
              end = Buffer.from(items + name + '\x01')
            }
          }
        }
        if (!active()) return
        if (shared) cursor.seek(start)
        let row = await next()
        while (row !== undefined) {
          const key = itemKey(row)
          if (end && Buffer.compare(Buffer.from(key), end) >= 0) {
            start = key
            if (!shared) cursor.seek(start)
            break
          }
          const prefix = known.size && key.slice(0, key.lastIndexOf(':') + 1)
          const info = prefix && known.get(prefix)
          if (info) {
            known.delete(prefix)
            const first = Number(key.slice(prefix.length))
            if (first > 0 && first + info.count - 1 <= info.seq) {
              // Consecutive one-message dialogs need no seek. Probe past the
              // high-water mark so a stale head cannot hide a later append.
              let following = await next()
              if (!active()) return
              const multiple = Boolean(itemKey(following)?.startsWith(prefix))
              if (info.count > 1 && multiple) {
                cursor.seek(prefix + pad(info.seq) + '\x01')
                following = await next()
                if (!active()) return
              }
              if (multiple === (info.count > 1) && !itemKey(following)?.startsWith(prefix)) {
                count += info.owned
                row = following
                continue
              }
              cursor.seek(key)
              row = await next()
              continue
            }
          }
          if (keysOnly) {
            pending.push(key)
            if (pending.length >= 32) await flush()
          } else count += matches(key, row[1], scope)
          row = await next()
        }
        if (!active()) return
        if (!end || row === undefined) break
        for (const key of known.keys()) if (Buffer.compare(Buffer.from(key), end) < 0) known.delete(key)
      } while (active())
      await flush()
      return count
    } finally {
      if (!shared) {
        try { await cursor?.close() } finally { await headers?.close() }
      }
    }
  }

  async function scan () {
    // SQLite pins its WAL read transaction at cursor creation. Only seek to
    // the four selected prefixes, never iterate through intervening accounts.
    if (!snapshot) shared = db.iterator({ ...options, gte: exact ? 'historyItem:' : 'historyHead:', lt: 'historyItem;' })
    const group = await part(`${bot}:`)
    if (!active()) return
    const user = await part(`user:${bot}:`)
    if (active()) return { group, user, total: group + user, at, exact: Boolean(exact) }
  }

  let result
  try {
    try { result = await scan() } finally { await (shared || snapshot)?.close() }
  } catch (error) {
    // Switching stores can invalidate a pending read or its cursor.
    if (active()) throw error
    return
  }
  if (result && active() && (scanned % pageSize || !scanned)) progress?.(scanned)
  if (active()) return result
}
