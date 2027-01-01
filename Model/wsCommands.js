import { randomUUID } from 'node:crypto'
import { isKnownQQBotOpenid } from './messageIdentity.js'
import { isWsC2cPrivate, normalizeWsRecipient, wsPrivateRecipient } from './wsNotifications.js'

const toggle = value => value ? '关闭' : '开启'
const state = value => value ? '开启' : '关闭'
const hint = (command, title) => `><qqbot-cmd-input text="${command}" show="${title}"/>`
const confirmations = new Map()
const invalidated = Symbol('WS confirmation invalidated')
const wsMenu = '#QQBotws配置'
const sandboxWarning = '不推荐开启沙箱环境。官方新版管理端的管理员可直接测试，旧版已不支持新增沙箱群及频道配置。切换后可能无法连接、无法接收预期消息或部分接口不可用。仅在已有沙箱配置且确实需要时开启。'

export async function handleWsCommand ({ event, store, reply, buttons, runtime, appid = runtime?.sdk?.config?.appid, allStatus, currentStatus, separator = ':', changed = async () => {}, checkCurrent, onSaveError, confirmation }) {
  const id = String(event.self_id)
  await store.loadAccount(id)
  checkCurrent?.()
  const settings = store.settings(id)
  const environment = appid ? `${appid}:${runtime?.wsEnvironment === true ? 'sandbox' : 'production'}` : ''
  const msg = String(event.msg || '').trim()
  const result = (message, callback = wsMenu) => reply([
    `${message}\n\n${hint(callback, '返回')}`, buttons([{ text: '返回', callback }])
  ], true)
  // Keep post-commit runtime and reply errors separate from save failures.
  const save = async write => {
    try { await write() } catch (error) {
      if (error !== invalidated) await onSaveError?.(error)
      throw error
    }
  }
  let match
  if (/^#q+botws配置$/i.test(msg)) {
    const od = settings.offline
    const rows = [
      [{ text: '连接次数', callback: '#QQBotWS连接次数' }, { text: '全部机器人', callback: '#QQBotWS全部连接次数' }],
      [{ text: '通知配置', callback: '#QQBotWS通知配置' }, { text: `${toggle(settings.sessionSave)}保存`, callback: `#QQBotSession保存 ${toggle(settings.sessionSave)}` }],
      [{ text: `${toggle(od.autoReconnect)}重连`, callback: `#QQBot账号掉线自动重连${toggle(od.autoReconnect)}` }, { text: `${toggle(od.enabled)}检测`, callback: `#QQBot账号掉线检测${toggle(od.enabled)}` }],
      [{ text: '正式环境', callback: '#QQBot开启正式环境' }, { text: '沙箱不推荐', callback: '#QQBot开启沙箱环境' }],
      [{ text: '掉线设置', callback: '#QQBotWS掉线配置' }, { text: '返回', callback: '#QQBot其他菜单' }]
    ]
    return reply([
      [
        `#[${id}] QQBot WS配置`, '',
        `>Session持久保存：${state(settings.sessionSave)}（${store.sessionCacheCleared ? '本进程已执行全局清理，暂停写入至重启' : '默认关闭，仅影响进程重启；运行中断线优先Resume'}）`, '',
        `>设置保存于QQBot.yaml的 bots.${id}.ws；Session与运行状态仍存Level。手改后刷新配置，环境重启生效。`, '',
        `>通知总开关：${state(settings.notifications.enabled)}，方式：${settings.notifications.method}`, '',
        `>当前运行环境：${runtime ? runtime.wsEnvironment ? '沙箱' : '正式' : '未运行'}`, '',
        `>下次启动环境：${settings.sandbox ? '沙箱' : '正式'}（忽略全局sandbox，重启生效）`, '',
        '>关闭保存及切换环境需二次确认。新版管理端的管理员可直接测试，不推荐开启沙箱环境，也不推荐修改全局 bot.sandbox。', '',
        hint('#QQBotWS连接次数', '本机器人连接次数'), '',
        hint('#qqbot清理所有session', '清空所有机器人session'), '',
        hint('#QQBotWS全部连接次数', '查看本地所有机器人'), '',
        hint('#QQBotWS通知配置', '通知配置'), '', hint('#QQBotWS掉线配置', '掉线设置'), '',
        hint('#qqbot检测菜单', '业务检测'), '',
        hint(`#QQBotSession保存 ${toggle(settings.sessionSave)}`, `${toggle(settings.sessionSave)}Session保存`), '',
        hint(`#QQBot账号掉线自动重连${toggle(od.autoReconnect)}`, `${toggle(od.autoReconnect)}重连`), '',
        hint(`#QQBot账号掉线检测${toggle(od.enabled)}`, `${toggle(od.enabled)}检测`), '',
        hint('#QQBot开启正式环境', '开启正式环境'), '', hint('#QQBot开启沙箱环境', '开启沙箱环境（不推荐）'), '', hint('#QQBot其他菜单', '返回')
      ].join('\n'), buttons(...rows)
    ], true)
  }
  if (/^#q+botws通知配置$/i.test(msg)) {
    const options = settings.notifications
    const recipientStatus = normalizeWsRecipient(options.recipient, id, separator) && environment && options.recipientEnvironment === environment
      ? '已绑定当前环境C2C私聊接收人' : '请在当前环境重新绑定接收人'
    return reply([
      [
        `#[${id}] WS通知配置`, '',
        `>总开关：${state(options.enabled)}；默认全部关闭，独立开关需总开关开启才生效。`, '',
        `>零次数：${state(options.zero)}；大量消耗：${state(options.consumption)}（滚动5分钟≥10次）；掉线：${state(options.offline)}`, '',
        `>通知方式：${options.method}${options.method === '本号' ? `（${recipientStatus}）` : ''}`, '',
        '>本号方式只能在此机器人的C2C私聊设置；群聊、频道及频道私信拒绝绑定。发送失败不切换方式，也不阻塞重连。', '',
        hint(`#QQBotWS通知 ${toggle(options.enabled)}`, `${toggle(options.enabled)}总开关`), '',
        hint(`#QQBotWS零次数通知 ${toggle(options.zero)}`, `${toggle(options.zero)}零次数通知`), '',
        hint(`#QQBotWS大量消耗通知 ${toggle(options.consumption)}`, `${toggle(options.consumption)}大量消耗通知`), '',
        hint(`#QQBotWS掉线通知 ${toggle(options.offline)}`, `${toggle(options.offline)}掉线通知`), '',
        hint('#QQBotWS通知方式 本号', '设置本号通知'), '', hint('#QQBotWS通知方式 sendmastermsg', '设置sendmastermsg通知'), '', hint(wsMenu, '返回')
      ].join('\n'), buttons(
        [{ text: `${toggle(options.enabled)}总开关`, callback: `#QQBotWS通知 ${toggle(options.enabled)}` }, { text: `${toggle(options.zero)}零次数`, callback: `#QQBotWS零次数通知 ${toggle(options.zero)}` }],
        [{ text: `${toggle(options.consumption)}消耗`, callback: `#QQBotWS大量消耗通知 ${toggle(options.consumption)}` }, { text: `${toggle(options.offline)}掉线`, callback: `#QQBotWS掉线通知 ${toggle(options.offline)}` }],
        [{ text: '本号通知', callback: '#QQBotWS通知方式 本号' }, { text: '主人通知', callback: '#QQBotWS通知方式 sendmastermsg' }],
        [{ text: '返回', callback: '#QQBotws配置' }]
      )
    ], true)
  }
  if (/^#q+botws掉线配置$/i.test(msg)) {
    const od = settings.offline
    return reply([
      [`#[${id}] WS掉线配置`, '',
        `>基础自动重连：${state(od.autoReconnect)}；定时兜底检测：${state(od.enabled)}；间隔：${od.interval}分钟`, '',
        '>心跳超时优先Resume，Session失效才Identify。基础恢复不依赖定时检测；掉线提醒还受通知总开关控制。', '',
        hint(`#QQBot账号掉线自动重连${toggle(od.autoReconnect)}`, `${toggle(od.autoReconnect)}自动重连`), '',
        hint(`#QQBot账号掉线检测${toggle(od.enabled)}`, `${toggle(od.enabled)}定时检测`), '',
        hint('#QQBot账号掉线检测时间设置5分钟', '设置5分钟'), '', hint('#QQBot账号掉线检测时间设置10分钟', '设置10分钟'), '',
        hint('#QQBotWS通知配置', '通知配置'), '', hint(wsMenu, '返回')].join('\n'),
      buttons(
        [{ text: `${toggle(od.autoReconnect)}重连`, callback: `#QQBot账号掉线自动重连${toggle(od.autoReconnect)}` }, { text: `${toggle(od.enabled)}检测`, callback: `#QQBot账号掉线检测${toggle(od.enabled)}` }],
        [{ text: '间隔5分钟', callback: '#QQBot账号掉线检测时间设置5分钟' }, { text: '间隔10分钟', callback: '#QQBot账号掉线检测时间设置10分钟' }],
        [{ text: '通知配置', callback: '#QQBotWS通知配置' }, { text: '返回', callback: '#QQBotws配置' }]
      )
    ], true)
  }
  if ((match = /^#q+botws全部(?:连接|链接)次数(?:\s+(\d+))?$/i.exec(msg))) return allStatus(Number(match[1]) || 1)
  if (/^#q+bot(?:ws)?(?:可用)?(?:连接|链接)次数(?:\s+\d+)?$/i.test(msg)) return currentStatus()
  const sessionSaved = async enabled => {
    try {
      await changed('session', enabled)
    } catch (error) {
      // YAML is already committed. Preserve the storage failure even if the
      // original connection has gone away or the feedback itself fails.
      try {
        checkCurrent?.()
        const operation = enabled ? '当前 Session 快照写入' : '当前 AppID 的 Session 快照清理'
        await result(`Session 持久保存已${state(enabled)}，设置已保存到 QQBot.yaml，但${operation}未完成。请检查存储后重试本命令。`)
      } catch {}
      throw error
    }
    if (enabled && store.sessionCacheCleared) {
      const next = store.sessionCacheClearCommitted ? '下次启动须先Identify，建立新Session后开始保存。' : '全局清理尚未确认写入，请重试清理命令。'
      return result(`本机器人Session持久保存设置已开启。本进程已执行全局清理，暂停写入至重启。${next}运行中断线仍优先Resume。`)
    }
    return result(`本机器人Session持久保存已${state(enabled)}；${enabled ? '重启时优先恢复已保存Session' : '已清除当前 AppID 的正式和沙箱 Session 快照，保留审计记录。当前连接不变，重启使用Identify，将消耗连接配额'}。运行中断线仍优先Resume。`)
  }
  if (/^#q+botSession保存\s*开启$/i.test(msg)) {
    if (!appid) return result('无法确认当前 AppID，Session 保存设置未变更。')
    await save(() => store.updateSessionSaving(id, appid, true, checkCurrent))
    return sessionSaved(true)
  }
  if ((match = /^#q+bot(?:Session保存\s*关闭|开启(正式|沙箱)环境)(?:\s+(确认|取消)\s+([a-f0-9]{32}))?$/i.exec(msg))) {
    const [, target, action, token] = match
    const command = target ? `#QQBot开启${target}环境` : '#QQBotSession保存 关闭'
    const { scope, operator, conversation, sessionCurrent, complete } = confirmation || {}
    const invalid = 'WS 确认不存在、已过期或配置已变化，请重新发起。'
    if (!environment || !scope || !isKnownQQBotOpenid(operator) || !conversation?.length ||
      typeof complete !== 'function' || typeof sessionCurrent !== 'function' || !sessionCurrent()) {
      return result('无法确认当前 AppID、连接、操作者或对话，WS 设置未变更。')
    }
    const owner = JSON.stringify([id, environment, scope, operator, conversation])
    const valid = page => confirmations.get(owner) === page && page.store === store && page.command === command &&
      page.expires > Date.now() && page.sessionCurrent() && sessionCurrent() && page.source === JSON.stringify(store.settings(id))
    const discard = page => { if (confirmations.get(owner) === page) confirmations.delete(owner) }
    if (!action) {
      const now = Date.now()
      for (const [key, page] of confirmations) if (page.expires <= now) confirmations.delete(key)
      confirmations.delete(owner)
      if (confirmations.size >= 1000) confirmations.delete(confirmations.keys().next().value)
      const page = { token: randomUUID().replace(/-/g, ''), store, command, source: JSON.stringify(settings), sessionCurrent, expires: now + 120000, ready: false }
      const confirm = `${command} 确认 ${page.token}`, cancel = `${command} 取消 ${page.token}`
      const label = target === '沙箱' ? '仍然开启' : target ? '确认开启' : '确认关闭'
      const warning = target
        ? `本机器人当前配置为${settings.sandbox ? '沙箱' : '正式'}环境，确认后设为${target}环境。下次重启生效，当前连接不变。单账号设置忽略全局配置，不推荐修改全局 bot.sandbox。`
        : '关闭 Session 持久保存将清除本机器人当前 AppID 的正式和沙箱 Session 快照，保留审计记录、聊天记录及其他机器人配置。当前连接不变，运行中断线仍优先 Resume。下次重启将使用 Identify，消耗新建 Session 配额。'
      confirmations.set(owner, page)
      try {
        const receipt = await reply([
          [`#[${id}] ${target ? `开启${target}环境` : '关闭 Session 保存'}确认`,
            `>AppID：${appid}，当前运行环境：${runtime?.wsEnvironment === true ? '沙箱' : '正式'}`,
            `>${warning}`, ...(target === '沙箱' ? [`>${sandboxWarning}`] : []),
            '>请在本对话中确认或取消。编号 2 分钟内有效，仅限本人使用一次。',
            hint(confirm, label), hint(cancel, '取消'), hint(wsMenu, '返回')].join('\n\n'),
          buttons([{ text: label, callback: confirm }, { text: '取消', callback: cancel }], [{ text: '返回', callback: wsMenu }])
        ], true)
        checkCurrent?.()
        page.ready = complete(receipt) && valid(page)
        return receipt
      } finally {
        if (!page.ready) discard(page)
      }
    }
    const page = confirmations.get(owner)
    if (!page?.ready || page.token !== token || page.command !== command) return result(invalid)
    // Claim before yielding. Keep the page registered so a replacement also invalidates a queued write.
    page.ready = false
    const guard = () => {
      checkCurrent?.()
      if (!valid(page)) throw invalidated
    }
    try {
      guard()
      if (action === '取消') return result('已取消本次操作，WS 设置未变更。')
      if (target) await save(() => store.update(id, record => { record.settings.sandbox = target === '沙箱' }, guard))
      else await save(() => store.updateSessionSaving(id, appid, false, guard))
    } catch (error) {
      if (error === invalidated) return result(invalid)
      throw error
    } finally {
      discard(page)
    }
    if (!target) return sessionSaved(false)
    return result(`本机器人已设置为${target}环境，下次重启生效；当前连接环境不变，忽略全局sandbox，不推荐修改全局 bot.sandbox。`)
  }
  if ((match = /^#q+botWS(零次数|大量消耗|掉线)?通知\s*(开启|关闭)$/i.exec(msg))) {
    const key = { 零次数: 'zero', 大量消耗: 'consumption', 掉线: 'offline' }[match[1]] || 'enabled'
    await save(() => store.update(id, record => { record.settings.notifications[key] = match[2] === '开启' }, checkCurrent))
    await changed('notifications')
    return result(`本机器人WS${match[1] || '总'}通知已${match[2]}${key !== 'enabled' && !store.settings(id).notifications.enabled ? '（通知总开关仍关闭）' : ''}`, '#QQBotWS通知配置')
  }
  if ((match = /^#q+botWS通知方式\s+(本号|sendmastermsg)$/i.exec(msg))) {
    const method = match[1].toLowerCase()
    const recipient = method === '本号' ? wsPrivateRecipient(event, separator) : ''
    if (method === '本号' && (!isWsC2cPrivate(event) || !recipient)) return result('拒绝设置：本号通知只能在当前机器人的C2C私聊绑定有效openid；群聊、频道和频道私信不可使用。', '#QQBotWS通知配置')
    if (method === '本号' && !appid) return result('无法确认当前 AppID，请在当前环境重新绑定接收人。', '#QQBotWS通知配置')
    await save(() => store.update(id, record => {
      record.settings.notifications.method = method
      record.settings.notifications.recipient = recipient
      record.settings.notifications.recipientEnvironment = recipient ? environment : ''
    }, checkCurrent))
    await changed('notifications')
    return result(`本机器人WS通知方式已设为${method}，通知开关保持不变。`, '#QQBotWS通知配置')
  }
  return result('WS命令无效。环境和配置命令只操作本机器人，不接受QQ参数，请使用 #QQBotws配置。')
}
