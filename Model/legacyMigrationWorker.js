import { setImmediate as yieldToIO, setTimeout as delay } from 'node:timers/promises'
import { migrateLegacyAccounts, moduleNames } from './legacyScope.js'
import { runLegacyMigration } from './dataMigration.js'

const stages = { backup: '建立备份', verify: '核验备份', copy: '写入校验', scan: '扫描中', finalize: '收尾' }
export const phases = { user: '用户资料', group: '群资料', groupHistory: '群聊历史', userHistory: '私聊历史', blackUser: '用户黑名单',
  blackGroup: '群黑名单', cancel: '注销记录', pendingCancel: '待注销记录', fullBinding: '全量绑定', fullGroupEvent: '全量群事件' }
const amount = row => row.stage === 'backup' ? row.backupProcessed ?? 0 : row.current ?? row.verified ?? row.processed ?? 0

function duration (ms) {
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 60) return `${seconds}秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分${seconds % 60}秒`
  return `${Math.floor(seconds / 3600)}小时${Math.floor(seconds / 60) % 60}分`
}

export function migrationProgressText (row) {
  const current = amount(row), unit = row.unit || '条'
  const total = row.stage === 'backup' ? 0 : row.total
  const parts = [phases[row.phase], stages[row.stage] || '处理中'].filter(Boolean)
  if (total > 0) {
    const percent = current < total ? Math.min(99.9, current * 100 / total) : 100
    parts.push(`本阶段 ${percent.toFixed(1)}%`, `${current}/${total}${unit}`)
  } else parts.push(`${row.stage === 'backup' ? '已备份' : '已处理'} ${current} ${unit}`)
  if (row.dialogTotal > 0 && unit === '会话' && row.stage === 'copy') {
    parts.push(`当前会话 ${Math.min(100, 100 * row.dialogCurrent / row.dialogTotal).toFixed(1)}%（${row.dialogCurrent}/${row.dialogTotal}条）`)
  }
  if (row.rate > 0) parts.push(`${Number(row.rate.toFixed(row.rate < 1 ? 2 : 1))}${unit}/秒`)
  if (row.etaMs > 0) parts.push(`本阶段预计剩余${duration(row.etaMs)}`)
  return parts.join(' · ')
}

export function verifiedCount (state) {
  if (!Number.isSafeInteger(state.processed) || state.processed < 0 || !Number.isSafeInteger(state.verified) || state.verified < 0) return
  return Math.max(0, Math.min(state.verified, state.processed - (state.unconfirmed || 0)))
}

export function reviewStatus (state, worker) {
  if (state?.status === 'completed') return state.unconfirmed ? '复核结束，仍有未确认项' : '已完成'
  if (state?.status === 'failed') return '中断，待重试'
  if (state?.status === 'running') return worker?.status === 'paused' ? '已暂停' : '迁移中'
  return state?.status === 'waiting' ? '等待中' : '待检查'
}

