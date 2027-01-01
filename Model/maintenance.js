import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { getQQBotMessageUserOpenid } from './messageIdentity.js'

const commands = /^(?:#|\/)?q+bot(帮助|help|维护查看|维护模式详情|维护状态|还原状态|维护进度|还原进度)$/i
export const maintenanceQueries = Object.freeze(['维护状态', '维护进度', '维护模式详情'])
const help = ['QQBot 维护中 · 仅限状态查询', ...maintenanceQueries.map(name => '#QQBot' + name)].join('\n')
const key = Symbol.for('QQBotPlugin.maintenance')
// Keep reading summaries written by earlier versions, including VACUUM.
const labels = { restore: '全量还原', vacuum: 'SQLite 深度回收' }
const detailCodes = {
  ENOSPC: '磁盘空间不足', EACCES: '目录读写权限不足', EPERM: '操作权限不足',
  EBUSY: '数据库或目录仍被占用', ENOENT: '所需文件不存在', EIO: '磁盘读写失败',
  LEVEL_DATABASE_NOT_OPEN: '数据库未打开', LEVEL_LOCKED: '数据库仍被占用',
  ETIMEDOUT: '等待任务完成超时', ECONNREFUSED: '连接被拒绝', ECONNRESET: '连接中断',
  SQLITE_BUSY: 'SQLite 仍被占用', QQBOT_CONFIG_EDITED: '配置文件已被外部修改'
}

// Store only public diagnostics. In particular, never persist the runtime,
// operator, reply identifiers, credentials, raw paths or database exceptions.
export function maintenanceError (error) {
  const code = error?.code
  if (Object.hasOwn(detailCodes, code)) return `${detailCodes[code]} (${code})`
  if (['QQBOT_FULL_BACKUP', 'HISTORY_SPACE', 'QQBOT_MAINTENANCE'].includes(code) &&
      typeof error.message === 'string' && /^[\p{Script=Han}A-Za-z0-9 ，。；、：:（）()_\-]+$/u.test(error.message)) return error.message.slice(0, 160)
  return '操作未完成，请核对本阶段的数据库、磁盘和框架日志'
}

export function maintenanceFailure (message) {
  return Object.assign(new Error(message), { code: 'QQBOT_MAINTENANCE' })
}

export function createMaintenance ({ root = process.cwd(), log = () => {}, now = Date.now } = {}) {
  const folder = join(root, 'data', 'QQBotBackup')
  const file = join(folder, 'maintenance-last.json')
  let running, task, report, starting = false, journalFailure
  const work = new Set()
  const track = promise => {
    if (typeof promise?.then === 'function') {
      work.add(promise)
      const release = () => work.delete(promise)
      promise.then(release, release)
    }
    return promise
  }
  async function save () {
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 })
      if (!(await lstat(folder)).isDirectory()) return
      const tmp = `${file}.${randomUUID()}.tmp`
      await writeFile(tmp, JSON.stringify(report), { mode: 0o600, flag: 'wx', flush: true })
      await rename(tmp, file)
    } catch { log('warn', '维护摘要未能保存，业务结果不受影响') }
  }
  // The summary is never an instruction to enter maintenance. Only a genuine
  // uncommitted restore journal needs work on a fresh process.
  async function startup (recover) {
    if (running) return
    journalFailure = undefined
    try {
      const result = await recover()
      if (result?.recovered) {
        report = { kind: 'restore', phase: result.restored ? '已完成还原清理' : '已回退中断的还原', finished: now() }
        await save()
      }
    } catch (error) {
      journalFailure = maintenanceError(error)
      log('error', `还原事务恢复失败，已禁止加载不完整的数据库。${journalFailure}`)
      return
    }
    if (!report) {
      try {
        const info = await lstat(file)
        if (!info.isFile() || info.size > 4096) return
        const last = JSON.parse(await readFile(file, 'utf8'))
        if (Object.hasOwn(labels, last?.kind) && typeof last.phase === 'string') {
          report = last
          if (!report.finished) {
            report.error = '进程已重启，上次维护未记录完成结果，请核对数据'
            report.finished = now()
          }
        }
      } catch {}
    }
  }
  function details (action = '维护模式详情', owner = true) {
    if (!running && !owner) return '无法展示本内容，请检查权限。'
    if (journalFailure) return `维护模式已退出，启动恢复失败，QQBot 未加载。\n${journalFailure}\n请保留还原日志和原归档，排除故障后重启。`
    if (!report) return '当前未处于维护模式。'
    const lines = [running ? 'QQBot 维护中' : '当前未处于维护模式 · 上次维护', labels[report.kind],
      `阶段 ${report.phase}${report.error ? '（失败）' : ''}`]
    if (report.progress) lines.push(report.progress)
    if (!running && Number.isSafeInteger(report.finished) && report.finished > 0 && report.finished <= 8640000000000000) {
      lines.push(`记录时间 ${new Date(report.finished).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间）`)
    }
    if (report.started) lines.push(`耗时 ${Math.max(0, Math.floor(((report.finished || now()) - report.started) / 1000))} 秒`)
    if (action === '维护模式详情' && owner) {
      if (report.error) lines.push(`错误 ${report.error}`)
      if (report.result) lines.push(report.result)
      if (report.notice) lines.push(`结果通知 ${report.notice}`)
    }
    if (running) lines.push(report.finished ? '请完整重启框架，按磁盘配置重新加载。' : '正在处理，请勿重启或替换文件。')
    return lines.join('\n')
  }
  function progress (phase, done, total) {
    if (!running || report.finished) return
    if (typeof phase === 'object') ({ phase, done, total } = phase)
    report.phase = phase
    report.progress = total > 0 && done >= 0 ? `进度 ${done}/${total}` : ''
  }
  async function execute ({ drain, run, send }) {
    try {
      await save()
      await drain(progress)
      api.sealed = true
      progress('还原前备份与校验')
      const result = await run(progress)
      if (result?.restored !== true) throw maintenanceFailure('未确认还原提交，请核对恢复日志')
      report.result = result.safetyBackup ? `还原前备份 ${result.safetyBackup}` : '已完成归档校验'
      progress(`${labels[report.kind]}成功`)
    } catch (error) {
      report.error = maintenanceError(error)
    }
    report.finished = now()
    log(report.error ? 'error' : 'info', details())
    await save()
    // Notification failure cannot roll back, reapply or unlock the transaction.
    try { report.notice = await send(details()) } catch { report.notice = '未确认送达' }
    await save()
  }
  async function begin (options) {
    const { kind, current, reply, preflight, enter } = options
    if (kind !== 'restore' || running || starting || journalFailure || !current()) return false
    starting = true
    try {
      await preflight()
      if (!current()) return false
      // The owner has already confirmed. A failed courtesy message must not
      // invalidate the consumed authorization or interrupt the operation.
      try {
        await reply(`准备执行${labels[kind]}。其他 QQBot 将断开，请勿中途重启。\n发送 #QQBot帮助 查看维护进度查询命令。`)
      } catch { log('warn', '维护开始提示未能送达') }
      if (!current()) return false
      report = { kind, started: now(), phase: '停止业务并等待写入完成' }
      running = true
      // Return the confirmation dispatch before waiting for its own queue.
      // Install the ingress fence synchronously so no new command slips in.
      let failed
      try { enter() } catch (error) { failed = error }
      task = new Promise(resolve => setImmediate(resolve)).then(() => execute(failed
        ? { ...options, drain: () => { throw failed } } : options))
      task.catch(() => log('error', '维护结果记录异常，请核对数据库状态'))
      return true
    } catch (error) {
      if (current()) await reply(`未进入维护模式。${maintenanceError(error)}。请重新预览。`)
      return false
    } finally { starting = false }
  }
  const api = {
    begin, startup, details, track, sealed: false,
    async idle () { while (work.size) await Promise.allSettled([...work]) },
    get active () { return Boolean(running) },
    get blocked () { return Boolean(journalFailure) },
    get busy () { return starting || Boolean(running && !report.finished) },
    get task () { return task }
  }
  return api
}

