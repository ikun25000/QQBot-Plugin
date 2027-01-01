// Offline transforms only. Never import the adapter, the scheduled Level wrapper
// or a store singleton here. All database opens (including recovery) are on copies.
import * as fs from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { readLegacyHistoryJson } from './legacyHistoryJson.js'

const dbRoot = 'plugins/QQBot-Plugin/db'
const userRoot = 'data/QQBotUserManage'
const welcomeRoot = 'data/QQBotAdvancedWelcome'
const verification = /^\.qqbot-verify-[a-f0-9]{24}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const sqliteFiles = ['rows.sqlite', 'rows.sqlite-wal', 'rows.sqlite-shm', 'rows.sqlite-journal']
const marker = 'rows-imported.json'
const directory = { recursive: true, mode: 0o700 }
const remove = path => fs.rm(path, { recursive: true, force: true })
const check = (ok, message) => {
  if (!ok) throw Object.assign(new Error(message), { code: 'QQBOT_BACKUP_HISTORY' })
}

// history:, historyItem: and historyHead: can be the only evidence of a
// sequence, notably after the JSON importer runs. Keep them until reduction.
// Delete requests/boundaries are durable deletion evidence. inboundBusiness
// and inboundStat are dispatch and statistics state, independent of history.
const pure = [
  'historyRaw:', 'historyTime:', 'historyScopeSeq:', 'historyAlias:', 'historyReceivedGroup:',
  'historyGroupTime:', 'historyGroupCheck:', 'recentGroup:', 'recentUser:',
  'historySearch:', 'historySearchDoc:', 'hc:', 'hd:', 'historyReceipt:',
  'historyOutboundPending:', 'historyOutboundReceipt:', 'historyLegacyOutbound:',
  'meta:historySearch:', 'meta:compactHistory:', 'meta:historyAliasIndex:',
  'meta:historyOutboundReceipts:', 'meta:groupTimeline:', 'meta:groupTimelineBlocked:',
  'meta:recentIndexMigrated:', 'meta:jsonRowsSeen:'
].sort()
const indexVersion = 'meta:recentIndexVersion'
const audit = /^history(?:Audit|DeleteRequest|DeleteBoundary):/
const skipRanges = [...pure, 'historyItem:'].sort()
const usersProgress = 'migration:v1:' + encodeURIComponent('legacy-users:')

// The online Level reader can seek over posting lists and raw bodies without
// copying their bytes into JavaScript. Preserve item keys as sequence evidence.
export function * historyRanges () {
  let gte = ''
  for (const prefix of skipRanges) {
    yield { gte, lt: prefix }
    gte = prefix.slice(0, -1) + ';'
    if (prefix === 'historyItem:') yield { gte: prefix, lt: gte, keysOnly: true }
  }
  yield { gte }
}

export function historyOnly (key) {
  return typeof key === 'string' && (key === indexVersion || pure.some(prefix => key.startsWith(prefix)))
}

export function historyOnlyPath (path) {
  // chat is speech counts/rank/membership. fullMessage is group participation,
  // start times, names and blocking settings. Both include business receipts.
  if (typeof path !== 'string' || /(?:^|\/)\.\.?(?:\/|$)|\\/.test(path)) return false
  if (!path.startsWith(dbRoot + '/')) return false
  const [store, name] = path.slice(dbRoot.length + 1).split('/')
  return store === 'history-export' || (store === 'userManage' && verification.test(name))
}

