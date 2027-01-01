import { createHash } from 'node:crypto'
import { privateErrorContext } from './errorLog.js'
import { CosUpload } from './cosRegion.js'
import { confirmedQQBotData, confirmedQQBotMutation, isFinalQQBotError } from './officialAck.js'

export const MEDIA_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const MEDIA_IMAGE_TTL = 7776000
export const mediaErrorCode = error => Number(error?.response?.data?.err_code) || Number(error?.response?.data?.code) || Number(error?.code) || 0
export const mediaErrorText = error => `code=${mediaErrorCode(error)} ${error?.response?.data?.message || error?.message || '未知错误'}`.replace(/https?:\/\/\S+/g, '[URL]')

export function detectMediaImageType (buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { ext: 'png', mime: 'image/png' }
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return { ext: 'jpg', mime: 'image/jpeg' }
  if (/^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) return { ext: 'gif', mime: 'image/gif' }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' }
  return null
}

function normalizePreviewUrl (value) {
  if (!value) return ''
  try {
    const url = new URL(String(value))
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return ''
    return url.toString()
  } catch { return '' }
}

export function normalizeMediaImage (image) {
  if (!image?.image_id || !String(image.url || '').startsWith('qqbot-media://image/v1/')) throw new Error('官方素材响应缺少有效图片 ID 或引用')
  const previewUrl = normalizePreviewUrl(image.preview_url)
  const expiry = typeof image.expires_at === 'string' && /^\d+$/.test(image.expires_at) ? Number(image.expires_at) : image.expires_at
  return {
    image_id: String(image.image_id), url: image.url, file_name: String(image.file_name || ''),
    created_at: Number(image.created_at) || 0, expires_at: Number.isSafeInteger(expiry) && expiry > 0 ? expiry : 0,
    ...(previewUrl ? { preview_url: previewUrl } : {})
  }
}

// Tokens and COS signatures stay in memory. Never send the bot Authorization to COS.
export class MediaImageApi {
  constructor ({ transport, getToken, validate = () => {}, apiTimeout = 10000, uploadTimeout = 45000, region, runtime }) {
    Object.assign(this, { transport, getToken, validate, apiTimeout, uploadTimeout, region, runtime })
  }

  async request (method, path, data, beforeDispatch) {
    this.validate()
    const signal = AbortSignal.timeout(this.apiTimeout)
    let stop
    try {
      const token = await Promise.race([
        Promise.resolve().then(() => this.getToken(signal)),
        new Promise((resolve, reject) => {
          stop = () => reject(new Error('官方素材获取凭据超时'))
          signal.addEventListener('abort', stop, { once: true })
        })
      ])
      const check = () => { this.validate(); beforeDispatch?.() }
      check()
      const response = await this.transport({
        method, url: `https://api.bot.qq.com${path}`, data, signal, timeout: this.apiTimeout,
        maxRedirects: 0, headers: { Authorization: `QQBot ${token}`, 'Content-Type': 'application/json' }
      }, check)
      if (method === 'GET') this.validate()
      if (method === 'DELETE') {
        if (!confirmedQQBotMutation(response)) throw Object.assign(new Error('官方素材删除结果未确认'), { response })
      } else if (!confirmedQQBotData(response, method === 'POST')) {
        throw Object.assign(new Error('官方素材接口失败'), { response })
      }
      return response.data
    } finally {
      if (stop) signal.removeEventListener('abort', stop)
    }
  }

  async list () {
    const images = [], seen = new Set(), ids = new Set()
    let cursor = '', total
    for (let page = 0; page < 100; page++) {
      const body = await this.request('GET', `/v2/media-images${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
      const value = body?.total
      const reported = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : NaN
      if (!Array.isArray(body?.images) || !Number.isSafeInteger(reported) || reported < 0 ||
          (body.next_cursor != null && typeof body.next_cursor !== 'string')) throw new Error('官方素材列表响应无效')
      if (total !== undefined && reported !== total) throw new Error('官方素材列表分页总数发生变化，请重新获取')
      for (const entry of body.images) {
        const image = normalizeMediaImage(entry)
        if (ids.has(image.image_id)) throw new Error('官方素材列表包含重复素材')
        ids.add(image.image_id)
        images.push(image)
      }
      total = reported
      cursor = body.next_cursor || ''
      if (!cursor) {
        if (images.length !== total) throw new Error('官方素材列表不完整，请重新获取')
        return { images, total }
      }
      if (seen.has(cursor)) throw new Error('官方素材列表游标重复')
      seen.add(cursor)
    }
    throw new Error('官方素材列表超过分页上限')
  }

  prepare (buffer, fileName, type) {
    return this.request('POST', '/v2/media-images/prepare', {
      file_name: fileName, file_size: buffer.length, content_type: type.mime,
      md5: createHash('md5').update(buffer).digest('hex'), sha1: createHash('sha1').update(buffer).digest('hex')
    })
  }

  async put (url, buffer, mime, deadline) {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.myqcloud.com') || parsed.username || parsed.password) throw new Error('官方素材预签名上传地址无效')
    const upload = new CosUpload(this.region, this.runtime, '官方图片素材', this.validate)
    const md5 = createHash('md5').update(buffer).digest('hex')
    return upload.put(url, async (target, regional) => {
      this.validate()
      const response = await this.transport({
        method: 'PUT', url: target, data: buffer, timeout: this.uploadTimeout,
        signal: regional?.signal || AbortSignal.timeout(this.uploadTimeout),
        maxRedirects: 0, maxBodyLength: Infinity,
        headers: { 'Content-Type': mime, 'Content-Length': String(buffer.length), ...(regional && { Host: regional.host }) }
      }, () => this.validate())
      this.validate()
      const etag = String(response.headers?.etag || response.headers?.get?.('etag') || '').replace(/^"|"$/g, '')
      if (response.status !== 200 || etag.toLowerCase() !== md5) throw Object.assign(new Error('官方素材上传 ETag 校验失败'), { code: 'QQBOT_MEDIA_ETAG' })
      return etag
    }, deadline, this.uploadTimeout)
  }

  async complete (uploadId, md5) {
    const body = await this.request('POST', '/v2/media-images/complete', { upload_id: uploadId, md5 })
    const image = normalizeMediaImage(body)
    if (body.expires_at !== undefined && (!Number.isSafeInteger(image.expires_at) || image.expires_at <= 0)) throw new Error('官方素材到期时间无效')
    return { ...image, ttl: body.ttl === undefined ? MEDIA_IMAGE_TTL : Number(body.ttl) }
  }

  async delete (imageId, beforeDispatch) {
    try { await this.request('DELETE', `/v2/media-images/${encodeURIComponent(imageId)}/delete`, undefined, beforeDispatch) } catch (error) {
      if (!isFinalQQBotError(privateErrorContext(error).response, 40035008)) throw error
    }
  }
}
