import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import Level from './level.js'
import { pluginPath } from './common.js'

const HISTORY_LIMIT = 100
const runScope = run => run?.account_scope ?? ''
// Old rows can lack a run_id. Bind both detail links and deletion to the exact version shown.
const legacyId = (key, run) => createHash('sha256').update(JSON.stringify([String(key), run])).digest('hex')
// Reproduce the exact existing digest for JSON rows without making another
// complete copy of a run containing thousands of per-group receipts.
async function clearVersion (key, run, checkCurrent) {
  if (!(run.results?.length > 256)) return legacyId(key, run)
  const hash = createHash('sha256').update(`[${JSON.stringify(String(key))},{`)
  let separator = ''
  for (const field of Object.keys(run)) {
    const value = field === 'results' ? '[' : JSON.stringify(run[field])
    if (value === undefined) continue
    hash.update(`${separator}${JSON.stringify(field)}:${value}`)
    separator = ','
    if (field !== 'results') continue
    for (let i = 0; i < run.results.length; i += 256) {
      if (i && typeof setImmediate === 'function') await new Promise(resolve => setImmediate(resolve))
      checkCurrent?.()
      if (i) hash.update(',')
      hash.update(JSON.stringify(run.results.slice(i, i + 256)).slice(1, -1))
    }
    hash.update(']')
  }
  return hash.update('}]').digest('hex')
}
const legacyStatus = row => row.status || (row.ok === true ? 'success' : row.ok === false ? 'failed' : 'unconfirmed')
function legacyView (key, run) {
  const results = run.results?.map(row => ({ ...row, status: legacyStatus(row) }))
  const view = { ...run, legacy_id: legacyId(key, run), results }
  for (const status of ['success', 'failed', 'unconfirmed', 'pending']) {
    view[`${status}_count`] ??= results?.filter(row => row.status === status).length || 0
  }
  return view
}
const readableRun = run => run && typeof run === 'object' && !Array.isArray(run) &&
  (run.results == null || (Array.isArray(run.results) && run.results.every(row => row && typeof row === 'object')))

class GroupProactiveResultStore {
  constructor (directory = join(pluginPath, 'db', 'groupProactiveResults')) {
    this.directory = directory
    this.db = null
    this.opening = null
    this.queue = Promise.resolve()
    this.failedAdds = new Map()
    this.activeRuns = new Map()
    this.auditRecoveryPending = false
  }

