import fullMessageStore from './fullMessageStore.js'
import userManageStore from './userManageStore.js'
import groupInfoStore from './groupInfoStore.js'
import { fillMissing, configuredBotIds } from './configMigration.js'
import { outboundHistoryReceipt } from './historyRaw.js'
import { confirmedQQBotProfile } from './officialAck.js'

const FULL_MESSAGE_OPTIONS = {
  '仅回复@机器人': {
    key: 'replyOnlyIsYou',
    label: '仅回复 @机器人',
    defaultValue: true
  },
  '处理非@消息': {
    key: 'handleMissingIsYou',
    label: '处理非 @消息',
    defaultValue: false
  },
  '忽略@全体的指令': {
    key: 'ignoreAllIsYou',
    label: '忽略 @全体 的指令',
    defaultValue: true
  },
  '全体通知': {
    key: 'notifyAllMention',
    label: '@全体通知',
    defaultValue: false
  },
  '忽略其他机器人': {
    key: 'ignoreBotAuthor',
    label: '忽略其他机器人',
    defaultValue: true
  },
  '@机器人严判': {
    key: 'strictBotMention',
    label: '@机器人严判',
    defaultValue: false
  },
  '记录群': {
    key: 'recordGroup',
    label: '记录全量消息开启时间和群openid',
    defaultValue: false
  },
  '保留引号内提及': {
    key: 'preserveQuotedMentions',
    label: '保留引号内提及',
    defaultValue: true,
    moreSettings: true
  }
}

const FULL_MESSAGE_EXTRA_DEFAULTS = {
  botLimitEnabled: true,
  botLimitCount: 5,
  botLimitMinutes: 1,
  ignoreBotAuthorAt: false,
  ignoreAllAt: false
}

const FULL_MESSAGE_OPTION_ALIASES = {
  '仅回复isyou': '仅回复@机器人',
  '处理无isyou': '处理非@消息',
  '忽略全体isyou': '忽略@全体的指令',
  isyou严判: '@机器人严判'
}

function resolveFullMessageOptionName (name) {
  return Object.hasOwn(FULL_MESSAGE_OPTIONS, name) ? name : FULL_MESSAGE_OPTION_ALIASES[String(name || '').toLowerCase()]
}

