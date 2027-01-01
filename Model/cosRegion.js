// Both the multipart and official image PUTs passed for these regions.
export const cosRegions = Object.freeze({
  广州: 'ap-guangzhou', 上海: 'ap-shanghai', 北京: 'ap-beijing', 南京: 'ap-nanjing',
  成都: 'ap-chengdu', 重庆: 'ap-chongqing', 北京一区: 'ap-beijing-1', 中国香港: 'ap-hongkong',
  新加坡: 'ap-singapore', 雅加达: 'ap-jakarta', 首尔: 'ap-seoul', 曼谷: 'ap-bangkok',
  东京: 'ap-tokyo', 利雅得: 'me-saudi-arabia', 硅谷: 'na-siliconvalley', 弗吉尼亚: 'na-ashburn',
  圣保罗: 'sa-saopaulo', 法兰克福: 'eu-frankfurt'
})

export function parseCosRegion (value) {
  if (value === false || value === '关闭' || value === '清空') return false
  if (value === '默认') return cosRegions.广州
  if (typeof value !== 'string') return
  if (Object.hasOwn(cosRegions, value)) return cosRegions[value]
  const code = value.toLowerCase()
  if (Object.values(cosRegions).includes(code)) return code
}

export function cosRegionLabel (value) {
  const code = parseCosRegion(value) ?? cosRegions.广州
  if (!code) return '未选择地区（使用原始地址）'
  const name = Object.keys(cosRegions).find(name => cosRegions[name] === code)
  return `${name}（${code}）`
}

// Only keep fixed labels on the owning runtime. Signed URLs and errors must
// never be retained for display or persisted with the bot's settings.
const recent = new WeakMap()
export function lastCosUpload (runtime) {
  return recent.get(runtime)
}

function regionalTarget (url, code) {
  // Replace the authority alone. Re-serializing a URL can alter signed bytes.
  const match = /^(https:\/\/)((?:[a-z0-9-]+\.)?cos\.)accelerate(\.myqcloud\.com)(?=[/?]|$)/i.exec(url)
  if (!match) return
  return { url: match[1] + match[2] + code + match[3] + url.slice(match[0].length), host: match[0].slice(match[1].length) }
}

function expired (url, deadline) {
  const params = new URL(url).searchParams
  const end = params.get('q-sign-time')?.split(';')[1] || params.get('Expires')
  return Date.now() >= deadline || (end && /^\d+$/.test(end) && Date.now() >= Number(end) * 1000)
}

export function cosUploadDeadline (plan, start) {
  const ttl = Number(plan?.expires_in), end = Number(plan?.expires_at)
  return Math.min(ttl > 0 ? start + ttl * 1000 : Infinity, end > 0 ? end * 1000 : Infinity)
}

// One instance per file. Only the PUT callback can be replayed. Confirmation,
// merging and sending are deliberately outside this boundary.
export class CosUpload {
  constructor (region, runtime, kind, validate) {
    this.region = parseCosRegion(region) ?? cosRegions.广州
    this.runtime = runtime
    this.kind = kind
    this.validate = validate
  }

  remember (method) {
    if (this.runtime) recent.set(this.runtime, { method: `${this.kind} · ${method}`, reason: this.reason || '无' })
  }

  async put (url, send, deadline = Infinity, timeout = 45000) {
    const target = this.region && !this.reason && regionalTarget(url, this.region)
    if (target) {
      const signal = AbortSignal.timeout(timeout)
      try {
        const result = await send(target.url, { host: target.host, timeout, signal })
        this.remember(`地区上传 ${cosRegionLabel(this.region)}`)
        return result
      } catch (error) {
        this.validate?.()
        if (error?.name === 'QQBotUploadUnconfirmedError' || expired(url, deadline)) throw error
        if (!signal.aborted && (error?.name === 'AbortError' || error?.code === 'ERR_CANCELED' || error?.__CANCEL__)) throw error
        const timedOut = signal.aborted || error?.name === 'TimeoutError' || ['ETIMEDOUT', 'ECONNABORTED'].includes(error?.code)
        const reason = timedOut ? '地区上传超时' : error?.code === 'QQBOT_MEDIA_ETAG' ? 'ETag 校验失败' : '地区上传失败'
        this.reason = `${cosRegionLabel(this.region)} ${reason}`
      }
    }
    this.remember(this.reason ? '回退原始地址' : '原始地址')
    return send(url)
  }
}
