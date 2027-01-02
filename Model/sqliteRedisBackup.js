// TRSS SqliteRedisClient has no binary DUMP/RESTORE. Read the persisted
// representation directly, without opening another engine (which can rebuild
// damaged files, run expiry GC or start a listener).
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'

class SqliteBackupError extends Error {
  code = 'QQBOT_FULL_BACKUP'
}

const check = (ok, message = 'SQLite Redis 数据类型或内容不兼容') => {
  if (!ok) throw new SqliteBackupError(message)
}
const changed = 'SQLite Redis 目标库已变化，请核对文件和库号'
const invalidFile = 'SQLite Redis 需要已存在的独立数据库文件，不支持内存库、链接或插件备份目录'
const schemaError = 'SQLite Redis 表结构不兼容，请核对 TRSS 版本和数据库文件'

async function fileIdentity (file, database) {
  try {
    check(await fs.realpath(file) === file, invalidFile)
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const side = await fs.lstat(file + suffix).catch(e => { if (e.code !== 'ENOENT') throw e })
      check(!side || (side.isFile() && side.nlink === 1), invalidFile)
    }
    const info = await fs.lstat(file, { bigint: true })
    check(info.isFile() && info.nlink === 1n && info.size > 0n, invalidFile)
    return createHash('sha256').update(JSON.stringify(['sqlite', file, database, String(info.dev), String(info.ino)])).digest('hex')
  } catch { throw new SqliteBackupError(invalidFile) }
}

export async function sqliteTarget (root, excluded, shared, path, db) {
  // SELECT updates _db, not options.database. The options socket may be an
  // optional RESP2 listener or even be occupied by an unrelated Redis server.
  const engine = shared?._engine
  const source = engine?.filePath ?? path
  const database = shared ? shared._db : Number(db)
  check(typeof source === 'string' && source.trim() && source !== ':memory:' && !source.includes('\0'), invalidFile)
  check((shared || /^\d+$/.test(db)) && Number.isSafeInteger(database) && database >= 0, '请明确指定 SQLite Redis 库号 QQBOT_BACKUP_SQLITE_DB')
  const file = resolve(shared ? process.cwd() : root, source)
  for (const entry of excluded) {
    const dir = resolve(root, entry)
    check(file !== dir && !file.startsWith(dir + sep), invalidFile)
  }
  const id = await fileIdentity(file, database)
  const confirm = async () => {
    check(await fileIdentity(file, database) === id, changed)
    if (shared) {
      check(shared.isOpen && shared.isReady && shared._engine === engine && !engine.closed && engine.db &&
        engine.filePath === source && shared._db === database && (!engine.db.location || engine.db.location() === file), changed)
    }
  }
  await confirm()
  return { sqlite: true, id, file, database, confirm }
}

// All SQL identifiers come from this fixed map. Keep list sequence numbers,
// deterministic binary ordering and the two infinite zset scores.
const types = new Map([
  ['string', ['rk_str', 'v']], ['hash', ['rk_hash', 'f', 'v']],
  ['list', ['rk_list', 'seq', 'v']], ['set', ['rk_set', 'm']], ['zset', ['rk_zset', 'm', 'score']]
])
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const text = value => typeof value === 'string' && value.isWellFormed()
const score = value => Number.isFinite(value) || value === '+inf' || value === '-inf'

function validate (key, type, rows) {
  const columns = types.get(type)
  check(text(key) && columns && Array.isArray(rows) && rows.length && (type !== 'string' || rows.length === 1))
  const seen = new Set()
  for (const row of rows) {
    check(Array.isArray(row) && row.length === columns.length - 1 && !seen.has(row[0]))
    seen.add(row[0])
    for (let i = 0; i < row.length; i++) {
      const column = columns[i + 1]
      check(column === 'seq' ? Number.isSafeInteger(row[i]) : column === 'score' ? score(row[i]) : text(row[i]))
    }
  }
}

export function decodeSqliteRecord (key, data) {
  try {
    const record = JSON.parse(utf8.decode(data))
    check(Array.isArray(record) && record.length === 2)
    validate(key, ...record)
    return record
  } catch { throw new SqliteBackupError('SQLite Redis 归档记录无效或类型不兼容') }
}