function escapeRegExp (text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function getBotNicknameFromConfigOrStore (config, selfId = '', scope) {
  const stored = fullMessageStore.getBotNickname(selfId, scope)
  return stored || (scope === undefined && config?.fullMessage?.botNicknames?.[selfId]) || ''
}

function getMemberNicknameFromStore (selfId = '', memberOpenid = '', scope) {
  return fullMessageStore.getMemberNickname(selfId, memberOpenid, scope)
}

async function recordMemberNickname (selfId = '', memberOpenid = '', nickname = '', extra = {}) {
  return fullMessageStore.setMemberNickname(selfId, memberOpenid, nickname, extra)
}

async function fetchBotNickname (bot, selfId, checkCurrent, retry = 3, delayMs = 3000) {
  for (let i = 0; i < retry; i++) {
    checkCurrent?.()
    try {
      const response = await outboundHistoryReceipt.run({ checkAccount: checkCurrent }, () => bot.sdk.request.get('/users/@me'))
      checkCurrent?.()
      const data = response?.data
      if (confirmedQQBotProfile(response, selfId, bot.sdk.self_id) && typeof data.username === 'string' && data.username.trim()) {
        return {
          username: data.username.trim(),
          avatar: data.avatar || '',
          data
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err
      if (i < retry - 1) await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
  return null
}

function hasStrictBotNameMention (event, content) {
  const name = event.bot.nickname
  if (!name || !content) return false
  const pattern = escapeRegExp(String(name))
  const atName = `(?:@${pattern}|\\[@${pattern}\\])`
  return new RegExp(`(?:^|\\s)${atName}(?=\\s|/|#|$)`, 'i').test(content) ||
    new RegExp(`(?:^|\\s)(?:/|#)\\S+\\s+${atName}(?=\\s|$)`, 'i').test(content)
}

function limitButtonRows (rows) {
  return rows
    .filter(row => Array.isArray(row) && row.length)
    .slice(0, 5)
    .map(row => row.slice(0, 2))
}

function formatRecordTime (value) {
  if (!value) return '-'
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const num = Number(value)
    if (!Number.isFinite(num)) return String(value)
    return new Date(num < 10000000000 ? num * 1000 : num).toISOString()
  }
  const date = new Date(value)
  if (!Number.isNaN(date.getTime())) return value
  return String(value)
}

function normalizeRecordTime (event) {
  const value = event._rawTimestamp || event.raw?._rawTimestamp || event.raw?.timestamp || event.timestamp || event.raw?.time || event.time || new Date().toISOString()
  return formatRecordTime(value)
}

function ensureFullMessageConfig (config, selfId = '') {
  if (!config.fullMessage || typeof config.fullMessage !== 'object') {
    config.fullMessage = {}
  }

  migrateLegacyFullMessageOptions(config, selfId)
  if (!config.fullMessage.bots || typeof config.fullMessage.bots !== 'object' || Array.isArray(config.fullMessage.bots)) {
    config.fullMessage.bots = {}
  }

  const key = selfId || 'default'
  if (!config.fullMessage.bots[key] || typeof config.fullMessage.bots[key] !== 'object') {
    config.fullMessage.bots[key] = {}
  }

  const fullMessage = config.fullMessage.bots[key]
  if (key !== 'default') fillMissing(fullMessage, config.fullMessage.bots.default)

  for (const option of Object.values(FULL_MESSAGE_OPTIONS)) {
    if (typeof fullMessage[option.key] !== 'boolean') {
      fullMessage[option.key] = option.defaultValue
    }
  }

  if (typeof fullMessage.botLimitEnabled !== 'boolean') fullMessage.botLimitEnabled = FULL_MESSAGE_EXTRA_DEFAULTS.botLimitEnabled
  fullMessage.botLimitCount = Math.max(1, Number(fullMessage.botLimitCount) || FULL_MESSAGE_EXTRA_DEFAULTS.botLimitCount)
  fullMessage.botLimitMinutes = Math.max(1, Number(fullMessage.botLimitMinutes) || FULL_MESSAGE_EXTRA_DEFAULTS.botLimitMinutes)
  if (typeof fullMessage.ignoreBotAuthorAt !== 'boolean') fullMessage.ignoreBotAuthorAt = FULL_MESSAGE_EXTRA_DEFAULTS.ignoreBotAuthorAt
  if (typeof fullMessage.ignoreAllAt !== 'boolean') fullMessage.ignoreAllAt = FULL_MESSAGE_EXTRA_DEFAULTS.ignoreAllAt
  if (fullMessage.ignoreAllAt) {
    fullMessage.replyOnlyIsYou = false
    fullMessage.handleMissingIsYou = true
  }

  if (fullMessage.handleMissingIsYou) {
    fullMessage.replyOnlyIsYou = false
  }

  return fullMessage
}

function migrateLegacyFullMessageOptions (config, selfId = '') {
  if (!config.fullMessage || typeof config.fullMessage !== 'object') return false
  const legacyOptions = [...Object.values(FULL_MESSAGE_OPTIONS).map(option => option.key), ...Object.keys(FULL_MESSAGE_EXTRA_DEFAULTS)]
  const legacy = {}
  for (const key of legacyOptions) {
    if (Object.prototype.hasOwnProperty.call(config.fullMessage, key)) legacy[key] = config.fullMessage[key]
  }
  if (!Object.keys(legacy).length) return false

  if (!config.fullMessage.bots || typeof config.fullMessage.bots !== 'object' || Array.isArray(config.fullMessage.bots)) config.fullMessage.bots = {}
  const targets = configuredBotIds(config, Object.keys(config.fullMessage.bots), selfId, 'default')
  for (const selfId of targets) {
    if (!config.fullMessage.bots[selfId] || typeof config.fullMessage.bots[selfId] !== 'object') config.fullMessage.bots[selfId] = {}
    for (const [key, value] of Object.entries(legacy)) {
      if (config.fullMessage.bots[selfId][key] === undefined) config.fullMessage.bots[selfId][key] = structuredClone(value)
    }
  }
  for (const key of Object.keys(legacy)) delete config.fullMessage[key]
  return true
}

async function getFullMessageStatusMsg (config, selfId = '', receiveEnabled = true, scope) {
  const fullMessage = ensureFullMessageConfig(config, selfId)
  const record = await fullMessageStore.getAnyRecord(selfId, scope)
  await fullMessageStore.reconcileStatus()
  const total = fullMessageStore.getRecordCount(selfId, scope)
  const blackTotal = scope ? fullMessageStore.getBlackGroups(selfId, scope).length : 0
  const title = selfId ? `#[${selfId}]全量消息设置菜单` : '#全量消息设置菜单'
  const lines = [title]

  for (const [name, option] of Object.entries(FULL_MESSAGE_OPTIONS)) {
    if (option.moreSettings) continue
    if (name === '忽略其他机器人') {
      lines.push('', '>配置限制: 机器人消息限制菜单')
      lines.push('', '><qqbot-cmd-input text="#QQBot全量消息设置 配置限制" show="打开配置限制"/>')
      continue
    }
    const enabled = fullMessage[option.key]
    lines.push('', `>${option.label}: ${enabled ? '开启' : '关闭'}`)
    lines.push('', `><qqbot-cmd-input text="#QQBot全量消息设置 ${name} ${enabled ? '关闭' : '开启'}" show="${enabled ? '关闭' : '开启'}${option.label}"/>`)
  }

  lines.push('', `>WebSocket全量解析: ${receiveEnabled ? '已接入' : '未接入'}`)
  lines.push('', `>已记录群数: ${total}`)
  lines.push('', `>已拉黑群数: ${blackTotal}`)
  lines.push('', `>机器人member_openid: ${record ? groupInfoStore.getBotState(record.self_id, record.group_openid, scope)?.member_openid || '-' : '-'}`)
  lines.push('', `>存储方式: ${fullMessageStore.type || config.fullMessageDB || 'json'}`)
  lines.push('', `><qqbot-cmd-input text="#QQBot全量存储 json" show="切换JSON存储"/>`)
  lines.push('', `><qqbot-cmd-input text="#QQBot全量存储 level" show="切换LevelDB存储"/>`)
  lines.push('', '><qqbot-cmd-input text="#QQBot全量消息设置 更多设置" show="更多设置"/>')
  lines.push('', `>记录开启时间: ${fullMessageStore.getStartTime(selfId, scope) || '-'}`)
  lines.push('', '><qqbot-cmd-input text="#QQBot全量清/查记录" show="清/查记录"/>')
  lines.push('', '>可用命令: #QQBot全量消息设置 <仅回复@机器人|处理非@消息|忽略@全体的指令|全体通知|忽略其他机器人|@机器人严判|记录群> <开启|关闭>')
  lines.push('', '>限制菜单: #QQBot全量消息设置 配置限制')
  lines.push('', '>存储设置: #QQBot全量存储 <json|level>')
  return lines.join('\n')
}

function getFullMessageStatusButtons (config, selfId = '') {
  const fullMessage = ensureFullMessageConfig(config, selfId)
  const dbType = fullMessageStore.type || config.fullMessageDB || 'json'
  const getButton = (name, text) => {
    const option = FULL_MESSAGE_OPTIONS[name]
    const enabled = fullMessage[option.key]
    return {
      text: `${enabled ? '关' : '开'}${text}`,
      callback: `#QQBot全量消息设置 ${name} ${enabled ? '关闭' : '开启'}`
    }
  }

  return limitButtonRows([
    [getButton('仅回复@机器人', '仅回复'), getButton('处理非@消息', '处理非@')],
    [getButton('忽略@全体的指令', '忽略全体'), getButton('全体通知', '全体通知')],
    [{ text: '配置限制', callback: '#QQBot全量消息设置 配置限制' }, getButton('@机器人严判', '严判')],
    [getButton('记录群', '记录群'), { text: '全量拉黑', callback: '#QQBot全量拉黑菜单' }],
    [
      dbType === 'level'
        ? { text: '切JSON', callback: '#QQBot全量存储 json' }
        : { text: '切Level', callback: '#QQBot全量存储 level' },
      { text: '更多设置', callback: '#QQBot全量消息设置 更多设置' }
    ]
  ])
}

function getFullMessageBotLimitMsg (config, selfId = '') {
  const fullMessage = ensureFullMessageConfig(config, selfId)
  const atDisabled = !fullMessage.ignoreBotAuthor
  return [
    `#[${selfId || '-'}] 配置限制/更多设置菜单 `,
    '',
    `>配置bot限制: ${fullMessage.botLimitEnabled ? '开启' : '关闭'}`,
    '',
    `><qqbot-cmd-input text="#QQBot全量消息设置 配置bot限制 ${fullMessage.botLimitEnabled ? '关闭' : '开启'}" show="${fullMessage.botLimitEnabled ? '关闭' : '开启'}bot限制"/>`,
    '',
    `>bot限制设置: ${fullMessage.botLimitCount}条${fullMessage.botLimitMinutes}分钟`,
    '',
    `><qqbot-cmd-input text="#QQBot全量消息设置 bot限制设置 ${fullMessage.botLimitCount}条${fullMessage.botLimitMinutes}分钟" show="设置限流"/>`,
    '',
    `>忽略其他机器人总开关: ${fullMessage.ignoreBotAuthor ? '开启' : '关闭'}`,
    '',
    `><qqbot-cmd-input text="#QQBot全量消息设置 忽略其他机器人总开关 ${fullMessage.ignoreBotAuthor ? '关闭' : '开启'}" show="${fullMessage.ignoreBotAuthor ? '关闭' : '开启'}总开关"/>`,
    '',
    `>忽略其他机器人正常@: ${fullMessage.ignoreBotAuthorAt ? '开启' : '关闭'}${atDisabled ? '（总开关关闭时不可用）' : ''}`,
    '',
    `><qqbot-cmd-input text="#QQBot全量消息设置 忽略其他机器人正常@ ${fullMessage.ignoreBotAuthorAt ? '关闭' : '开启'}" show="${fullMessage.ignoreBotAuthorAt ? '关闭' : '开启'}正常@"/>`,
    '',
    `>无条件忽略所有@: ${fullMessage.ignoreAllAt ? '开启' : '关闭'}`,
    '',
    `><qqbot-cmd-input text="#QQBot全量消息设置 无条件忽略所有@ ${fullMessage.ignoreAllAt ? '关闭' : '开启'}" show="${fullMessage.ignoreAllAt ? '关闭' : '开启'}忽略所有@"/>`,
    '',
    `>保留引号内提及: ${fullMessage.preserveQuotedMentions ? '开启' : '关闭'}（忽略所有@时生效）`,
    '',
    `><qqbot-cmd-input text="#QQBot全量消息设置 保留引号内提及 ${fullMessage.preserveQuotedMentions ? '关闭' : '开启'}" show="${fullMessage.preserveQuotedMentions ? '关闭' : '开启'}保留提及"/>`,
    '',
    '```text',
    'bot限制: 当其他机器人在群内发消息超过设定条数/时间窗口后',
    '后续消息将不再触发任何插件命令处理',
    '仅限制群消息(全量+普通@)，私聊/频道等不受影响',
    '',
    '总开关: 控制全量消息(GROUP_MESSAGE_CREATE)是否直接忽略机器人',
    '正常@: 控制普通@消息(GROUP_AT_MESSAGE_CREATE)是否忽略机器人',
    '正常@依赖总开关，总开关关闭时正常@不可用',
    '无条件忽略所有@时会关闭仅回复@机器人和开启处理非@消息',
    '```'
  ].join('\n')
}

function getFullMessageBotLimitButtons (config, selfId = '') {
  const fullMessage = ensureFullMessageConfig(config, selfId)
  return limitButtonRows([
    [
      { text: `${fullMessage.botLimitEnabled ? '关' : '开'}限流`, callback: `#QQBot全量消息设置 配置bot限制 ${fullMessage.botLimitEnabled ? '关闭' : '开启'}` },
      { text: '设5/1', callback: '#QQBot全量消息设置 bot限制设置 5条1分钟' }
    ],
    [
      { text: `${fullMessage.ignoreBotAuthor ? '关' : '开'}总开关`, callback: `#QQBot全量消息设置 忽略其他机器人总开关 ${fullMessage.ignoreBotAuthor ? '关闭' : '开启'}` },
      { text: `${fullMessage.ignoreBotAuthorAt ? '关' : '开'}正常@`, callback: `#QQBot全量消息设置 忽略其他机器人正常@ ${fullMessage.ignoreBotAuthorAt ? '关闭' : '开启'}` }
    ],
    [
      { text: `${fullMessage.ignoreAllAt ? '关' : '开'}忽略@`, callback: `#QQBot全量消息设置 无条件忽略所有@ ${fullMessage.ignoreAllAt ? '关闭' : '开启'}` },
      { text: `${fullMessage.preserveQuotedMentions ? '关' : '开'}引号保留`, callback: `#QQBot全量消息设置 保留引号内提及 ${fullMessage.preserveQuotedMentions ? '关闭' : '开启'}` }
    ],
    [
      { text: '返回', callback: '#QQBot全量消息设置' },
      { text: '设10/1', callback: '#QQBot全量消息设置 bot限制设置 10条1分钟' }
    ]
  ])
}

async function recordFullMessageGroup (config, data, event, scope) {
  const recording = () => ensureFullMessageConfig(config, data.self_id).recordGroup
  if (!recording()) return false

  const groupOpenid = event.group_openid || event.raw?.group_openid || event.group_id
  if (!groupOpenid) return false

  const key = fullMessageRecordKey(data.self_id, groupOpenid, scope)
  const eventTime = normalizeRecordTime(event)
  return fullMessageStore.updateRecord(key, existing => {
    if (!existing) return {
      self_id: data.self_id,
      ...(scope && { account_scope: scope }),
      group_openid: groupOpenid,
      raw_group_id: event.group_id || '',
      first_time: eventTime,
      last_time: eventTime
    }
    const last = Date.parse(formatRecordTime(existing.last_time))
    const incoming = Date.parse(eventTime)
    if (Number.isFinite(last) && (!Number.isFinite(incoming) || incoming - last < 60000)) return null
    return { ...existing, last_time: eventTime }
  }, scope ?? data.self_id, recording)
}

function fullMessageRecordKey (selfId, groupOpenid, scope) {
  return `${selfId}:${scope === undefined ? '' : `${encodeURIComponent(scope)}:`}${groupOpenid}`
}

function isFullMessageGroupRecorded (selfId = '', groupOpenid = '', scope) {
  if (!selfId || !groupOpenid || scope === '') return false
  return fullMessageStore.hasRecord(fullMessageRecordKey(selfId, groupOpenid, scope))
}

function isFullMessageGroupBlacklisted (selfId = '', groupOpenid = '', scope = '') {
  return Boolean(scope && fullMessageStore.isBlackGroup(selfId, groupOpenid, scope))
}

function getFullMessageMentionState (config, event, selfId = '', blockedByUserManagement = false, scope, nicknameFallback = '') {
  const botSelfId = selfId || event.self_id || event.bot?.uin || event.bot?.config?.real_self_id || event.raw?.self_id || ''
  const fullMessage = ensureFullMessageConfig(config, botSelfId)
  const mentions = event._mentions || event.raw?._mentions || []
  const rawContent = event._rawContent ?? event.raw?._rawContent
  const content = typeof rawContent === 'string' ? rawContent : (event.raw?.content || event.content || '')
  const isAllMention = mentions.some(item => item.scope === 'all') && content.includes('<@all>')
  const author = event.author || event.raw?.author || {}
  const groupOpenid = event.group_openid || event.raw?.group_openid || event.group_id || ''
  const blackGroup = blockedByUserManagement || isFullMessageGroupBlacklisted(botSelfId, groupOpenid, scope)
  const ignoredBotAuthor = fullMessage.ignoreBotAuthor && author.bot === true
  if (event._qqbotNudge) {
    const directed = event._qqbotNudge.directed
    return {
      isAllMention: false, ignoredAllMention: false, ignoredBotAuthor, strictNickname: '',
      strictNameMention: false, explicitSelfMention: false, blackGroup, isYou: directed,
      shouldDispatch: directed && !blackGroup && !ignoredBotAuthor, shouldNotifyAll: false
    }
  }
  const ignoredAllMention = isAllMention && fullMessage.ignoreAllIsYou
  const nickname = getBotNicknameFromConfigOrStore(config, botSelfId, scope) || nicknameFallback
  const strictNameMention = fullMessage.strictBotMention && nickname ? hasStrictBotNameMention({ bot: { nickname } }, content) : false
  const shouldNotifyAll = isAllMention && fullMessage.notifyAllMention
  const explicitSelfMention = mentions.some(item => item.is_you === true && item.scope !== 'all')
  const isYou = blackGroup
    ? explicitSelfMention
    : strictNameMention || mentions.some(item => item.is_you === true || (fullMessage.handleMissingIsYou && typeof item.is_you === 'undefined' && item.bot === true))
  const allowUnmentioned = !blackGroup && (fullMessage.handleMissingIsYou || !fullMessage.replyOnlyIsYou)
  // Only an official self mention can reach the blacklist reply for full-group messages.
  const shouldDispatch = !ignoredBotAuthor && (blockedByUserManagement
    ? isYou
    : !ignoredAllMention && (isYou || (!blackGroup && shouldNotifyAll) || allowUnmentioned))

  return {
    isAllMention,
    ignoredAllMention,
    ignoredBotAuthor,
    strictNickname: nickname || '',
    strictNameMention,
    explicitSelfMention,
    blackGroup,
    isYou: isYou && (blockedByUserManagement || !ignoredAllMention),
    shouldDispatch,
    shouldNotifyAll
  }
}

function getFullMessageAllNotifyMsg (data) {
  const groupOpenid = data.group_openid || ''
  const groupName = groupInfoStore.getInfo(data.self_id, groupOpenid)?.group_name || ''
  return [
    `[${data.self_id}] QQBot 全量消息 @全体通知`,
    `账号: ${data.self_id}`,
    `群: ${groupName || data.group_id}`,
    `群openid: ${groupOpenid || '-'}`,
    `用户: ${data.user_id}`,
    `内容: ${data.raw_message || '(空消息)'}`
  ].join('\n')
}

async function getFullMessageRecordsMsg (config, page = 1, pageSize = 20, selfId = '', scope, result) {
  const records = result ?? await fullMessageStore.getRecordsPage(selfId, page, pageSize, scope)
  await fullMessageStore.reconcileBlacklist()
  if (scope) await userManageStore.reconcileBlacklistList(selfId, 'group', scope)
  const blackGroups = new Set(scope ? fullMessageStore.getBlackGroups(selfId, scope).map(item => item.group_openid) : [])
  const total = records.total
  const maxPage = records.pageCount
  page = records.page
  const start = (page - 1) * pageSize
  const list = records.list
  const prefix = selfId ? `[${selfId}] ` : ''
  const memberOpenid = list.map(item => groupInfoStore.getBotState(item.self_id, item.group_openid, scope)?.member_openid).find(Boolean) || '-'
  const lines = [`#${prefix.trimEnd()}`, '', `>全量消息记录: 共 ${total} 个,当前第 ${page}/${maxPage} 页`, '', `>机器人member_openid: ${memberOpenid}\n`, '```QbotAllMsgNum']

  if (!list.length) {
    lines.push('暂无记录。开启“记录群”后收到 GROUP_MESSAGE_CREATE 才会记录。')
  } else {
    list.forEach((item, index) => {
      lines.push(`${start + index + 1}. ${groupInfoStore.getInfo(item.self_id, item.group_openid)?.group_name ? `${groupInfoStore.getInfo(item.self_id, item.group_openid).group_name} ` : ''}${item.group_openid}`)
      const botState = groupInfoStore.getBotState(item.self_id, item.group_openid, scope)
      lines.push(`机器人角色: ${botState?.member_role || '-'}`)
      lines.push(`允许主动消息: ${botState?.allow_proactive_msg_known === true ? (botState.allow_proactive_msg ? '是' : '否') : '未知'}`)
      lines.push(`账号: ${item.self_id}`)
      lines.push(`原群ID: ${item.raw_group_id || '-'}`)
      const sources = []
      if (blackGroups.has(item.group_openid)) sources.push('手动全量')
      if (scope && userManageStore.isBlackGroup(selfId, item.group_openid, scope)) sources.push('用户管理')
      lines.push(`状态: ${sources.length ? `已拉黑（${sources.join('、')}）` : '正常'}`)
      lines.push(`首次: ${formatRecordTime(item.first_time)}`)
      lines.push(`最近: ${formatRecordTime(item.last_time)}`)
      if (index < list.length - 1) lines.push('')
    })
  }

  lines.push('```')
  if (page > 1) lines.push('', `><qqbot-cmd-input text="#QQBot全量查看 ${page - 1}" show="上一页"/>`)
  if (page < maxPage) lines.push('', `><qqbot-cmd-input text="#QQBot全量查看 ${page + 1}" show="下一页"/>`)
  lines.push('', '><qqbot-cmd-input text="#QQBot全量拉黑菜单" show="全量拉黑"/>')
  lines.push('', '><qqbot-cmd-input text="#QQBot全量清空" show="清空记录"/>')
  return lines.join('\n')
}

function getFullMessageRecordsButtons (config, page = 1, pageSize = 20, selfId = '', scope, result) {
  const maxPage = result?.pageCount ?? Math.max(1, Math.ceil(fullMessageStore.getRecordCount(selfId, scope) / pageSize))
  page = result?.page ?? Math.max(1, Math.min(maxPage, Number(page) || 1))
  const rows = []
  const pageRow = []

  if (page > 1) pageRow.push({ text: '上一页', callback: `#QQBot全量查看 ${page - 1}` })
  if (page < maxPage) pageRow.push({ text: '下一页', callback: `#QQBot全量查看 ${page + 1}` })
  if (pageRow.length) rows.push(pageRow)
  rows.push([
    { text: '刷新', callback: `#QQBot全量查看 ${page}` },
    { text: '全量拉黑', callback: '#QQBot全量拉黑菜单' }
  ])
  rows.push([
    { text: '清空记录', callback: '#QQBot全量清空' }
  ])

  return limitButtonRows(rows)
}

// 只有最新预览完整送达后才允许确认。旧回执不能覆盖更新的预览。
const recordClearStates = new Map()

function beginFullMessageClearPreview (scope, owner, token) {
  if (recordClearStates.get(scope) === 'running') return null
  const pending = { owner, token }
  recordClearStates.set(scope, pending)
  return snapshot => {
    if (recordClearStates.get(scope) === pending) pending.snapshot = snapshot
  }
}

function guardClearReply (scope) {
  const token = Symbol()
  recordClearStates.set(scope, token)
  return () => {
    if (recordClearStates.get(scope) === token) recordClearStates.delete(scope)
  }
}

function getFullMessageClearConfirmMsg (config, selfId = '', scope, total = fullMessageStore.getRecordCount(selfId, scope), command) {
  const prefix = selfId ? `[${selfId}] ` : ''
  return [
    `#${prefix.trimEnd()}清空全量消息记录`,
    '',
    `>将清空 QQBot 全量消息记录，共 ${total} 个。`,
    '>仅清空本次预览中未变的记录，新增和更新的记录会保留。确认有效期为 2 分钟。',
    '',
    `><qqbot-cmd-input text="${command}" show="确认清空"/>`,
    '',
    '><qqbot-cmd-input text="#QQBot全量查看" show="返回查看"/>'
  ].join('\n')
}

function getFullMessageClearConfirmButtons (command) {
  return limitButtonRows([
    [
      { text: '确认清空', callback: command },
      { text: '返回查看', callback: '#QQBot全量查看' }
    ]
  ])
}

async function clearFullMessageRecords (config, configSave, selfId = '', options) {
  const scope = options?.scope, progress = {}, prefix = selfId ? `[${selfId}]` : ''
  const reply = options?.reply || (text => text)
  const retry = '请先用 #QQBot全量查看 核对记录。如需清空，请重新发送 #QQBot全量清空。'
  const pending = recordClearStates.get(scope)
  if (pending === 'running') return reply(`${prefix}正在清空，请等待处理结果。`)
  if (!pending?.snapshot || !options.token || pending.token !== options.token || pending.owner !== options.owner || pending.snapshot.expires <= Date.now()) {
    return reply(`${prefix}确认未送达、已失效或不属于当前操作者与对话，本次未删除记录。${retry}`)
  }
  recordClearStates.set(scope, 'running')
  let total
  try {
    total = await fullMessageStore.clearRecords(selfId, { scope, checkCurrent: options.checkCurrent, progress, snapshot: pending.snapshot })
  } catch (error) {
    recordClearStates.set(scope, 'failed')
    if (error.name === 'AbortError') throw error
    globalThis.logger?.error?.(`[QQBot-Plugin] ${prefix}全量记录清理未完成`, progress, error.message)
    if (progress.pendingStartTime) return reply(`${prefix}已清空 ${progress.deleted} 个记录。开始时间清理未确认，待自动补写，无需再次清空。`)
    const detail = progress.remaining === undefined
      ? `已确认清空 ${progress.deleted || 0} 个，其余结果未确认。`
      : `已清空 ${progress.deleted} 个，剩余 ${progress.remaining} 个。`
    return reply(`${prefix}全量记录清理中断，${detail}请检查存储状态。${retry}`)
  }
  // Keep the guard through transport failures without reporting them as disk failures.
  const retained = progress.remaining ? `\n>预览后新增或更新的记录已保留，共 ${progress.remaining} 个。` : ''
  const text = `#${prefix}清空完成\n\n>已清空 QQBot 全量消息记录，共 ${total} 个。${retained}`
  if (!options?.reply) { recordClearStates.delete(scope); return text }
  return reply(text, guardClearReply(scope))
}

function getFullMessageBlackMenuPage (selfId, scope, requested = 1) {
  const blackGroups = (scope ? fullMessageStore.getBlackGroups(selfId, scope) : []).sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))
  const total = blackGroups.length, size = 20, pageCount = Math.max(1, Math.ceil(total / size))
  const page = Math.max(1, Math.min(pageCount, Math.floor(Number(requested)) || 1))
  const start = (page - 1) * size, navigation = []
  if (page > 1) navigation.push({ text: '上一页', callback: `#QQBot全量拉黑菜单 ${page - 1}` })
  if (page < pageCount) navigation.push({ text: '下一页', callback: `#QQBot全量拉黑菜单 ${page + 1}` })
  return { list: blackGroups.slice(start, start + size), total, page, pageCount, start, navigation }
}

function getFullMessageBlackMenuMsg (config, selfId = '', scope = '', result = getFullMessageBlackMenuPage(selfId, scope)) {
  const { list, total, page, pageCount, start, navigation } = result
  const lines = [`#[${selfId || '-'}] 全量拉黑菜单`, '', `>已拉黑群数: ${total}，当前第 ${page}/${pageCount} 页`, '', '><qqbot-cmd-input text="#QQBot全量拉黑 " show="拉黑群openid"/>', '', '><qqbot-cmd-input text="#QQBot全量删黑 " show="解除群openid"/>', '', '```QbotAllMsgBlack']
  if (!list.length) {
    lines.push('暂无拉黑群。')
  } else {
    list.forEach((item, index) => {
      lines.push(`${start + index + 1}. ${item.group_openid}`)
      lines.push(`状态: 已拉黑`)
      lines.push(`时间: ${formatRecordTime(item.time)}`)
      if (index < list.length - 1) lines.push('')
    })
  }
  lines.push('```')
  for (const { text, callback } of navigation) lines.push('', `><qqbot-cmd-input text="${callback}" show="${text}"/>`)
  return lines.join('\n')
}

function getFullMessageBlackMenuButtons ({ navigation = [] } = {}) {
  return limitButtonRows([
    navigation,
    [
      { text: '拉黑', input: '#QQBot全量拉黑 ' },
      { text: '删黑', input: '#QQBot全量删黑 ' }
    ],
    [
      { text: '查看记录', callback: '#QQBot全量查看' },
      { text: '返回', callback: '#QQBot全量消息设置' }
    ]
  ])
}

function getFullMessageBlackResultButtons (groupOpenid = '') {
  return limitButtonRows([
    [
      { text: '全量拉黑', callback: '#QQBot全量拉黑菜单' },
      { text: '解除拉黑', callback: groupOpenid ? `#QQBot全量删黑 ${groupOpenid}` : '#QQBot全量删黑 ' }
    ]
  ])
}

async function setFullMessageBlackGroup (config, configSave, selfId = '', groupOpenid = '', state = true, options) {
  groupOpenid = String(groupOpenid || '').trim()
  if (!selfId || !groupOpenid) return { msg: '请提供群openid', buttons: getFullMessageBlackMenuButtons() }
  const recorded = isFullMessageGroupRecorded(selfId, groupOpenid, options?.scope)
  if (state) {
    if (!await fullMessageStore.addBlackGroup(selfId, groupOpenid, options)) return { msg: `[${selfId}] 群 ${groupOpenid} 已经提前拉黑`, buttons: getFullMessageBlackResultButtons(groupOpenid) }
    return { msg: `[${selfId}] ${recorded ? '已拉黑' : '该群不在全量记录列表，已提前拉黑'}: ${groupOpenid}`, buttons: getFullMessageBlackResultButtons(groupOpenid) }
  }
  if (!await fullMessageStore.removeBlackGroup(selfId, groupOpenid, options)) return { msg: `[${selfId}] 删除失败，未检测到拉黑: ${groupOpenid}`, buttons: getFullMessageBlackMenuButtons() }
  return { msg: `[${selfId}] 已解除拉黑: ${groupOpenid}`, buttons: getFullMessageBlackMenuButtons() }
}

function saveFullMessageSettings (config, configSave, selfId, change, checkCurrent) {
  return configSave.stage(snapshot => change(ensureFullMessageConfig(snapshot, selfId)),
    () => change(ensureFullMessageConfig(config, selfId)), { beforeCommit: checkCurrent })
}

// Nickname requests can overlap, but only the latest setting may enter the
// config write queue. Closing strict mode never needs to wait for HTTP.
const pendingStrictEnables = new WeakMap()

async function setFullMessageOption (config, configSave, name, state, selfId = '', { scope, bot, checkCurrent } = {}) {
  name = resolveFullMessageOptionName(name)
  const option = FULL_MESSAGE_OPTIONS[name]
  if (!option) return false
  if (option.key === 'recordGroup') {
    await saveFullMessageSettings(config, configSave, selfId, settings => { settings.recordGroup = state }, checkCurrent)
    const committed = () => ensureFullMessageConfig(config, selfId).recordGroup === state
    const reply = `${option.label}已${state ? '开启' : '关闭'}`
    const superseded = `${reply}，之后已被${state ? '关闭' : '重新开启'}。`
    try {
      if (state) await fullMessageStore.ensureStartTime(selfId, scope, committed)
      else await fullMessageStore.clearStartTime(selfId, scope, () => {
        if (!committed()) throw new Error('记录群设置已被后续操作重新开启')
      })
    } catch (error) {
      if (!committed()) return superseded
      const detail = `开始时间${state ? '保存' : '清理'}结果未确认`
      globalThis.logger?.error?.(`[QQBot-Plugin] [${selfId}] ${reply}，${detail}`, error.message)
      return `${reply}；${detail}，请重试${state ? '开启' : '关闭'}。`
    }
    return committed() ? reply : superseded
  }
  if (option.key === 'strictBotMention' && !state) pendingStrictEnables.delete(bot)
  if (option.key === 'strictBotMention' && state) {
    if (!bot) return '机器人不存在'
    if (bot.sdk?.request?.get) {
      const request = fullMessageStore.beginBotNicknameRequest(bot)
      pendingStrictEnables.set(bot, request)
      try {
        const result = await fetchBotNickname(bot, selfId, checkCurrent)
        if (result?.username) await fullMessageStore.setBotNickname(selfId, result.username, { scope, checkCurrent, request })
        if (pendingStrictEnables.get(bot) !== request) return '已有更新的 @机器人严判设置，本次开启已取消。'
      } finally {
        if (pendingStrictEnables.get(bot) === request) pendingStrictEnables.delete(bot)
      }
    }
    if (!getBotNicknameFromConfigOrStore(config, selfId, scope)) return `获取 ${selfId} 机器人昵称失败，无法开启 @机器人严判`
  }
  const suffix = await saveFullMessageSettings(config, configSave, selfId, fullMessage => {
    const wasIgnoreAllAt = fullMessage.ignoreAllAt
    if (option.key === 'handleMissingIsYou') fullMessage.replyOnlyIsYou = !state
    if (option.key === 'replyOnlyIsYou' && state) fullMessage.handleMissingIsYou = false
    if ((option.key === 'replyOnlyIsYou' && state) || (option.key === 'handleMissingIsYou' && !state)) fullMessage.ignoreAllAt = false
    if (option.key === 'ignoreBotAuthor' && !state) fullMessage.ignoreBotAuthorAt = false
    fullMessage[option.key] = state
    return wasIgnoreAllAt && !fullMessage.ignoreAllAt ? '，已自动关闭无条件忽略所有@' : ''
  }, checkCurrent)
  if (option.key === 'strictBotMention') {
    const nickname = getBotNicknameFromConfigOrStore(config, selfId, scope)
    return `\n${option.label}已${state ? '开启' : '关闭'}\n\n>当前机器人名：${nickname || '未获取'}`
  }
  return `${option.label}已${state ? '开启' : '关闭'}${suffix}`
}

async function setFullMessageBotLimitEnabled (config, configSave, state, selfId = '', { checkCurrent } = {}) {
  await saveFullMessageSettings(config, configSave, selfId, settings => { settings.botLimitEnabled = state }, checkCurrent)
  return `配置bot限制已${state ? '开启' : '关闭'}`
}

async function setFullMessageBotLimitConfig (config, configSave, count, minutes, selfId = '', { checkCurrent } = {}) {
  return saveFullMessageSettings(config, configSave, selfId, settings => {
    settings.botLimitCount = Math.max(1, Number(count) || FULL_MESSAGE_EXTRA_DEFAULTS.botLimitCount)
    settings.botLimitMinutes = Math.max(1, Number(minutes) || FULL_MESSAGE_EXTRA_DEFAULTS.botLimitMinutes)
    return `bot限制设置已更新为 ${settings.botLimitCount}条${settings.botLimitMinutes}分钟`
  }, checkCurrent)
}

async function setFullMessageIgnoreBotAt (config, configSave, state, selfId = '', { checkCurrent } = {}) {
  return saveFullMessageSettings(config, configSave, selfId, settings => {
    if (!settings.ignoreBotAuthor) return '忽略其他机器人总开关关闭时，正常@忽略不可用'
    settings.ignoreBotAuthorAt = state
    return `忽略其他机器人正常@已${state ? '开启' : '关闭'}`
  }, checkCurrent)
}

async function setFullMessageIgnoreBotMaster (config, configSave, state, selfId = '', { checkCurrent } = {}) {
  await saveFullMessageSettings(config, configSave, selfId, settings => {
    settings.ignoreBotAuthor = state
    if (!state) settings.ignoreBotAuthorAt = false
  }, checkCurrent)
  return `忽略其他机器人总开关已${state ? '开启' : '关闭'}`
}

async function setFullMessageIgnoreAllAt (config, configSave, state, selfId = '', { checkCurrent } = {}) {
  await saveFullMessageSettings(config, configSave, selfId, settings => {
    settings.ignoreAllAt = state
    if (state) {
      settings.replyOnlyIsYou = false
      settings.handleMissingIsYou = true
    }
  }, checkCurrent)
  return `无条件忽略所有@已${state ? '开启' : '关闭'}${state ? '，已自动关闭仅回复@机器人并开启处理非@消息' : ''}`
}

async function initFullMessageStore (config) {
  await fullMessageStore.init(config.fullMessageDB)
  if (config.fullMessageDB && config.fullMessageDB !== fullMessageStore.type) {
    logger.info(`[QQBot-Plugin] 全量消息继续使用已确认的 ${fullMessageStore.type} 存储。如需迁移，请使用 #QQBot全量存储 ${config.fullMessageDB}。`)
  }
  let cleanedConfig = migrateLegacyFullMessageOptions(config)

  if (config.fullMessage?.records && typeof config.fullMessage.records === 'object' && !Array.isArray(config.fullMessage.records)) {
    const entries = Object.entries(config.fullMessage.records)
    if (entries.length) {
      const count = await fullMessageStore.migrateFromConfig(config.fullMessage.records, true)
      if (count > 0) {
        logger.info(`[QQBot-Plugin] 全量消息记录迁移：从配置迁移 ${count} 条记录到${fullMessageStore.type === 'level' ? 'LevelDB' : 'JSON'}存储`)
      }
      config.fullMessage.records = {}
      cleanedConfig = true
    }
  }

  if (await fullMessageStore.migrateMetaFromConfig(config.fullMessage || {})) {
    logger.info(`[QQBot-Plugin] 全量消息元数据迁移：从配置迁移到${fullMessageStore.type === 'level' ? 'LevelDB' : 'JSON'}存储`)
  }
  if (config.fullMessage) {
    if (Object.prototype.hasOwnProperty.call(config.fullMessage, 'recordStartTime')) {
      delete config.fullMessage.recordStartTime
      cleanedConfig = true
    }
    if (Object.prototype.hasOwnProperty.call(config.fullMessage, 'recordStartTimes')) {
      delete config.fullMessage.recordStartTimes
      cleanedConfig = true
    }
    if (Object.prototype.hasOwnProperty.call(config.fullMessage, 'botNicknames')) {
      delete config.fullMessage.botNicknames
      cleanedConfig = true
    }
    if (config.fullMessage.blackGroups && typeof config.fullMessage.blackGroups === 'object' && !Array.isArray(config.fullMessage.blackGroups)) {
      delete config.fullMessage.blackGroups
      cleanedConfig = true
    }
  }
  return cleanedConfig
}

async function switchFullMessageDB (config, configSave, type, checkCurrent) {
  if (type !== 'json' && type !== 'level') return '存储方式仅支持 json 或 level'
  checkCurrent?.()

  const oldSetting = config.fullMessageDB
  const restoreSetting = target => {
    if (oldSetting === undefined) delete target.fullMessageDB
    else target.fullMessageDB = oldSetting
  }
  let settingSaved = false
  const saveSetting = async () => {
    checkCurrent?.()
    // A JSON fallback can still have 'level' in YAML. A real switch must
    // pass the staged writer's revision check before promoting its marker.
    if (!fullMessageStore._selectionMismatch && fullMessageStore.type === type && (oldSetting === undefined ? 'json' : oldSetting) === type && config.fullMessageDB === oldSetting) return
    await configSave.stage(snapshot => {
      if (snapshot.fullMessageDB !== oldSetting) throw new Error('全量消息存储配置已变化，请重新切换')
      snapshot.fullMessageDB = type
    }, () => {
      settingSaved = oldSetting !== type
      config.fullMessageDB = type
    }, { beforeCommit: checkCurrent })
  }
  const count = await fullMessageStore.switchBackend(type, saveSetting, async () => {
    if (!settingSaved) return
    await configSave.stage(snapshot => {
      if (snapshot.fullMessageDB !== type) return false
      restoreSetting(snapshot)
      return true
    }, restored => { if (restored) restoreSetting(config) })
  }, checkCurrent)
  if (count === null) return `存储方式已经是 ${type}`
  return `存储方式已切换为 ${type}${count ? `，已迁移 ${count} 条记录` : ''}`
}

export {
  FULL_MESSAGE_OPTIONS,
  ensureFullMessageConfig,
  clearFullMessageRecords,
  beginFullMessageClearPreview,
  getFullMessageClearConfirmMsg,
  getFullMessageAllNotifyMsg,
  getFullMessageStatusMsg,
  getFullMessageStatusButtons,
  getFullMessageBotLimitMsg,
  getFullMessageBotLimitButtons,
  getBotNicknameFromConfigOrStore,
  getMemberNicknameFromStore,
  recordMemberNickname,
  getFullMessageRecordsMsg,
  getFullMessageRecordsButtons,
  getFullMessageClearConfirmButtons,
  getFullMessageBlackMenuMsg,
  getFullMessageBlackMenuPage,
  getFullMessageBlackMenuButtons,
  getFullMessageBlackResultButtons,
  getFullMessageMentionState,
  recordFullMessageGroup,
  isFullMessageGroupRecorded,
  isFullMessageGroupBlacklisted,
  setFullMessageBlackGroup,
  setFullMessageOption,
  setFullMessageBotLimitEnabled,
  setFullMessageBotLimitConfig,
  setFullMessageIgnoreBotAt,
  setFullMessageIgnoreBotMaster,
  setFullMessageIgnoreAllAt,
  initFullMessageStore,
  switchFullMessageDB
}
