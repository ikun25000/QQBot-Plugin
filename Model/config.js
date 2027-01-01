import './maintenanceStartup.js'
import fs from 'node:fs/promises'
import YAML from 'yaml'
import { wsStore } from './wsStore.js'
import { fixedConfigValue } from './fixedConfigSerializer.js'
import { createConfigSaver } from './configSaver.js'
import { createWsYamlSettings } from './wsSettings.js'
import { fillMissing } from './configMigration.js'
import { parseCosRegion } from './cosRegion.js'
import { allowNextQQBotCredentialRemoval as authorizeCredentialRemoval, flushQQBotCredentialLossNotification, installQQBotConfigSafetyHook, loadInitialQQBotConfig, reloadSafeQQBotConfig, setQQBotCredentialLossNotifier, setQQBotCredentialLossSync, startQQBotConfigBackupCheck, stopQQBotConfigBackupCheck } from './configSafety.js'

const skipStorage = globalThis[Symbol.for('QQBotPlugin.maintenance')]?.blocked
if (!skipStorage) installQQBotConfigSafetyHook()
const { value: config, revision: initialRevision } = skipStorage ? { value: { token: [] } } : await loadInitialQQBotConfig()
if (config.permission != null && config.permission !== 'master') {
  globalThis.logger?.warn?.('[QQBot-Plugin] 旧 permission 配置已停用，管理命令仅限主人。可在其他菜单授权只读查看员。')
}
const configDefaults = {
  tips: '',
  hideGuildRecall: false,
  markdown: {
    template: 'abcdefghij'
  },
  sendButton: true,
  customMD: {},
  messageSuffix: {
    bots: {}
  },
  messageProtection: {
    bots: {}
  },
  filterLog: {},
  simplifiedSdkLog: false,
  markdownImgScale: 1.0,
  sep: '',
  bus: {},
  bots: {},
  apiMode: 'old',
  selfOpenid: {},
  claw: {
    bots: {}
  },
  fullMessage: {
    bots: {}
  },
  icebreaker: {
    bots: {}
  },
  recall: {
    bots: {}
  },
  advancedWelcome: {
    bots: {}
  },
  userManage: {
    bots: {}
  },
  fullMessageDB: 'level',
  inviteDB: 'level',
  dauDB: 'redis',
  // dau: {
  //   enable: true,
  //   user_count: true,  // 上行消息人数
  //   group_count: true, // 上行消息群数
  //   msg_count: true,      // 上行消息量
  //   send_count: true,     // 下行消息量
  //   all_user_count: true, // 所有用户数
  //   all_group_count: true, // 所有群组数
  //   group_increase_count: true, // 新增群数量
  //   group_decrease_count: true, // 减少群数量
  // 新增用户数量
  // 消息数量最多的用户
  // 消息数量最多的群聊
  // 昨日数据
  // 平均数据
  // },
  bot: {
    sandbox: false,
    maxRetry: Infinity,
    timeout: 30000
  },
  token: []
}
const tips = [
  '欢迎使用 TRSS-Yunzai QQBot Plugin ! 作者：时雨🌌星空 & 小叶',
  '参考：https://github.com/XasYer/Yunzai-QQBot-Plugin'
]
// Empty learned identities are omitted by fixedConfigValue on every save.
config.selfOpenid ??= {}
const defaultsAdded = fillMissing(config, configDefaults)
const updateDefaults = defaultsAdded || JSON.stringify(config.tips) !== JSON.stringify(tips)
config.tips = tips

// Credential changes must await the actual serialized atomic write, not the
// framework debounce callback. The safety hook below handles no-op writes.
let configRevision = initialRevision
const configSave = createConfigSaver({
  snapshot: () => fixedConfigValue(config, wsStore),
  write: (value, { credentialUpsert, authorizeRemoval, beforeCommit }) => {
    const text = YAML.stringify(value)
    if (authorizeRemoval) authorizeCredentialRemoval(text)
    return fs.writeFile('config/QQBot.yaml', text, {
      encoding: 'utf8', credentialUpsert, beforeCommit, expectedRevision: () => configRevision, onCommitted: revision => { configRevision = revision }
    })
  }
})
const allowNextQQBotCredentialRemoval = next => authorizeCredentialRemoval(YAML.stringify(fixedConfigValue(typeof next === 'string' ? YAML.parse(next) : next, wsStore)))
const wsYamlSettings = createWsYamlSettings({ config, save: configSave })
wsStore.useSettings(wsYamlSettings)

if (!globalThis[Symbol.for('QQBotPlugin.maintenance')]?.blocked) startQQBotConfigBackupCheck()

