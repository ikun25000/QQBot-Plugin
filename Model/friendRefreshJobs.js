import { randomUUID } from 'node:crypto'
import { setImmediate as yieldIO, setTimeout as wait } from 'node:timers/promises'
import { apiCode, friendAbsent } from './apiErrorPolicy.js'

// Keep one summary per account. Only an unfinished job needs a roster. Page
// numbers are scoped to the job so cleanup cannot remove a successor's data.
const pageSize = 256
const limitThreshold = 3
const limitReason = `连续 ${limitThreshold} 次收到好友接口限流回执，已暂停。冷却结束后请发送 #QQBot刷新所有好友 继续。`
const keyOf = scope => `friendRefresh:1:${scope}`
const pages = job => `${keyOf(job.scope)}:${job.id}:`
const pageKey = (job, n) => `${pages(job)}${n}`
const ended = job => job.status === 'finished' || job.status === 'cancelled'
const validId = value => typeof value === 'string' && /^[A-F0-9]{32}$/.test(value)
const counts = ['success', 'absent', 'failed', 'skipped']
const invalid = () => new Error('好友刷新记录异常，请检查任务存储。')
const denied = message => Object.assign(new Error(message), { userMessage: message })
const interrupted = () => denied('账号、连接或管理权限已变化，请重新发起。')
const elapsed = worker => worker.offset + Math.max(0, Date.now() - worker.start)

async function read (db, key) {
  try { return await db.get(key) } catch (error) {
    if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
  }
}

async function load (db, scope) {
  const job = await read(db, keyOf(scope))
  if (job === undefined) return null
  if (job?.scope !== scope || !/^[a-f\d-]{36}$/.test(job.id) || typeof job.operator !== 'string' || !job.operator ||
      !['preparing', 'running', 'finished', 'cancelled'].includes(job.status) ||
      ![...counts, 'total', 'processed', 'elapsed'].every(k => Number.isSafeInteger(job[k]) && job[k] >= 0) ||
      counts.reduce((n, k) => n + job[k], 0) !== job.processed || job.processed > job.total ||
      (job.status === 'preparing' && job.processed) || (job.status === 'finished' && job.processed !== job.total)) throw invalid()
  return job
}

const put = job => ({ type: 'put', key: keyOf(job.scope), value: job })
const save = (db, job, ops = []) => db.batch([...ops, put(job)], { sync: true })

// A normal private message can replace the row object or change lastActive.
// Only a change of friendship or a newly created row invalidates a target.
function target (contacts, key, id) {
  if (contacts.isRecallDeletionPending(key, id) || contacts.isRecallDeletionUnverified(key, id)) return
  const row = contacts.getC2cUser(key, id)
  if (row && row.friendDeleted !== true) return JSON.stringify([row.firstTime || '', row.friendRevision || 0])
}

export class FriendRefreshJobs {
  constructor ({ store, contacts, service, log = () => {} }) {
    this.store = store
    this.contacts = contacts
    this.service = service
    this.log = log
    this.workers = new Map()
    this.locks = new Map()
    this.tasks = new Set()
    this.closed = false
  }

  // Serialize only local state commits. A network read never holds this lock.
  async serial (scope, work) {
    const previous = this.locks.get(scope) || Promise.resolve()
    const result = previous.then(work)
    const tail = result.catch(() => {})
    this.locks.set(scope, tail)
    try { return await result } finally { if (this.locks.get(scope) === tail) this.locks.delete(scope) }
  }

  track (promise) {
    this.tasks.add(promise)
    promise.finally(() => this.tasks.delete(promise)).catch(() => {})
  }

  async idle () {
    while (this.tasks.size || this.locks.size) await Promise.allSettled([...this.tasks, ...this.locks.values()])
  }

  async stop () {
    this.closed = true
    await this.idle()
  }

  available () {
    return this.contacts._ready && !this.contacts.selectionUnverified && !this.contacts.switching &&
      this.store._ready && !this.store._timelineStopping
  }

