import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { detectMediaImageType, MEDIA_IMAGE_MAX_BYTES, MEDIA_IMAGE_TTL, mediaErrorText } from './mediaImageApi.js'
import { isQQBotExplicitSendRejection } from './passiveReplies.js'
import { cosUploadDeadline } from './cosRegion.js'

const DAY = 86400000
const reusableImage = (image, now) => Number.isSafeInteger(image.expires_at) && image.expires_at * 1000 > now + 60000
const expiredImage = (image, now) => Number.isSafeInteger(image.expires_at) && image.expires_at > 0 && image.expires_at * 1000 <= now
export const MEDIA_IMAGE_PRESSURE_THRESHOLD = 90
export const MEDIA_IMAGE_PRESSURE_TARGET = 70
export const MEDIA_IMAGE_HARD_LIMIT = 100
export const MEDIA_IMAGE_LIST_COOLDOWN_MS = 5000
export const MEDIA_IMAGE_DEFAULTS = Object.freeze({ provider: 'official', autoCleanup: true, retentionDays: 3, quotaPolicy: 'cleanup' })
export function mediaImageSettings (value = {}) {
  return {
    provider: value.provider === 'ci' ? 'ci' : 'official', autoCleanup: value.autoCleanup !== false,
    retentionDays: Math.max(1, Math.min(90, Number(value.retentionDays) || 3)),
    quotaPolicy: value.quotaPolicy === 'ci' ? 'ci' : 'cleanup'
  }
}

export class MediaImageQuotaError extends Error {
  constructor (total) {
    super(`官方素材已满（${total}/${MEDIA_IMAGE_HARD_LIMIT}）`)
    this.name = 'MediaImageQuotaError'
    this.code = 'QQBOT_MEDIA_QUOTA_FULL'
    this.total = total
  }
}

function storedImage (image) {
  const { preview_url, ...rest } = image
  return rest
}