async function refConfig (sessionAppId, applyRequestBases, inviteStore, fullMessageStore) {
  const result = await wsYamlSettings.exclusive(() => configSave.exclusive(async prior => {
    await prior.catch(error => { if (error.code !== 'QQBOT_CONFIG_EDITED') throw error })
    const { config: next, revision } = await reloadSafeQQBotConfig({ withRevision: true })
    wsYamlSettings.validate(next)
    for (const settings of Object.values(next.bots || {})) {
      if (settings?.cosRegion === undefined) continue
      const region = parseCosRegion(settings.cosRegion)
      if (region === undefined) throw Object.assign(new Error('无效的图床地区'), { code: 'QQBOT_INVALID_COS_REGION' })
      settings.cosRegion = region
    }
    let inviteNotice = ''
    let fullNotice = ''
    if (fullMessageStore) {
      if (fullMessageStore._switching?.then) return { waitForSwitch: fullMessageStore._switching }
      if (!fullMessageStore._ready || fullMessageStore._switching || fullMessageStore._unverifiedBackendSelection) throw new Error('全量消息存储尚未就绪或切换结果待核实，请稍后刷新配置')
      const requested = next.fullMessageDB ?? configDefaults.fullMessageDB
      if (requested !== fullMessageStore.type) fullNotice = `当前全量消息数据位于 ${fullMessageStore.type}。如需迁移，请使用 #QQBot全量存储 ${requested}。`
      next.fullMessageDB = fullMessageStore.type
    }
    if (inviteStore) {
      if (inviteStore._storageSwitch?.then) return { waitForSwitch: inviteStore._storageSwitch, recall: true }
      if (!inviteStore._ready || inviteStore.switching || inviteStore.selectionUnverified) throw new Error('召回存储尚未就绪或切换结果待核实，请稍后刷新配置')
      const requested = next.inviteDB ?? configDefaults.inviteDB ?? 'level'
      if (requested !== 'level' && requested !== 'json') throw new Error('inviteDB 仅支持 json 或 level')
      if (requested !== inviteStore.type) inviteNotice = `当前召回数据位于 ${inviteStore.type}。如需迁移，请使用 #QQBot召回配置 存储 ${requested}。`
      next.inviteDB = inviteStore.type
    }
    for (const id of new Set([...Object.keys(config.bots || {}), ...Object.keys(next.bots || {})])) {
      const enabled = config.bots?.[id]?.ws?.sessionSave === true
      const willEnable = next.bots?.[id]?.ws?.sessionSave === true
      if (enabled === willEnable) continue
      const appid = sessionAppId(id, willEnable ? next : config)
      const previous = { sessionSave: enabled, sessionClearToken: config.bots?.[id]?.ws?.sessionClearToken }
      if (willEnable) await wsStore.prepareSessionEnable(id, appid, undefined, previous)
      else if (appid) await wsStore.requestAccountSessionClear(id, appid, previous)
    }
    fillMissing(next, configDefaults)
    for (const key of Object.keys(config)) delete config[key]
    Object.assign(config, next)
    configRevision = revision
    if (fullMessageStore) fullMessageStore._selectionMismatch = Boolean(fullNotice)
    if (inviteStore) inviteStore._selectionMismatch = Boolean(inviteNotice)
    config.selfOpenid ||= {}
    for (const [id, record] of wsStore.accounts) if (record.selfOpenid) config.selfOpenid[id] = record.selfOpenid
    applyRequestBases()
    return inviteNotice + fullNotice
  }))
  // A switch can start during the YAML read. Release both queues before
  // waiting for its own staged config write, then read the latest revision.
  if (!result?.waitForSwitch) return result
  // 召回迁移失败由发起者处理。解锁后仍须重新核实后端及磁盘版本。
  if (result.recall) await result.waitForSwitch.catch(() => {})
  else await result.waitForSwitch
  return refConfig(sessionAppId, applyRequestBases, inviteStore, fullMessageStore)
}

export {
  config,
  configSave,
  refConfig,
  stopQQBotConfigBackupCheck,
  allowNextQQBotCredentialRemoval,
  setQQBotCredentialLossNotifier,
  setQQBotCredentialLossSync,
  flushQQBotCredentialLossNotification
}

if (updateDefaults && !skipStorage) {
  try { await configSave({ immediate: true }) } catch (error) {
    if (error.code !== 'QQBOT_CONFIG_EDITED') throw error
    const latest = await loadInitialQQBotConfig()
    fillMissing(latest.value, configDefaults)
    for (const key of Object.keys(config)) delete config[key]
    Object.assign(config, latest.value, { tips })
    configRevision = latest.revision
  }
}