  // R87 could finish and discard its page before the recall writer ran.
  // Reuse the login contact scan, including for tasks already marked done.
  async repairStoredRemoval (id, scope, openid, info) {
    if (this.closed || !this.available() || info?.friend !== false || info.scope !== scope || info.relation_job ||
        info.relation_from_notice || info.checked_at !== info.relation_at || !friendAbsent(apiCode(info.error)) ||
        this.store.hasPendingUserInfo?.(id, openid)) return
    const key = encodeURIComponent(scope), version = target(this.contacts, key, openid)
    if (version === undefined) return
    try { await this.contacts.confirmFriendRemoval(key, openid, version, info.relation_at) } catch (error) {
      this.log(id, `登录时核对好友名单失败，下次登录将重试（${error.code || error.name}）`)
    }
  }

  active (worker) {
    const { ctx, db, job } = worker
    return !this.closed && this.workers.get(ctx.scope) === worker && db === this.store._diskHistory() &&
      ctx.current() && ctx.authorized(job.operator) && !ended(job)
  }

  async clearPages (db, job) {
    const prefix = pages(job)
    for (;;) {
      const ops = []
      for await (const key of db.keys({ gte: prefix, lt: prefix + '\uffff', limit: 128, fillCache: false })) ops.push({ type: 'del', key })
      if (!ops.length) return
      await db.batch(ops)
      if (ops.length < 128) return
      await yieldIO()
    }
  }

  action (ctx, operation) {
    return this.serial(ctx.scope, async () => {
      const { scope, operator } = ctx, db = this.store._diskHistory()
      if (!scope || JSON.parse(scope)?.[0] !== String(ctx.id)) throw interrupted()
      const automatic = operation === 'resume'
      const check = () => {
        if (!db || this.closed || ctx.key !== encodeURIComponent(scope) || db !== this.store._diskHistory() ||
            !ctx.current() || (!automatic && (!operator || !ctx.authorized(operator) || ctx.inbound?.() === false))) throw interrupted()
      }
      check()
      let job = await load(db, scope)
      check()
      const old = this.workers.get(scope)
      const live = old && old.job.id === job?.id && this.active(old)
      if (automatic && job && ended(job)) {
        // A crash immediately after a cancellation may leave unprocessed pages.
        if (job.status === 'cancelled') await this.clearPages(db, job)
        return
      }
      if (operation === 'cancel' && job && !ended(job)) {
        const cancelled = { ...job, status: 'cancelled', elapsed: live ? elapsed(old) : job.elapsed }
        await save(db, cancelled)
        this.workers.delete(scope)
        this.track(this.clearPages(db, cancelled).catch(() => this.log(ctx.id, '取消后清理好友刷新名单失败，将在下次连接复核。')))
        this.log(ctx.id, `已取消好友刷新（${job.processed}/${job.total}）`)
        return cancelled
      }
      const existing = Boolean(job && !ended(job))
      if (!existing) {
        if (operation !== 'start') return job
        if (!this.available() && !this.contacts.switching) throw denied('好友或用户存储尚未就绪，请稍后重试。')
        if (job?.status === 'cancelled') { await this.clearPages(db, job); check() }
        job = { id: randomUUID(), scope, operator: String(operator), status: 'preparing', total: 0, processed: 0, startedAt: Date.now(),
          success: 0, absent: 0, failed: 0, skipped: 0, elapsed: 0 }
        await save(db, job)
        check()
      } else if (live) {
        return { ...job, elapsed: elapsed(old), existing: true, reason: old.reason }
      } else if (!ctx.authorized(job.operator)) {
        return { ...job, status: 'paused', existing, reason: '原发起人权限已变化，请取消后重新发起。' }
      } else if (job.limits >= limitThreshold && operation !== 'start') {
        if (automatic) this.service.restoreFriendDelay?.(ctx.id, job.retryUntil)
        return { ...job, status: 'paused', existing, reason: limitReason }
      } else if (operation === 'progress') {
        if (this.store.indexLoad?.(ctx)?.migrationFailed) return { ...job, status: 'paused', existing, reason: '好友数据迁移中断，请完成迁移后发送 #QQBot刷新所有好友 继续。' }
        return { ...job, status: 'paused', existing, reason: '任务暂停，请检查连接与存储，再发送刷新所有好友继续。' }
      }
      if (!['start', 'resume'].includes(operation)) throw interrupted()
      if (job.limits >= limitThreshold) {
        job = { ...job, limits: 0 }
        await save(db, job)
        check()
      }
      this.service.restoreFriendDelay?.(ctx.id, job.retryUntil)
      // Never retain the incoming message, command instance or reply window.
      const { id, key, current, authorized } = ctx
      const worker = { ctx: { id, key, scope, current, authorized }, db, job, offset: job.elapsed, start: Date.now() }
      this.blocked(worker)
      this.workers.set(scope, worker)
      this.log(ctx.id, `${existing ? '继续' : '开始'}刷新好友资料（已处理 ${job.processed}）`)
      this.track(this.run(worker).catch(error => {
        this.log(ctx.id, error.userMessage || `好友刷新暂停，请核对存储后重试（${error.code || error.name || '未知错误'}）`)
      }).finally(() => {
        if (this.workers.get(scope) === worker) this.workers.delete(scope)
      }))
      return { ...job, existing, reason: worker.reason }
    })
  }