function statements (db) {
  const tables = new Set(['rk_meta', ...Array.from(types.values(), ([table]) => table)])
  // A cascade must never reach another table or run custom write hooks.
  const found = new Set()
  for (const { name, type, sql, tbl_name: owner } of db.prepare("SELECT name,type,sql,tbl_name FROM sqlite_schema WHERE type IN ('table','trigger')").all()) {
    if (type === 'trigger') check(!tables.has(owner.toLowerCase()), schemaError)
    else {
      if (tables.has(name)) {
        check(!/\bCOLLATE\b/i.test(sql) && /\bWITHOUT ROWID$/i.test(sql), schemaError)
        found.add(name)
      }
      const refs = db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(name)
      if (tables.has(name) && name !== 'rk_meta') {
        check(refs.length === 2 && refs.every((r, i) => r.table === 'rk_meta' && r.on_delete === 'CASCADE' &&
          r.id === 0 && r.from === ['db', 'k'][i] && r.to === r.from), schemaError)
      } else check(!refs.some(r => tables.has(r.table.toLowerCase())), schemaError)
    }
  }
  check(found.size === tables.size, schemaError)
  const read = new Map(), insert = new Map()
  for (const [type, [table, ...columns]] of types) {
    // Older node:sqlite releases truncate TEXT results at embedded NUL.
    const fields = columns.map(c => ['score', 'seq'].includes(c) ? c : `CAST(${c} AS BLOB) AS ${c}`)
    read.set(type, db.prepare(`SELECT ${fields} FROM ${table} WHERE db=? AND k=? ORDER BY ${columns[0]}`))
    insert.set(type, db.prepare(`INSERT INTO ${table} (db,k,${columns}) VALUES (?,?,${columns.map(() => '?')})`))
  }
  return { read, insert,
    keys: db.prepare("SELECT CAST(k AS BLOB) AS k FROM rk_meta WHERE db=? AND k >= 'QQBot:' AND k < 'QQBot;' AND (? IS NULL OR exp IS NULL OR exp>?) ORDER BY k"),
    meta: db.prepare('SELECT type,exp FROM rk_meta WHERE db=? AND k=?'),
    remove: db.prepare('DELETE FROM rk_meta WHERE db=? AND k=?'),
    add: db.prepare('INSERT INTO rk_meta (db,k,type,exp) VALUES (?,?,?,?)') }
}

export async function openSqliteRedis (target, writable, allowed) {
  const { database, file, confirm } = target
  const sqlite = await import('node:sqlite').catch(() => null)
  check(sqlite?.DatabaseSync, '需要支持 node:sqlite 的 Node.js 版本')
  let db, sql, schema, version, snapshot
  // Only a known uncommitted transaction in this process can skip replay.
  // On startup a pending journal must always restore the saved rows.
  let unchanged = false
  try {
    await confirm()
    db = new sqlite.DatabaseSync(file, { readOnly: !writable })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
    schema = db.prepare('PRAGMA main.schema_version').get().schema_version
    version = db.prepare('PRAGMA main.data_version')
    sql = statements(db)
    await confirm()
  } catch (error) {
    db?.close()
    if (error instanceof SqliteBackupError) throw error
    throw new SqliteBackupError(schemaError)
  }
  function * keys (now) {
    for (const row of sql.keys.iterate(database, now, now)) {
      const key = utf8.decode(row.k)
      if (allowed(key)) yield key
    }
  }
  return {
    sqliteFile: file,
    get unchanged () { return unchanged },
    async * keys () {
      await confirm()
      db.exec('BEGIN')
      try {
        snapshot = version.get().data_version
        yield * keys(Date.now())
      } finally { db.exec('ROLLBACK') }
      await confirm()
    },
    get (key) {
      check(allowed(key))
      const { type, exp } = sql.meta.get(database, key)
      check(types.has(type) && (exp === null || (Number.isSafeInteger(exp) && exp > 0)))
      const rows = sql.read.get(type).all(database, key).map(row => Object.values(row).map(value =>
        value instanceof Uint8Array ? utf8.decode(value) : value === Infinity ? '+inf' : value === -Infinity ? '-inf' : value))
      validate(key, type, rows)
      return { data: Buffer.from(JSON.stringify([type, rows])), expires: exp ?? 0 }
    },
    async beforeWrite () {
      await confirm()
      await fs.access(file, fs.constants.W_OK)
      await fs.access(dirname(file), fs.constants.W_OK)
    },
    async replace (load, signal, comparison) {
      // Stage the stream on this connection only. Never yield the JS event
      // loop with a write lock held: the framework also uses synchronous SQL.
      unchanged = true
      db.exec('CREATE TEMP TABLE incoming (k TEXT PRIMARY KEY, exp INTEGER, data BLOB) WITHOUT ROWID')
      try {
        const stage = db.prepare('INSERT INTO incoming VALUES (?,?,?)')
        await load((key, expires, data) => {
          signal?.throwIfAborted()
          check(allowed(key))
          decodeSqliteRecord(key, data)
          stage.run(key, expires || null, data)
        })
        await confirm()
        signal?.throwIfAborted()
        db.exec('BEGIN IMMEDIATE')
        try {
          check(db.prepare('PRAGMA main.schema_version').get().schema_version === schema, schemaError)
          const now = Date.now()
          // Other adapters may have committed between the rollback snapshot
          // and the file switch. Only changes to our keys should abort apply.
          if (comparison && version.get().data_version !== snapshot) {
            for (const key of keys(now)) {
              const { expires, data } = this.get(key)
              comparison.observe(key, expires, data)
            }
            comparison.finish(now)
          }
          for (const key of [...keys(null)]) sql.remove.run(database, key)
          for (const row of db.prepare('SELECT CAST(k AS BLOB) AS k,exp,data FROM incoming').iterate()) {
            if (row.exp !== null && row.exp <= now) continue
            const key = utf8.decode(row.k)
            const [type, values] = decodeSqliteRecord(key, row.data)
            sql.add.run(database, key, type, row.exp)
            for (const fields of values) {
              if (type === 'zset') fields[1] = fields[1] === '+inf' ? Infinity : fields[1] === '-inf' ? -Infinity : fields[1]
              sql.insert.get(type).run(database, key, ...fields)
            }
          }
          unchanged = false
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK'); unchanged = true } catch {}
          throw error
        }
      } finally { db.exec('DROP TABLE temp.incoming') }
    },
    close: () => db.close()
  }
}
