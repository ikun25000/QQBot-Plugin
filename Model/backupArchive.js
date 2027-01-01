import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import * as zlib from 'node:zlib'

const maxBytes = 256 * 1024 * 1024
const maxLine = 1024 * 1024
const hasZstd = typeof zlib.createZstdCompress === 'function' && typeof zlib.createZstdDecompress === 'function'
const suffix = hasZstd ? '.qbr.zst' : '.qbr.gz'
const stores = ['manual', 'automatic']
const kinds = ['group', 'friend']

function current (ctx) {
  if (!ctx.current()) throw Error('机器人账号已切换')
}

function account (ctx) {
  current(ctx)
  const id = String(ctx.id), appid = String(ctx.appid), sandbox = ctx.sandbox
  if (!isAbsolute(ctx.root) || !ctx.id || !ctx.appid || !/^[\w-]+$/.test(id) || !/^[\w-]+$/.test(appid) ||
      typeof sandbox !== 'boolean' || typeof ctx.scope !== 'string' || !ctx.scope) throw Error('关系备份账号信息无效')
  return { id, appid, sandbox, scope: ctx.scope }
}

function prefix ({ id, appid, sandbox }) {
  return `QQBot-Relation-${appid}-${sandbox ? 'sandbox' : 'formal'}-${id}-`
}

function fileInfo (ctx, name) {
  const start = prefix(ctx)
  if (typeof name !== 'string' || !name.startsWith(start)) return
  const match = /^(group|friend|all)-(\d{13})-[a-f\d-]{36}\.qbr\.(zst|gz)$/.exec(name.slice(start.length))
  if (match) return { kind: match[1], createdAt: Number(match[2]) }
}

// Only create directories on save. Never follow a link inside the backup tree.
async function directory (ctx, store, create = false) {
  const { id, appid, sandbox } = account(ctx)
  const parts = store === 'external' ? ['import', 'relation']
    : ['relation', appid, sandbox ? 'sandbox' : 'formal', id, store]
  let dir = resolve(ctx.root)
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const part of ['', ...parts]) {
    dir = join(dir, part)
    if (create && part) await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await lstat(dir)).isDirectory()) throw Error('关系备份目录无效')
  }
  return dir
}

