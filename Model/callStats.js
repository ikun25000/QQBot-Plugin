import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { wsStore } from './wsStore.js'
import { getQQBotAccountScope } from './messageIdentity.js'
import { migrateDaily } from './dailyMigration.js'

const directory = fileURLToPath(new URL('../db/callStats', import.meta.url))
const owners = new WeakMap()
const pad = value => String(value).padStart(2, '0')
// Follow Dau.ensureCurrentDay and node-schedule's local business day.
const day = time => {
  const d = new Date(time)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const midnight = date => new Date(`${date}T00:00:00`).getTime()
const dailyKey = (scope, date) => `daily:${scope}:${date}`
const range = prefix => ({ gte: prefix, lt: `${prefix}\uffff` })
const put = (key, value) => ({ type: 'put', key, value })
const targetKey = (type, id) => JSON.stringify([type, type === 'user' && /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id])
const auditPrefix = (scope, id) => `audit:${scope}:${JSON.stringify(id)}:`
const reviewPrefix = (scope, date) => `review:${scope}:${date}:`
const count = row => row.success + row.error + row.pending
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const failure = (code, message) => ({ ok: false, code, message })
const stale = () => failure('QQBOT_ACCOUNT_CHANGED', '机器人连接已变化，请重新获取机器人对象。')

export class CallStatsStore {
  constructor ({ path = directory, now = Date.now, open = () => wsStore.db('callStats'), lookupAudit, warn } = {}) {
    Object.assign(this, { path, now, open, lookupAudit, warn })
    this.queues = new Map()
    this.incomplete = new Map()
    this.retryScopes = new Set()
  }

  // Keep snapshots ordered with their own account's mutations. Opening the
  // shared Level handle must still be single-flight, including after failure.
  serial (scope, operation) {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.reject(Error('调用统计已关闭'))
    const previous = this.queues.get(scope) || Promise.resolve()
    const work = previous.then(async () => {
      if (!this.db) {
        this.opening ||= Promise.resolve().then(() => this.open(this.path)).finally(() => { this.opening = null })
        this.db = await this.opening
      }
      // A full disk may also have prevented the warning marker itself. Retry
      // it on recovery without replaying any increments whose commit is unknown.
      for (const [key, pending] of this.incomplete) {
        if (!key.startsWith(`missing:${scope}:`) && !key.startsWith(`review:${scope}:`)) continue
        try {
          // The settlement may have committed before its acknowledgement failed.
          if (!pending || await this.db.get(pending)) await this.db.put(key, true, { sync: true })
          this.incomplete.delete(key)
        } catch { break }
      }
      return operation(this.db)
    })
    const tail = work.catch(() => {}).then(() => {
      if (this.queues.get(scope) === tail) this.queues.delete(scope)
    })
    this.queues.set(scope, tail)
    return work
  }

  write (scope, date, operation) {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.resolve()
    return this.serial(scope, operation).catch(error => this.mark(`missing:${scope}:${date}`, error, scope))
  }

  mark (key, error, scope, pending) {
    if (this.incomplete.has(key)) return
    this.incomplete.set(key, pending)
    try { this.warn?.(error, scope) } catch {}
    return this.serial(scope, () => {}).catch(() => {})
  }

  async flush (scope) {
    if (scope) {
      while (this.queues.has(scope)) await this.queues.get(scope)
    } else {
      while (this.queues.size) await Promise.all(this.queues.values())
    }
  }

  bind (bot, scope, enabled) {
    const sdk = bot.sdk
    const current = () => !bot.disabledRuntime && bot.sdk === sdk && getQQBotAccountScope(bot.uin, bot) === scope && (!globalThis.Bot || globalThis.Bot[bot.uin] === bot)
    owners.set(bot, { store: this, scope, enabled, current })
    if (enabled() || existsSync(this.path)) {
      // The same account queue orders conversion, audit recovery and live
      // increments. On failure the old header + absolute overrides stay live.
      this.serial(scope, db => migrateDaily(db, { scope })).catch(error => {
        try { this.warn?.(error, scope) } catch {}
      })
      this.setting(scope, enabled())
      this.recover(scope)
    }
    return {
      enabled,
      flush: () => this.flush(scope),
      retryAudits: () => {
        if (this.lookupAudit && this.retryScopes.has(scope) && current()) return this.recover(scope)
      },
      setting: state => this.setting(scope, state),
      savePlugins: () => {
        const { today, call_stats: calls } = bot.dau
        if (today && calls) {
          const snapshot = { ...calls }
          this.write(scope, today, db => db.put(`plugins:${scope}:${today}`, snapshot))
        }
      },
      query: options => getCallStats(bot, options)
    }
  }

  async loadDay (db, scope, date, time) {
    const row = await db.get(dailyKey(scope, date))
    if (row) return row
    const since = await db.get(`since:${scope}`)
    return { startedAt: since && since <= time ? Math.max(since, midnight(date)) : time, interfaces: {} }
  }

  setting (scope, enabled) {
    const time = this.now(), date = day(time)
    return this.write(scope, date, async db => {
      const key = `since:${scope}`, since = await db.get(key)
      if (Boolean(since) === enabled) return
      const row = await this.loadDay(db, scope, date, time)
      if (!enabled) row.interrupted = true
      else if (row.interrupted) row.resumedAt = time
      await db.batch([put(dailyKey(scope, date), row), enabled ? put(key, time) : { type: 'del', key }], { sync: true })
    })
  }

  begin (scope, { method, path, type, target }, time = this.now()) {
    const date = day(time), route = `${method} ${path}`, key = dailyKey(scope, date)
    let started = false, finished = false
    this.write(scope, date, async db => {
      const routeKey = `${key}:${route}`
      let counts = await db.get(routeKey)
      if (!counts) {
        // The old daily row remains the baseline for untouched routes. Once
        // copied, a route record replaces its old entry, even across restarts.
        let row = await db.get(key)
        if (!row) {
          row = await this.loadDay(db, scope, date, time)
          await db.put(key, row, { sync: true })
        }
        counts = row.interfaces[route] || { method, path, success: 0, error: 0, pending: 0 }
      }
      counts.pending++
      await db.put(routeKey, counts, { sync: true })
      started = true
    })
    return ({ state, auditId }) => {
      if (finished) return
      finished = true
      if (state === 'pending' && !auditId) return
      this.write(scope, date, async db => {
        if (!started) return
        if (state !== 'pending') return this.finish(db, scope, date, route, state)
        const pendingKey = auditPrefix(scope, auditId) + targetKey(type, target)
        const item = { date, route, type, target, auditId }
        // One decision cannot confirm two different attempts with the same ID.
        if (await db.get(pendingKey)) return
        await db.put(pendingKey, item, { sync: true })
        await this.reconcile(db, scope, pendingKey, item)
      })
    }
  }

  async finish (db, scope, date, route, state, pendingKey) {
    const key = dailyKey(scope, date), routeKey = `${key}:${route}`
    const counts = await db.get(routeKey) || (await db.get(key))?.interfaces[route]
    if (!counts?.pending) throw new Error('接口待确认计数缺失')
    counts.pending--
    counts[state]++
    const ops = [put(routeKey, counts)]
    const review = pendingKey && reviewPrefix(scope, date) + pendingKey
    if (pendingKey) ops.push({ type: 'del', key: pendingKey }, { type: 'del', key: review })
    await db.batch(ops, { sync: true })
    if (review) this.incomplete.delete(review)
  }

  async reconcile (db, scope, key, item, decision) {
    const { auditId, type, target, date, route } = item
    try {
      decision ||= await this.lookupAudit?.(JSON.parse(scope)[0], scope, auditId, target, type)
      if (!decision || !['passed', 'rejected'].includes(decision.status)) return
      await this.finish(db, scope, date, route, decision.status === 'passed' ? 'success' : 'error', key)
    } catch (error) {
      // The dispatch and its audit ID are already durable. A failed atomic
      // settlement can be retried while this exact pending record exists.
      this.retryScopes.add(scope)
      void this.mark(reviewPrefix(scope, date) + key, error, scope, key)
    }
  }

  recover (scope, decision) {
    const prefix = decision ? auditPrefix(scope, decision.audit_id) : `audit:${scope}:`
    return this.serial(scope, async db => {
      if (!decision) {
        this.retryScopes.delete(scope)
        // Older versions marked the entire account on a recovery error. Bind
        // that uncertainty only to audits already outstanding at startup.
        const legacy = `missing:${scope}:*`
        if (await db.get(legacy)) {
          const ops = [{ type: 'del', key: legacy }]
          for await (const [key, item] of db.iterator(range(prefix))) ops.push(put(reviewPrefix(scope, item.date) + key, true))
          await db.batch(ops, { sync: true })
        }
        if (!this.lookupAudit) return
      }
      const target = decision?.bound_target_id || decision?.target_id
      const type = decision?.bound_type || decision?.type
      if (target && type) {
        const key = prefix + targetKey(type, target), item = await db.get(key)
        if (item) await this.reconcile(db, scope, key, item, decision)
        return
      }
      // A targetless decision is safe only when there is one matching send.
      let match
      for await (const [key, item] of db.iterator(range(prefix))) {
        if (!decision) await this.reconcile(db, scope, key, item)
        else if (match) return
        else match = [key, item]
      }
      if (match) await this.reconcile(db, scope, ...match, decision)
    }).catch(error => {
      // A failed scan/read did not change any counters or consume a receipt.
      this.retryScopes.add(scope)
      try { this.warn?.(error, scope) } catch {}
    })
  }

  async needsReview (db, scope, date) {
    const prefix = reviewPrefix(scope, date)
    for (const [key, pending] of this.incomplete) if (key.startsWith(prefix) && await db.get(pending)) return true
    for await (const _ of db.keys({ ...range(prefix), limit: 1 })) return true
    // Retain the warning if the startup conversion itself could not be saved.
    if (await db.get(`missing:${scope}:*`)) {
      for await (const [, item] of db.iterator(range(`audit:${scope}:`))) if (item.date === date) return true
    }
    return false
  }

  snapshot (scope, date, time) {
    return this.serial(scope, async db => {
      let row = await db.get(dailyKey(scope, date))
      const since = await db.get(`since:${scope}`)
      if (!row && since && date === day(time)) row = await this.loadDay(db, scope, date, time)
      if (row) {
        const prefix = `${dailyKey(scope, date)}:`
        for await (const [key, counts] of db.iterator(range(prefix))) row.interfaces[key.slice(prefix.length)] = counts
      }
      const key = `missing:${scope}:${date}`
      const incomplete = this.incomplete.has(key) || await db.get(key) || await this.needsReview(db, scope, date)
      return { row, calls: await db.get(`plugins:${scope}:${date}`), incomplete }
    })
  }
}

export async function getCallStats (bot, options = {}) {
  const owner = owners.get(bot)
  if (!owner?.current()) return stale()
  if (!options || typeof options !== 'object' || Array.isArray(options)) return failure('INVALID_ARGUMENT', '调用统计参数无效')
  const { store, scope } = owner
  const time = store.now(), today = day(time)
  const { date = today, page = 1, pageSize = 10 } = options
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date) || day(midnight(date)) !== date || date > today) return failure('INVALID_DATE', '请指定有效的 YYYY-MM-DD 日期，不能查询未来日期。')
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) return failure('INVALID_PAGE', '页码须为正整数，每页可查 1～1000 条。')
  const enabled = Boolean(owner.enabled())
  const missing = []
  let row, calls, incomplete
  if (!enabled) missing.push('disabled')
  else {
    const dau = bot.dau
    // The HTTP counters and last saved plugin ranking remain readable even
    // if DAU is still initializing or its archive is temporarily offline.
    let live, dauFailed = false
    if (dau?.dauDB) {
      try {
        await dau.ensureCurrentDay()
        if (dau._queryUnavailable) dauFailed = true
        else if (dau.today === date && dau.call_stats) live = { ...dau.call_stats }
      } catch { dauFailed = true }
    }
    if (!owner.current() || !owner.enabled()) return stale()
    try {
      const snapshot = await store.snapshot(scope, date, time)
      row = snapshot.row
      incomplete = snapshot.incomplete
      calls = live || snapshot.calls
    } catch { return failure('CALL_STATS_READ_FAILED', '调用统计读取失败，无法确认数据是否完整，请检查统计存储后重试。') }
    if (!calls && !dauFailed && dau?.dauDB && date !== dau.today) {
      try { calls = await dau.getDB('call_stats', date) } catch { dauFailed = true }
    }
    if (!owner.current() || !owner.enabled()) return stale()
    if (dauFailed) missing.push('dau')
    if (!row) missing.push('interfaces')
    if (!calls) missing.push('plugins')
    if (incomplete) missing.push('storage')
    if (row?.startedAt > midnight(date) || row?.interrupted) missing.push('partialDay')
  }
  const interfaces = Object.values(row?.interfaces || {}).sort((a, b) => count(b) - count(a) || compare(a.method, b.method) || compare(a.path, b.path))
  const plugins = Object.entries(calls || {}).filter(([name, value]) => name && Number.isSafeInteger(value) && value >= 0)
    .map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
  const total = interfaces.length, pageCount = Math.max(1, Math.ceil(total / pageSize))
  if (page > pageCount) return failure('INVALID_PAGE', `接口共 ${pageCount} 页，请输入有效页码。`)
  const sum = key => row ? interfaces.reduce((n, item) => n + item[key], 0) : null
  const covered = row || calls ? date : null
  return { ok: true, data: { enabled, plugins, interfaces: interfaces.slice((page - 1) * pageSize, page * pageSize),
    success: sum('success'), error: sum('error'), pending: sum('pending'), page, pageSize, pageCount, total },
    coverage: { startDate: covered, endDate: covered, complete: !missing.length, missing, startedAt: row?.startedAt ?? null,
      resumedAt: row?.resumedAt ?? null, asOf: time } }
}

