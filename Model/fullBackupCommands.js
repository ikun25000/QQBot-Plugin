import { randomInt } from 'node:crypto'
import { panel } from './storageCommands.js'
import { restoreAuthorization } from './restoreAuthorization.js'

const base = '#QQBot全量备份'
const button = (text, action = text) => ({ text, callback: `${base} ${action}` })
const home = { text: '返回', callback: base }
const back = { text: '返回', callback: '#QQBot备份菜单' }
const taskButton = button('备份任务')
const local = button('本机备份'), imported = button('外部备份')
const createRows = [button('全部数据'), button('排除历史')]
const menu = [createRows, [local, imported], [button('空间分析'), taskButton], [button('还原备份'), back]]
const backupMenu = [...menu.slice(0, -1), [back]]
const shortcuts = menu.flat().slice(0, -1).map(item => item.text)
const sources = { 本机备份: 'full', 外部备份: 'import', 还原备份: 'both' }
const rangeText = range => range === 'all' ? '全部数据' : '排除聊天历史'
const sourceText = source => source === 'full' ? '本机备份' : '外部备份'
const serverHint = '旧版或归属不明的备份请在服务器核对。'
const expired = '操作已过期或已使用，请重新预览。'
const denied = '请检查当前框架主人权限和 QQBot 账号配置。'
const restoreDenied = '全量还原仅限当前官方 QQBot 的框架登记主人在好友私聊中操作。'
const failure = '未能确认操作结果，请在服务器检查备份、权限和可用空间。'
const fileName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,150}\.qbf$/
const code = () => String(randomInt(100000, 1000000))
const previews = new Map(), selections = new Map(), tasks = new Map()
const minute = 60000

function forget (map, who) {
  const item = map.get(who)
  clearTimeout(item?.timer)
  map.delete(who)
  item?.authorization?.cancel()
}

function remember (map, who, item, minutes) {
  forget(map, who)
  item.expires = item.authorization?.expires ?? Date.now() + minutes * minute
  item.timer = setTimeout(() => {
    if (map.get(who) === item) forget(map, who)
  }, item.expires - Date.now()).unref()
  map.set(who, item)
}

function view (ctx, text, rows) {
  if (!ctx.cross) return panel(text, rows, ctx.raw)
  const lines = rows.flat().map(({ text, callback }) => {
    const index = shortcuts.indexOf(text)
    const command = index < 0 ? callback : `${base} ${index + 1}`
    return `${text}  ${command.replace(`${base} 选择 `, `${base} 选 `).replace(`${base} 确认 `, `${base} 确 `)}`
  })
  return { text: `${text}\n\n${lines.join('\n')}`, rows: [] }
}

const validId = id => (typeof id === 'string' || Number.isSafeInteger(id)) && /^[a-zA-Z0-9_-]{1,64}$/.test(id)
const known = accounts => Array.isArray(accounts) && accounts.length > 0 && accounts.every(a =>
  validId(a?.selfId) && validId(a.appid) && [true, false, null].includes(a.sandbox))
const scope = accounts => JSON.stringify(accounts.map(a => [String(a.selfId), String(a.appid), a.sandbox]).sort())
const permitted = (ctx, accounts = [], operation = 'backup') => ctx.current() && known(ctx.accounts) &&
  (operation !== 'restore' || (ctx.cross === false && known([ctx.sourceAccount]))) &&
  ctx.allowed([...ctx.accounts, ...accounts], operation) === true

// plan supplies the disk configuration followed by the verified archive.
// Compare the two sets separately so deleted accounts remain restorable.
function matchesPlan (ctx, item, rows) {
  const configured = ctx.accounts
  if (!known(rows) || rows.length !== configured.length + item.accounts.length) return false
  const disk = rows.slice(0, configured.length)
  return scope(rows.slice(configured.length)) === item.archive && configured.every(a => disk.some(b =>
    a.selfId === b.selfId && a.appid === b.appid && (b.sandbox == null || b.sandbox === a.sandbox)))
}