export async function listRelations (ctx, external = false) {
  const found = new Map()
  for (const store of external ? ['external'] : stores) {
    try {
      const entries = await readdir(await directory(ctx, store), { withFileTypes: true })
      for (const entry of entries) {
        const info = fileInfo(ctx, entry.name)
        if (info && entry.isFile()) found.set(entry.name, info.createdAt)
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  current(ctx)
  return [...found.keys()].sort((a, b) => found.get(b) - found.get(a) || b.localeCompare(a))
}

export async function relationPath (ctx, name, external = false) {
  account(ctx)
  if (!fileInfo(ctx, name)) throw Error('关系备份文件名、账号或环境不符')
  for (const store of external ? ['external'] : stores) {
    try {
      const file = join(await directory(ctx, store), name)
      const stat = await lstat(file)
      if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw Error('关系备份文件无效或过大')
      current(ctx)
      return file
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  throw Error('找不到指定的关系备份')
}

function selected (kind) {
  if (kind === 'all') return [...kinds]
  if (!kinds.includes(kind)) throw Error('关系备份类型无效')
  return [kind]
}

function checkRow (row) {
  if (typeof row?.id !== 'string' || !/^[a-f\d]{32}$/i.test(row.id) ||
      !Number.isSafeInteger(row.time) || row.time < 0 || row.time > 9999999999) throw Error('关系备份记录无效')
}

function check (ok) {
  if (!ok) throw Error('关系备份格式或摘要校验失败')
}

// QBR v1: a header with row counts, then group and/or friend rows, then
// SHA-256 over all preceding UTF-8 bytes including their line terminators.
function * encode (ctx, header, snapshot, hash) {
  let batch = '', total = 0
  function append (value) {
    const line = JSON.stringify(value) + '\n'
    const length = Buffer.byteLength(line)
    total += length
    check(length <= maxLine && total + 65 <= maxBytes)
    batch += line
  }
  append(header)
  for (const key of selected(header.kind)) {
    for (const row of snapshot[key]) {
      checkRow(row)
      append(row)
      if (batch.length >= 65536) {
        current(ctx)
        hash.update(batch)
        yield batch
        batch = ''
      }
    }
  }
  hash.update(batch)
  yield batch + hash.copy().digest('hex') + '\n'
}

function parse (line) {
  try { return JSON.parse(line) } catch { throw Error('关系备份格式错误') }
}

async function decode (ctx, file, info, zstd, expected) {
  if (zstd && !hasZstd) throw Error('当前 Node.js 不支持 Zstd 解压，请升级后重试')
  const owner = account(ctx), hash = createHash('sha256')
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const keys = selected(info.kind)
  let snapshot, remaining, total = 0, tail = '', digest
  function consume (line) {
    check(!digest && line && Buffer.byteLength(line) + 1 <= maxLine)
    if (remaining && !keys.length) {
      digest = hash.digest('hex')
      check(line === digest && (!expected || digest === expected))
      return
    }
    hash.update(line + '\n')
    const value = parse(line)
    if (!remaining) {
      check(value?.version === 1 && value.kind === info.kind && value.createdAt === info.createdAt)
      if (Object.keys(owner).some(key => owner[key] !== value.owner?.[key])) throw Error('关系备份账号、AppID 或环境不符')
      const { counts, metadata } = value
      check(metadata && typeof metadata === 'object' && !Array.isArray(metadata) && !kinds.some(k => Object.hasOwn(metadata, k)))
      check(counts && Object.keys(counts).length === keys.length)
      snapshot = metadata
      remaining = counts
      for (const key of keys) {
        check(Number.isSafeInteger(counts[key]) && counts[key] >= 0)
        snapshot[key] = []
      }
    } else {
      checkRow(value)
      const key = keys[0]
      if (!expected) snapshot[key].push(value)
      remaining[key]--
    }
    while (keys.length && !remaining[keys[0]]) keys.shift()
  }
  const unpack = zstd ? zlib.createZstdDecompress() : zlib.createGunzip()
  const input = createReadStream(file, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })
  await pipeline(input, unpack, async stream => {
    for await (const chunk of stream) {
      current(ctx)
      total += chunk.length
      check(total <= maxBytes)
      const lines = (tail + decoder.decode(chunk, { stream: true })).split('\n')
      tail = lines.pop()
      check(tail.length <= maxLine)
      for (const line of lines) consume(line)
    }
    check(digest && !tail && !decoder.decode())
  })
  current(ctx)
  return { ...info, snapshot }
}

export async function readRelation (ctx, name, external = false) {
  const file = await relationPath(ctx, name, external)
  return decode(ctx, file, fileInfo(ctx, name), name.endsWith('.zst'))
}

export async function saveRelation (ctx, kind, snapshot, automatic = false) {
  const owner = account(ctx), keys = selected(kind)
  check(snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot))
  const metadata = { ...snapshot }, counts = {}
  for (const key of kinds) {
    if (keys.includes(key)) {
      check(Array.isArray(snapshot[key]))
      counts[key] = snapshot[key].length
      delete metadata[key]
    } else check(!Object.hasOwn(metadata, key))
  }
  const dir = await directory(ctx, automatic ? 'automatic' : 'manual', true)
  current(ctx)
  const createdAt = Date.now(), info = { kind, createdAt }
  const name = `${prefix(owner)}${kind}-${createdAt}-${randomUUID()}${suffix}`
  const file = join(dir, name), temp = file + '.tmp'
  const hash = createHash('sha256'), header = { version: 1, owner, ...info, counts, metadata }
  const compress = hasZstd ? zlib.createZstdCompress() : zlib.createGzip()
  const output = createWriteStream(temp, { flags: 'wx', mode: 0o600, flush: true })
  // Wait for exclusive creation before the generator can fail on its first row.
  await once(output, 'open')
  try {
    await pipeline(encode(ctx, header, snapshot, hash), compress, output)
    check(output.bytesWritten <= maxBytes)
    await decode(ctx, temp, info, hasZstd, hash.digest('hex'))
    current(ctx)
    // Parallel saves never share a staging file. Publish without replacing a backup.
    await link(temp, file)
    if (process.platform !== 'win32') {
      const handle = await open(dir, 'r')
      try { await handle.sync() } finally { await handle.close() }
    }
    return name
  } finally { await unlink(temp) }
}
