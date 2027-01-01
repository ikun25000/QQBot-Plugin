import { stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

export const audioSizeLimit = 50 * 1024 * 1024
export const audioSizeNotice = new URL('../resources/audio/cannot-send.wav', import.meta.url)

export function checkAudioSize (bytes) {
  if (bytes > audioSizeLimit) {
    throw Object.assign(new Error('音频超过 50 MiB 限制'), { code: 'QQBOT_AUDIO_TOO_LARGE' })
  }
}

export function localMediaPath (file) {
  if (typeof file !== 'string') return file instanceof URL && file.protocol === 'file:' ? fileURLToPath(file) : file
  if (!/^file:/i.test(file)) return file
  // The framework also prefixes absolute filenames verbatim with file://.
  // Only probe ambiguous strings. URL objects always have URL semantics.
  if (file.startsWith('file://') && /[%?#]/.test(file)) {
    const literal = file.slice(7)
    if (isAbsolute(literal) && existsSync(literal)) return literal
  }
  return fileURLToPath(file)
}

export async function checkLocalAudioSize (file) {
  file = localMediaPath(file)
  if (typeof file !== 'string') { checkAudioSize(file?.byteLength); return }
  if (/^https?:\/\//i.test(file)) return
  if (file.startsWith('base64://')) {
    const base64 = file.slice(9).split('=', 1)[0].replace(/[^\w+/-]/g, '')
    checkAudioSize(Math.floor(base64.length * 3 / 4))
    return
  }
  const info = await stat(file).catch(error => {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
  })
  checkAudioSize(info?.size)
}

export async function readLimitedAudioResponse (response) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    checkAudioSize(size)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export async function downloadLimitedAudio (url, fetcher = fetch) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(30000) })
  try {
    if (!response.ok) throw Object.assign(new Error(`下载网络文件失败（HTTP ${response.status}）`), { status: response.status })
    checkAudioSize(Number(response.headers?.get('content-length')))
  } catch (error) {
    void response.body?.cancel().catch(() => {})
    throw error
  }
  return readLimitedAudioResponse(response)
}

// Limit simultaneous PCM buffers and Silk encoder allocations across Bots.
let conversions = 0
let lastConversion = Promise.resolve()
export async function queueSilkConversion (work) {
  if (conversions >= 5) throw new Error('Silk 转码队列已满')
  conversions++
  const conversion = lastConversion.then(work)
  lastConversion = conversion.catch(() => {})
  try { return await conversion } finally { conversions-- }
}