  async init () {
    if (this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('群主动存储已关闭')
    if (this.db) return
    if (!this.opening) {
      this.opening = (async () => {
        fs.mkdirSync(this.directory, { recursive: true })
        const db = new Level(this.directory, { skipCleanupPrefixes: ['run:', 'active:', 'progress:'] })
        try {
          await db.open({ cleanup: false })
          this.db = db
        } catch (err) {
          await db.close().catch(() => {})
          throw err
        }
      })().finally(() => { this.opening = null })
    }
    await this.opening
  }

  _prefix (selfId) { return `run:${encodeURIComponent(String(selfId))}:` }

  _key (selfId, run, id) {
    const time = Number.isFinite(Date.parse(run?.started_at)) ? new Date(run.started_at).toISOString() : new Date(0).toISOString()
    return `${this._prefix(selfId)}${time}:${id}`
  }

  async * _entries (selfId, selectedKeys) {
    const prefix = this._prefix(selfId)
    // Keep the iterator snapshot for paging and retention. Recovery reports unreadable rows separately.
    for await (const [key, bytes] of this.db.db.iterator({ gte: prefix, lt: `${prefix}\uffff`, reverse: true, valueEncoding: 'utf8', fillCache: false })) {
      if (selectedKeys && !selectedKeys.has(String(key))) continue
      let run
      try { run = typeof bytes === 'string' ? JSON.parse(bytes) : bytes } catch { continue }
      if (readableRun(run)) yield [key, run]
    }
  }

  async _keys (selfId, scope, { preview = false, selected, checkCurrent } = {}) {
    const keys = []
    for await (const [key, run] of this._entries(selfId, scope === '' ? undefined : selected)) {
      checkCurrent?.()
      if (scope !== undefined && runScope(run) !== scope) continue
      if (scope && preview) {
        keys.push({ key: String(key), version: await clearVersion(key, run, checkCurrent) })
        continue
      }
      if (scope && selected?.has(String(key)) && selected.get(String(key)) !== await clearVersion(key, run, checkCurrent)) {
        throw Object.assign(new Error('群聊主动结果已变更'), { code: 'QQBOT_GROUP_RESULT_CHANGED' })
      }
      const id = scope === '' && (preview || selected) ? await clearVersion(key, run, checkCurrent) : String(key)
      if (!selected || selected.has(id)) keys.push(preview ? id : String(key))
    }
    return keys
  }

  async _write (operation) {
    if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('群主动存储已关闭')
    const next = this.queue.then(async () => { await this.init(); return operation() })
    this.queue = next.catch(error => { if (this._maintenanceClosing) this._maintenanceFailure = error })
    return next
  }

  _activeKey (selfId, run) {
    return `active:${[selfId, runScope(run), run.run_id].map(encodeURIComponent).join(':')}`
  }

  startRun (selfId, run, live) {
    this.writerId ||= randomUUID()
    const key = this._activeKey(selfId, run)
    return this._write(async () => {
      await this.db.db.put(key, { ...run, writer: this.writerId }, { sync: true })
      if (run.account_scope) this.activeRuns.set(key, { selfId, run, live, rows: new Map() })
    })
  }

  saveProgress (selfId, run, index, row) {
    const key = this._activeKey(selfId, run)
    return this._write(async () => {
      await this.db.db.put(`progress:${key}:${index}`, row, { sync: true })
      const active = this.activeRuns.get(key)
      // A pre-transport boundary has no receipt yet. Only publish completed attempts.
      if (!active) return
      if (row.status !== 'unconfirmed' || active.live?.results[index]?.status === 'pending') {
        active.rows.delete(index)
        return
      }
      active.rows.set(index, row)
      // The outcome is durable. The final checkpoint and recovery can retry settlement.
      try { await this._settleProgress(key, active, [index]) } catch (error) {
        return { settlementError: error }
      }
    })
  }

  settleProgressReceipt (selfId, run, index, receipt) {
    const key = this._activeKey(selfId, run)
    return this._write(async () => {
      const active = this.activeRuns.get(key)
      const row = active?.rows.get(index)
      if (!row || row.status !== 'unconfirmed' || !row.audit_id || row.audit_id !== receipt.audit_id ||
          receipt.account_scope !== run.account_scope || receipt.target_id !== row.group_openid || receipt.event_id !== run.run_id) return
      await this._settleProgress(key, active, [index], { ...receipt, raw: receipt.audit_event })
    })
  }

  async _settleProgress (key, active, indices, event) {
    const { selfId, run, live, rows } = active
    const changes = []
    for (const index of indices) {
      const row = rows.get(index)
      if (row.status !== 'unconfirmed' || (event && row.group_openid !== event.target_id)) continue
      const value = await this._applyAudit(selfId, run, row, event)
      if (value !== row) changes.push({ index, value })
    }
    if (!changes.length) return
    await this.db.db.batch(changes.map(({ index, value }) => ({ type: 'put', key: `progress:${key}:${index}`, value })), { sync: true })
    for (const { index, value } of changes) {
      rows.set(index, value)
      const item = live?.results[index]
      if (item?.status !== 'unconfirmed' || item.group_openid !== value.group_openid) continue
      Object.assign(item, value)
      if (value.status !== 'unconfirmed') {
        live.unconfirmed_count--
        live[value.ok ? 'success_count' : 'failed_count']++
        live.updated_at = new Date().toISOString()
      }
    }
  }

  async recoverInterruptedRuns (visit = work => work()) {
    await this.init()
    const db = this.db.db
    const range = { gte: 'active:', lt: 'active:\uffff' }
    for await (const key of db.keys(range)) {
      const [, owner, encodedScope] = String(key).split(':')
      let scope = ''
      try { scope = decodeURIComponent(encodedScope || '') } catch {}
      await visit(async () => {
        const plan = await db.get(key)
        if (plan === undefined || (this.writerId && plan?.writer === this.writerId)) return
        const selfId = decodeURIComponent(String(key).split(':')[1])
        if (!Array.isArray(plan?.results) || !plan.run_id || this._activeKey(selfId, plan) !== key ||
            plan.results.some(row => !row?.group_openid || row.status !== 'pending')) throw new Error('群主动任务计划损坏，已保留原记录')
        const prefix = `progress:${key}:`
        const results = [...plan.results]
        for await (const [progressKey, row] of db.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
          const index = Number(String(progressKey).slice(prefix.length))
          if (!Number.isSafeInteger(index) || `${prefix}${index}` !== progressKey || !results[index] ||
              row?.group_openid !== results[index].group_openid || !['success', 'failed', 'unconfirmed'].includes(row.status)) throw new Error('群主动任务进度与计划不匹配')
          results[index] = row
        }
        const count = status => results.filter(row => row.status === status).length
        const { writer, ...run } = plan
        await this.addRun(selfId, { ...run, results, status: 'interrupted', finished_at: new Date().toISOString(),
          error: '上次运行中断，已按逐群记录恢复结果', success_count: count('success'), failed_count: count('failed'),
          unconfirmed_count: count('unconfirmed'), pending_count: count('pending') })
      }, owner, scope)
    }
  }

  async addRun (selfId, run, { existingOnly = false, applyAudits = true, onAuditError } = {}) {
    return this._write(async () => {
      const activeKey = this._activeKey(selfId, run)
      if (applyAudits) run = await this._applyRunAudits(selfId, run, undefined, this.activeRuns.get(activeKey)?.rows, onAuditError)
      const legacyKey = this._key(selfId, run, run.run_id || randomUUID())
      const scope = runScope(run)
      let key = scope ? `${legacyKey}:${encodeURIComponent(scope)}` : legacyKey
      const existing = await this._keys(selfId, scope)
      if (existing.includes(legacyKey)) key = legacyKey
      const previous = this.failedAdds.get(key)
      if (previous?.cleared) {
        this.activeRuns.delete(activeKey)
        return
      }
      try {
        if ((existingOnly || previous?.clearPending) && !existing.includes(key)) {
          if (previous?.clearPending) previous.cleared = true
          this.activeRuns.delete(activeKey)
          return
        }
        const keys = [...new Set([key, ...existing])].sort().reverse()
        const operations = keys.slice(HISTORY_LIMIT).map(key => ({ type: 'del', key }))
        if (!operations.some(operation => operation.key === key)) operations.unshift({ type: 'put', key, value: run })
        if (run.run_id && Array.isArray(run.results)) {
          operations.push({ type: 'del', key: activeKey })
          for (let i = 0; i < run.results.length; i++) operations.push({ type: 'del', key: `progress:${activeKey}:${i}` })
        }
        await this.db.db.batch(operations, { sync: true }).catch(async error => {
          const saved = await this.db.db.get(key).catch(() => undefined)
          if (saved === undefined || JSON.stringify(saved) !== JSON.stringify(run)) throw error
        })
      } catch (error) {
        if (!previous) this.failedAdds.set(key, { cleared: false })
        throw error
      }
      this.failedAdds.delete(key)
      this.activeRuns.delete(activeKey)
      return run
    })
  }

  async _applyAudit (selfId, run, row, event) {
    if (row.status !== 'unconfirmed' || !row.group_openid || (event && event.target_id !== row.group_openid)) return row
    if (!row.audit_id && this.lookupAuditOrigin && run.run_id) {
      const origin = await this.lookupAuditOrigin({ account_scope: run.account_scope, kind: 'group-proactive', target_id: row.group_openid, event_id: run.run_id })
      if (origin?.audit_id) row = { ...row, audit_id: origin.audit_id, audit_raw: origin.raw }
    }
    if (!row.audit_id || (event && event.audit_id !== row.audit_id)) return row
    const decision = event || await this.lookupAuditDecision?.(selfId, run.account_scope, row.audit_id, row.group_openid, 'group')
    if (!decision || !['passed', 'rejected'].includes(decision.status) ||
        (decision.self_id != null && String(decision.self_id) !== String(selfId)) ||
        (decision.account_scope && decision.account_scope !== run.account_scope) || (decision.audit_id && decision.audit_id !== row.audit_id) ||
        (decision.target_id && decision.target_id !== row.group_openid) || (decision.type && decision.type !== 'group') ||
        (decision.bound_target_id && decision.bound_target_id !== row.group_openid) || (decision.bound_type && decision.bound_type !== 'group')) return row
    const ok = decision.status === 'passed'
    if (ok && (typeof decision.message_id !== 'string' || !decision.message_id.trim() ||
        decision.message_id.trim() === String(row.audit_id).trim() || decision.message_id.trimStart().startsWith('msg_auditid_'))) return row
    return { ...row, ok, status: ok ? 'success' : 'failed', error: ok ? '' : '消息审核未通过', audit_event: decision.raw,
      ...(ok && { message_id: decision.message_id }) }
  }

  async _applyRunAudits (selfId, run, event, progress, onAuditError) {
    if (!run.account_scope || !run.results?.some(row => row.status === 'unconfirmed')) return run
    const results = await Promise.all(run.results.map((row, index) => {
      // A queued checkpoint may have been copied before settlement committed.
      const saved = progress?.get(index)
      if (row.status === 'unconfirmed' && saved?.audit_id && saved.group_openid === row.group_openid &&
          (!row.audit_id || row.audit_id === saved.audit_id)) row = saved
      return this._applyAudit(selfId, run, row, event).catch(error => {
        if (!onAuditError) throw error
        this.auditRecoveryPending = true
        onAuditError(error)
        return row
      })
    }))
    if (results.every((row, i) => row === run.results[i])) return run
    const count = status => results.filter(row => row.status === status).length
    return { ...run, results, success_count: count('success'), failed_count: count('failed'), unconfirmed_count: count('unconfirmed') }
  }

  recoverAudits (visit = work => work()) {
    return this._write(async () => {
      for (const [key, active] of this.activeRuns) {
        await visit(() => this._settleProgress(key, active, active.rows.keys()), active.selfId, runScope(active.run))
      }
      for await (const key of this.db.db.keys({ gte: 'run:', lt: 'run:\uffff' })) {
        await visit(async () => {
          const selfId = decodeURIComponent(String(key).split(':')[1])
          const run = await this.db.db.get(key)
          if (!readableRun(run)) throw new Error('群主动历史结果损坏，已保留原记录')
          // Legacy keys omit the environment. Only the decoded run can supply it.
          await visit(async () => {
            const value = await this._applyRunAudits(selfId, run)
            if (value !== run) await this.db.db.put(key, value, { sync: true })
          }, selfId, runScope(run))
        }, String(key).split(':')[1])
      }
    })
  }

  settleAudit (event) {
    if (!event.account_scope || !event.target_id || !event.audit_id || (event.type && event.type !== 'group')) return
    return this._write(async () => {
      for (const [key, active] of this.activeRuns) {
        if (active.run.account_scope !== event.account_scope || String(active.selfId) !== String(event.self_id)) continue
        await this._settleProgress(key, active, active.rows.keys(), event)
      }
      const changes = []
      for await (const [key, run] of this._entries(event.self_id)) {
        if (run.account_scope !== event.account_scope) continue
        const value = await this._applyRunAudits(event.self_id, run, event)
        if (value !== run) changes.push({ type: 'put', key, value })
      }
      if (changes.length) await this.db.db.batch(changes, { sync: true })
    })
  }

  async _prune (selfId) {
    const counts = new Map(), deletes = []
    for await (const [key, run] of this._entries(selfId)) {
      const scope = runScope(run), count = (counts.get(scope) || 0) + 1
      counts.set(scope, count)
      if (count > HISTORY_LIMIT) deletes.push({ type: 'del', key })
    }
    if (deletes.length) await this.db.db.batch(deletes, { sync: true })
  }

  async migrate (config, configSave) {
    await this.init()
    for (const [selfId, settings] of Object.entries(config.groupProactive?.bots || {})) {
      if (!Array.isArray(settings?.results)) continue
      const legacy = settings.results
      await this._write(async () => {
        for (const [index, run] of legacy.entries()) {
          if (!run || typeof run !== 'object') continue
          const hash = createHash('sha256').update(JSON.stringify(run)).digest('hex')
          const id = run.run_id || `legacy-${String(legacy.length - index).padStart(6, '0')}-${hash}`
          const key = this._key(selfId, run, id)
          const marker = `migrated:${key}`
          const migrated = await this.db.db.get(marker).catch(error => {
            if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
          })
          if (migrated) continue
          await this.db.db.batch([{ type: 'put', key, value: run }, { type: 'put', key: marker, value: true }], { sync: true })
        }
        await this._prune(selfId)
      })
      delete settings.results
      try { await configSave() } catch (error) {
        if (config.groupProactive?.bots?.[selfId] === settings) settings.results ??= legacy
        throw error
      }
    }
  }

  async listRuns (selfId, requestedPage = 1, pageSize = 10, scope, checkCurrent) {
    await this.init()
    await this.queue
    checkCurrent?.()
    const requested = Math.max(1, Number(requestedPage) || 1)
    let total = 0, list = [], lastPage = []
    // Read values and count from the same iterator snapshot as a concurrent clear.
    for await (const [key, run] of this._entries(selfId)) {
      checkCurrent?.()
      if (scope !== undefined && runScope(run) !== scope) continue
      if (total % pageSize === 0) {
        lastPage = []
        if (total / pageSize + 1 === requested) list = lastPage
      }
      lastPage.push(scope === '' ? legacyView(key, run) : run)
      total++
    }
    const pageCount = Math.max(1, Math.ceil(total / pageSize))
    return { list: requested > pageCount ? lastPage : list, page: Math.min(pageCount, requested), pageCount, total }
  }

  async planClearRuns (selfId, scope, checkCurrent) {
    await this.init()
    await this.queue
    checkCurrent?.()
    return this._keys(selfId, scope, { preview: true, checkCurrent })
  }

  async getRun (selfId, scope, id, checkCurrent) {
    await this.init()
    await this.queue
    checkCurrent?.()
    const short = scope === '' && /^[a-f0-9]{8}$/i.test(id)
    let match
    for await (const [key, run] of this._entries(selfId)) {
      checkCurrent?.()
      if (runScope(run) !== scope) continue
      if (scope !== '') {
        if (run.run_id === id) return run
        continue
      }
      const digest = legacyId(key, run)
      if (digest === id) return legacyView(key, run)
      if (!short || !digest.startsWith(id.toLowerCase())) continue
      if (match) throw Object.assign(new Error('旧结果短编号重复，请使用列表中的完整详情命令。'), { code: 'QQBOT_LEGACY_ID_AMBIGUOUS' })
      match = legacyView(key, run)
    }
    return match
  }

  async clearRuns (selfId, snapshot, checkCurrent, scope) {
    return this._write(async () => {
      checkCurrent?.()
      const selected = scope ? new Map(snapshot.map(({ key, version }) => [key, version])) : new Set(snapshot)
      const keys = await this._keys(selfId, scope, { selected, checkCurrent })
      checkCurrent?.()
      if (keys.length) {
        for (const key of keys) {
          const pending = this.failedAdds.get(key)
          if (pending) pending.clearPending = true
        }
        await this.db.db.batch(keys.map(key => ({ type: 'del', key })), { sync: true }).catch(async error => {
          const remaining = await this._keys(selfId, scope, { selected, checkCurrent }).catch(() => null)
          if (!remaining || remaining.length) throw error
        })
        for (const key of keys) {
          const pending = this.failedAdds.get(key)
          if (pending) pending.cleared = true
        }
      }
      return keys.length
    })
  }

  flush () { return this.queue }

  async close () {
    if (this.opening) await this.opening
    await this.queue
    if (this._maintenanceFailure) throw this._maintenanceFailure
    if (this._maintenanceClosing) {
      if ([...this.failedAdds.values()].some(entry => !entry.cleared)) throw Error('群主动发送结果未保存')
      this._maintenanceClosed = true
    }
    if (this.db) {
      await this.db.close()
      this.db = null
      this.activeRuns.clear()
      this.writerId = undefined
    }
  }
}

export const groupProactiveResultStore = new GroupProactiveResultStore()
export { GroupProactiveResultStore }