  commit (worker, update, ops) {
    return this.serial(worker.ctx.scope, async () => {
      if (!this.active(worker)) return false
      const job = { ...worker.job, ...update, elapsed: elapsed(worker) }
      await save(worker.db, job, ops)
      worker.job = job
      return true
    })
  }

  blocked (worker) {
    const load = this.store.indexLoad?.(worker.ctx)
    worker.migrationFailed = load?.migrationFailed
    worker.reason = load?.migrationFailed ? '好友数据迁移中断，请完成迁移后发送 #QQBot刷新所有好友 继续。' :
      load?.migration ? '正在等待当前账号的好友数据迁移完成。' :
        this.contacts.switching ? '正在等待召回存储切换完成。' : load?.backlog ? '正在等待消息积压处理完成。' : ''
    return Boolean(worker.reason)
  }

  async prepare (worker) {
    const { ctx: { key }, job, db } = worker
    // No HTTP work may start before the entire manifest is committed. An
    // interrupted preparation can therefore restart without re-querying users.
    await this.serial(job.scope, () => this.active(worker) && this.clearPages(db, job))
    if (!this.active(worker) || this.blocked(worker)) return false
    if (!this.available()) throw interrupted()
    const generation = this.contacts.storageGeneration
    const stable = () => this.active(worker) && !this.blocked(worker) && this.available() && this.contacts.storageGeneration === generation
    const users = this.contacts.getC2cUsers(key)
    const aliases = new Set()
    let rows = [], total = 0, page = 0, visited = 0
    const write = async () => {
      total += rows.length
      const saved = await this.commit(worker, { total }, [{ type: 'put', key: pageKey(job, page++), value: rows }])
      rows = []
      return saved
    }
    for (const name in users) {
      if (++visited % pageSize === 0) {
        await yieldIO()
        if (!stable()) return false
      }
      if (!Object.hasOwn(users, name)) continue
      const id = name.toUpperCase()
      // InviteStore normalizes aliases on load. Prefer the canonical row if
      // a legacy lower-case alias remains alongside it during migration.
      if (!validId(id)) continue
      if (name !== id) {
        if (Object.hasOwn(users, id) || aliases.has(id)) continue
        aliases.add(id)
      }
      const version = target(this.contacts, key, id)
      if (version === undefined) continue
      rows.push([id, version])
      if (rows.length === pageSize && !await write()) return false
    }
    if (rows.length && !await write()) return false
    if (!stable()) return false
    return this.commit(worker, { status: total ? 'running' : 'finished', total })
  }

  async reconcileRemoval (worker, id, version, result) {
    if (!this.contacts.confirmFriendRemoval || !this.service.friendDenial) return result
    const { ctx } = worker
    if (this.contacts.isRecallDeletionPending(ctx.key, id) || this.contacts.isRecallDeletionUnverified(ctx.key, id)) return 'skipped'
    const state = await this.service.friendDenial(ctx.id, id)
    if (!this.active(worker) || !this.available()) return 'busy'
    if (!state) return result === 'absent' ? 'skipped' : result
    const received = result === 'absent' || (!result && state.relation_at >= worker.job.startedAt)
    if (!received && !state.relation_fresh) return result
    const removed = await this.contacts.confirmFriendRemoval(ctx.key, id, version, state.relation_at)
    return removed && received ? 'absent' : 'skipped'
  }