export function callStatsMessage ({ data, coverage }, event, button) {
  const clock = time => `${pad(new Date(time).getHours())}:${pad(new Date(time).getMinutes())}`
  const { page, pageCount, interfaces, plugins } = data
  const lines = [`${day(coverage.asOf)} 今日调用统计 · 截至 ${clock(coverage.asOf)}`]
  if (coverage.missing.includes('partialDay')) lines.push(`当日统计不完整，${clock(coverage.startedAt)} 起算${coverage.resumedAt ? `，${clock(coverage.resumedAt)} 恢复` : ''}`)
  if (coverage.missing.includes('storage')) lines.push('调用统计保存失败，数据不完整')
  if (coverage.missing.includes('dau')) lines.push('DAU 暂不可用，插件排行仅显示已保存的记录')
  lines.push('插件调用 Top 10')
  if (coverage.missing.includes('plugins')) lines.push(event.bot.dau?.dauDB ? '暂无插件记录' : 'DAU数据库未开启，无法查询插件排行')
  else if (!plugins.length) lines.push('暂无插件调用')
  for (const [index, plugin] of plugins.slice(0, 10).entries()) lines.push(`${index + 1}. ${plugin.name}  ${plugin.count} 次`)
  lines.push('', `接口调用次数 · 第 ${page}/${pageCount} 页`)
  if (data.success === null) lines.push('暂无接口统计记录')
  else lines.push(`成功 ${data.success}  错误 ${data.error}  待确认 ${data.pending}`)
  for (const row of interfaces) lines.push(`${row.method} ${row.path}  ❌:${row.error}|✔️:${row.success}${row.pending ? `  待确认 ${row.pending}` : ''}`)
  const link = (text, command) => ({ text, callback: `#QQBot${command}`, ...(event.message_type === 'group' && { permission: event.user_id }) })
  const rows = [[link('dau', 'dau'), link('daupro', 'daupro')], [link('调用统计', '调用统计'), link('用户统计', '用户统计')]]
  if (pageCount > 1) {
    const next = page < pageCount ? page + 1 : page - 1
    lines.push(`翻页：#QQBot调用统计 接口 ${next}`)
    rows.push([page > 1 && link('上一页', `调用统计 接口 ${page - 1}`), page < pageCount && link('下一页', `调用统计 接口 ${page + 1}`)].filter(Boolean))
  }
  return [lines.join('\n'), button(...rows)]
}