export function mediaImageReferences (payload, { includeCode = false } = {}) {
  const urls = new Set(), seen = new WeakSet()
  const visit = value => {
    if (typeof value === 'string') {
      if (!value.includes('qqbot-media://image/v1/')) return
      // History pages quote the original Markdown verbatim. Count only references
      // outside their code blocks, including when a packet also sends a real image.
      const text = includeCode ? value : value.replace(/```[\s\S]*?```/g, ' ')
      for (const url of text.match(/qqbot-media:\/\/image\/v1\/[^\s<>"'`()[\]{}\\,;，。；、（）]+/g) || []) urls.add(url)
    } else if (value && typeof value === 'object' && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer) && !seen.has(value)) {
      seen.add(value)
      for (const item of Object.values(value)) visit(item)
    }
  }
  visit(payload)
  return urls
}

export class MediaImageManager {
  constructor ({ store, context, settings, region, customLoaded, ciUpload, pinned = () => '', now = Date.now, log = () => {} }) {
    Object.assign(this, { store, context, settings, region, customLoaded, ciUpload, pinned, now, log })
    this.queues = new Map()
    this.usageBatches = new Map()
    this.waiters = new Map()
    this.uploads = new Map()
    this.leases = new Map()
    this.references = new Set()
    this.sends = new AsyncLocalStorage()
    this.health = new Map()
    this.snapshots = new Map()
    this.lists = new Map()
    this.customChecks = new Map()
  }

  requireBuiltinUpload () {
    if (this.customLoaded()) throw new Error('已加载自定义图床，内置图片上传已停用')
  }

  // Custom uploads do not consume the official quota. Only check idle
  // managed images, without delaying a successful custom upload.
  async afterCustomUpload (selfId, url, checkAccount) {
    try {
      const enabled = () => this.customLoaded() && mediaImageSettings(this.settings(selfId)).autoCleanup
      if (!enabled() || !url || String(url).startsWith('qqbot-media:')) return
      const ctx = this.context(selfId, checkAccount), key = ctx.appid
      const last = this.customChecks.get(key)
      if (last !== undefined && this.now() - last < MEDIA_IMAGE_LIST_COOLDOWN_MS) return
      this.customChecks.set(key, Infinity)
      try {
        await this.locked(ctx, async () => {
          if (!enabled()) return
          const state = await this.store.load(key)
          const cutoff = this.now() - mediaImageSettings(this.settings(selfId)).retentionDays * DAY
          if (!Object.values(state.images).some(image => expiredImage(image, this.now()) || image.lastUsed <= cutoff)) return
          await this.sync(ctx, state, { fresh: false })
          const result = await this.cleanState(ctx, state, { automatic: true, currentPolicy: enabled })
          if (result.error) this.log('warn', selfId, `官方素材自动清理失败：${result.error}`)
        })
      } finally { this.customChecks.set(key, this.now()) }
    } catch (error) { this.log('warn', selfId, `官方素材自动清理检查失败：${mediaErrorText(error)}`) }
  }

  async locked (ctx, work) {
    const waiting = this.waiters.get(ctx.appid) || 0
    if (waiting >= 64) throw new Error('素材管理等待队列已满')
    this.waiters.set(ctx.appid, waiting + 1)
    const previous = this.queues.get(ctx.appid) || Promise.resolve()
    const next = previous.catch(() => {}).then(() => { ctx.validate?.(); return work() })
    this.queues.set(ctx.appid, next)
    try { return await next } finally {
      if (this.queues.get(ctx.appid) === next) this.queues.delete(ctx.appid)
      const remaining = this.waiters.get(ctx.appid) - 1
      if (remaining) this.waiters.set(ctx.appid, remaining)
      else this.waiters.delete(ctx.appid)
    }
  }

  remember (selfId, provider, reason = '') {
    this.health.set(String(selfId), { provider, reason, time: this.now() })
  }

  async withSend (selfId, work) {
    const scope = { selfId: String(selfId), held: new Set(), references: [], closed: false }
    try { return await this.sends.run(scope, work) } finally {
      scope.closed = true
      for (const release of scope.references) release()
      for (const key of scope.held) {
        const count = (this.leases.get(key) || 1) - 1
        if (count) this.leases.set(key, count)
        else this.leases.delete(key)
      }
    }
  }

  hold (appid, imageId) {
    const scope = this.sends.getStore()
    if (!scope || scope.closed) return
    const key = `${appid}:${imageId}`
    if (!scope.held.has(key)) { scope.held.add(key); this.leases.set(key, (this.leases.get(key) || 0) + 1) }
  }

  protected (ctx, image) {
    for (const ref of this.references) if (ref.appid === ctx.appid && ref.urls.has(image.url)) return true
    return !!this.leases.get(`${ctx.appid}:${image.image_id}`) || mediaImageReferences(this.pinned(ctx.appid), { includeCode: true }).has(image.url)
  }

  async getList (ctx, { fresh = false } = {}) {
    const cached = this.lists.get(ctx.appid)
    if (!fresh && cached && this.now() - cached.at < MEDIA_IMAGE_LIST_COOLDOWN_MS) {
      return { images: cached.images.map(image => ({ ...image })), total: cached.total, at: cached.at, cached: true }
    }
    const list = await ctx.api.list()
    const entry = { images: list.images, total: list.total, at: this.now() }
    this.lists.set(ctx.appid, entry)
    return { images: entry.images.map(image => ({ ...image })), total: entry.total, at: entry.at, cached: false }
  }

  rememberListImage (appid, image) {
    const cached = this.lists.get(appid)
    if (!cached) return
    const index = cached.images.findIndex(item => item.image_id === image.image_id)
    if (index >= 0) cached.images[index] = { ...image }
    else {
      cached.images.push({ ...image })
      cached.total++
    }
  }

  forgetListImage (appid, imageId) {
    const cached = this.lists.get(appid)
    if (!cached) return
    const index = cached.images.findIndex(item => item.image_id === imageId)
    if (index < 0) return
    cached.images.splice(index, 1)
    cached.total = Math.max(0, cached.total - 1)
  }

  async sync (ctx, state, { fresh = true } = {}) {
    const list = await this.getList(ctx, { fresh })
    const visible = new Map(list.images.map(image => [image.image_id, image]))
    for (const [id, local] of Object.entries(state.images)) {
      // A cached five-second list may be missing a just-uploaded image. Only
      // prune against a fresh list; cached data still updates visible records.
      if (!visible.has(id)) {
        if (!list.cached) delete state.images[id]
      } else {
        // An upload added to the short-lived list may predate a later send or reuse.
        state.images[id] = storedImage({ ...local, ...visible.get(id), lastUsed: local.lastUsed })
      }
    }
    // Recover only uploads with a durably recorded intent, never claim unrelated images.
    for (const [hash, pending] of Object.entries(state.pending)) {
      const found = list.images.find(image => image.file_name === pending.file_name && reusableImage(image, this.now()))
      if (found) {
        const lastUsed = Math.max(state.images[found.image_id]?.lastUsed || 0, pending.startedAt)
        state.images[found.image_id] = storedImage({ ...found, hash, lastUsed, size: pending.size })
        delete state.pending[hash]
      } else if (this.now() - pending.startedAt > 4 * 3600000) delete state.pending[hash]
    }
    // Deterministic names contain the SHA256, so our images can be re-adopted after local data loss.
    for (const image of list.images) {
      if (state.images[image.image_id] || expiredImage(image, this.now())) continue
      const match = /^qqbot-managed-([a-f0-9]{64})\.(?:png|jpg|gif|webp)$/i.exec(image.file_name)
      if (match) state.images[image.image_id] = storedImage({ ...image, hash: match[1].toLowerCase(), lastUsed: this.now() })
    }
    await this.store.save(ctx.appid, state)
    this.snapshots.set(ctx.appid, { total: list.total, managed: Object.keys(state.images).length, lastCleanup: state.lastCleanup, syncedAt: this.now() })
    return list
  }

  async view (selfId, ctx = this.context(selfId)) {
    return this.locked(ctx, async () => {
      const state = await this.store.load(ctx.appid), list = await this.sync(ctx, state)
      return { ...list, appid: ctx.appid, lastCleanup: state.lastCleanup, images: list.images.map(image => {
        const local = state.images[image.image_id]
        return { ...local, ...image, managed: !!local, protected: this.protected(ctx, image), lastUsed: local?.lastUsed }
      }) }
    })
  }

  async fallback (buffer, selfId, checkAccount, region = this.region?.(selfId)) {
    this.requireBuiltinUpload()
    checkAccount?.()
    const settings = mediaImageSettings(this.settings(selfId)), type = detectMediaImageType(buffer)
    let ctx, contextError
    try { ctx = this.context(selfId, checkAccount, region) } catch (error) { contextError = error }
    const validate = () => { checkAccount?.(); ctx?.validate?.(); this.requireBuiltinUpload() }
    let reason = ''
    if (settings.provider === 'official') {
      if (buffer.length > MEDIA_IMAGE_MAX_BYTES) reason = '图片超过 10MiB'
      else if (!type || !buffer.length) reason = '官方素材不支持此图片格式'
      else {
        try {
          if (contextError) throw contextError
          return await this.upload(buffer, selfId, type, ctx)
        } catch (error) {
          validate()
          if (ctx && !settings.autoCleanup && error?.code === 'QQBOT_MEDIA_QUOTA_FULL') {
            return this.resolveFullQuota(buffer, ctx, type, settings, error)
          }
          reason = mediaErrorText(error)
          this.log('warn', selfId, `官方素材上传失败，转腾讯云 CI：${reason}`)
        }
      }
    }
    return this.uploadCi(buffer, selfId, reason, validate)
  }

  async uploadCi (buffer, selfId, reason = '', validate = () => this.requireBuiltinUpload()) {
    validate()
    try {
      const url = await this.ciUpload(buffer, selfId, validate)
      validate()
      this.remember(selfId, 'ci', reason)
      return url
    } catch (error) {
      validate()
      const detail = `${reason ? reason + '；' : ''}CI：${mediaErrorText(error)}`
      this.remember(selfId, 'failed', detail)
      throw new Error(`内置图床上传失败：${detail}`)
    }
  }

  async resolveFullQuota (buffer, ctx, type, settings, quotaError) {
    const { selfId } = ctx
    const notes = [quotaError.message]
    const validate = () => { ctx.validate?.(); this.requireBuiltinUpload() }
    const tryCi = async () => {
      try {
        return { url: await this.uploadCi(buffer, selfId, notes.join('；'), validate) }
      } catch (error) {
        validate()
        notes.push(`CI：${mediaErrorText(error)}`)
        return { error }
      }
    }
    const tryCleanup = async () => {
      let result
      try {
        const currentPolicy = () => {
          const current = mediaImageSettings(this.settings(selfId))
          return !this.customLoaded() && current.provider === 'official' && !current.autoCleanup && current.quotaPolicy === settings.quotaPolicy
        }
        result = await this.cleanup(selfId, { forceCount: 5, onlyWhenFull: true, currentPolicy }, ctx)
      } catch (error) {
        notes.push(`强制清理失败：${mediaErrorText(error)}`)
        return { error }
      }
      if (!result.deleted && !result.hasRoom) {
        notes.push(result.policyChanged ? '素材设置已变更，已停止强制清理' : '强制清理未删除任何素材（可能均受保护或不属于本插件）')
        return { error: new Error(notes.at(-1)) }
      }
      if (result.deleted) notes.push(`强制清理最早 ${result.deleted} 张`)
      try {
        return { url: await this.upload(buffer, selfId, type, ctx) }
      } catch (error) {
        notes.push(`清理后上传失败：${mediaErrorText(error)}`)
        return { error }
      }
    }
    if (settings.quotaPolicy === 'cleanup') {
      const cleaned = await tryCleanup()
      if (cleaned.url) return cleaned.url
      const ci = await tryCi()
      if (ci.url) return ci.url
    } else {
      const ci = await tryCi()
      if (ci.url) return ci.url
      const cleaned = await tryCleanup()
      if (cleaned.url) return cleaned.url
    }
    this.remember(selfId, 'failed', notes.join('；'))
    throw new Error(`官方素材已满，兜底失败：${notes.join('；')}`)
  }

  async upload (buffer, selfId, type, ctx = this.context(selfId, undefined, this.region?.(selfId))) {
    ctx.validate?.()
    const hash = createHash('sha256').update(buffer).digest('hex'), key = `${ctx.appid}:${hash}`
    let work = this.uploads.get(key)
    if (!work) {
      work = this.locked(ctx, async () => {
        this.requireBuiltinUpload()
        if (mediaImageSettings(this.settings(selfId)).provider === 'ci') throw new Error('内置图床已切换为腾讯云 CI')
        const state = await this.store.load(ctx.appid)
        let inventory
        // Reconcile once per process/account, then periodically; incomplete uploads always reconcile.
        if (!this.snapshots.has(ctx.appid) || state.pending[hash] || this.now() - (this.snapshots.get(ctx.appid).syncedAt || 0) > 1800000) {
          inventory = await this.sync(ctx, state, { fresh: false })
        }
        let image = Object.values(state.images).find(item => item.hash === hash && reusableImage(item, this.now()))
        if (image) {
          this.hold(ctx.appid, image.image_id)
          image.lastUsed = this.now()
          await this.store.save(ctx.appid, state)
          return { image, cached: true }
        }
        this.requireBuiltinUpload()
        // A complete response may have been lost. Do not create another image until its intent expires.
        if (state.pending[hash]) throw new Error('该图片的上传结果待核对，暂用 CI')
        if (Object.keys(state.pending).length >= 32) throw new Error('未完成的官方素材上传任务较多，暂用 CI')
        const fileName = `qqbot-managed-${hash}.${type.ext}`
        // The hash is part of the official file name, so a list lookup recovers cached images
        // even after local metadata loss and prevents uploading the same bytes again.
        inventory ||= await this.sync(ctx, state, { fresh: false })
        const settings = mediaImageSettings(this.settings(selfId))
        if (settings.autoCleanup && inventory.cached && inventory.total >= MEDIA_IMAGE_PRESSURE_THRESHOLD) inventory = await this.sync(ctx, state)
        const reusable = inventory.images.find(item => item.file_name === fileName && reusableImage(item, this.now()))
        if (reusable) {
          const adopted = { ...reusable, file_name: fileName, hash, size: buffer.length, lastUsed: this.now() }
          this.hold(ctx.appid, adopted.image_id)
          state.images[adopted.image_id] = storedImage(adopted)
          await this.store.save(ctx.appid, state)
          const snapshot = this.snapshots.get(ctx.appid)
          if (snapshot) snapshot.managed = Object.keys(state.images).length
          return { image: adopted, cached: true }
        }
        if (settings.autoCleanup) {
          // Idle cleanup can use the cached inventory. Pressure cleanup only
          // runs after a fresh list confirms the threshold.
          const idle = await this.cleanState(ctx, state, { automatic: true })
          if (!idle.failed && !idle.error && (this.snapshots.get(ctx.appid)?.total || 0) >= MEDIA_IMAGE_PRESSURE_THRESHOLD) await this.cleanState(ctx, state, { pressure: true })
        }
        const total = this.snapshots.get(ctx.appid)?.total ?? inventory.total
        if (total >= MEDIA_IMAGE_HARD_LIMIT) throw new MediaImageQuotaError(total)
        this.requireBuiltinUpload()
        state.pending[hash] = { file_name: fileName, startedAt: this.now(), size: buffer.length }
        await this.store.save(ctx.appid, state)
        let prepared, md5
        try {
          this.requireBuiltinUpload()
          const started = Date.now()
          prepared = await ctx.api.prepare(buffer, fileName, type)
          if (!prepared?.upload_id || !prepared?.presigned_url) throw new Error('官方素材申请响应无效')
          this.requireBuiltinUpload()
          md5 = await ctx.api.put(prepared.presigned_url, buffer, type.mime, cosUploadDeadline(prepared, started))
          this.requireBuiltinUpload()
        } catch (error) {
          // Complete was never requested, so retrying later cannot duplicate a finalized image.
          delete state.pending[hash]
          await this.store.save(ctx.appid, state)
          throw error
        }
        let completed, recovered = false
        try {
          completed = await ctx.api.complete(prepared.upload_id, md5)
          const expires = completed.expires_at || Math.floor(this.now() / 1000) + (completed.ttl ?? MEDIA_IMAGE_TTL)
          completed = { ...completed, expires_at: expires }
          if (!reusableImage(completed, this.now())) throw new Error('官方素材已过期或即将过期')
        } catch (error) {
          await this.sync(ctx, state)
          completed = Object.values(state.images).find(item => item.file_name === fileName && reusableImage(item, this.now()))
          if (!completed) throw error
          recovered = true
        }
        image = storedImage({ ...completed, file_name: fileName, hash, size: buffer.length, lastUsed: this.now(),
          created_at: completed.created_at || Math.floor(this.now() / 1000) })
        this.hold(ctx.appid, image.image_id)
        state.images[image.image_id] = image
        delete state.pending[hash]
        await this.store.save(ctx.appid, state)
        this.rememberListImage(ctx.appid, image)
        const snapshot = this.snapshots.get(ctx.appid)
        if (snapshot) {
          if (!recovered) snapshot.total++
          snapshot.managed = Object.keys(state.images).length
        }
        return { image, cached: false }
      })
      this.uploads.set(key, work)
      work.finally(() => { if (this.uploads.get(key) === work) this.uploads.delete(key) }).catch(() => {})
    }
    let result
    try {
      result = await work
    } catch (error) {
      // A rejected in-flight entry must not block the full-quota retry path.
      if (this.uploads.get(key) === work) this.uploads.delete(key)
      throw error
    }
    ctx.validate?.()
    this.requireBuiltinUpload()
    this.hold(ctx.appid, result.image.image_id)
    this.remember(selfId, result.cached ? 'cache' : 'official')
    return result.image.url
  }

  // Register synchronously so the final transport check and dispatch can stay
  // in the same turn even when a welcome template was just replaced.
  protectPayload (selfId, payload) {
    const scope = this.sends.getStore()
    if (!scope || scope.closed) return
    const release = this.retainPayload(selfId, payload)
    if (release) scope.references.push(release)
  }

  // Batch tasks span many independent request scopes and their idle intervals.
  retainPayload (selfId, payload) {
    // In-flight protection stays conservative even for quoted or split text.
    const urls = mediaImageReferences(payload, { includeCode: true })
    if (!urls.size) return
    const ctx = this.context(selfId)
    ctx.validate?.()
    // Keep the reference itself until send completion. Cleanup may discover
    // its image ID only later, when it rebuilds a missing local inventory.
    const ref = { appid: ctx.appid, urls }
    this.references.add(ref)
    return () => this.references.delete(ref)
  }

  async sent (selfId, payload, accountScope, usedAt = this.now()) {
    const urls = mediaImageReferences(payload)
    if (!urls.size) return
    // Audit recovery may run offline or after the Bot has switched AppIDs.
    // Only touch the original application's local inventory, never its SDK.
    let ctx
    if (accountScope) {
      const [owner, appid] = JSON.parse(accountScope)
      if (owner !== String(selfId) || !appid || !Number.isFinite(usedAt)) throw new Error('素材投递回执无效')
      ctx = { appid }
    } else ctx = this.context(selfId)
    const { appid } = ctx, receipt = { ctx, urls, usedAt }
    const pending = this.usageBatches.get(appid)
    // Coalesce only adjacent receipts before their turn starts. An intervening
    // preview, upload or delete always changes the queue tail and seals the batch.
    if (pending && pending.tail === this.queues.get(appid) && pending.items.length < 64) {
      pending.items.push(receipt)
      await pending.work
    } else {
      const previous = this.queues.get(appid), batch = { items: [receipt] }
      batch.work = this.locked({ appid }, async () => {
        if (this.usageBatches.get(appid) === batch) this.usageBatches.delete(appid)
        const latest = new Map()
        for (const item of batch.items) {
          try { item.ctx.validate?.() } catch (error) { item.error = error; continue }
          for (const url of item.urls) if (!latest.has(url) || latest.get(url) < item.usedAt) latest.set(url, item.usedAt)
        }
        if (!latest.size) return
        const state = await this.store.load(appid), changed = []
        for (const image of Object.values(state.images)) {
          if (!latest.has(image.url)) continue
          const time = latest.get(image.url), expires = Math.floor(time / 1000) + MEDIA_IMAGE_TTL
          if (image.lastUsed > time || (image.lastUsed === time && image.expires_at === expires)) continue
          image.lastUsed = time
          image.expires_at = expires
          changed.push(image)
        }
        if (!changed.length) return
        await this.store.save(appid, state)
        for (const image of changed) {
          const cached = this.lists.get(appid)?.images.find(item => item.image_id === image.image_id && item.url === image.url)
          if (cached) cached.expires_at = image.expires_at
        }
      })
      batch.tail = this.queues.get(appid)
      if (batch.tail !== previous) this.usageBatches.set(appid, batch)
      try { await batch.work } finally {
        if (this.usageBatches.get(appid) === batch) this.usageBatches.delete(appid)
      }
    }
    if (receipt.error) throw receipt.error
  }

  async cleanState (ctx, state, { pressure = false, all = false, dryRun = false, ids, automatic = false, forceCount = 0, currentPolicy } = {}) {
    const settings = mediaImageSettings(this.settings(ctx.selfId)), now = this.now()
    const allowed = ids ? new Set(ids) : null
    const forced = Number(forceCount) > 0
    const eligible = (image, retentionDays, at) => forced || all || pressure ||
      expiredImage(image, at) || at - image.lastUsed >= retentionDays * DAY
    const candidates = Object.values(state.images).filter(image => (!allowed || allowed.has(image.image_id)) && !this.protected(ctx, image) &&
      eligible(image, settings.retentionDays, now)).sort((a, b) => a.lastUsed - b.lastUsed)
    const target = forced ? Math.floor(forceCount) : pressure ? Math.max(0, (this.snapshots.get(ctx.appid)?.total || 0) - MEDIA_IMAGE_PRESSURE_TARGET) : candidates.length
    const batch = candidates.slice(0, target)
    if (dryRun) return { candidates: batch.map(image => image.image_id), deleted: 0, failed: 0 }
    const result = { time: now, deleted: 0, failed: 0, skipped: 0 }
    const snapshot = this.snapshots.get(ctx.appid)
    const policyAllowed = currentPolicy || (automatic || pressure ? () => {
      const current = mediaImageSettings(this.settings(ctx.selfId))
      return current.provider === 'official' && current.autoCleanup && (!pressure || !this.customLoaded())
    } : () => true)
    const policyChanged = new Error('素材清理策略已变更')
    const imageSkipped = new Error('素材已受保护或不再满足清理条件')
    for (const image of batch) {
      let deleteStarted = false
      const beforeDispatch = () => {
        ctx.validate?.()
        if (!policyAllowed()) throw policyChanged
        if (this.protected(ctx, image) || !eligible(image, mediaImageSettings(this.settings(ctx.selfId)).retentionDays, this.now())) throw imageSkipped
      }
      try {
        beforeDispatch()
        deleteStarted = true
        await ctx.api.delete(image.image_id, beforeDispatch)
        delete state.images[image.image_id]
        this.forgetListImage(ctx.appid, image.image_id)
        result.deleted++
        if (snapshot) snapshot.total = Math.max(0, snapshot.total - 1)
        // Count the official result before persisting local metadata. Stop the
        // batch if local state cannot keep up with deletions.
        try { await this.store.save(ctx.appid, state) } catch (error) {
          result.error = `本地保存失败：${mediaErrorText(error)}`
          break
        }
      } catch (error) {
        if (error === policyChanged) { result.policyChanged = true; break }
        if (error === imageSkipped) continue
        result.failed++; result.error = mediaErrorText(error)
        if (deleteStarted && !isQQBotExplicitSendRejection(error)) {
          // A lost response can leave a deleted reference in saved metadata.
          this.lists.delete(ctx.appid)
          this.snapshots.delete(ctx.appid)
          break
        }
      }
    }
    // Include confirmed images filtered out since preview and the unprocessed tail of a stopped batch.
    result.skipped = (allowed?.size ?? batch.length) - result.deleted - result.failed
    if (automatic && !result.deleted && !result.failed) return result
    state.lastCleanup = result
    try { await this.store.save(ctx.appid, state) } catch (error) {
      if (result.deleted) {
        // The next upload must consult the official inventory before reusing
        // an image that may still appear in the saved metadata.
        this.lists.delete(ctx.appid)
        this.snapshots.delete(ctx.appid)
      }
      result.error = `本地保存失败：${mediaErrorText(error)}`
      throw Object.assign(new Error(result.error, { cause: error }), { cleanupResult: result })
    }
    if (snapshot) { snapshot.managed = Object.keys(state.images).length; snapshot.lastCleanup = result }
    return result
  }

  async cleanup (selfId, options = {}, ctx = this.context(selfId)) {
    return this.locked(ctx, async () => {
      if (options.currentPolicy && !options.currentPolicy()) return { deleted: 0, policyChanged: true }
      const state = await this.store.load(ctx.appid)
      const list = await this.sync(ctx, state)
      if (options.currentPolicy && !options.currentPolicy()) return { deleted: 0, policyChanged: true }
      if (options.onlyWhenFull && list.total < MEDIA_IMAGE_HARD_LIMIT) return { deleted: 0, hasRoom: true }
      return this.cleanState(ctx, state, options)
    })
  }

  async delete (selfId, imageId, ctx) {
    ctx ??= this.context(selfId)
    return this.locked(ctx, async () => {
      const state = await this.store.load(ctx.appid), list = await this.sync(ctx, state)
      const image = list.images.find(item => item.image_id === imageId)
      if (!image) throw new Error('当前机器人不存在该素材')
      const beforeDispatch = () => {
        ctx.validate?.()
        if (this.protected(ctx, image)) throw new Error('该素材正在发送或被固定配置引用，暂不能删除')
      }
      beforeDispatch()
      try { await ctx.api.delete(imageId, beforeDispatch) } finally {
        // A rejected or lost response cannot be used as inventory evidence.
        this.lists.delete(ctx.appid)
        this.snapshots.delete(ctx.appid)
      }
      delete state.images[imageId]
      try { await this.store.save(ctx.appid, state) } catch (error) {
        throw Object.assign(new Error(`本地记录保存失败：${mediaErrorText(error)}`, { cause: error }), { officialDeleted: true })
      }
    })
  }
}