export function createLegacyMigrationWorker (options) {
  const state = { status: 'idle', paused: false, waitingForMessages: false, accounts: options.prepared || new Map() }
  let task, pause, sample, active, lastBatch = 0
  const now = options.now || Date.now

  // Only called between work units, never from a database commit or a
  // message write queue. A long pause must not pin a business lock.
  async function gate () {
    const before = now()
    await yieldToIO()
    const lag = now() - before
    const slow = lastBatch && before - lastBatch > 150
    if (lag > 20 || slow) await delay(Math.min(100, Math.max(10, lag)))
    while (pause || options.busy?.()) {
      state.waitingForMessages = !pause
      if (pause) {
        state.status = 'paused'
        await pause.promise
      } else await delay(50)
    }
    state.waitingForMessages = false
    lastBatch = now()
  }

  function emit () {
    if (!active || pause || !sample) return
    const { id, key, account } = active, row = account.modules[key]
    if (row?.status !== 'running') return
    const time = now()
    if (time - sample.at >= 10000 && amount(row) === sample.current) row.rate = row.etaMs = 0
    sample.logged = time
    sample.percent = row.total > 0 ? Math.floor(amount(row) * 100 / row.total) : 0
    const waiting = state.waitingForMessages ? ' · 等待消息积压回落' : ''
    try { options.log?.(id, `[旧版数据迁移] ${moduleNames[key]} ${migrationProgressText(row)}${waiting}`) } catch {}
  }

  function publish (id, account) {
    state.accounts.set(id, account)
    const key = Object.keys(account.modules).find(key => account.modules[key].status === 'running')
    if (key && (!active || active.id !== id || active.key !== key)) {
      active = { id, key, account }
      sample = null
    } else if (!key && active?.id === id) active = null
    options.onProgress?.(id, account)
  }

  function report (job, progress) {
    if (!active || job !== `legacy-${active.key}:${active.account.scope}` || (progress.status && progress.status !== 'running')) return
    const { id, key, account } = active
    const row = account.modules[key], time = now()
    const changed = (progress.stage && progress.stage !== row.stage) || (progress.phase && progress.phase !== row.phase)
    if (changed) {
      delete row.current
      delete row.total
      delete row.unit
      delete row.dialogTotal
      delete row.dialogCurrent
    }
    Object.assign(row, progress)
    const current = amount(row)
    if (changed || !sample || current < sample.current || row.unit !== sample.unit) {
      sample = { current, at: time, unit: row.unit, logged: sample?.logged ?? time, percent: 0 }
      row.rate = row.etaMs = 0
    } else if (current > sample.current && time > sample.at) {
      const speed = (current - sample.current) * 1000 / (time - sample.at)
      row.rate = row.rate ? row.rate * 0.75 + speed * 0.25 : speed
      row.etaMs = row.total > current ? (row.total - current) * 1000 / row.rate : 0
      if (time - sample.at >= 500) Object.assign(sample, { at: time, current })
    }
    const crossed = row.total > 0 && Math.floor(current * 100 / row.total) > sample.percent
    if ((changed && (row.total > 0 || row.stage === 'scan' && !row.phase)) ||
        time - sample.logged >= 10000 || (crossed && time - sample.logged >= 1000) ||
        (row.stage === 'backup' && !sample.backupSeen && current > 0)) {
      sample.backupSeen = true
      emit()
    }
    options.onProgress?.(id, account)
  }

  const runtime = { gate, report, outOfSpace () { state.diskFull = true } }
  function start () {
    if (task) return task
    if (state.status === 'completed') return Promise.resolve(state.accounts)
    Object.assign(state, { status: 'running', startedAt: now(), diskFull: false, finishedAt: null, error: undefined })
    active = sample = null
    const timer = setInterval(() => {
      if (active && !sample) sample = { current: 0, at: now(), logged: active.account.modules[active.key].startedAt }
      if (sample && now() - sample.logged >= 10000) emit()
    }, 1000)
    timer.unref?.()
    task = runLegacyMigration(runtime, async () => {
      try {
        await yieldToIO()
        const prepared = options.prepared && ![...options.prepared.values()].some(account => account.failed) ? options.prepared : undefined
        const result = await migrateLegacyAccounts({ ...options, prepared, runtime, onProgress: publish })
        const failed = [...result.values()].some(account => account.failed || Object.values(account.modules).some(row => row.status !== 'completed'))
        state.status = failed ? 'failed' : 'completed'
        state.accounts = result
        return result
      } catch (error) {
        state.status = 'failed'
        state.error = error
        throw error
      } finally {
        clearInterval(timer)
        state.finishedAt = now()
        pause?.resolve()
        pause = task = active = null
        state.paused = state.waitingForMessages = false
      }
    })
    return task
  }

  return {
    start,
    pause () {
      if (!task) return false
      pause ||= Promise.withResolvers()
      state.paused = true
      return true
    },
    resume () {
      if (!pause) return
      pause.resolve()
      pause = null
      if (active) {
        const row = active.account.modules[active.key]
        row.rate = row.etaMs = 0
        sample = { current: amount(row), at: now(), logged: now(), unit: row.unit, percent: 0 }
      }
      state.paused = false
      state.status = 'running'
    },
    isPaused: () => state.paused,
    isRunning: () => Boolean(task),
    snapshot: () => ({ ...state, accounts: new Map(state.accounts) }),
    get task () { return task }
  }
}
