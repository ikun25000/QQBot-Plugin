import { fileURLToPath } from 'node:url'
import { buildTextExport, cleanupHistoryExports, createTextExportCoordinator, exportStatus, suppressExportReply, textExports } from './textExport.js'

const directory = fileURLToPath(new URL('../db/announcement-export', import.meta.url))
const coordinator = createTextExportCoordinator({ historyDirectory: directory })
const command = '#QQBot导出所有群群公告 续传'
const states = ['有公告', '无公告', '未刷新', '失败无缓存', '失败沿用旧结果']
const field = value => String(value ?? '').replace(/[\r\n]/g, ' ').trim() || '未知'

function status ({ meta }) {
  const failed = meta?.lastAttempt?.status === 'failed'
  if (meta?.fetchedAt == null) return failed ? 3 : 2
  if (failed) return 4
  return meta.announcements + meta.instructions ? 0 : 1
}

function header ({ entries, at, active }, time) {
  const counts = states.map(() => 0)
  let announcements = 0, instructions = 0
  for (const group of entries) {
    counts[status(group)]++
    announcements += group.meta?.announcements ?? 0
    instructions += group.meta?.instructions ?? 0
  }
  return [
    `群公告导出  ·  ${time(at)}  ·  ${entries.length} 群`, `公告 ${announcements} 条  ·  入群须知 ${instructions} 条`,
    states.map((label, i) => `${label} ${counts[i]} 群`).join('  ·  '),
    ...(active ? [active.paused
      ? `任务 ${active.id} 已暂停，${entries.filter(g => g.paused).length} 群尚未处理。`
      : `任务 ${active.id} 尚未结束，${entries.filter(g => g.refreshing).length} 群仍在刷新。`] : []),
    '仅收录最近完整记录。附图按原顺序列出，临时链接可能失效。', '', ''
  ].join('\n')
}

function section (group, items, time) {
  const { meta, name, openid, memberCount, refreshing, paused } = group
  const attempt = meta?.lastAttempt
  const notes = [states[status(group)]]
  if (paused) notes.push(meta?.fetchedAt == null ? '刷新已暂停' : '刷新已暂停，沿用旧数据')
  else if (refreshing) notes.push(meta?.fetchedAt == null ? '仍在刷新' : '仍在刷新，沿用旧数据')
  if (attempt?.status === 'partial') notes.push(meta?.fetchedAt == null ? '最近仅部分读取' : '最近仅部分读取，沿用旧数据')
  const lines = [
    `【${field(name)}】${memberCount == null ? '人数未知' : `${memberCount} 人`}  ·  群 OpenID ${openid}`,
    notes.join('  ·  '), `最近完整刷新 ${meta?.fetchedAt == null ? '未知' : time(meta.fetchedAt)}  ·  公告 ${meta?.announcements ?? '未知'} 条  ·  入群须知 ${meta?.instructions ?? '未知'} 条`
  ]
  if (attempt) lines.push(`最近尝试 ${time(attempt.finishedAt)}${attempt.error ? `  ·  ${field(attempt.error)}` : ''}`)
  for (const [i, item] of items.entries()) {
    const label = item.type === 'instruction' ? '入群须知' : item.pinned ? '置顶公告' : '普通公告'
    const publisher = [item.publisher_name, item.publisher_openid].filter(Boolean).map(field).join(' ')
    const images = Array.isArray(item.images) ? item.images : null
    lines.push(`${String(i + 1).padStart(2, '0')} [${label}] ${item.content ?? '未知'}`,
      `   发布时间 ${item.publish_time == null ? '未知' : time(item.publish_time)}  ·  发布人 ${publisher || '未知'}  ·  附图 ${images?.length ?? '未知'} 张`)
    for (const [index, url] of (images || []).entries()) {
      // Keep signed query strings and escaping exactly as received.
      const valid = typeof url === 'string' && /^https?:\/\/\S+$/i.test(url) && URL.canParse(url)
      lines.push(`   图片 ${index + 1}  ${valid ? url : '未提供有效图片地址'}`)
    }
  }
  return lines.join('\n') + '\n\n'
}

export async function * announcementSections (view, time, options = {}) {
  for (const [index, group] of view.entries.entries()) {
    options.validateDestination?.()
    yield (index ? '' : header(view, time)) + section(group, await view.read(group), time)
  }
}

export async function buildAnnouncementExport (store, ctx, time, options, path = directory) {
  const targets = await ctx.groups()
  const view = await store.exportView(ctx, targets)
  try {
    if (!view.entries.length) throw new Error('当前没有已记录且仍在的群。')
    return await buildTextExport(announcementSections(view, time, options), value => value, path, 'QQBot群公告', { ...options, fullHistory: true })
  } finally { await view.close() }
}

// Use a dedicated durable export directory. Restored history-format manifests
// must only be resumed through the announcement command in the same chat.
export function startAnnouncementCleanup (warn) {
  const run = () => coordinator.restore(warn).then(() => cleanupHistoryExports(directory, { warn })).catch(warn)
  void run()
  const timer = setInterval(run, 300000)
  timer.unref?.()
  return () => clearInterval(timer)
}

export async function exportAnnouncements ({ store, ctx, time, continuation, exportContext, send, clickable, reply, callback }) {
  let context, result
  try {
    context = { ...exportContext(), kind: 'history', checkpointAtTransport: true }
    textExports.reserve(context)
    result = continuation
      ? await coordinator.resume(continuation, send, context)
      : await coordinator.start(() => buildAnnouncementExport(store, ctx, time, context), send, context)
  } catch (error) {
    if (!context && !callback) {
      try { textExports.reserve(exportContext({ validate: false })) } catch (reserved) { if (suppressExportReply(reserved)) return true }
    }
    if (suppressExportReply(error)) return true
    const message = error.code ? '群公告文件生成失败，请检查本地存储后重试。' : error.message.replaceAll('#QQBot导出发言 续传', command)
    return reply(message)
  }
  return reply(exportStatus(result, '群公告记录（每群一节）', command, { clickable }))
}
