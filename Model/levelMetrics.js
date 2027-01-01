import { performance } from 'node:perf_hooks'

const samples = new WeakMap()
const cacheMs = 30000
const recentMs = 5 * 60000
const unavailable = '历史库 · 压实统计不可用，读取属性失败。'

// ClassicLevel.getProperty is synchronous. Never echo native output or errors.
function property (db, key) {
  try {
    const value = db.getProperty(`leveldb.${key}`)
    if (typeof value === 'string') return value.trim()
    value?.catch?.(() => {})
  } catch {}
}

function count (db, key) {
  const raw = property(db, key)
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
}

// Only sum the cumulative Time, Read and Write columns. An empty table is
// valid for a new database, but a malformed row invalidates the whole sample.
function totals (stats) {
  if (!stats) return null
  const lines = stats.split('\n').map(line => line.trim().replace(/\s+/g, ' ')).filter(Boolean)
  if (lines[0] === 'Compactions') lines.shift()
  if (lines.shift() !== 'Level Files Size(MB) Time(sec) Read(MB) Write(MB)' || !/^-+$/.test(lines.shift())) return null
  const sum = [0, 0, 0], seen = new Set()
  for (const line of lines) {
    const fields = line.split(' ')
    if (fields.length !== 6 || !/^[0-6]$/.test(fields[0]) || seen.has(fields[0]) ||
      !fields.every(field => /^\d+(?:\.\d+)?$/.test(field))) return null
    seen.add(fields[0])
    for (let i = 0; i < sum.length; i++) sum[i] += Number(fields[i + 3])
  }
  return sum.every(n => n <= Number.MAX_SAFE_INTEGER) ? sum : null
}

function describe ([seconds, read, written]) {
  const display = n => Number(n.toFixed(2))
  return `读 ${display(read)} MB · 写 ${display(written)} MB · 耗时 ${display(seconds)} 秒`
}

function sample (db, at, previous) {
  const counters = totals(property(db, 'stats'))
  const files = Array.from({ length: 7 }, (_, i) => count(db, `num-files-at-level${i}`))
  const memory = count(db, 'approximate-memory-usage')
  const lines = []
  if (files.some(n => n !== null)) lines.push(`L0–L6 文件数 ${files.map(n => n ?? '?').join('/')}`)
  if (memory !== null) lines.push(`估算内存 ${(memory / 1048576).toFixed(1)} MiB`)
  if (counters) {
    lines.push(`本次打开以来压实累计 · ${describe(counters)}`)
    const elapsed = previous && at - previous.at
    if (previous?.counters && elapsed >= cacheMs && elapsed <= recentMs &&
      counters.every((n, i) => n >= previous.counters[i])) {
      const delta = counters.map((n, i) => n - previous.counters[i])
      lines.push(`两次采样间压实增量（${Math.round(elapsed / 1000)} 秒）· ${describe(delta)}`,
        delta.some(n => n > 0) ? '采样期间有压实活动。' : '采样期间未见压实统计增长。')
    } else lines.push('压实增量待采样（30 秒至 5 分钟内刷新）')
  } else lines.push('压实统计不可用')
  return { at, counters, lines }
}

export function levelMetrics (store, now = performance.now()) {
  try {
    if (typeof store?.confirmImport === 'function') return ['历史库 · SQLite，LevelDB 压实统计不适用。']
    const db = store?.db
    if (db?.status !== 'open' || typeof db.getProperty !== 'function') {
      samples.delete(db)
      return [db?.status === 'open' ? '历史库 · 压实统计不可用，当前驱动未提供属性接口。' : '历史库 · 压实统计不可用，库未打开或未就绪。']
    }
    let current = samples.get(db)
    if (!current || now < current.at || now - current.at >= cacheMs) {
      current = sample(db, now, current)
      samples.set(db, current)
    }
    const age = Math.floor((now - current.at) / 1000)
    return [`历史库 LevelDB · ${age} 秒前采样，统计有舍入，无法判断此刻是否正在压实`, ...current.lines]
  } catch { return [unavailable] }
}