async function stat (path) {
  try { return await fs.lstat(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function exists (path, dir = false) {
  if (!path) return false
  const entry = await stat(path)
  if (!entry) return false
  check(dir ? entry.isDirectory() : entry.isFile() && entry.nlink === 1, '历史存储路径类型错误或含有链接')
  return true
}

async function sync (path) {
  const handle = await fs.open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function syncTree (path, signal) {
  signal?.throwIfAborted()
  if ((await fs.lstat(path)).isDirectory()) {
    for (const name of await fs.readdir(path)) await syncTree(join(path, name), signal)
  }
  await sync(path)
}

async function temporary (parent, run) {
  await fs.mkdir(parent, directory)
  const scratch = await fs.mkdtemp(join(parent, '.history-'))
  try { return await run(scratch) } finally { await remove(scratch) }
}

async function copy (source, target, signal) {
  await fs.cp(source, target, { recursive: true, force: false, errorOnExist: true, filter: async path => {
    signal?.throwIfAborted()
    const entry = await fs.lstat(path)
    check(entry.isDirectory() || (entry.isFile() && entry.nlink === 1), '历史副本包含链接或特殊文件')
    return true
  } })
}

async function levelPath (parent, name) {
  const path = join(parent, name)
  if (!await exists(path, true)) return
  const current = join(path, 'CURRENT')
  if (!await exists(current)) {
    check(!(await fs.readdir(path)).some(file => /^(?:MANIFEST-|\d+\.(?:ldb|sst|log)$)/.test(file)), '历史备份中的 Level 缺少 CURRENT')
    return
  }
  check(/^MANIFEST-\d+\n$/.test(await fs.readFile(current, 'utf8')), '历史备份中的 Level 清单无效')
  for (const file of await fs.readdir(path, { withFileTypes: true })) {
    if (file.isDirectory()) continue
    await exists(join(path, file.name))
  }
  return path
}

async function withLevel (ctx, path, create, run) {
  const Level = ctx.Level || (await import('level')).Level
  // Preserve the wire representation, including legacy __originalValue wrappers.
  const db = new Level(path, { keyEncoding: 'utf8', valueEncoding: 'utf8', createIfMissing: create,
    errorIfExists: create, paranoidChecks: true })
  try { await db.open(); return await run(db) } finally { await db.close() }
}

async function withSqlite (path, create, run) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (create) db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID; BEGIN IMMEDIATE')
    else {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
      check(tables.length === 1 && tables[0].name === 'kv', '无法识别用户管理 SQLite 表结构')
      const get = db.prepare('SELECT v FROM kv WHERE k=?')
      const file = join(dirname(path), marker)
      const read = key => {
        const row = get.get(key)
        return row && JSON.parse(row.v)
      }
      const id = read('meta:import-id'), imported = read('meta:jsonRowsImported')
      if (await exists(file)) {
        const expected = JSON.parse(await fs.readFile(file, 'utf8'))
        check(typeof expected === 'string' && expected.trim() && id === expected, '用户管理 SQLite 与导入标记不符')
      }
      if (id !== undefined) check(typeof id === 'string' && id.trim(), '用户管理 SQLite 导入标识无效')
      if (id !== undefined || imported !== undefined) check(imported === 1, '用户管理 SQLite 导入未完成')
    }
    const result = await run(db)
    if (create) db.exec('COMMIT')
    return result
  } finally { db.close() }
}

// The stage is disposable. Rebuild into new files, so deleted values cannot
// survive in .ldb tables, recovery logs, SQLite free pages or the old WAL.
async function rebuild (ctx, kind, path, run) {
  await temporary(dirname(path), async scratch => {
    const fresh = join(scratch, 'new')
    if (kind === 'level') {
      await withLevel(ctx, fresh, true, async db => {
        let batch = [], bytes = 0
        const flush = async () => {
          if (batch.length) await db.batch(batch, { sync: true })
          batch = []; bytes = 0
        }
        await run(async (key, value) => {
          batch.push({ type: 'put', key, value })
          bytes += key.length + value.length
          if (batch.length >= 2048 || bytes >= 4 * 1024 * 1024) await flush()
        })
        await flush()
      })
      for (const name of await fs.readdir(fresh)) await sync(join(fresh, name))
      // Only replace Level's own files and scratch indexes. Ancillary data
      // alongside them in the staged directory belongs to the package.
      if (await exists(path, true)) for (const name of await fs.readdir(path)) {
        if (/^(?:CURRENT|LOCK|LOG(?:\.old)?|MANIFEST-\d+|\d+\.(?:ldb|sst|log|dbtmp))$/.test(name)) continue
        if (path === join(ctx.db, 'userManage') && verification.test(name)) continue
        await fs.rename(join(path, name), join(fresh, name))
      }
    } else {
      await withSqlite(fresh, true, async db => {
        const put = db.prepare('INSERT OR REPLACE INTO kv VALUES (?,?)')
        await run((key, value) => { put.run(key, value) })
      })
      for (const file of [...sqliteFiles.slice(1), 'rows.sqlite.owner', 'rows.sqlite.owner-journal']) await remove(join(dirname(path), file))
    }
    ctx.signal?.throwIfAborted()
    await sync(fresh)
    await remove(path)
    await fs.rename(fresh, path)
  })
  await sync(dirname(path))
}

// The posting ranges can dwarf all other keys. Skip them by seeking across
// prefixes when reading the incoming package, even for an unfiltered archive.
async function scan (ctx, source, skip, visit) {
  if (!source) return
  let count = 0
  const read = async (key, value) => {
    if (++count % 2048 === 0) await yieldLoop()
    ctx.signal?.throwIfAborted()
    await visit(key, value)
  }
  const ranges = async run => {
    for (const { gte, lt, keysOnly } of skip ? historyRanges() : [{ gte: '' }]) {
      ctx.signal?.throwIfAborted()
      await run(gte, lt, keysOnly)
    }
  }
  if (source.kind === 'level') {
    return withLevel(ctx, source.path, false, db => ranges(async (gte, lt, keysOnly) => {
      const range = { fillCache: false, gte, ...(lt && { lt }) }
      if (keysOnly) {
        for await (const key of db.keys(range)) await read(key)
      } else for await (const [key, value] of db.iterator(range)) await read(key, value)
    }))
  }
  await withSqlite(source.path, false, db => ranges(async (gte, lt, keysOnly) => {
    const statement = db.prepare(`SELECT ${keysOnly ? 'k' : 'k,v'} FROM kv WHERE k>=?${lt ? ' AND k<?' : ''} ORDER BY k`)
    for (const { k, v } of statement.iterate(...(lt ? [gte, lt] : [gte]))) await read(k, v)
  }))
}

function sequence (seqs, dialog, value) {
  const raw = value?.__originalValue ?? value
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
  check(dialog && Number.isSafeInteger(n) && n >= 0 && n <= 999999999999, '聊天历史序号无效，已停止以防回退')
  seqs.set(dialog, Math.max(seqs.get(dialog) || 0, n))
}

function observe (seqs, key, value) {
  if (key.startsWith('historySeq:')) sequence(seqs, key.slice(11), JSON.parse(value))
  else if (key.startsWith('historyHead:')) sequence(seqs, key.slice(12), JSON.parse(value).seq)
  else if (key.startsWith('historyItem:')) {
    const last = key.lastIndexOf(':')
    sequence(seqs, key.slice(12, last), key.slice(last + 1))
  } else if (key.startsWith('history:')) {
    const decoded = JSON.parse(value), rows = decoded?.__originalValue ?? decoded
    check(Array.isArray(rows), '旧聊天历史不是数组')
    for (const row of rows) sequence(seqs, key.slice(8), row.seq)
  } else return false
  return true
}

async function userStores (db, data) {
  const level = db && await levelPath(db, 'userManage')
  if (!data) return { level: level && { kind: 'level', path: level } }
  const sqlite = join(data, 'rows.sqlite'), json = join(data, 'userManage.json')
  const hasSqlite = await exists(sqlite)
  for (const name of [...sqliteFiles.slice(1), marker]) {
    if (await exists(join(data, name))) check(hasSqlite, '用户管理 SQLite 主文件缺失')
  }
  if (hasSqlite) check((await fs.stat(sqlite)).size > 0, '用户管理 SQLite 主文件为空')
  // Same selection order as UserManageStore.init. A dormant Level alongside
  // SQLite must be filtered too, but its old dialogs must stay dormant.
  return { level: level && { kind: 'level', path: level }, sqlite: hasSqlite && { kind: 'sqlite', path: sqlite },
    json: await exists(json) && json }
}

async function snapshot (ctx, source, parent, run) {
  if (!source) return run()
  return temporary(parent, async scratch => {
    const path = join(scratch, source.kind === 'level' ? 'db' : 'rows.sqlite')
    if (source.kind === 'level') await copy(source.path, path, ctx.signal)
    else for (const file of [...sqliteFiles, marker]) {
      const original = join(dirname(source.path), file)
      if (await exists(original)) await copy(original, join(scratch, file), ctx.signal)
    }
    return run({ kind: source.kind, path })
  })
}

const legacyTables = {
  users: 'user', groups: 'group', blacklistUsers: 'blackUser', blacklistGroups: 'blackGroup',
  cancellations: 'cancel', pendingCancels: 'pendingCancel', fullBindings: 'fullBinding', fullGroupEvents: 'fullGroupEvent'
}

// Reuse the importer's streaming parser. A single legacy dialog can exceed
// the maximum JS string size. Never materialize its array or the raw table.
async function legacy (ctx, incoming, local, seqs, put) {
  if (!incoming.json && !local.json) return
  const file = join(ctx.data, 'userManage.json')
  const audits = new Map()
  async function * encode () {
    let table, dialog
    yield '{'
    for (const [source, keep] of [[incoming, false], [local, true]]) {
      if (!source.json) continue
      // Only a JSON-only installation needs converting when paired with a
      // native store. Never reimport a superseded JSON into an existing DB.
      const convert = put && (source.importJson || (!source.sqlite && !source.level))
      const options = { objectTables: [...Object.keys(legacyTables), 'historySeqs', 'historyAudits'],
        onRead: () => ctx.signal?.throwIfAborted() }
      for await (const { table: name, key, row } of readLegacyHistoryJson(source.json, options)) {
        ctx.signal?.throwIfAborted()
        if (name === 'historySeqs') { sequence(seqs, key, row); continue }
        if (name === 'historyAudits') {
          audits.set(key, row)
          if (convert && key.startsWith('historyAudit:')) await put(key, JSON.stringify(row))
          continue
        }
        const history = name === 'histories', raw = name === 'historyRaw'
        if (history) sequence(seqs, key, row.seq)
        if ((history || raw) !== keep) continue
        const text = JSON.stringify(row)
        if (convert) {
          if (history) await put(`historyItem:${key}:${String(Number(row.seq)).padStart(12, '0')}`, text)
          else if (raw) {
            check(/^historyRaw:.+:[1-9]\d*$/.test(key), '旧聊天原件键无效')
            await put(key, text)
          } else if (Object.hasOwn(legacyTables, name)) await put(`${legacyTables[name]}:${key}`, text)
        }
        if (dialog !== undefined && (name !== table || dialog !== key)) { yield ']'; dialog = undefined }
        if (table !== name) {
          if (table !== undefined) yield '},'
          yield JSON.stringify(name) + ':{'
          table = name
        } else yield ','
        if (history && dialog === key) yield text
        else {
          yield JSON.stringify(key) + ':' + (history ? '[' : '') + text
          if (history) dialog = key
        }
      }
    }
    if (dialog !== undefined) yield ']'
    if (table !== undefined) yield '},'
    for (const [name, rows] of [['historyAudits', audits], ['historySeqs', seqs]]) {
      if (name === 'historySeqs') yield ','
      yield `"${name}":{`
      let first = true
      for (const [key, value] of rows) {
        yield (first ? '' : ',') + JSON.stringify(key) + ':' + JSON.stringify(value)
        first = false
      }
      yield '}'
    }
    yield '}'
  }
  await temporary(ctx.data, async scratch => {
    const fresh = join(scratch, 'new')
    await pipeline(encode(), createWriteStream(fresh, { flags: 'wx', mode: 0o600 }), { signal: ctx.signal })
    await sync(fresh)
    await fs.rename(fresh, file)
  })
  await sync(ctx.data)
}

// The journal covers management and profiles first, then both history phases.
// Only the former come from the package. Its cursor and proof cannot describe
// retained dialogs, even if a source and target item have the very same key.
function restoredProgress (key, value, owners, completed) {
  const [id, , sandbox] = JSON.parse(decodeURIComponent(key.slice(usersProgress.length)))
  if (sandbox !== false) return value
  const state = JSON.parse(value)
  if (state.status === 'completed') {
    if (!owners.has(id) || completed.has(key)) return value
  } else if (state.phase !== 'groupHistory' && state.phase !== 'userHistory') return value
  return JSON.stringify({ ...state, version: 0, status: 'waiting', phase: 'groupHistory', stage: 'scan',
    current: 0, total: 0, cursor: null, dialog: null, after: null, proof: null, completedAt: null, lastError: null })
}

async function mergeUsers (ctx, kind, incoming, local, active) {
  const path = kind === 'level' ? join(ctx.db, 'userManage') : join(ctx.data, 'rows.sqlite')
  const from = active ? incoming.sqlite || incoming.level : incoming.level
  const target = active ? local.sqlite || local.level : local.level
  const seqs = new Map(), heads = new Map()
  await snapshot(ctx, target, dirname(path), async isolated => {
    const adoptSqlite = kind === 'sqlite' && from?.kind !== 'sqlite' && isolated?.kind === 'sqlite'
    await rebuild(ctx, kind, path, async put => {
      const progress = new Map(), owners = new Set(), completed = new Set()
      const retain = (key, value) => {
        if (progress.size && (key.startsWith('historyItem:') || key.startsWith('history:'))) {
          const owner = /^history(?:Item)?:(?:user:)?(\d+):/.exec(key)
          if (owner) owners.add(owner[1])
        }
        return put(key, value)
      }
      for (const [source, keep, stores] of [[from, false, incoming], [isolated, true, local]]) {
        let imported = false, populated = false
        await scan(ctx, source, !keep, async (key, value) => {
          check(key !== 'meta:jsonRowsImporting', '用户管理 JSON 仍在导入，请完成导入再备份或还原')
          if (key === 'meta:jsonRowsImported') imported = !!JSON.parse(value)
          if (!key.startsWith('meta:')) populated = true
          if (ctx.live && key.startsWith(usersProgress)) {
            if (!keep) progress.set(key, value)
            else if (progress.has(key) && JSON.parse(value).status === 'completed') completed.add(key)
            return
          }
          if (observe(seqs, key, value)) {
            if (!keep || key.startsWith('historySeq:')) return
            if (key.startsWith('historyHead:')) { heads.set(key.slice(12), JSON.parse(value)); return }
          } else if (key === 'meta:import-id') {
            // Keep exactly one matching pair of SQLite import identifiers.
            if (kind !== 'sqlite' || source.kind !== 'sqlite' || keep !== adoptSqlite) return
          } else if (keep !== historyOnly(key) && !audit.test(key)) return
          await retain(key, value)
        })
        // An empty Level can predate the JSON. Mirror init's import decision
        // before adding our own high-water keys, which would mask that source.
        if (active && source && stores.json && !imported) {
          check(!populated || source.kind === 'level', '未导入的用户管理 SQLite 和旧 JSON 同时存在，无法确认历史来源')
          stores.importJson = !populated
        }
      }
      if (active) {
        await legacy(ctx, incoming, local, seqs, retain)
        if (incoming.json || local.json || kind === 'sqlite') {
          await put('meta:jsonRowsImported', '1')
          await put('meta:jsonRowsIndexes:1', '1')
        }
      }
      for (const [key, value] of progress) await put(key, restoredProgress(key, value, owners, completed))
      for (const [key, seq] of seqs) {
        ctx.signal?.throwIfAborted()
        await put('historySeq:' + key, String(seq))
        const head = heads.get(key)
        if (head) await put('historyHead:' + key, JSON.stringify({ ...head, seq }))
      }
    })
    if (kind === 'level' && isolated?.kind === 'level') {
      for (const name of await fs.readdir(isolated.path)) if (verification.test(name)) {
        await syncTree(join(isolated.path, name), ctx.signal)
        await fs.rename(join(isolated.path, name), join(path, name))
      }
      await sync(path)
    }
    if (adoptSqlite && await exists(join(dirname(isolated.path), marker))) {
      const file = join(ctx.data, marker)
      await fs.rename(join(dirname(isolated.path), marker), file)
      await sync(file)
      await sync(ctx.data)
    }
  })
}

async function users (ctx) {
  const incoming = await userStores(ctx.db, ctx.data)
  const local = ctx.live ? await userStores(ctx.live.db, ctx.live.data) : {}
  // When either installation has BOTH databases, reserve Level for the
  // inactive archive. Otherwise retain the package's active backend.
  const dormant = (incoming.sqlite && incoming.level) || (local.sqlite && local.level)
  const kind = dormant ? 'sqlite' : (incoming.sqlite || incoming.level || local.sqlite || local.level)?.kind
  if (!kind) await legacy(ctx, incoming, local, new Map())
  else await mergeUsers(ctx, kind, incoming, local, true)
  if (dormant) {
    await mergeUsers(ctx, 'level', { level: incoming.sqlite && incoming.level }, { level: local.sqlite && local.level }, false)
  }
  if (ctx.db && !incoming.level && !local.level && await exists(join(ctx.db, 'userManage'), true)) {
    for (const name of await fs.readdir(join(ctx.db, 'userManage'))) {
      if (verification.test(name)) await remove(join(ctx.db, 'userManage', name))
    }
  }
}

// The optional recall cache is shared with the welcome/audit store. Keep
// channel/direct entries and all actual audit, complaint and delivery rows.
const recallTables = [['messageIds', 'msg:'], ['localMessageIds', 'localmsg:']]
const chatIndex = row => row?.type === 'group' || row?.type === 'user'

// Match advancedWelcomeStore.compactChatAudit for old, not-yet-compacted
// deliveries. Pending approvals still need their business payload to settle.
function compactAudit (row) {
  if (!chatIndex(row) || row.kind !== 'chat-message' || (!row.history_saved && row.status !== 'rejected')) return row
  const receipt = { ...row }
  for (const key of ['payload', 'file_names', 'nickname', 'search_reply']) delete receipt[key]
  return receipt
}

async function welcomeStores (db, data) {
  const level = db && await levelPath(db, 'advancedWelcome')
  const file = data && join(data, 'advancedWelcome.json')
  const json = await exists(file) && JSON.parse(await fs.readFile(file, 'utf8'))
  check(json === false || (json && typeof json === 'object' && !Array.isArray(json)), '高级群欢迎 JSON 格式无效')
  return { level: level && { path: level, kind: 'level' }, json }
}

async function recall (ctx) {
  const incoming = await welcomeStores(ctx.db, ctx.welcome)
  const local = ctx.live ? await welcomeStores(ctx.live.db, ctx.live.welcome) : {}
  const json = incoming.json || (!incoming.level && local.json && {})
  async function localRows (source, put) {
    if (source.json) {
      for (const [table, prefix] of recallTables) {
        for (const [key, row] of Object.entries(source.json[table] || {})) {
          ctx.signal?.throwIfAborted()
          if (chatIndex(row)) await put(table, prefix, key, row)
        }
      }
    } else if (source.level) {
      await snapshot(ctx, source.level, json ? ctx.welcome : ctx.db, isolated => scan(ctx, isolated, false, async (key, value) => {
        for (const [table, prefix] of recallTables) if (key.startsWith(prefix)) {
          const row = JSON.parse(value)
          if (chatIndex(row)) await put(table, prefix, key.slice(prefix.length), row)
        }
      }))
    }
  }
  if (json) {
    for (const [key, row] of Object.entries(json.deliveryAudits || {})) json.deliveryAudits[key] = compactAudit(row)
    for (const [table] of recallTables) {
      json[table] = Object.fromEntries(Object.entries(json[table] || {}).filter(([, row]) => !chatIndex(row)))
    }
    await localRows(local, (table, prefix, key, row) => {
      Object.defineProperty(json[table], key, { value: row, enumerable: true, configurable: true })
    })
    await fs.mkdir(ctx.welcome, directory)
    const file = join(ctx.welcome, 'advancedWelcome.json')
    await fs.writeFile(file, JSON.stringify(json), { mode: 0o600, signal: ctx.signal })
    await sync(file)
    await sync(ctx.welcome)
  }
  if (incoming.level || (local.level && (!json || local.json))) {
    await rebuild(ctx, 'level', join(ctx.db, 'advancedWelcome'), async put => {
      await scan(ctx, incoming.level, false, async (key, value) => {
        if (recallTables.some(([, prefix]) => key.startsWith(prefix)) && chatIndex(JSON.parse(value))) return
        if (key.startsWith('deliveryAudit:')) {
          const row = JSON.parse(value), receipt = compactAudit(row)
          if (receipt !== row) value = JSON.stringify(receipt)
        }
        await put(key, value)
      })
      await localRows(json ? { level: local.json && local.level } : local,
        (table, prefix, key, row) => put(prefix + key, JSON.stringify(row)))
    })
  }
}

async function validateDirectory (path) {
  for (let cursor = path; ; cursor = dirname(cursor)) {
    if (await exists(cursor, true)) {
      check(await fs.realpath(cursor) === cursor, '历史备份路径含有目录链接')
      return
    }
    check(cursor !== dirname(cursor), '找不到历史存储父目录')
  }
}

async function transform ({ root, signal, Level }, paths) {
  signal?.throwIfAborted()
  const ctx = { signal, Level, live: paths && {} }
  const owners = { db: dbRoot, data: userRoot, welcome: welcomeRoot }
  const protectedPaths = paths && [...paths.values()].flatMap(({ live, old }) => [live, old]).filter(Boolean).map(path => resolve(path))
  const overlaps = (a, b) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep)
  const staged = []
  for (const [name, owner] of Object.entries(owners)) {
    const live = resolve(root, owner)
    if (paths) {
      const entry = paths.get(owner)
      if (!entry) {
        check(!await stat(live), '还原事务缺少历史存储路径')
        continue
      }
      check(resolve(entry.live) === live, '还原事务与框架根目录不符')
      ctx.live[name] = live
      await validateDirectory(live)
      const next = resolve(entry.next)
      check(![...protectedPaths, ...staged].some(other => overlaps(next, other)), '历史暂存路径冲突')
      staged.push(next)
      ctx[name] = next
    } else ctx[name] = live
    await validateDirectory(ctx[name])
  }
  // Only copied trees can be changed. Do not copy the target's temporary
  // export jobs into an archive or into the incoming transaction.
  if (ctx.db) await remove(join(ctx.db, 'history-export'))
  for (const [folder, base] of [[ctx.data, 'userManage'], [ctx.welcome, 'advancedWelcome']]) {
    if (await exists(folder, true)) for (const name of await fs.readdir(folder)) {
      if (name.startsWith(base + '.json.') && /^\d+\.\d+\.\d+\.tmp$/.test(name.slice(base.length + 6))) await remove(join(folder, name))
    }
  }
  await users(ctx)
  await recall(ctx)
  signal?.throwIfAborted()
}

/** root is a disposable, closed copy of the complete whitelist. */
export async function stripHistory ({ root, signal, Level }) {
  await transform({ root, signal, Level })
}

/** Before the files phase of fullBackup's journal. Only write below next. */
export async function preserveHistory ({ root, paths, signal, Level }) {
  check(paths instanceof Map, '缺少还原暂存路径')
  await transform({ root, signal, Level }, paths)
}
