import { randomUUID } from 'node:crypto'
import { getHeapStatistics } from 'node:v8'
import { statfs } from 'node:fs/promises'
import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises'
import { panel } from './storageCommands.js'

// This prefix is part of the history snapshot, including during a no-history
// restore. Never replay a source machine's review list on the target history.
const root = 'historySearch:erase:1:'
const prefixOf = (id, scope) => root + encodeURIComponent(JSON.stringify([String(id), scope])) + ':'
const range = prefix => ({ gte: prefix, lt: prefix + '\uffff', fillCache: false })
const reserve = 64 * 1024 ** 2
const threshold = 10000
const fmt = n => `${(n / 1048576).toFixed(2)} MiB`
const button = (text, cmd = text) => ({ text, callback: '#QQBot' + cmd })
const links = [[button('删除任务'), button('空间分析')], [button('空间回收'), button('删除菜单', '用户管理菜单 删除菜单')]]
const space = () => import('./historySpace.js')
const stopped = () => Object.assign(new Error('账号、任务或存储已变更'), { code: 'QQBOT_HISTORY_DELETE_STALE' })
const sizeLines = info => [`历史共用库 · ${info.engine} · 实际占用 ${fmt(info.bytes)}`, `文件系统可用 ${fmt(info.free)}`,
  ...(Number.isFinite(info.reusable) ? [`库内可复用 ${fmt(info.reusable)} · WAL ${fmt(info.wal || 0)}`] : [])]

function selected (runs, seq) {
  let lo = 0, hi = runs.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (runs[mid][1] < seq) lo = mid + 1
    else hi = mid
  }
  return lo < runs.length && runs[lo][0] <= seq
}

// One writer per physical store. The only work automatically resumed after a
// restart is cleanup of *already committed* rows and physical compaction.
export class HistoryDeletionJobs {
  constructor (store, onError = () => {}) {
    this.store = store
    this.db = store._diskHistory()
    this.onError = error => { try { onError(error) } catch {} }
    this.previews = new Map()
    this.results = new Map()
    this.schedule()
  }

