import { privateArchiveOwner } from './storageCommands.js'
import { getQQBotAccountScope, getQQBotCommandOperator } from './messageIdentity.js'
import { fullBackupCommand } from './fullBackupCommands.js'
import { runFullBackup } from './fullBackup.js'
import { backupCommand } from './backupCommands.js'
import { join } from 'node:path'

// The origin must independently authorize the sender. An application OpenID
// can only prove ownership inside its own application. Never borrow a target
// bot's event, callback or reply transport to send a cross-adapter response.
export function backupAccess ({ event, masters, accounts, runtime, official, active }) {
  const { bot, self_id: source, user_id: user } = event
  const origin = String(source), actor = String(user)
  const operator = official ? getQQBotCommandOperator(event) : actor
  const current = () => Boolean(bot && actor && operator && source && event.bot === bot && event.self_id === source && event.user_id === user &&
    active() && privateArchiveOwner(event, masters(origin)) && (!official || getQQBotCommandOperator(event) === operator))
  const matchesSource = account => String(bot.sdk?.config?.appid) === String(account.appid) &&
    (account.sandbox == null || account.sandbox === (bot.wsEnvironment === true))
  const can = account => {
    const id = String(account.selfId)
    if (!current() || !masters(id)?.includes(actor)) return false
    if (official && id === origin) return matchesSource(account)
    return /^\d{5,12}$/.test(actor)
  }
  const list = () => accounts().filter(can)
  const sourceScope = getQQBotAccountScope(source, bot)
  const who = JSON.stringify([String(bot?.adapter?.id || event.adapter_id || ''), origin, actor, operator, sourceScope])
  const sourceAccount = official && sourceScope && bot.adapter?.id === 'QQBot'
    ? { selfId: origin, appid: String(bot.sdk.config.appid), sandbox: bot.wsEnvironment === true } : null
  const allowed = (rows, operation = 'restore') => {
    if (!current() || !Array.isArray(rows) || !rows.length) return false
    const configured = accounts()
    if (official && !configured.some(a => String(a.selfId) === origin && matchesSource(a))) return false
    // Verified archives can contain accounts that no longer exist here. Only
    // relationship restores via target() require per-account owners.
    if (operation === 'list') return true
    if (operation === 'restore') return Boolean(sourceAccount && bot.adapter?.id === 'QQBot' &&
      !bot.readOnlyMode && !bot.disabledRuntime && getQQBotAccountScope(source, bot) === sourceScope)
    if (operation !== 'backup') return false
    return rows.every(row => configured.some(a => a.selfId === row.selfId && a.appid === row.appid && (row.sandbox == null || a.sandbox === row.sandbox)))
  }
  const target = id => {
    const options = list().filter(a => a.selfId === id)
    if (options.length !== 1 || typeof options[0].sandbox !== 'boolean') return
    const { appid, sandbox } = options[0]
    const scope = JSON.stringify([id, appid, sandbox])
    const existing = runtime(id)
    if (existing && (existing.adapter?.id !== 'QQBot' || existing.readOnlyMode)) return
    const bot = existing || { sdk: { config: { appid } }, wsEnvironment: sandbox }
    const still = () => current() && runtime(id) === existing && getQQBotAccountScope(id, bot) === scope &&
      list().some(row => row.selfId === id && row.appid === appid && row.sandbox === sandbox)
    if (still()) return { id, bot, scope, appid, sandbox, operator, who, raw: false, current: still }
  }
  return { current, who, sourceAccount, allowed, list, target, cross: !official, get accounts () { return accounts() } }
}

const restorePrefix = '#QQBot还原备份'
const relationAction = /^(?:备份列表(?: (?:本机|外部)(?: \d+)?)?|备份 (?:选择|确认|预览|新增|移除|取消) [a-f0-9]{20}(?: \d+)?|备份任务(?: 继续 [a-f0-9]{16})?)$/
export async function routeBackup ({ ctx, msg, reply, live, service, root = join(process.cwd(), 'data', 'QQBotBackup'), run = runFullBackup }) {
  if (!ctx.current()) return true
  const show = text => ctx.current() && reply({ text, rows: [] })
  if (/^(?:(?:全量|完整)备份(?:\s|$)|还原备份\s+全量$)/.test(msg)) {
    const execute = (argv, options = {}) => run(argv, { current: ctx.current, ...options,
      live: { ...live, allowed: rows => argv[0] === 'plan'
        ? ctx.allowed(rows, 'restore') && options.current?.(rows) === true
        : ctx.allowed(rows, argv[0] === 'create' ? 'backup' : 'list') } })
    return fullBackupCommand({ ctx, msg, reply, run: execute })
  }
  if (!ctx.cross) return false
  const [action, id, ...args] = msg.split(/\s+/)
  const menu = () => {
    const page = action === '还原备份' && id === '第' ? Math.max(1, Number(args[0]) || 1) : 1
    const visible = ctx.list(), max = Math.ceil(visible.length / 8)
    const lines = ['还原备份 · 主人私聊', '#QQBot全量备份', '全量还原仅限官方 QQBot 主人好友私聊。', '关系还原 · 请选择目标机器人']
    if (!visible.length) lines.push('未能独立确认目标主人身份，请在服务器核对并还原。')
    for (const a of visible.slice((page - 1) * 8, page * 8)) {
      lines.push(`QQ ${a.selfId} · AppID ${a.appid} · ${a.sandbox == null ? '环境未知' : a.sandbox ? '沙箱' : '正式'}`, `${restorePrefix} ${a.selfId}`)
    }
    if (page > 1) lines.push(`${restorePrefix} 第 ${page - 1}`)
    if (page < max) lines.push(`${restorePrefix} 第 ${page + 1}`)
    return show(lines.join('\n'))
  }
  if (action !== '还原备份' || !/^\d+$/.test(id || '')) return menu()
  const target = ctx.target(id)
  if (!target) return show('无法确认目标账号、环境或主人权限，请在服务器核对。')
  const prefix = `${restorePrefix} ${id}`
  const command = args.join(' ')
  if (!relationAction.test(command)) return show(`机器人 ${id} · AppID ${target.appid} · ${target.sandbox ? '沙箱' : '正式'}\n本机关系包  ${prefix} 备份列表\n外部关系包  ${prefix} 备份列表 外部\n未完成任务  ${prefix} 备份任务\n外部文件目录  data/QQBotBackup/import/relation/`)
  target.root = root
  target.offset = ctx.targetOffset?.(id) ?? ctx.offset
  return backupCommand({ ctx: target, event: { msg: `#QQBot${command}` }, service: service(root), delivered: value => value === true,
    reply: view => target.current() && show(view.text.replace(/#QQBot(备份菜单|备份列表|备份任务|备份 )/g,
      (_, cmd) => cmd === '备份菜单' ? restorePrefix : `${prefix} ${cmd}`)) })
}