function accountText (accounts, limit = 8) {
  const rows = accounts.slice(0, limit).map(({ selfId, appid, sandbox }) =>
    `机器人 ${selfId} · AppID ${appid} · ${sandbox === null ? '环境未知' : sandbox ? '沙箱' : '正式'}`)
  if (accounts.length > limit) rows.push(`另有 ${accounts.length - limit} 个账号`)
  return rows.join('\n')
}

function clock (ctx, time) {
  const stamp = typeof time === 'number' || /^\d{13}$/.test(time) ? Number(time) : Date.parse(time)
  const date = new Date(stamp + (Number(ctx.offset) || 0) * 3600000)
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 19).replace('T', ' ') : '未知'
}

const size = value => Number.isSafeInteger(value) && value >= 0
function bytes (n) {
  if (!size(n)) return '未知'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const index = Math.min(units.length - 1, Math.floor(Math.log2(n || 1) / 10))
  return `${(n / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`
}

function space ({ bytes: full, free, historyBytes }, range) {
  if (![full, free, historyBytes].every(size)) throw Error()
  const reduced = Math.max(0, full - historyBytes)
  const estimate = range === 'no-history' ? reduced : full
  return [`全部数据约 ${bytes(full)} · 历史与用户共用库约 ${bytes(historyBytes)}`,
    `排除历史后至少约 ${bytes(reduced)} · 可用空间 ${bytes(free)}`,
    free < estimate ? '可用空间小于预计数据量，请先检查服务器空间。' : '实际占用受压缩和临时文件影响。'].join('\n')
}

function validResult (result, name) {
  return typeof name === 'string' && fileName.test(name) && result?.name === name && /^[a-f0-9]{64}$/i.test(result.sha256) &&
    known(result.manifest?.accounts) && ['all', 'no-history'].includes(result.manifest.range)
}

function summary (ctx, source, result, brief = false) {
  const { name, archiveBytes, manifest } = result
  const instance = typeof manifest.instance === 'string' && /^[\p{L}\p{N}_.-]{1,64}$/u.test(manifest.instance) ? manifest.instance : '未知'
  return [`${sourceText(source)} · ${name}`, `来源实例 ${instance} · ${rangeText(manifest.range)} · 核对通过`,
    `创建 ${clock(ctx, result.createdAt ?? manifest.createdAt)} · 归档 ${bytes(archiveBytes)} · 数据 ${bytes(result.bytes ?? manifest.bytes)}`,
    accountText(manifest.accounts, brief ? 2 : 8)].join('\n')
}

function restoreWarning ({ selfId, appid, sandbox }, accounts) {
  const lines = [`注意：当前操作机器人 ${selfId}（AppID ${appid}）也会被覆盖！`]
  const match = accounts.findLast(a => String(a.selfId) === String(selfId))
  if (!match || String(match.appid) !== String(appid)) {
    lines.push(match ? '警告：包内同号机器人的 AppID 不匹配。' : '警告：包内没有当前机器人，还原后将移除该账号。')
    lines.push('警告：包内没有当前机器人和 AppID 对应的有效凭据，还原后该机器人可能无法登录，无法继续私聊或收到结果。')
  }
  if (match && match.sandbox == null) {
    lines.push('警告：包内当前机器人的环境未知，还原后请核对沙箱或正式环境。')
  } else if (match && match.sandbox !== sandbox) {
    lines.push(`警告：当前机器人环境将从${sandbox ? '沙箱' : '正式'}变为${match.sandbox ? '沙箱' : '正式'}，还原后可能无法继续私聊。`)
  }
  return lines.join('\n')
}

function accountChanges (configured, archived) {
  const ids = accounts => new Set(accounts.map(a => String(a.selfId)))
  const before = ids(configured), after = ids(archived)
  const replaced = [...before].filter(id => after.has(id)).length
  return `按机器人 QQ 号统计：新增 ${after.size - replaced} 个，移除 ${before.size - replaced} 个，覆盖 ${replaced} 个。`
}

function progressText ({ phase, done, total }) {
  const label = typeof phase === 'string' && /^[\u4e00-\u9fffA-Za-z -]{1,24}$/.test(phase) ? phase : '处理中'
  return size(done) && size(total) ? `${label} · ${done}${total ? `/${total}` : ''}` : label
}