export const maintenance = globalThis[key] ||= createMaintenance({
  log: (level, message) => globalThis.logger?.[level]?.(`[QQBot-Plugin] ${message}`)
})

// Consume only C2C text frames. No normal framework dispatch, history or DAU
// runs while the databases are closed. A query never waits on the restore.
export function maintenanceReader ({ role, send, details, restart, now = Date.now }) {
  const recent = new Set()
  let pending = 0
  return frame => {
    const d = frame?.d
    if (frame?.t !== 'C2C_MESSAGE_CREATE' || !d || d.group_openid || d.group_id || d.guild_id || d.channel_id ||
        typeof d.id !== 'string' || !d.id || typeof d.content !== 'string' || pending >= 8 || recent.has(d.id)) return
    const command = d.content.trim(), action = commands.exec(command)?.[1]
    if (!action && command !== '#重启') return
    const recipient = getQQBotMessageUserOpenid(d).toUpperCase()
    if (!/^[A-F0-9]{32}$/.test(recipient)) return
    const user = role(recipient)
    if (!user) return
    recent.add(d.id)
    if (recent.size > 512) recent.delete(recent.values().next().value)
    const owner = user === '主人'
    if (!action) {
      if (owner) void Promise.resolve().then(() => restart(recipient)).catch(() => {})
      return
    }
    const text = /^(帮助|help|维护查看)$/i.test(action) ? help : details(action, owner)
    pending++
    const receivedAt = now()
    void Promise.resolve().then(() => send(recipient, text, { replyContext: { msg_id: d.id }, receivedAt }, user))
      .catch(() => {}).finally(() => { pending-- })
  }
}