  schedule (ms = 60000) {
    if (this.closed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.worker = this.idle().catch(this.onError).finally(() => { this.worker = null; this.schedule() })
    }, ms)
    this.timer.unref?.()
  }

  async stop () {
    this.closed = true
    clearTimeout(this.timer)
    await Promise.allSettled([this.worker, this.active?.done])
  }

  marker (audit, dialog, rows) {
    const prefix = prefixOf(audit.selfId, audit.account_scope || '')
    // Descending sequences within each batch, ascending batch number.
    return { type: 'put', key: `${prefix}row:${audit.id}:${String(audit.deleted).padStart(16, '0')}`,
      value: [dialog, rows.map(row => Number(row.seq))] }
  }

  available () {
    const search = this.store.historySearch
    return !this.closed && !this.store._timelineStopping && this.db === this.store._diskHistory() &&
      !this.active && !search?.compact?.task && !search?.compact?.countTask
  }

  begin (id, scope, phase, current, total) {
    if (!this.available() || !current()) return
    const prefix = prefixOf(id, scope)
    let finish
    const done = new Promise(resolve => { finish = resolve })
    const job = { id: String(id), scope, prefix, phase, total, current, done, finish, started: Date.now(), deleted: 0 }
    this.active = job
    if (phase.includes('删除历史')) {
      job.measure = space().then(module => module.measureSpace(this.db)).catch(() => undefined)
    } else {
      const last = this.results.get(prefix)
      job.deletion = last?.phase.includes('删除历史') ? last : last?.deletion
    }
    this.results.set(prefix, job)
    return job
  }

  end (job, status) {
    if (!job || job !== this.active) return
    job.ended = Date.now()
    job.status = status
    this.active = null
    job.finish()
    delete job.current
    delete job.finish
  }

  async finishDeletion (job, status) {
    if (!job || this.active !== job) return
    try {
      job.initial ??= await job.measure
      if (job.initial && !this.closed) job.final = await (await space()).measureSpace(this.db)
    } catch (error) { this.onError(error) } finally {
      delete job.measure
      this.end(job, status)
    }
  }

  check (job) {
    if (this.closed || this.store._timelineStopping || this.db !== this.store._diskHistory() ||
        (job && (this.active !== job || !job.current()))) throw stopped()
  }

  async gate (checkCurrent) {
    const job = this.active
    if (job?.measure) {
      job.initial = await job.measure
      delete job.measure
    }
    do {
      this.check(job)
      checkCurrent?.()
      if (!job?.paused) break
      await delay(100)
    } while (true)
    const now = Date.now()
    if (this.db.location && !(now < this.nextCheck)) {
      const disk = await statfs(this.db.location)
      if (disk.bavail * disk.bsize < reserve) throw Object.assign(new Error('可用空间不足 64 MiB'), { code: 'ENOSPC' })
      this.nextCheck = now + 5000
    }
    const load = this.store.indexLoad?.() || {}
    if (!(now < this.sampleAt)) {
      this.memoryBusy = process.memoryUsage().heapUsed > getHeapStatistics().heap_size_limit * 0.75
      this.sampleAt = now + 1000
    }
    const slow = job?.batchAt && now - job.batchAt > 40
    if (load.backlog || load.migration || this.memoryBusy) await delay(40)
    else if (load.highCpu || load.busy || slow) await delay(slow ? 10 : 3)
    this.check(job)
    checkCurrent?.()
    if (job) job.batchAt = Date.now()
  }

  committed (audit, length) {
    const job = this.active
    if (job?.prefix === prefixOf(audit.selfId, audit.account_scope || '')) job.deleted += length
  }

  async idle () {
    const load = this.store.indexLoad?.() || {}
    if (!this.available() || !this.store.historySearch?.ready || load.busy || load.highCpu || load.backlog || load.migration) return
    // Walk distinct scopes, skipping the rest of a possibly huge marker list.
    let start = root
    while (this.available()) {
      let key
      for await (const entry of this.db.keys({ ...range(root), gte: start, limit: 1 })) { key = entry; break }
      if (!key) return
      const part = key.slice(root.length).split(':')[0]
      start = root + part + ';'
      let id, scope
      try { [id, scope] = JSON.parse(decodeURIComponent(part)) } catch { continue }
      if (typeof id !== 'string' || typeof scope !== 'string') continue
      const prefix = prefixOf(id, scope)
      if (!key.startsWith(prefix) || !/^\d+$/.test(id) || !this.available()) continue
      const saved = await this.db.get(prefix + 'state')
      if (!key.startsWith(prefix + 'row:') && !saved?.recover && !(saved?.count >= threshold)) continue
      const task = this.maintain(id, scope, false, () => true)
      if (task) await task
    }
  }

  async review (job) {
    const { prefix, id } = job, db = this.db
    const markers = [], dialogs = new Map()
    let count = 0, more = false
    for await (const [key, [dialog, seqs]] of db.iterator(range(prefix + 'row:'))) {
      if (markers.length >= 131072 || count >= 1048576) { more = true; break }
      if (typeof dialog !== 'string' || !(dialog.startsWith(id + ':') || dialog.startsWith('user:' + id + ':')) ||
          !Array.isArray(seqs) || !seqs.length || !seqs.every(n => Number.isSafeInteger(n) && n > 0)) throw Error('删除复核范围无效')
      const runs = dialogs.get(dialog) || []
      for (const seq of seqs) {
        const last = runs.at(-1)
        if (last && seq === last[0] - 1) last[0] = seq
        else runs.push([seq, seq])
      }
      dialogs.set(dialog, runs)
      markers.push([key, seqs.length])
      count += seqs.length
      if (markers.length % 512 === 0) { await yieldLoop(); await this.gate() }
    }
    if (!count) return false
    // Different requests may have deleted interleaved sequences. Coalesce
    // only overlapping or adjacent runs, never holes in the approved scope.
    let sorted = 0
    for (const runs of dialogs.values()) {
      runs.sort((a, b) => a[0] - b[0])
      let n = 0
      for (const run of runs) {
        if (n && runs[n - 1][1] + 1 >= run[0]) runs[n - 1][1] = Math.max(run[1], runs[n - 1][1])
        else runs[n++] = run
      }
      runs.length = n
      if (++sorted % 1024 === 0) await yieldLoop()
    }
    job.reviewing = count
    await this.store.historySearch.pruneDeleted(id, (dialog, seq) => dialogs.has(dialog) && selected(dialogs.get(dialog), seq),
      () => this.check(job), async scanned => { job.scanned = scanned; await this.gate() })
    for (let i = 0; i < markers.length; i += 512) {
      await this.gate()
      const batch = markers.slice(i, i + 512)
      const ops = batch.map(([key]) => ({ type: 'del', key }))
      // Recount exactly the markers retired by this commit on interruption.
      job.state.index = 0
      job.state.count = (job.state.count || 0) + batch.reduce((n, [, size]) => n + size, 0)
      ops.push({ type: 'put', key: prefix + 'state', value: job.state })
      await db.batch(ops, { sync: true })
      await yieldLoop()
    }
    return more
  }

  maintain (id, scope, manual, current) {
    const job = this.begin(id, scope, '复核删除索引', current)
    if (!job) return
    const key = job.prefix + 'state'
    const write = () => this.db.batch([{ type: 'put', key, value: job.state }], { sync: true })
    return (async () => {
      job.state = await this.db.get(key) || {}
      const { measureSpace, reclaimSpace } = await space()
      job.before = await measureSpace(this.db)
      await this.gate()
      while (await this.review(job)) await this.gate()
      if (manual || job.state.recover || job.state.count >= threshold) {
        job.phase = '空间回收'
        job.state.recover = true
        await write()
        const result = await reclaimSpace(this.db, id, { scope, start: job.state.index || 0, gate: async () => {
          await this.gate()
          const load = this.store.indexLoad?.() || {}
          if (!manual && (load.backlog || load.migration || load.highCpu || load.busy)) throw stopped()
        }, progress: async (completed, total) => {
          job.segment = `${completed}/${total}`
          job.state.index = completed
          await write()
        } })
        job.after = result.after
        job.maintenance = result.maintenance
        await this.db.batch([{ type: 'del', key }], { sync: true })
      }
      this.end(job, '完成')
    })().catch(error => {
      this.end(job, error.code === 'ENOSPC' ? '空间不足，已停止' : '已中断，保留未完成范围')
      if (!this.closed && error.code !== 'QQBOT_HISTORY_DELETE_STALE') this.onError(error)
    })
  }

  async command ({ id, scope, operator, conversation, msg, current, running, raw, reply, delivered }) {
    const prefix = prefixOf(id, scope), owner = JSON.stringify([prefix, operator, conversation])
    const text = msg.replace(/^#q+bot/i, '').trim()
    const show = (body, rows = links) => current() && reply(panel(body, rows, raw))
    const task = this.results.get(prefix)
    const deletion = task?.deletion || task
    const active = task && this.active === task
    if (text.startsWith('删除任务')) {
      const control = /^删除任务\s+(暂停|继续)$/.exec(text)
      if (control && active) task.paused = control[1] === '暂停'
      const report = task ? [task.phase + ' · ' + (task.status || (task.paused ? '已请求暂停' : '运行中')),
        ...(task.reviewing ? [`复核范围 ${task.reviewing} 条 · 已扫描 ${task.scanned || 0} 个索引键`] : []),
        ...(task.segment && task.before.engine === 'level' ? [`已压实 ${task.segment} 段`] : []),
        ...(task.phase.includes('删除历史') ? [`已提交 ${task.deleted}${task.total ? ' / ' + task.total : ''} 条`] : []),
        ...(deletion?.final ? [`删除前 ${fmt(deletion.initial.bytes)} · 删除后 ${fmt(deletion.final.bytes)}`] : []),
        ...(task.after ? [`回收前 ${fmt(task.before.bytes)} · 回收后 ${fmt(task.after.bytes)}`,
          `回收阶段共用库净${task.before.bytes >= task.after.bytes ? '减少' : '增长'} ${fmt(Math.abs(task.before.bytes - task.after.bytes))}，包含同期写入。`] : []),
        ...(task.maintenance ? ['SQLite 空闲页可复用。如需缩小主文件，请备份后在服务器停机整理。'] : [])] : ['当前环境本次启动后暂无任务。']
      const latest = await this.store.listHistoryAudit(id, 1, 1, scope)
      const row = latest.list[0]
      if (row) report.push(`最近删除审计 · ${row.status} · 已提交 ${row.deleted} 条`)
      for await (const _ of this.db.keys({ ...range(prefix + 'row:'), limit: 1 })) { report.push('有删除范围待后台复核。'); break }
      const controls = active ? [[task.paused ? button('继续', '删除任务 继续') : button('暂停', '删除任务 暂停')]] : []
      return show(report.join('\n'), [...controls, ...links, [button('删除日志', '用户管理菜单 删除菜单 删除日志 1')]])
    }
    const confirm = /^空间回收\s+(确认|取消)\s+([a-f0-9]{32})$/.exec(text)
    const now = Date.now()
    for (const [name, value] of this.previews) if (value.until <= now) this.previews.delete(name)
    if (confirm) {
      const preview = this.previews.get(owner)
      if (!preview?.ready || preview.vacuum || preview.token !== confirm[2]) return show('确认已失效，请重新预览。')
      this.previews.delete(owner)
      if (confirm[1] === '取消') return show('已取消本次空间回收。')
      const task = current() && this.maintain(id, scope, true, running)
      return show(task ? '已提交后台回收，可在删除任务查看进度。' : '当前有其他维护任务或存储已变更，请稍后重试。')
    }
    if (text === '空间回收 深度回收') return show('SQLite 深度回收仅支持在服务器停机后执行。聊天中可使用空间回收进行在线复核。')
    if (text !== '空间分析' && text !== '空间回收') return show('请选择删除任务、空间分析或空间回收。')
    if (text !== '空间分析' && current()) this.previews.delete(owner)
    const { measureSpace } = await space()
    const info = await measureSpace(this.db)
    const lines = [...sizeLines(info), '共用库包含其他账号、资料和索引。删除记录后文件可能暂时增大。']
    if (text === '空间分析') return show(lines.join('\n'))
    if (!current() || !this.available()) return show('当前有其他维护任务，请稍后重试。')
    const sqlite = info.engine === 'sqlite'
    if (sqlite) {
      lines.push(`机器人 ${id} · 在线复核已删除记录的索引，统计可复用空闲页，保留现有消息。`,
        '请在本会话 2 分钟内确认在线复核。')
    } else {
      lines.push(`机器人 ${id} · 复核已删除记录的索引，再尝试物理回收。保留现有消息。`,
        '同一机器人各环境共享物理文件。建议低峰操作，期间会有额外磁盘读写。', '请在本会话 2 分钟内确认。')
    }
    const token = randomUUID().replaceAll('-', '')
    const preview = { token, until: Date.now() + 120000 }
    this.previews.set(owner, preview)
    const label = sqlite ? '在线复核' : '确认回收'
    const rows = [[button(label, '空间回收 确认 ' + token), button('取消', '空间回收 取消 ' + token)]]
    const result = await show(lines.join('\n'), rows)
    preview.ready = await delivered(result) === true && current()
    if (preview.ready) preview.until = Date.now() + 120000
    return result
  }
}
