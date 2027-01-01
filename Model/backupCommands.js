import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { panel } from './storageCommands.js'
import { readOfficial } from './relationExport.js'
import { listRelations, readRelation, relationPath, saveRelation } from './backupArchive.js'

const labels = { group: '群聊', friend: '好友私聊', all: '群聊和好友私聊' }
const types = { 群聊: 'group', 好友: 'friend', 全部: 'all' }
const button = (text, suffix = text) => ({ text, callback: `#QQBot${suffix}` })
const home = button('返回', '备份菜单'), status = button('任务状态', '备份任务')
const menu = [[button('群聊校准'), button('好友校准')], [button('关系备份'), button('全量备份')],
  [button('备份列表'), button('还原备份')], [button('导出文件', '导出备份'), status],
  [button('使用说明', '备份 说明'), button('返回', '其他菜单')]]
const active = new Map(), latest = new Map(), previews = new Map(), selections = new Map(), links = new Map(), waiting = new Map()
const key = () => randomBytes(10).toString('hex')
const owner = ctx => JSON.stringify([ctx.scope, ctx.operator, ctx.who])
const ttl = 120000
const clock = (ctx, at) => new Date(Number(at) + (Number(ctx.offset) || 0) * 3600000).toISOString().slice(0, 19).replace('T', ' ')
const check = ctx => { if (!ctx.current()) throw Error('机器人或权限已变化') }

function remember (map, id, row, ms = ttl) {
  clearTimeout(map.get(id)?.timer)
  map.set(id, row)
  row.timer = setTimeout(() => { if (map.get(id) === row) map.delete(id) }, ms).unref()
}

function forget (map, id) {
  clearTimeout(map.get(id)?.timer)
  map.delete(id)
}

// Before the SDK clones the history frame, substitute a one-use reference.
// Bind it to the original message. A replay, a forwarded command or another
// operator must not be able to download the same temporary link again.
export function captureOfficialLink (body, event, selfId) {
  const text = body.content.trim()
  const match = /^(?:[#/]?q+bot(群聊校准|好友校准)\s+)?(https:\/\/qqbot-batchsend-1251316161\.cos\.ap-guangzhou\.myqcloud\.com\/\S*relation_export\/\S+)$/i.exec(text)
  if (!match && !text.includes('qqbot-batchsend-1251316161.cos.ap-guangzhou.myqcloud.com/')) return
  let replacement = '[官方关系导出链接已隐藏]'
  if (match && event === 'C2C_MESSAGE_CREATE' && body.id) {
    const ref = key(), user = body.author?.user_openid || body.author?.id || body.user_openid
    if (user && links.size < 128) {
      remember(links, ref, { selfId: String(selfId), user: String(user).toUpperCase(), id: body.id, url: match[2].replace(/&amp;/g, '&') })
      replacement = `#QQBot${match[1] || '关系校准'} @${ref}`
    }
  }
  body.content = replacement
  if (typeof body._rawContent === 'string') body._rawContent = replacement
}

function consumeLink (ctx, event, ref) {
  const link = links.get(ref)
  if (!link || link.selfId !== ctx.id || link.user !== ctx.operator ||
      link.id !== (event.raw?._qqbotOriginalEvent?.d?.id || event.raw?.id || event.message_id)) return ''
  forget(links, ref)
  return link.url
}

export function compareRelations (kind, before, target) {
  const result = []
  for (const type of kind === 'all' ? ['group', 'friend'] : [kind]) {
    const ids = data => new Set(data[type].map(row => row.id.toUpperCase()))
    const old = ids(before), next = ids(target)
    if (old.size !== before[type].length || next.size !== target[type].length) throw Error('关系包存在重复记录')
    const added = [...next].filter(id => !old.has(id)), removed = [...old].filter(id => !next.has(id))
    const unknown = target[type].reduce((n, row) => n + (row.time === 0 ? 1 : 0), 0)
    result.push({ type, added, removed, old: old.size, next: next.size, same: next.size - added.length, unknown })
  }
  return result
}

function previewPage (plan) {
  const { token, kind, diff, official } = plan
  const lines = [`${official ? '校准' : '还原'}范围 · ${labels[kind]}`]
  for (const d of diff) {
    lines.push(`${labels[d.type]} · 本地 ${d.old} → 应用后 ${d.next}`, `匹配 ${d.same} · 新增 ${d.added.length} · 移除 ${d.removed.length} · 时间未知 ${d.unknown}`)
    if (d.removed.length && d.same * 2 < d.old) lines.push('⚠ 将移除过半关系，请复核名单完整性和机器人。')
  }
  if (official) lines.push(`重复记录 ${plan.target.duplicates || 0}`, kind === 'friend'
    ? '文件没有好友状态列。请确认它是当前完整好友名单，确认后移除名单外关系。' : '请确认这是当前完整群聊名单，确认后移除名单外关系。')
  else lines.push(`将用所选备份还原本地关系。${plan.source}`)
  lines.push('只更新本地关系，保留资料、消息与推送限制。先自动备份并核验。确认有效期 2 分钟。')
  return [lines.join('\n'), [[button('新增详情', `备份 新增 ${token}`), button('移除详情', `备份 移除 ${token}`)],
    [button('确认应用', `备份 确认 ${token}`), button('取消操作', `备份 取消 ${token}`)], [home]]]
}

function details (plan, action, page) {
  const field = action === '新增' ? 'added' : 'removed'
  const count = plan.diff.reduce((n, row) => n + row[field].length, 0), max = Math.max(1, Math.ceil(count / 10))
  page = Math.max(1, Math.min(max, Number(page) || 1))
  let skip = (page - 1) * 10
  const lines = []
  for (const row of plan.diff) {
    if (skip >= row[field].length) { skip -= row[field].length; continue }
    for (const id of row[field].slice(skip, skip + 10 - lines.length)) lines.push(`${labels[row.type]} ${id}`)
    skip = 0
  }
  const nav = [page > 1 && button('上一页', `备份 ${action} ${plan.token} ${page - 1}`),
    page < max && button('下一页', `备份 ${action} ${plan.token} ${page + 1}`)].filter(Boolean)
  return [`${action} ${count} · ${page}/${max}\n${lines.join('\n') || '无变化'}`, [...(nav.length ? [nav] : []), [button('返回预览', `备份 预览 ${plan.token}`), home]]]
}

async function fileDigest (path) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) { hash.update(chunk); bytes += chunk.length }
  return { bytes, sha256: hash.digest('hex') }
}