  async run (worker) {
    const { db, ctx } = worker
    await yieldIO()
    // A running job already owns an immutable roster. Only its first
    // uncommitted row can have been interrupted between the two databases.
    let recover = worker.job.status === 'running'
    while (this.active(worker)) {
      if (this.blocked(worker)) {
        if (worker.migrationFailed) throw denied(worker.reason)
        await wait(250)
        continue
      }
      if (!this.available()) throw interrupted()
      await this.contacts.reconcileRecallDeletions(ctx.key)
      if (!this.active(worker)) return
      if (worker.job.status !== 'preparing' || await this.prepare(worker)) break
    }
    let page = -1, rows
    while (this.active(worker)) {
      const job = worker.job, index = Math.floor(job.processed / pageSize)
      if (index !== page) {
        await yieldIO()
        rows = await read(db, pageKey(job, index))
        if (!this.active(worker)) return
        if (!Array.isArray(rows) || rows.length !== Math.min(pageSize, job.total - index * pageSize)) throw invalid()
        page = index
      }
      const entry = rows[job.processed % pageSize]
      if (!Array.isArray(entry) || !validId(entry[0]) || typeof entry[1] !== 'string') throw invalid()
      const [id, version] = entry
      const current = () => this.active(worker) && this.available() && target(this.contacts, ctx.key, id) === version
      if (this.blocked(worker)) {
        if (worker.migrationFailed) throw denied(worker.reason)
        await wait(250)
        continue
      }
      if (!this.available()) throw interrupted()
      let result = recover && await this.reconcileRemoval(worker, id, version)
      if (!this.active(worker)) return
      if (result !== 'busy') recover = false
      // Poll long rate-limit cooldowns without repeatedly reading profile rows.
      const delay = this.service.friendDelay?.(ctx.id)
      if (!result && delay > 0) {
        if (delay > 200) worker.reason = '正在等待好友接口限速或前台请求。'
        await wait(Math.min(500, delay))
        continue
      }
      let limitedUntil, unsaved
      if (!result && current()) {
        result = await this.service.refreshFriend(ctx.id, id, { isCurrent: current,
          onLimited: until => { limitedUntil = until }, onUnsaved: () => { unsaved = true } })
        if (!this.active(worker)) return
        if (unsaved) throw Error('无好友关系回执尚未保存')
        if (result === 'absent' || (result === 'skipped' && current())) result = await this.reconcileRemoval(worker, id, version, result)
      } else result ||= 'skipped'
      if (!this.active(worker)) return
      if (!this.available()) { recover = true; continue }
      if (result === 'busy') {
        if (limitedUntil) {
          const limits = (job.limits || 0) + 1
          if (!await this.commit(worker, { limits, retryUntil: limitedUntil })) return
          if (limits >= limitThreshold) { this.log(ctx.id, limitReason); return }
        }
        worker.reason = '正在等待好友接口限速或前台请求。'
        await wait(50)
        continue
      }
      // A newer notice/profile can supersede one receipt while the account
      // stays valid. It must not suspend unrelated friends for the whole job.
      if (result === 'stale' || (result !== 'absent' && !current())) result = 'skipped'
      if (!counts.includes(result)) throw invalid()
      recover = false
      worker.reason = ''
      const processed = job.processed + 1, done = processed === job.total
      const ops = done || processed % pageSize === 0 ? [{ type: 'del', key: pageKey(job, page) }] : []
      if (!await this.commit(worker, { [result]: job[result] + 1, processed, limits: 0, retryUntil: 0, status: done ? 'finished' : 'running' }, ops)) return
      if (processed % 1000 === 0 && !done) this.log(ctx.id, `好友刷新进度 ${processed}/${job.total}`)
    }
    if (worker.job.status === 'finished') this.log(ctx.id, `好友刷新完成，共 ${worker.job.processed}，成功 ${worker.job.success}，无好友关系 ${worker.job.absent}，失败 ${worker.job.failed}，跳过 ${worker.job.skipped}`)
  }
}