// Never retain a reply transport or send a late result to the original event.
async function create (ctx, run, task, current) {
  try {
    const argv = task.range === 'all' ? ['create'] : ['create', '--no-history']
    const result = await run(argv, { current, onProgress: p => { task.progress = progressText(p) } })
    if (!current() || !validResult(result, result?.name) || result.manifest.range !== task.range ||
      !permitted(ctx, result.manifest.accounts)) throw Error()
    task.accounts = result.manifest.accounts
    task.result = `${summary(ctx, 'full', result)}\n耗时 ${Math.ceil((Date.now() - task.started) / 1000)} 秒`
  } catch (error) {
    task.result = error?.code === 'QQBOT_FULL_BACKUP' ? error.message : failure
  } finally {
    task.running = false
    remember(tasks, ctx.who, task, 30)
  }
}

export async function fullBackupCommand ({ ctx, msg, reply, run }) {
  const [cmd, first, token, ...extra] = msg.trim().split(/\s+/)
  const restore = cmd === '还原备份' && first === '全量'
  if (!restore && !['全量备份', '完整备份'].includes(cmd)) return false
  const action = restore ? '还原备份' : /^[1-7]$/.test(first) ? shortcuts[Number(first) - 1] : first
  const { who } = ctx
  const show = async (text, rows = [[home]]) => {
    try { return ctx.current() && await reply(view(ctx, text, rows)) === true } catch { return false }
  }

  async function processCommand () {
    if (!who || !ctx.current()) return
    if (!permitted(ctx)) {
      forget(previews, who)
      forget(selections, who)
      return show(denied, [[back]])
    }
    const snapshot = scope(ctx.accounts)
    const operation = action === '还原备份' ? 'restore' : Object.hasOwn(sources, action) ? 'list' : 'backup'
    const current = (accounts = [], mode = operation) => ctx.who === who && permitted(ctx, accounts, mode) && scope(ctx.accounts) === snapshot
    const canRestore = () => current([], 'restore')
    const actions = canRestore() ? menu : backupMenu
    const authorizedFor = item => item.range
      ? current(item.accounts, 'backup')
      : current(item.accounts, 'restore') && item.origin === scope([ctx.sourceAccount]) && item.authorization.current(ctx.frameworkRoot)
    const task = tasks.get(who)
    const busy = () => show('全量备份正在后台创建，请查看任务进度。', [[taskButton, home]])

    function previewPage (item, page = 0) {
      const { accounts, code, text } = item
      const label = item.range ? '确认创建' : '确认还原'
      if (page === 0) {
        const rows = [[button(label, `确认 ${code}`), button('取消', `取消 ${code}`)]]
        if (accounts.length > 8) rows.push([button('账号详情', `账号 ${code} 1`)])
        rows.push([home])
        return show(item.range ? `${text}\n确认有效期为首次预览后 2 分钟。` : text, rows)
      }
      const max = Math.ceil(accounts.length / 8), nav = []
      if (!Number.isSafeInteger(page) || page < 1 || page > max) return show(expired)
      if (page > 1) nav.push(button('上一页', `账号 ${code} ${page - 1}`))
      if (page < max) nav.push(button('下一页', `账号 ${code} ${page + 1}`))
      const lines = accountText(accounts.slice((page - 1) * 8, page * 8))
      return show(`${item.range ? '当前框架' : '归档'}账号 · ${page}/${max}\n${lines}`,
        [nav, [button('返回预览', `预览 ${code}`), home]].filter(row => row.length))
    }

    async function preview (item, text) {
      if (!authorizedFor(item)) return show(item.range ? denied : restoreDenied)
      item.code = code()
      item.snapshot = snapshot
      item.text = text
      remember(previews, who, item, item.range ? 2 : 10)
      const sent = await previewPage(item)
      if (previews.get(who) !== item) return
      if (sent && authorizedFor(item)) item.sent = true
      else forget(previews, who)
    }

    if (['还原备份', '选择', '选'].includes(action) && !canRestore()) return show(restoreDenied)
    if (['确认', '确', '取消', '预览', '账号'].includes(action)) {
      const item = previews.get(who)
      if (!item?.range && !canRestore()) return show(restoreDenied)
      if (extra.length !== (action === '账号' ? 1 : 0) || !item?.sent || item.code !== token) return show(expired)
      if (item.expires <= Date.now() || item.snapshot !== snapshot) {
        forget(previews, who)
        return show(expired)
      }
      const authorized = rows => authorizedFor(item) && (rows === undefined || matchesPlan(ctx, item, rows))
      const refusal = item.range ? denied : restoreDenied
      if (action === '预览' || action === '账号') {
        return authorized() ? previewPage(item, action === '账号' ? Number(extra[0]) : 0) : show(refusal)
      }
      if (action === '取消' || !authorized()) {
        forget(previews, who)
        return show(action === '取消' ? '已取消本次操作。' : refusal)
      }
      if (task?.running) return busy()
      if (item.range) {
        forget(previews, who)
        const job = { range: item.range, running: true, progress: '准备中', accounts: item.accounts, started: Date.now() }
        forget(tasks, who)
        tasks.set(who, job)
        const creating = create(ctx, run, job, authorized)
        globalThis[Symbol.for('QQBotPlugin.maintenance')]?.track(creating)
        return show('已提交后台创建请求，请查看备份任务确认进度和结果。', [[taskButton, home]])
      }
      if (typeof ctx.maintain !== 'function') {
        forget(previews, who)
        return show('维护服务不可用，未提交全量还原。')
      }
      if (!item.authorization.consume(ctx.frameworkRoot)) {
        return show('未找到有效授权。请在框架根目录新建本次指定的普通空文件，再于有效期内确认。', [[button('返回预览', `预览 ${token}`), home]])
      }
      // Claim both the file and preview before yielding. The plan independently
      // rechecks the archive digest while holding the server's backup lock.
      forget(previews, who)
      const verified = await run(['verify', item.name], { current: authorized })
      if (!authorized() || !validResult(verified, item.name) || verified.sha256 !== item.sha256 ||
        scope(verified.manifest.accounts) !== item.archive) return show(expired)
      const { ticket } = await run(['plan', item.name, item.sha256], { current: authorized })
      if (!authorized() || typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(ticket)) return show(failure)
      let replied = false
      const notice = async text => {
        if (!authorized()) return false
        const sent = await reply({ text, rows: [] }) === true
        replied ||= sent
        return sent
      }
      try {
        // Taking over maintenance may invalidate the live event immediately.
        if (await ctx.maintain({ kind: 'restore', ticket, warning: item.warning, current: authorized, reply: notice }) === true) return
      } catch { /* Never echo maintenance errors or duplicate a preflight notice. */ }
      if (!replied) return show(failure)
      return
    }

    if (action === '备份任务' && !token) {
      if (!task || !current(task.accounts)) return show('当前会话暂无备份任务。')
      const status = task.running ? `创建中 · ${task.progress}` : task.result
      return show(`备份任务 · ${rangeText(task.range)}\n${status}`, [[taskButton, local], [home]])
    }

    forget(previews, who)
    if (extra.length) return show('请使用菜单中的命令。', actions)
    if (!action) return show(`全量备份 · 当前框架所有 QQBot 账号\n在线创建，仅保存在服务器。${canRestore() ? '全量还原需服务器文件授权，确认后进入维护。' : restoreDenied}`, actions)
    if (createRows.some(b => b.text === action) || action === '空间分析') {
      if (token) return show('请重新选择备份范围。', actions)
      if (action !== '空间分析' && task?.running) return busy()
      const range = action === '排除历史' ? 'no-history' : 'all'
      const estimate = space(await run(['estimate']), range)
      if (!current()) return show(denied)
      if (action === '空间分析') return show(`空间分析\n${estimate}`, [createRows, [home]])
      return preview({ range, accounts: [...ctx.accounts] },
        `在线创建全量备份 · ${rangeText(range)}\n当前框架全部 QQBot 账号\n${accountText(ctx.accounts)}\n${estimate}\n备份含敏感数据，仅保存在服务器。`)
    }

    if (Object.hasOwn(sources, action)) {
      const source = sources[action], page = Number(token || 1)
      const previous = selections.get(who)
      if (!Number.isSafeInteger(page) || page < 1 || (page > 1 && (previous?.action !== action ||
        previous.expires <= Date.now() || previous.starts.length < page))) return show('请重新打开备份列表。')
      // Keep offsets private. Advancing one page shouldn't decompress all earlier archives again.
      const starts = page === 1 ? [0] : previous.starts.slice(0, page)
      const { files } = await run(['list'])
      const visible = [], perPage = 3
      // A list header can only exclude a candidate. Check the actual archive
      // before revealing its name, details or even its existence in pagination.
      for (let i = starts.at(-1); i < files.length; i++) {
        const file = files[i]
        if (!current()) return show(denied)
        if (!['full', 'import'].includes(file.source) || (source !== 'both' && file.source !== source) ||
          typeof file.name !== 'string' || !fileName.test(file.name) || !known(file.manifest?.accounts) || !current(file.manifest.accounts)) continue
        let result
        try { result = await run(['verify', file.name]) } catch { continue }
        if (!validResult(result, file.name) || !current(result.manifest.accounts)) continue
        if (visible.length === perPage) {
          starts.push(i)
          break
        }
        visible.push({ source: file.source, result })
      }
      if (!current(visible.flatMap(row => row.result.manifest.accounts))) return show(denied)
      const lines = [`${action} · 全量备份 · 第 ${page} 页`], rows = [], choices = new Map()
      for (const [i, { source, result }] of visible.entries()) {
        lines.push(`${i + 1}. ${summary(ctx, source, result, true)}`)
        if (!canRestore()) continue
        let id = code()
        while (choices.has(id)) id = code()
        choices.set(id, { source, name: result.name, sha256: result.sha256, accounts: result.manifest.accounts })
        if (i % 2 === 0) rows.push([])
        rows.at(-1).push(button(`选择${i + 1}`, `选择 ${id}`))
      }
      if (!visible.length) lines.push('暂无可选备份。')
      if (!canRestore()) lines.push(restoreDenied)
      lines.push(serverHint)
      const nav = []
      if (page > 1) nav.push(button('上一页', `${action} ${page - 1}`))
      if (starts.length > page) nav.push(button('下一页', `${action} ${page + 1}`))
      if (nav.length) rows.push(nav)
      rows.push([local, imported], [button('重新扫描', action), home])
      forget(selections, who)
      if (await show(lines.join('\n\n'), rows) && current()) remember(selections, who, { action, starts, choices, snapshot }, 10)
      return
    }

    if (action === '选择' || action === '选') {
      const selection = selections.get(who), item = selection?.choices.get(token)
      if (!item || selection.expires <= Date.now() || selection.snapshot !== snapshot || !current(item.accounts, 'restore')) return show(expired)
      const result = await run(['verify', item.name])
      if (!validResult(result, item.name) || result.sha256 !== item.sha256 || !current(result.manifest.accounts, 'restore')) return show(expired)
      const { accounts, range } = result.manifest
      const authorization = restoreAuthorization(ctx.frameworkRoot)
      const warning = restoreWarning(ctx.sourceAccount, accounts)
      return preview({ name: item.name, sha256: result.sha256, accounts, archive: scope(accounts), origin: scope([ctx.sourceAccount]), authorization, warning },
        [`全量还原预览\n${warning}`, accountChanges(ctx.accounts, accounts), summary(ctx, item.source, result), `SHA-256 ${result.sha256}`,
          `将自动备份现有数据并覆盖当前框架全部 QQBot 账号，${range === 'no-history' ? '保留目标机聊天历史和序号进度' : '包括聊天历史'}。`,
          '确认后进入维护，仅保留操作机器人用于查询，其他 QQBot 断开，其他适配器不受影响。开始后不能暂停或取消，完成后须重启框架。',
          '请在首次预览后 10 分钟内，在框架根目录新建以下普通空文件（不能使用链接），然后选择“确认还原”。授权仅限本次使用。',
          authorization.name].join('\n'))
    }
    return show('请使用菜单中的命令。', actions)
  }

  try { await processCommand() } catch { await show(failure, [[taskButton, home]]) }
  return true
}