const imports = '请从框架根目录放入以下位置，保留原文件名，无需解压。\n官方 ZIP  data/QQBotBackup/import/official/\n关系包  data/QQBotBackup/import/relation/\n完整包  data/QQBotBackup/import/full/\n复制后重新扫描。'
const infoRows = [[button('本机备份', '备份列表'), button('外部备份', '备份列表 外部')], [button('重新扫描', '备份列表 外部'), button('实际路径', '备份 路径')], [button('全量还原', '还原备份 全量'), button('全量备份')], [home]]

export async function backupCommand ({ ctx, event, service, delivered, reply, sendFile }) {
  const title = `机器人 ${ctx.id} · AppID ${ctx.appid} · ${ctx.sandbox ? '沙箱' : '正式'}`
  const show = (text, rows = [[home]]) => ctx.current() && reply(panel(`${title}\n${text}`, rows, ctx.raw))
  const msg = event.msg.trim().replace(/^[#/]q+bot/i, ''), who = owner(ctx)
  const [cmd, action, token, page] = msg.split(/\s+/)
  const task = active.get(ctx.scope)
  const busy = () => show(`当前任务 · ${task.label}${task.total != null ? ` ${task.done}/${task.total}` : ''}`, [[status, home]])
  const exclusive = async (label, work) => {
    if (active.has(ctx.scope)) return show('正在处理另一个关系任务。', [[status, home]])
    const state = { label }
    active.set(ctx.scope, state)
    try { return await work(progress => Object.assign(state, progress)) } finally { active.delete(ctx.scope) }
  }
  const report = async result => {
    if (!result) return show('没有需要继续的关系任务。')
    const lines = [`${labels[result.kind]} · 已处理 ${result.done}/${result.total} · 较新变动跳过 ${result.skipped}`]
    for (const [type, item] of Object.entries(result.verified)) {
      lines.push(`${labels[type]}回读 ${item.count} · ${item.missing || item.extra ? `与目标相差少 ${item.missing}、多 ${item.extra}，请核对期间变动` : '关系名单核验一致'}`)
    }
    lines.push(`原关系备份 ${result.backupId}`)
    const text = lines.join('\n')
    latest.set(ctx.scope, text)
    return show(text, [[button('备份列表'), home]])
  }
  async function preview (kind, target, source) {
    const before = await service.snapshot(ctx, kind), official = !source
    const diff = compareRelations(kind, before, target)
    if (official && !diff[0].same) return show(`范围 · ${labels[kind]}\n本地 ${diff[0].old} · 导入 ${diff[0].next} · 匹配 0\n没有相同 OpenID，拒绝应用。请检查是否选错机器人或环境。`)
    if (!diff.some(d => d.added.length || d.removed.length)) return show(`${labels[kind]}关系一致，不需要应用。\n${diff.map(d => `匹配 ${d.same} · 新增 0 · 移除 0`).join('\n')}`)
    const plan = { token: key(), kind, target, before, diff, official, source }
    const sent = await show(...previewPage(plan))
    if (ctx.current() && delivered(sent)) {
      plan.expires = Date.now() + ttl
      remember(previews, who, plan)
    }
    return true
  }
  async function processCommand () {
    check(ctx)
    if (task) return busy()
    if (msg === '备份 说明' || cmd === '还原备份' || msg === '备份 路径') {
      for (const folder of ['official', 'relation', 'full']) await mkdir(join(ctx.root, 'import', folder), { recursive: true, mode: 0o700 })
      return show(`${imports}${action === '路径' ? `\n实际目录 ${join(ctx.root, 'import')}` : ''}\n官方链接仅下载一次，校准不逐个联网验证。关系备份可私聊导出。`, infoRows)
    }
    if (cmd === '备份列表' || cmd === '导出备份' || (cmd === '备份' && ['群文件', '好友文件'].includes(action))) {
      const external = action === '外部', official = action === '群文件' || action === '好友文件'
      const path = join(ctx.root, 'import', 'official')
      if (official) await mkdir(path, { recursive: true, mode: 0o700 })
      const files = official ? (await readdir(path, { withFileTypes: true })).filter(f => f.isFile() && /\.zip$/i.test(f.name)).map(f => f.name).sort() : await listRelations(ctx, external)
      const prefix = official ? `备份 ${action}` : `${cmd} ${external ? '外部' : '本机'}`
      const max = Math.max(1, Math.ceil(files.length / 6)), p = Math.min(max, Math.max(1, Number(token) || 1))
      const names = files.slice((p - 1) * 6, p * 6), rows = [], lines = [`${official ? '官方 ZIP' : cmd === '导出备份' ? '私聊导出' : '还原预览'} · ${p}/${max}`]
      for (const [i, name] of names.entries()) {
        const id = key(), record = { who, name, external, official, cmd, action }
        remember(selections, id, record, 600000)
        lines.push(`${i + 1}. ${name.replace(/[<>\r\n]/g, '_')}`)
        if (i % 2 === 0) rows.push([])
        rows.at(-1).push(button(`选择${i + 1}`, `备份 选择 ${id}`))
      }
      if (!files.length) lines.push('暂无可选文件。', imports)
      const nav = [p > 1 && button('上一页', `${prefix} ${p - 1}`), p < max && button('下一页', `${prefix} ${p + 1}`)].filter(Boolean)
      if (nav.length) rows.push(nav)
      rows.push([button('重新扫描', prefix), home])
      return show(lines.join('\n'), rows)
    }
    if (cmd === '备份' && action === '选择') {
      const file = selections.get(token)
      if (file?.who !== who) return show('文件选择已过期，请重新打开列表。')
      if (file.cmd === '导出备份') {
        if (event.sub_type === 'callback' || !event.message_id) return show(`文件导出需要文字消息，请发送 #QQBot备份 选择 ${token}`)
        return exclusive('导出文件', async () => {
          const path = await relationPath(ctx, file.name)
          if ((await stat(path)).size > 32 * 1024 * 1024) return show('备份超过 32 MiB，请从服务器复制关系包。')
          const integrity = await fileDigest(path)
          await readRelation(ctx, file.name)
          check(ctx)
          selections.delete(token)
          try { await sendFile(path, file.name, integrity) } catch { return show('文件送达未确认，请核对私聊文件或审核状态。') }
          return true
        })
      }
      return exclusive('读取文件', async () => {
        forget(previews, who)
        if (file.official) {
          const kind = file.action === '群文件' ? 'group' : 'friend'
          return preview(kind, await readOfficial(ctx, kind, file.name))
        }
        const { kind, snapshot } = await readRelation(ctx, file.name, file.external)
        return preview(kind, snapshot, file.name)
      })
    }
    if (cmd === '备份' && ['新增', '移除', '确认', '取消', '预览'].includes(action)) {
      const plan = previews.get(who)
      if (!plan || plan.token !== token || plan.expires <= Date.now()) return show('确认已过期或已使用，请重新预览。')
      if (action === '预览') return show(...previewPage(plan))
      if (action === '新增' || action === '移除') return show(...details(plan, action, page))
      forget(previews, who)
      if (action === '取消') return show('已取消，未修改关系。')
      return exclusive('自动备份原关系', async progress => {
        if (await service.pending(ctx)) return show('存在未完成的任务，请先查看任务状态。', [[status, home]])
        const backupId = await saveRelation(ctx, plan.kind, plan.before, true)
        check(ctx)
        progress({ label: '应用关系' })
        latest.set(ctx.scope, `已备份 ${backupId}，尚未确认关系应用结果。`)
        return report(await service.apply(ctx, plan.kind, plan.target, { before: plan.before, backupId, progress }))
      })
    }
    if (cmd === '备份任务') {
      const job = await service.pending(ctx)
      if (!job) return show(latest.get(ctx.scope) || '当前没有未完成的关系任务。')
      const resume = createHash('sha256').update(job.backupId).digest('hex').slice(0, 16)
      if (action === '继续' && token === resume) return exclusive('继续关系任务', async progress => {
        const external = !(await listRelations(ctx)).includes(job.backupId)
        if (external && !(await listRelations(ctx, true)).includes(job.backupId)) {
          return show(`无法找到原关系备份，请将 ${job.backupId} 放入 data/QQBotBackup/import/relation/ 后再继续。`, [[status, home]])
        }
        const original = await readRelation(ctx, job.backupId, external)
        if (original.kind !== job.kind) throw Error('关系备份范围不一致')
        return report(await service.resume(ctx, { progress }))
      })
      return show(`未完成 · ${labels[job.kind]} ${job.done}/${job.total}\n备份 ${job.backupId}\n继续将按已确认的计划完成剩余变更。`, [[button('确认继续', `备份任务 继续 ${resume}`), home]])
    }
    if (cmd === '关系备份') {
      const kind = types[action]
      if (!Object.hasOwn(types, action)) return show('选择备份范围', [[button('仅群聊', '关系备份 群聊'), button('仅好友', '关系备份 好友')], [button('全部关系', '关系备份 全部'), home]])
      return exclusive('关系备份', async () => {
        if (await service.pending(ctx)) return show('请先处理未完成的任务。', [[status, home]])
        const snapshot = await service.snapshot(ctx, kind)
        const name = await saveRelation(ctx, kind, snapshot)
        return show(`已备份并回读核验 · ${labels[kind]}\n${name}`, [[button('导出文件', '导出备份'), home]])
      })
    }
    if (/^(群聊|好友|关系)校准$/.test(cmd)) {
      const kind = types[cmd.slice(0, 2)] || waiting.get(who)?.kind
      if (!kind) return show('请先选择群聊或好友校准，再发送官方链接。', menu)
      forget(previews, who)
      if (!action) {
        remember(waiting, who, { kind })
        return show(`校准${labels[kind]} · 请在两分钟内单独发送官方导出链接，或将 ZIP 放入 data/QQBotBackup/import/official/ 后选择本地文件。\n只下载一次，不逐个联网验证。`, [[button('本地文件', kind === 'group' ? '备份 群文件' : '备份 好友文件'), home]])
      }
      forget(waiting, who)
      const source = action.startsWith('@') ? consumeLink(ctx, event, action.slice(1)) : msg.slice(cmd.length).trim()
      if (!source) return show('链接已失效，请重新发送。')
      return exclusive('读取官方名单', async () => preview(kind, await readOfficial(ctx, kind, source)))
    }
    forget(waiting, who)
    const names = await listRelations(ctx)
    const last = names[0]?.match(/-(?:all|friend|group)-(\d{13})-/)?.[1]
    const pending = await service.pending(ctx)
    const counts = ctx.counts && await ctx.counts().catch(() => null)
    return show([counts && `本地群聊 ${counts.groups} · 已确认好友 ${counts.friends}`,
      `本机关系备份 ${names.length} 份 · 最近 ${last ? clock(ctx, last) : '暂无'}`,
      pending ? '有未完成的关系任务，请查看任务状态。' : '当前任务空闲',
      '校准和还原前自动备份。全量备份支持在线创建，含所有账号凭据，仅保存在服务器。'].filter(Boolean).join('\n'), menu)
  }
  try { return await processCommand() || true } catch (error) {
    // Filesystem and transport exceptions may include local paths or signed URLs.
    const text = /^[\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9 ，、。/]+$/.test(error.message) ? error.message : '文件或存储操作未确认，请检查服务器空间、文件与任务状态。'
    return ctx.current() ? show(text, [[status, home]]) : true
  }
}
