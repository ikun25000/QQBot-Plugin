import { lstat, mkdir, open, opendir, readFile, rename, statfs, unlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { commandInput } from './commandInput.js'
import { MESSAGE_SEND_UNCONFIRMED } from './passiveReplies.js'

const MAX_PARTS = 4
const SEND_BUDGET = 3 // Reserve a separate reply for status.
const TTL = 10 * 60 * 1000
const REPLY_TTL = 60 * 60 * 1000
const STALE_HISTORY_AGE = TTL + 5 * 60 * 1000
const HISTORY_FILENAME = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-[1-9]\d*\.txt$/
const liveFiles = new Set()
const liveHistoryJobs = new Set()

function validExportCheckpoint (row, id) {
  if (row?.id !== id || typeof row.owner !== 'string' || !Number.isFinite(row.expiresAt) || typeof row.label !== 'string' ||
      ![row.files, row.next, row.sent, row.count].every(n => Number.isSafeInteger(n) && n >= 0) || row.next > row.files ||
      ![row.replyIds, row.unconfirmed, row.rejectedAudit, row.pendingAudit].every(Array.isArray)) return false
  if ((row.version !== undefined || row.integrity !== undefined) && (row.version !== 2 || !Array.isArray(row.integrity) || row.integrity.length !== row.files ||
      !row.integrity.every(part => Number.isSafeInteger(part?.bytes) && part.bytes > 0 && /^[a-f0-9]{64}$/.test(part.sha256)))) return false
  const uncertain = new Set(row.unconfirmed), processed = [...row.unconfirmed, ...row.rejectedAudit]
  return row.sent + processed.length === row.next && new Set(processed).size === processed.length &&
    processed.every(n => Number.isSafeInteger(n) && n > 0 && n <= row.next) &&
    row.pendingAudit.every(pair => Array.isArray(pair) && uncertain.has(pair[0]) && typeof pair[1] === 'string') &&
    (row.awaitingReceipts === undefined || Array.isArray(row.awaitingReceipts)) &&
    [...(row.inFlight ? [row.inFlight] : []), ...(row.awaitingReceipts || [])].every(pair => Array.isArray(pair) && uncertain.has(pair[0]) && row.replyIds.includes(pair[1]))
}

async function remove (part, warn = () => {}) {
  try { await unlink(part.path) } catch (error) { if (error.code !== 'ENOENT') warn(error) }
  finally { liveFiles.delete(part.path) }
}

export async function cleanupHistoryExports (directory, { now = Date.now, warn = () => {} } = {}) {
  let entries
  try { entries = await opendir(directory) }
  catch (error) { if (error.code !== 'ENOENT') warn(error); return }
  const cutoff = now() - STALE_HISTORY_AGE
  for await (const entry of entries) {
    const match = HISTORY_FILENAME.exec(entry.name)
    const temp = /^(.*?)\.json\.(.*?)\.tmp$/.exec(entry.name)
    const manifestTemp = temp && HISTORY_FILENAME.test(`${temp[1]}-1.txt`) && HISTORY_FILENAME.test(`${temp[2]}-1.txt`)
    if (!entry.isFile() || (!match && !manifestTemp) || (match && liveHistoryJobs.has(match[1]))) continue
    const path = join(directory, entry.name)
    if (liveFiles.has(path)) continue
    try {
      const stat = await lstat(path)
      if (stat.isFile() && stat.mtimeMs <= cutoff && !liveFiles.has(path)) await remove({ path }, warn)
    } catch (error) { if (error.code !== 'ENOENT') warn(error) }
  }
}

export function startHistoryExportCleanup (directory, warn = () => {}) {
  let running = false
  const run = () => {
    if (running) return
    running = true
    void textExports.restore(warn).then(() => cleanupHistoryExports(directory, { warn })).catch(warn).finally(() => { running = false })
  }
  run()
  const timer = setInterval(run, 5 * 60 * 1000)
  timer.unref?.()
  return () => clearInterval(timer)
}

export async function buildTextExport (records, format, directory, label, { partBytes = 8 * 1024 * 1024, warn, fullHistory = false } = {}) {
  if (!Number.isSafeInteger(partBytes) || partBytes < 4) throw new RangeError('无效的 TXT 分卷大小。')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const id = randomUUID(), parts = [], integrity = []
  let file, hash, size = 0, count = 0, files = 0
  const finishPart = async () => {
    await file.close()
    file = null
    integrity.push({ bytes: size, sha256: hash.digest('hex') })
  }
  const partAt = i => ({ path: join(directory, `${id}-${i + 1}.txt`), name: `${label}-${id}-${i + 1}.txt` })
  if (fullHistory) liveHistoryJobs.add(id)
  try {
    for await (const record of records) {
      const bytes = Buffer.from(format(record))
      for (let offset = 0; offset < bytes.length;) {
        if (!file) {
          if (!fullHistory && files >= MAX_PARTS) throw new Error('完整导出超过 4 卷，未发送任何文件。请缩小导出范围或清理不需要的留存记录。')
          if (fullHistory) {
            const free = await statfs(directory)
            if (free.bavail * free.bsize < partBytes + 64 * 1024 * 1024) throw new Error('本地磁盘空间不足，未发送任何文件。请释放空间后重试。')
          }
          const part = partAt(files)
          file = await open(part.path, 'wx', 0o600)
          hash = createHash('sha256')
          files++
          if (!fullHistory) { liveFiles.add(part.path); parts.push(part) }
          size = 0
        }
        const start = offset
        let end = Math.min(bytes.length, offset + partBytes - size)
        while (end > offset && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
        if (end > start) {
          const chunk = bytes.subarray(start, end)
          await file.writeFile(chunk)
          hash.update(chunk)
          size += chunk.length
          offset = end
        }
        if (offset < bytes.length || size === partBytes) await finishPart()
      }
      count++
    }
    if (file) await finishPart()
    return { id, parts, files, integrity, partAt, fullHistory, label, directory, count, sent: 0, next: 0 }
  } catch (error) {
    await file?.close().catch(() => {})
    for (let i = 0; i < files; i++) await remove(partAt(i), warn)
    liveHistoryJobs.delete(id)
    throw error
  }
}

export const suppressExportReply = error => ['QQBOT_EXPORT_REPLY_USED', 'QQBOT_EXPORT_REPLY_CAPACITY'].includes(error?.code)

const exportUserId = id => typeof id === 'string' && /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id

// Older checkpoints kept the exact user spelling from the command event.
function restoredOwner (owner) {
  let parts
  try { parts = JSON.parse(owner) } catch { return owner }
  if (!Array.isArray(parts) || parts.length !== 6 || !['group', 'user'].includes(parts[3])) return owner
  if (parts[3] === 'user') parts[4] = exportUserId(parts[4])
  parts[5] = exportUserId(parts[5])
  return JSON.stringify(parts)
}

export function createTextExportCoordinator ({ replyCapacity = 2048, now = Date.now, historyDirectory } = {}) {
  const pending = new Map(), running = new Set(), usedReplies = new Map()
  const replyKey = ({ selfId, scope, type, target, owner, messageId }) => JSON.stringify([String(selfId || ''), scope || '', type || '', (type === 'user' ? exportUserId(target) : target) || owner || '', messageId])
  let restoring
  const manifest = id => join(historyDirectory, `${id}.json`)
  const dropManifest = job => job.durable && unlink(manifest(job.id)).catch(error => { if (error.code !== 'ENOENT') throw error })

  async function checkpoint (job, options, sending = false, expiresAt = now() + TTL) {
    if (!job.durable) return
    const { id, files, label, count, sent, next, replyIds, rejectedAudit } = job
    const record = { id, files, label, count, sent, next: next + Number(sending), expiresAt,
      ...(job.sourceScope && { sourceScope: job.sourceScope }),
      ...(job.integrity && { version: 2, integrity: job.integrity }), owner: options.owner, replyIds: [...replyIds], unconfirmed: [...job.unconfirmed], pendingAudit: [...job.pendingAudit], rejectedAudit }
    if (sending) {
      record.unconfirmed.push(next + 1)
      record.inFlight = [next + 1, options.messageId]
    }
    if (job.awaitingReceipts?.size) record.awaitingReceipts = [...job.awaitingReceipts]
    const path = manifest(id), tmp = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
      await rename(tmp, path)
      job.checkpointSaved = true
      job.expiresAt = expiresAt
    } finally { await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  }

  function restore (warn = () => {}) {
    if (!historyDirectory) return Promise.resolve()
    return restoring ||= (async () => {
      let entries
      try { entries = await opendir(historyDirectory) } catch (error) { if (error.code === 'ENOENT') return; throw error }
      for await (const entry of entries) {
        const id = entry.name.replace(/\.json$/, '')
        if (!entry.isFile() || entry.name !== `${id}.json` || !HISTORY_FILENAME.test(`${id}-1.txt`) || pending.has(id)) continue
        let saved
        try { saved = JSON.parse(await readFile(manifest(id), 'utf8')) } catch (error) {
          if (error instanceof SyntaxError) { warn(error); continue }
          if (error.code === 'ENOENT') continue
          throw error
        }
        if (!validExportCheckpoint(saved, id)) {
          warn(new Error('聊天导出续传记录无效')); continue
        }
        if (saved.expiresAt <= now() || (saved.next === saved.files && !saved.unconfirmed.length)) {
          await dropManifest({ durable: true, id }); continue
        }
        const job = { ...saved, fullHistory: true, durable: true, parts: [], replyIds: new Set(saved.replyIds),
          announceRecovery: saved.next === saved.files && Boolean(saved.inFlight || saved.awaitingReceipts?.length || saved.pendingAudit.length),
          checkpointSaved: true, awaitingReceipts: new Map([...(saved.awaitingReceipts || []), ...(saved.inFlight ? [saved.inFlight] : [])]),
          pendingAudit: new Map(saved.pendingAudit), unconfirmed: new Set(saved.unconfirmed),
          partAt: i => ({ path: join(historyDirectory, `${id}-${i + 1}.txt`), name: `${saved.label}-${id}-${i + 1}.txt` }) }
        liveHistoryJobs.add(id)
        park(job, { owner: restoredOwner(saved.owner), kind: 'history', warn }, saved.expiresAt)
      }
    })().catch(error => { restoring = undefined; throw error })
  }

  function reserve (options) {
    const { messageId } = options
    if (!messageId) return
    const at = now(), key = replyKey(options)
    for (const [id, entry] of usedReplies) {
      if (entry.until > at) break
      usedReplies.delete(id)
    }
    if (usedReplies.has(key) || [...pending.values()].some(job => job.options.owner === options.owner && job.expiresAt > at && job.replyIds?.has(messageId))) {
      throw Object.assign(new Error('当前回复 ID 已用于导出，请发送一条新的文字命令。'), { code: 'QQBOT_EXPORT_REPLY_USED' })
    }
    if (usedReplies.size >= replyCapacity) throw Object.assign(new Error('导出回复 ID 跟踪已满。'), { code: 'QQBOT_EXPORT_REPLY_CAPACITY' })
    const reservation = Symbol('export reply')
    usedReplies.set(key, { until: at + REPLY_TTL, reservation })
    return reservation
  }
  function useReply (options) {
    const entry = usedReplies.get(replyKey(options))
    if (options.replyReservation && entry?.reservation === options.replyReservation && entry.until > now()) {
      delete entry.reservation
    } else {
      reserve(options)
    }
  }

  const forget = job => {
    pending.delete(job.id)
    clearTimeout(job.timer)
  }
  const unregister = job => { for (const part of job.parts) liveFiles.delete(part.path) }
  const discard = async (job, options) => {
    if (options.keepFailure) unregister(job)
    else for (let i = job.next; i < job.files; i++) await remove(job.partAt(i), options.warn)
    liveHistoryJobs.delete(job.id)
  }
  const expire = async job => {
    forget(job)
    await discard(job, job.options)
    await dropManifest(job)
  }

  function park (job, options, expiresAt = now() + TTL) {
    job.options = options
    job.expiresAt = expiresAt
    pending.set(job.id, job)
    job.timer = setTimeout(() => { void expire(job).catch(error => options.warn?.(error)) }, Math.max(0, expiresAt - now()))
    job.timer.unref?.()
  }

  function deliveryStatus (job, options) {
    const awaitingDecision = job.pendingAudit.size > 0 && typeof options.getAuditDecision === 'function'
    return { count: job.count, id: job.id, sent: job.sent, files: job.files, next: job.next,
      ...(options.receiptsOnly && { receiptsOnly: true }),
      continuing: (!options.receiptsOnly && job.next < job.files) || awaitingDecision || Boolean(job.awaitingReceipts?.size), ...(job.unconfirmed.size && { unconfirmed: [...job.unconfirmed] }),
      ...(job.pendingAudit.size && { pendingAudit: [...job.pendingAudit.keys()] }),
      ...(job.rejectedAudit.length && { rejectedAudit: [...job.rejectedAudit] }) }
  }

  async function deliver (job, send, options, limit) {
    for (const [volume, messageId] of job.awaitingReceipts || []) {
      if (!options.getVolumeAudit) break
      let origin
      try { origin = await options.getVolumeAudit(messageId, job.partAt(volume - 1).name) } catch (error) { options.warn?.(error); continue }
      if (origin?.status === 'passed' && origin.message_id) {
        job.sent++
        job.unconfirmed.delete(volume)
        job.awaitingReceipts.delete(volume)
        await remove(job.partAt(volume - 1), options.warn)
      } else if (origin?.audit_id) {
        job.pendingAudit.set(volume, origin.audit_id)
        job.awaitingReceipts.delete(volume)
      }
    }
    const status = async () => {
      if (options.getAuditDecision) {
        for (const [volume, auditId] of job.pendingAudit) {
          let decision
          try { decision = await options.getAuditDecision(auditId) } catch (error) { options.warn?.(error); continue }
          if (decision?.status === 'passed' && decision.message_id) {
            job.sent++
            await remove(job.partAt(volume - 1), options.warn)
          } else if (decision?.status === 'rejected') job.rejectedAudit.push(volume)
          else continue
          job.pendingAudit.delete(volume)
          job.unconfirmed.delete(volume)
        }
      }
      return deliveryStatus(job, options)
    }
    if (options.receiptsOnly) return status()
    const end = Math.min(job.files, job.next + limit)
    while (job.next < end) {
      const part = job.partAt(job.next)
      const beforePost = options.checkpointAtTransport || options.validate ? async () => {
        await options.validate?.(options.checkCurrent)
        await checkpoint(job, options, true)
      } : undefined
      // Persist the pending volume and reply ID while the file sender prepares its upload.
      // Senders without a transport hook retain the conservative dispatch boundary.
      await checkpoint(job, options, !beforePost)
      try {
        options.validateDestination?.()
        await options.validate?.(options.checkCurrent)
        await send(part.path, part.name, beforePost, job.integrity?.[job.next])
      } catch (error) {
        if (!job.fullHistory) {
          if (options.resuming && options.keepFailure && error?.stage !== MESSAGE_SEND_UNCONFIRMED) {
            return { ...await status(), error, kept: true }
          }
          await discard(job, options)
          return { ...await status(), error, kept: options.keepFailure === true, continuing: false }
        }
        if (error?.stage !== MESSAGE_SEND_UNCONFIRMED) return { ...await status(), error }
        // Keep the local file for stale-export cleanup, but never submit it
        // again within this export. A fresh reply ID does not resolve delivery.
        job.next++
        job.unconfirmed.add(job.next)
        if (error.audit_id) job.pendingAudit.set(job.next, error.audit_id)
        else if (options.messageId && options.getVolumeAudit) {
          // Just like a crash after dispatch, an ambiguous network result can
          // still acquire a durable receipt. Only query it, never upload again.
          job.awaitingReceipts ??= new Map()
          job.awaitingReceipts.set(job.next, options.messageId)
        }
        if (job.next === job.files) liveHistoryJobs.delete(job.id)
        return status()
      }
      job.sent++
      job.next++
      try { await checkpoint(job, options) } finally { await remove(part, options.warn) }
    }
    if (job.next === job.files) liveHistoryJobs.delete(job.id)
    return status()
  }

  async function runDelivery (job, send, options) {
    const queryDeadline = job.next === job.files || options.receiptsOnly || !job.fullHistory ? job.expiresAt : undefined
    job.replyIds?.add(options.messageId)
    try {
      const result = await deliver(job, send, options, SEND_BUDGET)
      if (result.continuing) {
        const expiresAt = queryDeadline ?? now() + TTL
        await checkpoint(job, options, false, expiresAt)
        park(job, options, expiresAt)
        result.expiresAt = expiresAt
      } else {
        await dropManifest(job)
        liveHistoryJobs.delete(job.id)
      }
      return result
    } catch (error) {
      if (job.durable && job.checkpointSaved) {
        park(job, options, queryDeadline ?? job.expiresAt)
        if (job.next > 0) {
          // The transport checkpoint already excludes dispatched volumes.
          // Partially delivered jobs also need their original continuation ID.
          job.announceRecovery = job.next === job.files
          options.warn?.(error)
          return { ...deliveryStatus(job, options), continuing: true, checkpointFailed: true, expiresAt: job.expiresAt }
        }
      } else await discard(job, options)
      throw error
    }
  }

  return {
    reserve, restore,
    // A prepared export owns no passive reply until the operator claims it.
    // Keep it in the same queue and durable format as ordinary continuations.
    async prepared (options, cancel = false) {
      await restore(options.warn)
      const job = [...pending.values()].find(job => job.options.owner === options.owner && job.options.kind === 'history' &&
        job.sourceScope === options.accountScope && job.expiresAt > now())
      if (!job) return
      if (cancel) {
        if (job.next || job.unconfirmed.size) throw Error('已有分卷进入发送流程，请使用续传命令核对结果。')
        await expire(job)
      }
      return { ...deliveryStatus(job, options), expiresAt: job.expiresAt }
    },
    async start (build, send, options) {
      if (historyDirectory && options.kind === 'history') await restore(options.warn)
      if (!options.prepareOnly) useReply(options)
      const at = now(), expired = []
      for (const job of pending.values()) if (job.expiresAt <= at) expired.push(expire(job))
      const cleanup = Promise.allSettled(expired)
      const waiting = [...pending.values()].find(job => job.options.owner === options.owner && job.next < job.files &&
        !(job.durable && options.accountScope && job.sourceScope !== options.accountScope))
      if (waiting) throw new Error(`当前对话已有导出任务，请先完成续传：${waiting.options.kind === 'history' ? '#QQBot导出发言' : '#QQBot错误日志'} 续传 ${waiting.id}`)
      const recovered = [...pending.values()].filter(job => job.announceRecovery && job.options.owner === options.owner && job.options.kind === options.kind)
      if (recovered.length) {
        for (const job of recovered) job.announceRecovery = false
        const commands = recovered.map(job => `#QQBot导出发言 续传 ${job.id}`)
        throw new Error(`上次导出的最终回执待确认。请在当前对话发送以下命令查询，避免重复发送：\n${commands.join('\n')}`)
      }
      if (running.has(options.owner)) throw new Error('当前对话已有导出任务正在生成或投递。')
      if (running.size + pending.size >= 16 || running.size >= 2) throw new Error('导出繁忙，请稍后重试。')
      running.add(options.owner)
      try {
        await cleanup
        const job = await build()
        job.unconfirmed = new Set()
        job.pendingAudit = new Map()
        job.rejectedAudit = []
        job.durable = Boolean(historyDirectory && job.fullHistory && job.directory === historyDirectory)
        if (job.fullHistory) job.sourceScope = options.accountScope
        if (job.durable) job.replyIds = new Set()
        if (options.prepareOnly) {
          try {
            if (!job.durable || !job.files) {
              if (job.files) throw Error('暂时无法保存导出进度。')
              await discard(job, options)
              return { count: 0 }
            }
            await options.validate?.()
            await checkpoint(job, options)
            park(job, { owner: options.owner, kind: 'history', warn: options.warn }, job.expiresAt)
            return { ...deliveryStatus(job, options), expiresAt: job.expiresAt }
          } catch (error) { await discard(job, options); throw error }
        }
        return await runDelivery(job, send, options)
      } finally { running.delete(options.owner) }
    },

    async resume (id, send, context) {
      if (historyDirectory && context.kind === 'history') await restore(context.warn)
      useReply(context)
      const { owner, messageId, kind } = context
      const job = pending.get(id.toLowerCase())
      const expired = job && job.expiresAt <= now()
      if (expired) await expire(job)
      if (!job || expired || job.options.owner !== owner || job.options.kind !== kind) throw new Error('续传任务不存在、已过期或不属于你当前的对话。')
      // Before scoped exports the owner described the destination only. An old
      // file could contain messages from multiple environments of the same Bot.
      const receiptsOnly = job.fullHistory && job.next < job.files && job.sourceScope !== context.accountScope
      if (receiptsOnly && (job.sourceScope || !(job.awaitingReceipts?.size || job.pendingAudit.size))) {
        throw new Error('无法确认旧导出分卷的来源环境，请在当前账号重新导出。')
      }
      if (!messageId || messageId === job.options.messageId || job.replyIds?.has(messageId)) throw new Error('请发送一条新的文字命令续传，不要使用原消息的按钮回调。')
      if (running.size >= 2 || running.has(owner)) throw new Error('导出繁忙，请稍后重试。')
      running.add(owner)
      job.announceRecovery = false
      forget(job)
      try {
        return await runDelivery(job, send, { ...job.options, ...context, receiptsOnly, resuming: true })
      } finally { running.delete(owner) }
    }
  }
}

export const textExports = createTextExportCoordinator({ historyDirectory: fileURLToPath(new URL('../db/history-export', import.meta.url)) })

export function exportStatus (result, label, command, { failureDirectory = '', clickable = true } = {}) {
  let continuation = ''
  if (result.continuing) {
    const input = `${command} ${result.id}`
    const action = result.receiptsOnly || result.next === result.files ? '查询审核' : '继续导出'
    const hint = clickable ? `（点击下方「${action}」填入命令）` : ''
    const deadline = Number.isFinite(result.expiresAt)
      ? `${new Date(result.expiresAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间）前` : '任务到期前'
    continuation = `\n请在${deadline}于当前对话发送一条新消息${action}${hint}：\n${commandInput(input, action, clickable)}`
  }
  const unconfirmed = result.unconfirmed?.length
    ? ` ${result.unconfirmed.length} 卷送达未确认（${result.unconfirmed.length > 8 ? '最近：' : ''}第 ${result.unconfirmed.slice(-8).join('、')} 卷），续传不会重发这些卷。`
    : ''
  const pendingAudit = result.pendingAudit?.length ? ` 其中 ${result.pendingAudit.length} 卷待审核。` : ''
  const rejected = result.rejectedAudit?.length ? ` ${result.rejectedAudit.length} 卷审核未通过（第 ${result.rejectedAudit.slice(-8).join('、')} 卷）。` : ''
  if (result.checkpointFailed) return `共 ${result.files} 卷，已发送 ${result.sent} 卷。${unconfirmed}${pendingAudit}${rejected} 本地进度保存失败，请查询原任务，避免重复发送。${clickable ? `\n任务号：${result.id}` : ''}${continuation}`
  if (result.error) {
    const first = (result.next ?? result.sent) + 1
    const pending = first === result.files ? `第 ${result.files} 卷` : `第 ${first}～${result.files} 卷`
    const status = result.error.code === 'QQBOT_EXPORT_PART_INTEGRITY' ? `第 ${first} 卷完整性校验失败` : result.error.code === 'QQBOT_EXPORT_PART_READ' ? `第 ${first} 卷无法读取` : result.error.audit_id ? '文件待审核' : '文件发送失败'
    return `${status}：共 ${result.files} 卷，已发送 ${result.sent} 卷。${pending}未确认送达。${unconfirmed}${pendingAudit}${rejected}${result.kept ? `请查看本地 ${failureDirectory}，本次文件编号：${result.id}。` : ''}${continuation}`
  }
  const legacy = result.receiptsOnly ? `旧任务仅查询回执，剩余 ${result.files - result.next} 卷无法确认来源环境，请在当前账号重新导出。` : ''
  if (legacy || result.continuing || unconfirmed || rejected) return `共 ${result.files} 卷，已发送 ${result.sent} 卷。${unconfirmed}${pendingAudit}${rejected}${legacy}${continuation}`
  return `已向当前对话导出 ${result.count} 条${label}，共 ${result.files} 个TXT文件。`
}
