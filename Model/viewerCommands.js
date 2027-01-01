import { panel, privateFriendEvent } from './storageCommands.js'
import { commandInput } from './commandInput.js'
import { getQQBotCommandOperator, getQQBotAccountScope } from './messageIdentity.js'
import { viewers } from './viewerStore.js'

const button = (text, command = text) => ({ text, callback: `#QQBot${command}` })
const back = button('返回', '查看员菜单')
const terms = '仅在本人好友私聊查看本账号的统计、运行状态和设置摘要。无权更改设置、查看名单或消息、导出文件、刷新资料及主动发送。'
export function readAccess (event, isMaster, store = viewers) {
  if (isMaster(event)) return { role: '主人' }
  const source = event.bot?.adapter?.id || event.adapter_id
  if (source && source !== 'QQBot') return { role: '' }
  if (event.sub_type === 'callback' && !/^[a-f\d]{32}$/i.test(event.raw?.operator_id || '')) return { role: '' }
  if (!store.has(getQQBotAccountScope(event.self_id, event.bot), getQQBotCommandOperator(event))) return { role: '' }
  return privateFriendEvent(event) ? { role: '查看员' } : { role: '', privateOnly: true }
}

export function readRole (event, isMaster, store = viewers) {
  return readAccess(event, isMaster, store).role
}

export function visibleAccounts (accounts, event, role, masters) {
  const user = String(event.user_id), scope = getQQBotAccountScope(event.self_id, event.bot)
  const rows = new Set()
  if (role !== '主人' && role !== '查看员') return []
  for (const { ok, account } of accounts) {
    if (!ok) continue
    const id = String(account.selfId), appid = String(account.appid)
    if (id === String(event.self_id)) {
      if (!scope || appid !== String(event.bot.sdk.config.appid)) continue
    } else {
      // OpenIDs are application specific. Only an independently mapped, stable
      // framework QQ number can establish membership in another master's list.
      if (role !== '主人' || !/^\d{5,12}$/.test(user) || !masters(id)?.includes(user)) continue
    }
    rows.add(`QQ ${id} · AppID ${appid}`)
  }
  return [...rows]
}

export function readPanel (event, role, raw, settings, counts) {
  const rows = [
    [button('DAU'), button('DAUPro')], [button('用户统计'), button('调用统计')],
    [button('运行状态'), button('群好友数量')], [button('设置摘要'), button('账号')],
    [button('互动统计', 'DAUPro 更多信息'), button('近7天', 'DAUPro 近7天')]
  ]
  const bot = event.bot, title = `QQBot · ${role} · ${event.self_id} · ${bot.wsEnvironment ? '沙箱' : '正式'}`
  const cmd = event.msg.trim().replace(/^[#/]?q+bot/i, '')
  let text = `${title}\n${role === '查看员' ? terms : '只读统计菜单'}\n可发送 #QQBotDAU MM-DD 查询指定日期。`
  if (['后台运行状态', '运行状态'].includes(cmd)) {
    text = `${title}\n连接状态  ${bot.disabledRuntime ? '停用' : bot.isReconnecting ? '重连中' : '已连接'}\n运行模式  ${bot.readOnlyMode ? '只读' : '正常'}\n统计服务  ${bot.dauReady ? '就绪' : '未就绪'}`
  } else if (['其他菜单', '设置摘要'].includes(cmd)) {
    const status = flag => flag === true ? '开启' : flag === false ? '关闭' : '默认'
    text = `${title}\n转图片  ${status(settings.toImg)}\n链接自动转义  ${status(settings.messageLinkEscape)}\n调用统计  ${status(settings.callStats)}\n用户统计  ${status(settings.userStats)}`
  } else if (counts) text = `${title}\n群聊  ${counts.groups}\n好友  ${counts.friends}`
  return panel(text, rows, raw)
}

export async function viewerManagement ({ ctx, msg, raw, store = viewers }) {
  const { scope, current, appid, sandbox } = ctx
  const title = `查看员管理 · AppID ${appid} · ${sandbox ? '沙箱' : '正式'}`
  const action = /^(添加|删除)查看员(?:\s+(.*))?$/.exec(msg)
  if (action) {
    const [, verb, id] = action
    if (!/^[a-f0-9]{32}$/i.test(id || '')) return panel(`${title}\n请发送 #QQBot${verb}查看员 32位用户OpenID`, [[back]], raw)
    const changed = await store.set(scope, id, verb === '添加', current)
    return panel(`${title}\n${changed ? `已${verb}查看员` : verb === '添加' ? '已是查看员' : '未找到该查看员'}\n${id.toUpperCase()}`, [[button('查看员列表'), back]], raw)
  }
  const list = store.list(scope)
  if (msg.startsWith('查看员列表')) {
    const max = Math.max(1, Math.ceil(list.length / 10)), page = Math.min(max, Math.max(1, Number(msg.split(/\s+/)[1]) || 1))
    const nav = [page > 1 && button('上一页', `查看员列表 ${page - 1}`), page < max && button('下一页', `查看员列表 ${page + 1}`)].filter(Boolean)
    const entries = list.slice((page - 1) * 10, page * 10).map(id => {
      const remove = commandInput(`#QQBot删除查看员 ${id}`, '删除', raw)
      return raw ? `${id}  ${remove}` : remove
    })
    const hint = !raw && entries.length ? '如需删除，请复制并发送对应命令。\n' : ''
    return panel(`${title} · ${page}/${max}\n${hint}${entries.join('\n') || '暂无查看员'}`, [...(nav.length ? [nav] : []), [back]], raw)
  }
  return panel(`${title}\n已授权 ${list.length} 人\n${terms}`, [[button('添加查看员'), button('删除查看员')], [button('查看员列表'), button('查看菜单')], [button('返回', '其他菜单')]], raw)
}
