import { randomBytes, randomUUID } from 'node:crypto'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasExistingLevel } from './levelDirectory.js'
import { openHistoryFallbackDb } from './historyFallbackDb.js'
import { announcementError, validateAnnouncementPage } from './groupAnnouncement.js'

const put = (key, value) => ({ type: 'put', key, value })
const range = prefix => ({ gte: prefix, lt: `${prefix}\uffff` })
const day = time => time == null ? null : new Date(time + 28800000).toISOString().slice(0, 10)
const defaultDirectory = fileURLToPath(new URL('../db/group-announcements', import.meta.url))
const refused = message => Object.assign(new Error(message), { userMessage: message })
const stale = () => refused('机器人账号或连接已变更，请重新发起。')
const runKey = run => `run:${run.scope}:${run.id}`
const summaryKey = run => `history:${run.scope}:${run.startedAt}:${run.id}`
const rowKey = (run, index) => `row:${run.scope}:${run.id}:${index}`
const failureKey = (run, index) => `failed:${run.scope}:${run.id}:${index}`
const queued = run => run && !run.finishedAt
const maxPageRosters = 4
const maxRosterGroups = 5000
const maxRosterBytes = 1024 * 1024
const invalidRun = () => refused('群公告任务记录异常，请检查本地任务名单、失败索引和明细。')
const batchSize = 128
const lossKey = scope => `localLoss:${scope}`
const validTarget = t => /^[a-f\d]{32}$/i.test(t?.openid) && typeof t.version === 'string' && t.version.length > 0
// Older snapshots only kept the formatted reason. Never match arbitrary
// numbers in a timeout, an unrelated HTTP response or a user-supplied title.
function legacyLoss (error) {
  const match = typeof error === 'string' && /^查询群公告失败(?: HTTP (?:200|400|403|404))? \((4001102[68])\)，/.exec(error)
  return match ? Number(match[1]) : null
}

function validateParent (run, scope, id, targets) {
  if (!run?.finishedAt || run.scope !== scope || run.id !== id) throw refused('未找到已结束的原任务，请查看群公告刷新记录。')
  if (!Array.isArray(targets) || targets.length !== run.total || !Number.isSafeInteger(run.processed) || run.processed > run.total ||
      !Number.isSafeInteger(run.failed) || run.failed < 0 || run.failed > run.processed) throw invalidRun()
}

async function failedRows (db, run, targets, start, seen) {
  const indices = await db.getMany(Array.from({ length: Math.min(batchSize, run.failed - start) }, (_, i) => failureKey(run, start + i)))
  const rows = await db.getMany(indices.map(i => rowKey(run, i)))
  return indices.map((i, n) => {
    const target = targets[i], row = rows[n]
    if (!Number.isSafeInteger(i) || i < 0 || i >= run.processed || !validTarget(target) || seen.has(target.openid) || row?.status !== 'failed') throw invalidRun()
    seen.add(target.openid)
    return { target, row }
  })
}

async function hasRoster (db, key) {
  for await (const found of db.keys({ gte: key, lte: key, limit: 1 })) return found === key
  return false
}

