import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

// A completed SQLite import supersedes its JSON source. Check the independent
// marker before SQLite can create an empty replacement or replay that source.
function expectedImport (path, marker) {
  let text
  try { text = fs.readFileSync(marker, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  let id
  try { id = JSON.parse(text) } catch (cause) { throw new Error(`存储标记 ${marker} 无效`, { cause }) }
  if (typeof id !== 'string' || !id.trim()) throw new Error(`存储标记 ${marker} 无效`)
  const file = fs.statSync(path, { throwIfNoEntry: false })
  if (!file?.isFile() || !file.size) throw new Error(`${path} 缺失或为空，请恢复同一备份的完整 ${dirname(path)} 目录`)
  return id
}

function publishImport (marker, id) {
  const tmp = `${marker}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(id), { flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(tmp, marker)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}

function verifyImport (getValue, { imported, done }, expected) {
  const completed = getValue(imported)
  const id = getValue('meta:import-id')
  // Only an unmarked store may start or resume a legacy import.
  if (expected === undefined && id === undefined && completed === undefined) return
  if (completed !== done) throw new Error('未完成导入')
  if (expected !== undefined && id !== expected) throw new Error('与存储标记不匹配')
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new Error('导入标识无效')
  return id
}

// Used by the offline tool under the same .owner lock. Never adopt an
// unmarked database or resume an interrupted JSON import during maintenance.
export function verifyHistoryImport (writer, path, marker) {
  const expected = expectedImport(path, marker)
  if (!expected) throw Error('缺少导入标记')
  const get = writer.prepare('SELECT v FROM kv WHERE k=?')
  verifyImport(key => JSON.parse(get.get(key)?.v ?? 'null'), { imported: 'meta:jsonRowsImported', done: 1 }, expected)
}

export function sqliteSpace (writer) {
  const size = writer.prepare('PRAGMA page_size').get().page_size
  return {
    reusable: size * writer.prepare('PRAGMA freelist_count').get().freelist_count,
    logical: size * writer.prepare('PRAGMA page_count').get().page_count
  }
}

// Row-based JSON fallback. SQLite provides atomic history/index/audit writes and
// disk-backed paging without loading or rewriting a monolithic JSON document.
export function openHistoryFallbackDb (path, recovery) {
  if (globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('SQLite 存储已关闭')
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  // The history head and secondary indexes are owned by one live store. A
  // separate SQLite lock allows ordinary WAL snapshot readers to keep working.
  const owner = new DatabaseSync(`${path}.owner`)
  let writer, expected, importId, getValue, put, del
  try {
    owner.exec('BEGIN EXCLUSIVE')
    if (recovery) expected = expectedImport(path, recovery.marker)
    writer = new DatabaseSync(path)
    writer.exec('PRAGMA busy_timeout=3000')
    if (!expected) writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID')
    try {
      const get = writer.prepare('SELECT v FROM kv WHERE k=?')
      getValue = key => { const row = get.get(key); return row && JSON.parse(row.v) }
      if (recovery) importId = verifyImport(getValue, recovery, expected)
    } catch (cause) {
      if (!recovery) throw cause
      throw new Error(`${path} 无法核实导入状态（${cause.message}），请恢复同一备份的完整 ${dirname(path)} 目录`, { cause })
    }
    if (expected) writer.exec('PRAGMA journal_mode=WAL')
    put = writer.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')
    del = writer.prepare('DELETE FROM kv WHERE k=?')
  } catch (error) { writer?.close(); owner.close(); throw error }
  function confirmImport () {
    if (!recovery || expected) return
    if (getValue(recovery.imported) !== recovery.done) throw new Error(`${path} 未完成导入`)
    // Adopt a complete legacy database. A failed marker write can retry with
    // the same ID on the next open, without touching the original JSON.
    if (!importId) {
      importId = randomUUID()
      put.run('meta:import-id', JSON.stringify(importId))
    }
    publishImport(recovery.marker, importId)
  }
  const readers = new Set()
  let closing = false
  function cursor (options = {}, keysOnly = false) {
    if (closing) throw Error('SQLite 存储已关闭')
    const reader = new DatabaseSync(path, { readOnly: true })
    try { reader.exec('PRAGMA busy_timeout=3000; BEGIN'); reader.prepare('SELECT k FROM kv LIMIT 1').get() }
    catch (error) { reader.close(); throw error }
    readers.add(reader)
    let rows, closed = false
    const start = seek => {
      rows?.return?.()
      const clauses = [], args = []
      for (const [key, op] of [['gte', '>='], ['gt', '>'], ['lte', '<='], ['lt', '<']]) if (options[key] !== undefined) {
        clauses.push(`k ${op} ?`); args.push(options[key])
      }
      if (seek !== undefined) { clauses.push(options.reverse ? 'k <= ?' : 'k >= ?'); args.push(seek) }
      args.push(Number.isSafeInteger(options.limit) ? options.limit : -1)
      rows = reader.prepare(`SELECT ${keysOnly ? 'k' : 'k,v'} FROM kv ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY k ${options.reverse ? 'DESC' : 'ASC'} LIMIT ?`).iterate(...args)
    }
    const api = {
      seek: key => start(key),
      async next () {
        if (closed) return
        rows ||= (start(), rows)
        const { done, value } = rows.next()
        if (!done) return keysOnly ? value.k : [value.k, options.valueEncoding === 'utf8' ? value.v : JSON.parse(value.v)]
      },
      async close () { if (!closed) { closed = true; rows?.return?.(); readers.delete(reader); reader.close() } },
      async * [Symbol.asyncIterator] () { try { let row; while ((row = await api.next()) !== undefined) yield row } finally { await api.close() } }
    }
    return api
  }
  const db = {
    location: path,
    sqliteSpace: () => sqliteSpace(writer),
    async get (key) { return getValue(key) },
    async getMany (keys) { return keys.map(getValue) },
    async put (key, value) { put.run(key, JSON.stringify(value)) },
    async del (key) { del.run(key) },
    async batch (ops) {
      writer.exec('BEGIN IMMEDIATE')
      try {
        for (const op of ops) if (op.type === 'del') del.run(op.key); else put.run(op.key, JSON.stringify(op.value))
        writer.exec('COMMIT')
      } catch (error) { writer.exec('ROLLBACK'); throw error }
    },
    iterator: options => cursor(options),
    keys: options => cursor(options, true)
  }
  return { db, get: db.get, set: db.put, confirmImport, async close () {
    closing = true
    try { for (const reader of readers) reader.close(); readers.clear(); writer.close() } finally { owner.close() }
  } }
}
