import * as zlib from 'node:zlib'
import { promisify } from 'node:util'
import { setImmediate } from 'node:timers/promises'

export const maxZipBytes = 64 * 1024 * 1024
const maxCsvBytes = 128 * 1024 * 1024
const maxRows = 1_000_000
const inflate = promisify(zlib.inflateRaw)
const headers = {
  group: 'group_openid,union_group_openid,join_time',
  friend: 'openid,union_openid,add_time'
}

// Node versions before zlib.crc32 use the same ZIP CRC polynomial.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value
})
function checksum (bytes) {
  if (zlib.crc32) return zlib.crc32(bytes)
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8)
  return (~crc) >>> 0
}

function check (valid) {
  if (!valid) throw Error('官方 ZIP 结构错误、分片缺失或格式不支持')
}

// Read the directory first. With bit 3 set the local header can contain
// zero sizes, and the optional descriptor signature can occur in the data.
function directory (zip) {
  const u16 = offset => zip.readUInt16LE(offset)
  const u32 = offset => zip.readUInt32LE(offset)
  let end = zip.length - 22
  const min = Math.max(0, end - 65535)
  while (end >= min && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== zip.length)) end--
  check(end >= min && u32(end + 4) === 0)
  const count = u16(end + 10), start = u32(end + 16)
  check(count > 0 && count <= 4096 && u16(end + 8) === count && start + u32(end + 12) === end)
  let pos = start, total = 0
  const parts = []
  for (let i = 0; i < count; i++) {
    check(pos + 46 <= end && u32(pos) === 0x02014b50 && u16(pos + 34) === 0)
    const flags = u16(pos + 8), method = u16(pos + 10)
    const crc = u32(pos + 16), size = u32(pos + 20), plain = u32(pos + 24)
    const length = u16(pos + 28), local = u32(pos + 42)
    const next = pos + 46 + length + u16(pos + 30) + u16(pos + 32)
    check(next <= end && (flags & ~0x080e) === 0 && (method === 0 || method === 8))
    const name = zip.subarray(pos + 46, pos + 46 + length)
    const match = /^part_([1-9]\d{0,3})\.csv$/.exec(name.toString('utf8'))
    check(match && Number(match[1]) <= count)
    total += plain
    if (total > maxCsvBytes) throw Error('官方 ZIP 解压大小超限')
    check(plain > 0 && size > 0 && local + 30 <= start && u32(local) === 0x04034b50)
    check(u16(local + 6) === flags && u16(local + 8) === method && u16(local + 26) === length)
    check(zip.subarray(local + 30, local + 30 + length).equals(name))
    const data = local + 30 + length + u16(local + 28)
    check(data + size <= start)
    const descriptor = Boolean(flags & 8)
    for (const [j, value] of [crc, size, plain].entries()) {
      const field = u32(local + 14 + j * 4)
      check(field === value || (descriptor && field === 0))
    }
    parts.push({ index: Number(match[1]), local, data, size, plain, crc, method, descriptor })
    pos = next
  }
  check(pos === end)
  parts.sort((a, b) => a.local - b.local)
  check(parts[0].local === 0)
  for (const [i, part] of parts.entries()) {
    const next = parts[i + 1]?.local ?? start
    let tail = part.data + part.size
    if (part.descriptor) {
      if (next - tail === 16 && u32(tail) === 0x08074b50) tail += 4
      check(next - tail === 12 && u32(tail) === part.crc && u32(tail + 4) === part.size && u32(tail + 8) === part.plain)
    } else check(tail === next)
  }
  parts.sort((a, b) => a.index - b.index)
  check(parts.every((part, i) => part.index === i + 1))
  return parts
}

async function extract (zip, part) {
  let bytes = zip.subarray(part.data, part.data + part.size)
  if (part.method === 8) {
    const result = await inflate(bytes, { maxOutputLength: part.plain, info: true })
      .catch(() => { throw Error('官方 ZIP 解压失败') })
    check(result.engine.bytesWritten === part.size)
    bytes = result.buffer
  }
  check(bytes.length === part.plain)
  if (checksum(bytes) !== part.crc) throw Error('官方 ZIP 分片 CRC 校验失败')
  return bytes
}

function seconds (value) {
  if (!value) return 0
  if (/^\d{1,10}$/.test(value)) return Number(value)
  if (/^\d{13}$/.test(value)) return Math.floor(Number(value) / 1000)
  // Interpret a wall time without an explicit offset as China standard time.
  const match = /^(\d{4}-\d\d-\d\d)[ T]([0-2]\d:[0-5]\d:[0-5]\d(?:\.\d+)?)(Z|[+-]\d\d:\d\d)?$/.exec(value)
  if (match && Number(match[2].slice(0, 2)) < 24) {
    const time = Date.parse(`${match[1]}T${match[2]}${match[3] || '+08:00'}`)
    if (time >= 0 && time < 1e13 && new Date(match[1]).toISOString().slice(0, 10) === match[1]) return Math.floor(time / 1000)
  }
  throw Error('官方 CSV 时间格式错误')
}

function columns (line) {
  const fields = line.split(',')
  if (fields.length !== 3) throw Error('官方 CSV 列数错误')
  return fields.map(field => field.trim().replace(/^"([^"]*)"$/, '$1'))
}

export async function parseRelationZip (zip, kind, current) {
  if (!Object.hasOwn(headers, kind)) throw Error('官方导入类型错误')
  if (zip.length > maxZipBytes) throw Error('官方 ZIP 文件大小超限')
  const records = new Map(), decoder = new TextDecoder('utf-8', { fatal: true })
  let count = 0, lines = 0
  for (const part of directory(zip)) {
    if (!current()) throw Error('机器人账号已切换')
    const bytes = await extract(zip, part)
    let header = false, start = 0
    while (start < bytes.length) {
      if (++lines % 8192 === 0) {
        await setImmediate()
        if (!current()) throw Error('机器人账号已切换')
      }
      const lf = bytes.indexOf(10, start), end = lf < 0 ? bytes.length : lf
      if (end - start > 4096) throw Error('官方 CSV 行过长')
      const line = decoder.decode(bytes.subarray(start, end)).trim()
      start = end + 1
      if (!line) continue
      const fields = columns(line)
      if (!header) {
        if (fields.join(',') !== headers[kind]) throw Error('官方 CSV 表头与导入类型不符')
        header = true
        continue
      }
      if (++count > maxRows) throw Error('官方 CSV 记录数超限')
      const [id, , rawTime] = fields
      if (!/^[\da-f]{32}$/i.test(id)) throw Error('官方 CSV OpenID 格式错误')
      const time = seconds(rawTime), key = id.toUpperCase(), existing = records.get(key)
      if (!existing) records.set(key, { id, time })
      else if (!existing.time) existing.time = time
    }
    if (!header) throw Error('官方 CSV 缺少表头')
  }
  if (!current()) throw Error('机器人账号已切换')
  return { [kind]: [...records.values()], duplicates: count - records.size }
}