// Use the same row database and atomic batches as the history store. Never
// redirect a locked or damaged database to a new, apparently empty one.
async function openStore (directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'announcements.sqlite')
  const fallback = statSync(path, { throwIfNoEntry: false })
  const exists = hasExistingLevel(directory)
  if (!fallback) {
    let Level
    try { ({ Level } = await import('level')) } catch (error) {
      if (exists || error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
    if (Level) {
      const db = new Level(directory, { valueEncoding: 'json' })
      await db.open()
      return { db, close: () => db.close() }
    }
  }
  return openHistoryFallbackDb(path)
}

export function announcementCounts (items) {
  const instructions = items.filter(item => item.type === 'instruction').length
  return { announcements: items.length - instructions, instructions }
}

export class GroupAnnouncementStore {
  #pageRosters = new Map()

  constructor (directory = defaultDirectory) {
    this.directory = directory
    this.queue = Promise.resolve()
    this.writer = randomUUID()
    this.order = 0
    this.workers = new Map()
    this.rechecks = new Map()
    this.paused = new Set()
  }

  transaction (work) {
    if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.reject(Error('群公告存储已关闭'))
    const next = this.queue.then(async () => {
      this.storage ??= await openStore(this.directory)
      return work(this.storage.db)
    })
    this.queue = next.catch(error => { if (this._maintenanceClosing) this._maintenanceFailure = error })
    return next
  }

  async close () {
    for (const job of this.rechecks.values()) job.stopped = true
    if (this._maintenanceClosing) await Promise.all([...this.workers.values()].map(worker => worker.promise))
    await Promise.allSettled([...this.rechecks.values()].map(job => job.promise))
    await this.queue
    if (this._maintenanceFailure) throw this._maintenanceFailure
    this.#pageRosters.clear()
    await this.storage?.close()
    this.storage = null
  }

  begin () { return { startedAt: Date.now(), writer: this.writer, order: ++this.order } }

  // A manual query can finish minutes after a newer batch. Compare the time
  // of the first page, separately for successful snapshots and attempts.
  async changes (db, scope, target, attempt, status, items, error, finishedAt) {
    const key = `meta:${scope}:${target.openid}`
    const saved = await db.get(key)
    const meta = saved?.version === target.version ? saved : { version: target.version }
    const ops = []
    if (meta.writer !== attempt.writer) {
      meta.writer = attempt.writer
      meta.completeOrder = meta.attemptOrder = 0
    }
    if (status === 'success' && attempt.order >= meta.completeOrder) {
      meta.completeOrder = attempt.order
      meta.fetchedAt = finishedAt
      Object.assign(meta, announcementCounts(items))
      ops.push(put(`body:${scope}:${target.openid}`, { version: target.version, fetchedAt: finishedAt, announces: items }))
    }
    if (attempt.order >= meta.attemptOrder && (attempt.order > meta.completeOrder || status === 'success')) {
      meta.attemptOrder = attempt.order
      meta.lastAttempt = { startedAt: attempt.startedAt, finishedAt, status, error: error || null }
      meta.relationshipChecked = true
    }
    ops.push(put(key, meta))
    return ops
  }

  saveManual (ctx, target, attempt, status, items, error) {
    return this.transaction(async db => {
      const ops = await this.changes(db, ctx.scope, target, attempt, status, items, error, Date.now())
      if (ctx.current() && ctx.valid(target)) await db.batch(ops, { sync: true })
    })
  }

  async snapshot (ctx, target) {
    const unavailable = { ok: false, code: 'QQBOT_GROUP_CHANGED', message: '机器人、群关系或连接已变更，请重新获取群对象。' }
    try {
      if (!ctx.scope || !ctx.current() || !ctx.valid(target)) return unavailable
      const { scope } = ctx, { openid, version } = target
      const [meta, body] = await this.transaction(db => db.getMany([`meta:${scope}:${openid}`, `body:${scope}:${openid}`]))
      if (!ctx.current() || !ctx.valid(target)) return unavailable
      const latest = meta?.version === version ? meta : null
      const lastAttempt = latest?.lastAttempt ?? null
      const snapshot = latest?.fetchedAt != null ? { fetchedAt: latest.fetchedAt, announces: body?.announces } : null
      if (snapshot && (body?.version !== version || body.fetchedAt !== snapshot.fetchedAt || !Array.isArray(snapshot.announces))) throw new Error('快照不完整')
      const missing = !snapshot ? ['snapshot'] : []
      if (!lastAttempt) missing.push('lastAttempt')
      else if (lastAttempt.status !== 'success') missing.push('latestComplete')
      return { ok: true, data: structuredClone({ groupOpenid: openid, snapshot, lastAttempt }),
        coverage: { startDate: day(snapshot?.fetchedAt), endDate: day(snapshot?.fetchedAt), complete: !missing.length, missing } }
    } catch { return { ok: false, code: 'QQBOT_ANNOUNCEMENT_STORAGE', message: '群公告快照读取失败，请检查本地存储。' } }
  }

  retryPreview (ctx, id) {
    return this.transaction(async db => {
      const { scope } = ctx
      const [active, run] = await db.getMany([`active:${scope}`, `run:${scope}:${id}`])
      if (!scope || !ctx.current()) throw stale()
      if (active && active.parentId !== id) throw refused(`群公告刷新任务 ${active.id} 尚未结束，未发起重试。请在该任务结束后重新发送 #QQBot重试群公告刷新 ${id}。`)
      if (active) return { active: { ...active, paused: this.paused.has(scope) } }
      if (!run?.finishedAt || run.scope !== scope || run.id !== id) throw refused('未找到已结束的原任务，请查看群公告刷新记录。')
      if (!run.failed) throw refused('该任务没有失败群。')
      return run
    })
  }

  async lossCandidates (ctx, id) {
    const { scope } = ctx, selected = new Map()
    const add = (openid, meta, target, row) => {
      const last = meta?.lastAttempt
      const code = legacyLoss(last?.error)
      if (!code || !validTarget({ openid, version: meta.version }) || meta.relationshipChecked || last.status !== 'failed') return
      if (target && (target.version !== meta.version || row?.status !== 'failed' || row.finishedAt !== last.finishedAt ||
          row.startedAt !== last.startedAt || row.reason !== last.error)) return
      selected.set(openid, { openid, version: meta.version, startedAt: last.startedAt, finishedAt: last.finishedAt, code, error: last.error })
    }
    const prefix = `meta:${scope}:`
    if (id) {
      // Validate all failed rows before committing any relationship changes.
      const [run, targets] = await this.transaction(db => db.getMany([`run:${scope}:${id}`, `targets:${scope}:${id}`]))
      validateParent(run, scope, id, targets)
      const seen = new Set()
      for (let start = 0; start < run.failed; start += batchSize) {
        if (!ctx.current()) throw stale()
        await this.transaction(async db => {
          const entries = await failedRows(db, run, targets, start, seen)
          const meta = await db.getMany(entries.map(({ target }) => prefix + target.openid))
          entries.forEach(({ target, row }, n) => add(target.openid, meta[n], target, row))
        })
        await yieldToIO()
      }
    } else {
      // The latest per-group attempt also covers single-group lookups. Do
      // not scan announcement bodies or replay all historical task rosters.
      let after
      for (;;) {
        if (!ctx.current()) throw stale()
        const count = await this.transaction(async db => {
          let n = 0
          for await (const [key, meta] of db.iterator({ ...(after ? { gt: after } : { gte: prefix }), lt: prefix + '\uffff', limit: batchSize })) {
            add(key.slice(prefix.length), meta)
            after = key
            n++
          }
          return n
        })
        if (count < batchSize) break
        await yieldToIO()
      }
    }
    return selected
  }

  async resumeLosses (ctx) {
    const { scope } = ctx
    if (!scope || !ctx.localCurrent()) return
    const previous = this.rechecks.get(scope)
    if (previous) {
      if (previous.current()) return previous.promise
      await previous.promise.catch(() => {})
    }
    const pending = await this.transaction(db => db.get(lossKey(scope)))
    if (pending && !pending.finishedAt && ctx.localCurrent()) return this.recheckLosses(ctx, pending.id, pending.operator, pending.token).job.promise
  }

  recheckLosses (ctx, id, operator, resumeToken) {
    const { scope } = ctx
    const previous = this.rechecks.get(scope)
    if (previous) return { job: previous, existing: true }
    const job = { id, checked: 0, removed: 0, retained: 0, skipped: 0, uncertain: 0 }
    const current = () => !job.stopped && (ctx.localCurrent || ctx.current)() && (!ctx.canRelease || ctx.canRelease(operator))
    const check = () => {
      if (!scope || !current()) throw refused('本地解除已暂停，请在原账号核实运行状态及管理权限后继续。')
    }
    job.current = current
    this.rechecks.set(scope, job)
    job.promise = Promise.resolve().then(async () => {
      check()
      const key = lossKey(scope), pageKey = offset => `${key}:targets:${offset}`
      let state = await this.transaction(db => db.get(key))
      if (resumeToken && (state?.token !== resumeToken || state.finishedAt)) return
      if (state && !state.finishedAt) {
        if (state.id !== id) throw refused(`另有本地解除待继续，请发送 #QQBot解除非法群关系${state.id ? ` ${state.id}` : ''}。`)
        if (state.operator !== operator) {
          state.operator = operator
          check()
          await this.transaction(db => db.batch([put(key, state)], { sync: true }))
        }
      } else {
        const targets = [...(await this.lossCandidates({ scope, current }, id)).values()]
        check()
        state = { id, operator, token: randomUUID(), total: targets.length, checked: 0, removed: 0, retained: 0, skipped: 0, uncertain: 0,
          ...(!targets.length && { finishedAt: Date.now() }) }
        const ops = [put(key, state)]
        for (let i = 0; i < targets.length; i += batchSize) ops.push(put(pageKey(i), targets.slice(i, i + batchSize)))
        await this.transaction(db => { check(); return db.batch(ops, { sync: true }) })
      }
      Object.assign(job, state)
      while (!state.finishedAt) {
        check()
        state = await this.transaction(async db => {
          const page = pageKey(state.checked), targets = await db.get(page)
          if (!Array.isArray(targets) || !targets.length || targets.length !== Math.min(batchSize, state.total - state.checked) ||
              targets.some(t => !validTarget(t) || !t.code || legacyLoss(t.error) !== t.code)) throw invalidRun()
          const latest = await db.getMany(targets.map(t => `meta:${scope}:${t.openid}`))
          const next = { ...state, checked: state.checked + targets.length }, batch = []
          for (const [i, t] of targets.entries()) {
            const meta = latest[i], last = meta?.lastAttempt
            if (!meta || meta.relationshipChecked || meta.version !== t.version || last?.status !== 'failed' ||
                last.startedAt !== t.startedAt || last.finishedAt !== t.finishedAt || last.error !== t.error) next.skipped++
            else if (!Number.isSafeInteger(t.startedAt) || t.startedAt <= 0 || !Number.isSafeInteger(t.finishedAt) || t.finishedAt < t.startedAt) next.uncertain++
            else if (meta.fetchedAt != null && (!Number.isSafeInteger(meta.fetchedAt) || meta.fetchedAt >= t.startedAt)) next.retained++
            else batch.push(t)
          }
          check()
          // Group storage records the token atomically with membership. If
          // this checkpoint fails, replay counts that group exactly once.
          if (batch.length) {
            const outcomes = await ctx.release(batch, state.token, current)
            if (outcomes.length !== batch.length) throw invalidRun()
            for (const outcome of outcomes) {
              if (!['removed', 'skipped', 'retained', 'uncertain'].includes(outcome)) throw invalidRun()
              next[outcome]++
            }
          }
          if (next.checked === next.total) next.finishedAt = Date.now()
          await db.batch([put(key, next), { type: 'del', key: page }], { sync: true })
          return next
        })
        Object.assign(job, state)
        await yieldToIO()
      }
    }).catch(error => {
      job.stop = !current() ? '本地解除已暂停，请在原账号核实运行状态及管理权限后继续。' :
        error.userMessage || '本地解除已暂停，请检查存储后重新发送原命令。'
      throw error
    }).finally(() => {
      this.rechecks.delete(scope)
    })
    return { job, existing: false }
  }

  // The roster is immutable. Persist only a small summary and one result per
  // checkpoint, atomically with the content. A restart resumes at processed.
  start (ctx, parentId) {
    return this.transaction(async db => {
      const { scope } = ctx
      if (!scope || !ctx.current()) throw stale()
      const active = await db.get(`active:${scope}`)
      if (active && parentId && active.parentId !== parentId) {
        throw refused(`群公告刷新任务 ${active.id} 尚未结束，未发起重试。请在该任务结束后重新发送 #QQBot重试群公告刷新 ${parentId}。`)
      }
      if (active) return { run: active, existing: true }
      let targets
      if (parentId) {
        const [parent, list] = await db.getMany([`run:${scope}:${parentId}`, `targets:${scope}:${parentId}`])
        validateParent(parent, scope, parentId, list)
        if (!parent.failed) throw refused('该任务没有失败群。')
        const seen = new Set()
        targets = []
        for (let i = 0; i < parent.failed; i += batchSize) {
          if (!ctx.current()) throw stale()
          const entries = await failedRows(db, parent, list, i, seen)
          targets.push(...entries.map(entry => entry.target))
        }
      } else targets = await ctx.groups()
      if (!targets.length) throw refused('当前没有已记录且仍在的群，未创建任务。')
      if (!ctx.current()) throw stale()
      const id = `A${randomBytes(5).toString('hex').toUpperCase()}`
      const run = { id, scope, parentId, startedAt: Date.now(), total: targets.length, processed: 0,
        withContent: 0, empty: 0, skipped: 0, failed: 0, announcements: 0, instructions: 0 }
      const key = `targets:${scope}:${id}`
      await db.batch([put(key, targets), put(`active:${scope}`, run), put(runKey(run), run), put(summaryKey(run), run)], { sync: true })
      this.#pageRosters.delete(key)
      return { run, existing: false }
    })
  }

  async readGroup (ctx, target) {
    const seen = new Set(), items = []
    let cursor = ''
    do {
      if (!ctx.current()) throw stale()
      if (!ctx.valid(target)) return
      if (seen.has(cursor)) throw Object.assign(new Error('重复游标'), { code: 'QQBOT_ANNOUNCES_CURSOR' })
      seen.add(cursor)
      const page = await ctx.query(target.openid, { cursor, limit: 50 })
      validateAnnouncementPage(page, target.openid)
      items.push(...page.announces)
      cursor = page.next_cursor
    } while (cursor)
    return items
  }

  async checkpoint (ctx, run, target, attempt, items, error) {
    return this.transaction(async db => {
      const { scope } = ctx, index = run.processed, finishedAt = Date.now()
      const next = { ...run, processed: index + 1, latest: target.name || target.openid }
      const row = { finishedAt, startedAt: attempt.startedAt }
      let ops = []
      if (ctx.valid(target) && (error || items)) {
        ops = await this.changes(db, scope, target, attempt, error ? 'failed' : 'success', items, error?.reason, finishedAt)
      }
      if (!ctx.current()) throw stale()
      if (!ctx.valid(target) || !ops.length) {
        ops = []
        next.skipped++
        Object.assign(row, { status: 'skipped', reason: '已离群或入群版本已变更' })
      } else if (error) {
        ops.push(put(failureKey(run, next.failed++), index))
        if (error.stop) next.stop = error.reason
        Object.assign(row, { status: 'failed', reason: error.reason })
      } else {
        Object.assign(row, announcementCounts(items), { status: 'success' })
        next[items.length ? 'withContent' : 'empty']++
        next.announcements += row.announcements
        next.instructions += row.instructions
      }
      if (next.stop || next.processed === next.total) next.finishedAt = finishedAt
      ops.push(put(rowKey(run, index), row), put(runKey(run), next), put(summaryKey(run), next),
        queued(next) ? put(`active:${scope}`, next) : { type: 'del', key: `active:${scope}` })
      await db.batch(ops, { sync: true })
      return next
    })
  }

  resume (ctx, requestedId) {
    if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.resolve()
    const { scope } = ctx
    if (!scope || !ctx.current()) return Promise.resolve()
    const previous = this.workers.get(scope)
    if (previous) {
      if (previous.ctx.current() && (!requestedId || previous.id === requestedId)) return previous.promise
      return previous.promise.then(result => result?.id === requestedId && requestedId ? result : this.resume(ctx, requestedId))
    }
    const worker = { ctx, id: requestedId }
    worker.promise = this.work(worker).finally(() => this.workers.delete(scope))
    this.workers.set(scope, worker)
    return worker.promise
  }

  async work (worker) {
    const { ctx } = worker
    const { scope } = ctx
    let run
    try {
      const state = await this.transaction(async db => {
        run = await db.get(`active:${scope}`)
        if (!run) return
        worker.id = run.id
        const targets = await db.get(`targets:${scope}:${run.id}`)
        // A previous version could publish a retry with a null target when
        // a failure index was missing. Keep the history, free the active slot.
        if (run.scope === scope && run.parentId && Array.isArray(targets) && targets.some(t => !validTarget(t))) {
          if (!ctx.current()) throw stale()
          run = { ...run, finishedAt: Date.now(), stop: '旧重试任务名单异常，已停止。请检查原任务失败记录。' }
          await db.batch([put(runKey(run), run), put(summaryKey(run), run), { type: 'del', key: `active:${scope}` }], { sync: true })
          this.paused.delete(scope)
          return
        }
        if (run.scope !== scope || !Array.isArray(targets) || run.total !== targets.length) throw invalidRun()
        return targets
      })
      if (!state) return run
      this.paused.delete(scope)
      while (!this._maintenanceClosing && queued(run) && ctx.current()) {
        const target = state[run.processed], attempt = this.begin()
        let items, error
        try { items = await this.readGroup(ctx, target) } catch (cause) { error = announcementError(cause) }
        if (this._maintenanceClosing || !ctx.current()) return
        run = await this.checkpoint(ctx, run, target, attempt, items, error)
      }
      if (!queued(run)) return run
    } catch (error) {
      if (!ctx.current()) return
      this.paused.add(scope)
      ctx.warn?.(error)
      if (run) return { ...run, paused: true }
      throw error
    }
  }

  // Only pagination reuses immutable rosters. A hit still checks the exact key
  // so removing a roster cannot leave a readable copy in the page cache.
  async #pageTargets (db, key, run) {
    const cached = this.#pageRosters.get(key)
    this.#pageRosters.delete(key)
    if (cached && cached.startedAt === run.startedAt && cached.targets.length === run.total) {
      if (!await hasRoster(db, key)) throw invalidRun()
      this.#pageRosters.set(key, cached)
      return cached.targets
    }
    const targets = await db.get(key)
    if (!Array.isArray(targets) || targets.length !== run.total || targets.some(t => !t?.openid)) throw invalidRun()
    if (targets.length <= maxRosterGroups && Buffer.byteLength(JSON.stringify(targets)) <= maxRosterBytes) {
      if (this.#pageRosters.size >= maxPageRosters) this.#pageRosters.delete(this.#pageRosters.keys().next().value)
      this.#pageRosters.set(key, { startedAt: run.startedAt, targets })
    }
    return targets
  }

  page (scope, id, failuresOnly, page) {
    return this.transaction(async db => {
      const active = await db.get(`active:${scope}`)
      const progress = run => run && ({ ...run, paused: queued(run) && this.paused.has(scope) })
      if (!id) {
        const runs = [], size = 5
        let total = 0
        for await (const [, run] of db.iterator({ ...range(`history:${scope}:`), reverse: true })) {
          if (total >= (page - 1) * size && runs.length < size) runs.push(progress(run))
          total++
        }
        return { active: progress(active), loss: await db.get(lossKey(scope)), runs, total, pages: Math.max(1, Math.ceil(total / size)), page }
      }
      const run = progress(await db.get(`run:${scope}:${id}`))
      const key = `targets:${scope}:${id}`
      if (!run || run.scope !== scope || run.id !== id) {
        this.#pageRosters.delete(key)
        throw refused('未找到该任务，请查看群公告刷新记录。')
      }
      const total = failuresOnly ? run.failed : run.total
      const start = (page - 1) * 20, end = Math.min(start + 20, total)
      const ranks = Array.from({ length: Math.max(0, end - start) }, (_, i) => i + start)
      const indices = failuresOnly && ranks.length ? await db.getMany(ranks.map(rank => failureKey(run, rank))) : ranks
      const targets = await this.#pageTargets(db, key, run)
      if (indices.some(i => !Number.isSafeInteger(i) || i < 0 || i >= targets.length)) throw invalidRun()
      const rows = indices.length ? await db.getMany(indices.map(index => rowKey(run, index))) : []
      const results = indices.map((index, i) => {
        if ((index < run.processed && !rows[i]) || (failuresOnly && rows[i]?.status !== 'failed')) throw invalidRun()
        return { ...structuredClone(targets[index]), index, ...rows[i] }
      })
      return { run, results, pages: Math.max(1, Math.ceil(total / 20)), total, page }
    })
  }

  // Pin the cursor while writes are serialized. The export then streams each
  // group independently without holding the queue or buffering every body.
  exportView (ctx, targets) {
    return this.transaction(async db => {
      const { scope } = ctx, at = Date.now()
      const run = await db.get(`active:${scope}`)
      const paused = Boolean(queued(run) && this.paused.has(scope))
      const active = run && { ...run, paused }
      const pending = active ? (await db.get(`targets:${scope}:${active.id}`)).slice(active.processed) : []
      const versions = new Map(pending.map(t => [t.openid, t.version]))
      const groups = targets.filter(ctx.valid).sort((a, b) => a.openid < b.openid ? -1 : a.openid > b.openid ? 1 : 0)
      const meta = groups.length ? await db.getMany(groups.map(group => `meta:${scope}:${group.openid}`)) : []
      const entries = groups.map((group, i) => {
        const waiting = versions.has(group.openid) && versions.get(group.openid) === group.version
        return { ...group, refreshing: waiting && !paused, paused: waiting && paused,
          meta: meta[i]?.version === group.version ? meta[i] : null }
      })
      const prefix = `body:${scope}:`
      const cursor = db.iterator(range(prefix))
      try {
        let row = await cursor.next()
        return { at, entries, active, close: () => cursor.close(), async read (group) {
          if (group.meta?.fetchedAt == null) return []
          const key = prefix + group.openid
          while (row && row[0] < key) row = await cursor.next()
          if (!row || row[0] !== key || row[1].version !== group.version || row[1].fetchedAt !== group.meta.fetchedAt) throw new Error('群公告内容与快照不匹配。')
          return row[1].announces
        } }
      } catch (error) { await cursor.close(); throw error }
    })
  }
}
