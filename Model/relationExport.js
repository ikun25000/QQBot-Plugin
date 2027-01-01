import { constants, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { maxZipBytes, parseRelationZip } from './relationZip.js'

const official = /^https:\/\/qqbot-batchsend-1251316161\.cos\.ap-guangzhou\.myqcloud\.com\/formal\/mass_send\/relation_export\/(\d+)\/([\w-]+)\/export\.zip\?[^#\s\\\x00-\x1f]+$/

function checkSize (size) {
  if (size > maxZipBytes) throw Error('官方 ZIP 文件大小超限')
}

async function collect (stream, ctx) {
  const chunks = []
  let length = 0
  for await (const chunk of stream) {
    if (!ctx.current()) throw Error('机器人账号已切换')
    length += chunk.length
    checkSize(length)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

async function download (ctx, url) {
  const match = official.exec(url)
  if (!match) throw Error('请提供完整的官方正式环境签名链接')
  if (ctx.sandbox !== false || match[1] !== String(ctx.appid)) throw Error('链接的 AppID 或环境与当前机器人不符，请检查是否选错机器人')
  const window = new URL(url).searchParams.get('q-sign-time')
  if (window !== null) {
    const seconds = Math.floor(Date.now() / 1000)
    const [, start, end] = /^(\d+);(\d+)$/.exec(window) || []
    if (!start || seconds < Number(start) || seconds >= Number(end)) throw Error('链接不在签名有效期内，请重新复制官方链接')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'error', signal: controller.signal })
    if (response.status !== 200 || !response.body || response.redirected) throw Error()
    checkSize(Number(response.headers.get('content-length')))
    return await collect(response.body, ctx)
  } catch {
    // Transport errors can contain the signed URL or response text.
    if (!ctx.current()) throw Error('机器人账号已切换')
    throw Error('官方 ZIP 下载失败，请检查链接有效期、网络和文件大小')
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

async function local (ctx, name) {
  if (!isAbsolute(ctx.root) || !/^[^/\\:\x00-\x1f\x7f]+\.zip$/i.test(name)) throw Error('请提供官方 ZIP 纯文件名')
  const dir = resolve(ctx.root, 'import', 'official')
  try {
    if (await realpath(dir) !== dir) throw Error()
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw Error()
      checkSize(stat.size)
      return await collect(file.createReadStream({ autoClose: false }), ctx)
    } finally { await file.close() }
  } catch {
    if (!ctx.current()) throw Error('机器人账号已切换')
    throw Error('无法读取官方 ZIP，请检查 import/official 下的文件名和大小')
  }
}

export async function readOfficial (ctx, kind, source) {
  if (!['group', 'friend'].includes(kind)) throw Error('官方导入类型错误')
  if (!ctx.current()) throw Error('机器人账号已切换')
  if (typeof source !== 'string' || !source) throw Error('请提供官方链接或 ZIP 文件名')
  const zip = source.includes(':') ? await download(ctx, source) : await local(ctx, source)
  return parseRelationZip(zip, kind, () => ctx.current())
}
