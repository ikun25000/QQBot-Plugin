import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import YAML from 'yaml'
import { wsSettings } from './wsSettings.js'

const CONFIG_FILE = resolve(process.cwd(), 'config', 'QQBot.yaml')
const BACKUP_DIR = resolve(process.cwd(), 'data', 'QQBotConfigBackup')
const LATEST_BACKUP = join(BACKUP_DIR, 'latest-good.yaml')
const LATEST_CREDENTIAL_BACKUP = join(BACKUP_DIR, 'latest-credential.yaml')
const CREDENTIAL_RECOVERY_BACKUP = join(BACKUP_DIR, 'credential-recovery.yaml')
const REMOVAL_AUTHORIZATION = join(BACKUP_DIR, 'authorized-removal.sha256')
const REMOVAL_BASELINE = join(BACKUP_DIR, 'pending-removal-baseline.json')
const LOSS_NOTIFICATION = join(BACKUP_DIR, 'credential-loss-notified.sha256')
const LOSS_RESOLVED = 'resolved'
const MAX_BACKUPS = 30
const HOOK_KEY = Symbol.for('QQBotPlugin.configSafetyHook')
const TIMER_KEY = Symbol.for('QQBotPlugin.configSafetyTimer')
const STATE_KEY = Symbol.for('QQBotPlugin.configSafetyState')
const originalWriteFile = globalThis[HOOK_KEY]?.originalWriteFile || fsPromises.writeFile.bind(fsPromises)
const originalRename = fsPromises.rename.bind(fsPromises)
const originalUnlink = fsPromises.unlink.bind(fsPromises)
const originalReadFile = fsPromises.readFile.bind(fsPromises)
const originalMkdir = fsPromises.mkdir.bind(fsPromises)
const originalReaddir = fsPromises.readdir.bind(fsPromises)

const state = globalThis[STATE_KEY] || (globalThis[STATE_KEY] = {
  writeQueue: Promise.resolve(),
  writeSeq: 0,
  interval: null,
  allowedCredentialRemovalHash: '',
  allowedCredentialRemovalUntil: 0,
  credentialLossSignature: undefined,
  pendingCredentialLoss: null,
  credentialLossNotifier: null,
  credentialLossSync: null,
  credentialLossNotifierReady: false,
  watcher: null,
  watchTimer: null
})
if (typeof state.allowedCredentialRemovalHash !== 'string') state.allowedCredentialRemovalHash = ''
if (!Number.isFinite(state.allowedCredentialRemovalUntil)) state.allowedCredentialRemovalUntil = 0

function parseValidConfig (text) {
  if (!String(text || '').trim()) throw new Error('QQBot配置为空')
  const value = YAML.parse(String(text))
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new Error('QQBot配置不是有效对象')
  return value
}

function credentialAccount (item) {
  const parts = String(item || '').split(':').map(part => part.trim())
  const [selfId, appid] = parts
  const secret = parts.length === 4 ? parts[2] : parts.length === 6 ? parts[3] : ''
  if (/^\d+$/.test(selfId) && /^\d+$/.test(appid) && secret && /^[01]$/.test(parts.at(-1)) && (parts.length === 4 || (parts.length === 6 && parts[2] && parts[4]))) {
    return { selfId, appid }
  }
}

function credentialAccounts (value) {
  const accounts = new Map()
  if (!Array.isArray(value?.token)) return accounts
  for (const item of value.token) {
    const account = credentialAccount(item)
    if (account) accounts.set(account.selfId, account)
  }
  return accounts
}

function credentialTokenMap (value) {
  const tokens = new Map()
  if (!Array.isArray(value?.token)) return tokens
  for (const token of value.token) {
    const text = String(token || '')
    const account = credentialAccount(text)
    if (account) tokens.set(account.selfId, text)
  }
  return tokens
}

function hasCredentials (value) {
  return credentialAccounts(value).size > 0
}

function getMissingCredentialAppids (next, current) {
  const nextAccounts = credentialAccounts(next)
  return [...credentialAccounts(current).values()]
    .filter(item => !nextAccounts.has(item.selfId))
    .map(item => item.appid)
    .filter(Boolean)
}

function preserveCurrentCredentialRemovals (next, current, baseline, credentialUpsert) {
  const prior = credentialAccounts(baseline), live = credentialAccounts(current), proposed = credentialAccounts(next)
  // Use IDs only for membership checks. Rebuilding from a map would discard
  // duplicate and unrecognized rows belonging to unrelated accounts.
  const result = next.token.filter(token => {
    const id = credentialAccount(token)?.selfId
    return !prior.has(id) || live.has(id) || token === credentialUpsert
  })
  for (const token of Array.isArray(current.token) ? current.token : []) {
    const id = credentialAccount(token)?.selfId
    if (id && !proposed.has(id)) result.push(token)
  }
  return result
}

async function syncFile (file) {
  const handle = await fsPromises.open(file, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

async function syncDirectory (dir) {
  try {
    const handle = await fsPromises.open(dir, 'r')
    try { await handle.sync() } finally { await handle.close() }
  } catch {}
}

async function writeAtomic (file, text, mode = 0o600, beforeRename) {
  await originalMkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.${++state.writeSeq}.tmp`
  try {
    await originalWriteFile(tmp, text, { encoding: 'utf8', mode })
    await syncFile(tmp)
    const identity = file === CONFIG_FILE ? await fileIdentity(tmp) : undefined
    if (beforeRename) await beforeRename(tmp)
    try { await originalRename(tmp, file) } catch (error) {
      if (!identity || !await primaryCommitMatches(text, identity).catch(() => false)) throw error
    }
    if (file === CONFIG_FILE) state.internalConfigText = text
    await syncDirectory(dirname(file))
    return identity
  } catch (err) {
    try { await originalUnlink(tmp) } catch {}
    throw err
  }
}

function hashText (text) {
  return createHash('sha256').update(text).digest('hex')
}

async function readOptionalText (file) {
  try { return await originalReadFile(file, 'utf8') } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const readPrimaryText = () => readOptionalText(CONFIG_FILE)

async function pruneBackups () {
  const entries = await originalReaddir(BACKUP_DIR, { withFileTypes: true }).catch(() => [])
  const files = entries
    .filter(item => item.isFile() && /^QQBot-\d{8}T\d{6}-[a-f0-9]{12}\.yaml$/.test(item.name))
    .map(item => item.name)
    .sort()
  for (const name of files.slice(0, Math.max(0, files.length - MAX_BACKUPS))) {
    try { await originalUnlink(join(BACKUP_DIR, name)) } catch {}
  }
}

function validateFullMessageDB (value) {
  if (value !== undefined && !['level', 'json'].includes(value)) throw new Error('fullMessageDB 仅支持 json 或 level')
}

function validateBackupLayout (value) {
  if (value.bots !== undefined && (!value.bots || typeof value.bots !== 'object' || Array.isArray(value.bots))) throw new Error('bots配置必须是对象')
  // A blank YAML value uses the same default as initInviteStore and refConfig.
  if (!['level', 'json'].includes(value.inviteDB ?? 'level')) throw new Error('inviteDB 仅支持 json 或 level')
  validateFullMessageDB(value.fullMessageDB)
}

function validateBackupSettings (value) {
  validateBackupLayout(value)
  for (const bot of Object.values(value.bots || {})) if (bot?.ws !== undefined) wsSettings(bot.ws)
}

function credentialRecoveryConfig (next, baseline) {
  try { validateBackupSettings(next); return next } catch {}
  const bots = { ...next.bots }
  const prior = credentialAccounts(baseline), kept = credentialAccounts(next)
  for (const [id, bot] of Object.entries(bots)) {
    if (bot?.ws === undefined) continue
    try { wsSettings(bot.ws) } catch {
      // Reuse only this account's last valid WS settings in the recovery copy.
      bots[id] = { ...bot }
      delete bots[id].ws
      const old = baseline.bots?.[id]?.ws
      if (old !== undefined && prior.get(id)?.appid === kept.get(id)?.appid) bots[id].ws = old
    }
  }
  const repaired = { ...next, bots }
  try { validateBackupSettings(repaired); return repaired } catch { return { ...baseline, token: next.token } }
}

async function saveBackup (text, updateCredential = true) {
  const value = parseValidConfig(text)
  try { validateBackupSettings(value) } catch { return }
  await originalMkdir(BACKUP_DIR, { recursive: true, mode: 0o700 })
  const hash = hashText(text)
  const entries = await originalReaddir(BACKUP_DIR).catch(() => [])
  const newHistory = !entries.some(name => name.endsWith(`-${hash.slice(0, 12)}.yaml`))
  if (newHistory) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '')
    await writeAtomic(join(BACKUP_DIR, `QQBot-${stamp}-${hash.slice(0, 12)}.yaml`), text)
  }
  await writeIfChanged(LATEST_BACKUP, text)
  if (updateCredential && hasCredentials(value)) {
    await saveCredentialBackups(text)
  }
  if (newHistory) await pruneBackups()
}

async function saveCredentialBackups (text) {
  await writeIfChanged(CREDENTIAL_RECOVERY_BACKUP, text)
  await writeIfChanged(LATEST_CREDENTIAL_BACKUP, text)
}

// A failed second copy or marker cleanup can leave the authorization pointing
// at the first new account. Never fall back to pre-removal credential files.
async function backupAfterRemoval (text, value, authorization, backup) {
  if (!hasCredentials(value)) return text
  try { validateBackupSettings(value); return text } catch {}
  validateBackupLayout(value)
  backup ??= await findRecoveryBackup(authorization)
  if (getMissingCredentialAppids(value, backup.value).length) return text
  return YAML.stringify(credentialRecoveryConfig(value, backup.value))
}

function recoveryTokenRows (baseline, current, beforeRemoval) {
  const live = credentialAccounts(current), previous = credentialAccounts(beforeRemoval)
  const tokens = [...current.token]
  if (!Array.isArray(baseline.token)) return tokens
  // Keep the live list intact, inserting only earlier losses at their old
  // positions. A row present immediately before a removal was not lost.
  for (const [index, token] of baseline.token.entries()) {
    const id = credentialAccount(token)?.selfId
    if (id && !live.has(id) && !previous.has(id)) tokens.splice(index, 0, token)
  }
  return tokens
}

async function preserveCredentialBaseline (backup, current, missingAppids) {
  if (!backup && !hasCredentials(current)) return
  // A complete, valid configuration will be backed up verbatim by saveBackup.
  // Even when the last missing account returns, invalid WS settings prevent that.
  if (!missingAppids.length) {
    try { validateBackupSettings(current); return } catch {}
  }
  // Only isolated WS settings can be repaired for an account addition.
  try { validateBackupLayout(current) } catch { return }
  if (!backup) {
    await saveBackup(YAML.stringify(credentialRecoveryConfig(current, {})))
    return
  }
  const prior = credentialTokenMap(backup.value)
  const changed = [...credentialTokenMap(current)].some(([id, token]) => prior.get(id) !== token)
  if (!changed) return saveCredentialBackups(backup.text)
  const merged = { ...current, token: recoveryTokenRows(backup.value, current) }
  await saveCredentialBackups(YAML.stringify(credentialRecoveryConfig(merged, backup.value)))
}

async function writeIfChanged (file, text) {
  try { if (await originalReadFile(file, 'utf8') === text) return } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  await writeAtomic(file, text)
}

async function * backupCandidates () {
  const entries = await originalReaddir(BACKUP_DIR).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  yield * entries
    .filter(name => /^QQBot-\d{8}T\d{6}-[a-f0-9]{12}\.yaml$/.test(name))
    .sort()
    .reverse()
    .map(name => join(BACKUP_DIR, name))
}

async function readBackup (file) {
  const text = await readOptionalText(file)
  if (text === undefined) return null
  try {
    const value = parseValidConfig(text)
    validateBackupSettings(value)
    return { file, text, value }
  } catch { return null }
}

async function findCredentialBackup () {
  const verified = []
  for (const file of [CREDENTIAL_RECOVERY_BACKUP, LATEST_CREDENTIAL_BACKUP]) {
    const backup = await readBackup(file)
    if (backup && hasCredentials(backup.value)) verified.push(backup)
  }
  if (verified.length) {
    // Authorized removals use their own recovery path until both copies are saved.
    // A parseable subset must not replace the only copy covering every account.
    const complete = verified.find(candidate => verified.every(backup => !getMissingCredentialAppids(candidate.value, backup.value).length))
    if (!complete) throw new Error('两份凭据备份的账号列表冲突，已暂停自动恢复和备份更新')
    return complete
  }
  // Older installs have no redundant copy. Dated backups lack a trusted
  // boundary for credential deletions, so never guess between differing sets.
  let latest = await readBackup(LATEST_BACKUP)
  for await (const file of backupCandidates()) {
    const backup = await readBackup(file)
    if (!backup) continue
    latest ??= backup
    if (getMissingCredentialAppids(latest.value, backup.value).length) {
      throw new Error('无法核实完整凭据备份，已暂停自动恢复和备份更新')
    }
  }
  return latest && hasCredentials(latest.value) ? latest : null
}

const isRemovalHash = entry => /^[a-f\d]{64}$/.test(entry)
const isPendingRemoval = entry => /^pending:[a-f\d]{64}:\d+:\d+:-?\d+$/.test(entry)

async function readRemovalAuthorization () {
  const text = await readOptionalText(REMOVAL_AUTHORIZATION)
  if (text === undefined) return []
  const entries = text.trim().split(/\s+/)
  if (!entries.every(entry => isRemovalHash(entry) || isPendingRemoval(entry)) ||
      entries.filter(isPendingRemoval).length > 1 || entries.slice(0, -1).some(isPendingRemoval)) {
    throw new Error('无法核实凭据移除授权标记，已暂停自动恢复')
  }
  return entries
}

async function fileIdentity (path) {
  try {
    const { dev, ino, mtimeNs } = await fsPromises.stat(path, { bigint: true })
    return `${dev}:${ino}:${mtimeNs}`
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function primaryCommitMatches (text, identity) {
  let saved
  try { saved = await readPrimaryText().catch(() => readPrimaryText()) } catch {
    return await fileIdentity(CONFIG_FILE) === identity
  }
  return saved === text && await fileIdentity(CONFIG_FILE) === identity
}

async function matchesRemovalAuthorization (text, entries) {
  const hash = hashText(text)
  if (entries.includes(hash)) return true
  const pending = entries.find(entry => entry.startsWith(`pending:${hash}:`))
  return Boolean(pending && pending === `pending:${hash}:${await fileIdentity(CONFIG_FILE)}`)
}

async function findRecoveryBackup (authorization) {
  const hashes = authorization.filter(isRemovalHash)
  const pending = authorization.some(isPendingRemoval)
  if (pending && hashes.length === 0) {
    // Earlier versions only recorded the temporary file's identity. If the
    // original primary and verified backups still agree byte for byte, the
    // interrupted rename committed no removal.
    const primary = await readPrimaryText(), baseline = await findCredentialBackup()
    if (baseline && primary === baseline.text) return baseline
  }
  if (hashes.length || pending) {
    let olderEmpty
    async function * candidates () {
      yield LATEST_BACKUP
      yield CREDENTIAL_RECOVERY_BACKUP
      yield * backupCandidates()
    }
    for await (const file of candidates()) {
      const backup = await readBackup(file)
      if (!backup) continue
      const hash = hashText(backup.text)
      if (!pending && hash === hashes.at(-1)) return backup
      if (!olderEmpty && !hasCredentials(backup.value) && hashes.includes(hash)) olderEmpty = backup
    }
    if (olderEmpty) return olderEmpty
    throw new Error('无法核实凭据移除后的配置备份，已暂停自动恢复')
  }
  return await findCredentialBackup() || await readBackup(LATEST_BACKUP)
}

async function reconcileRemovalBaseline (text) {
  const saved = await readOptionalText(REMOVAL_BASELINE)
  if (!saved || text === undefined) return
  const intent = JSON.parse(saved)
  if (intent.hash !== hashText(text) || intent.identity !== await fileIdentity(CONFIG_FILE)) return
  const recovery = intent.recovery ?? text
  await saveBackup(recovery, false)
  await saveCredentialBackups(intent.baseline)
  if (hasCredentials(parseValidConfig(text))) await originalUnlink(REMOVAL_AUTHORIZATION).catch(error => { if (error.code !== 'ENOENT') throw error })
  else await writeIfChanged(REMOVAL_AUTHORIZATION, [...new Set([intent.hash, hashText(recovery)])].join('\n'))
  await originalUnlink(REMOVAL_BASELINE)
}

async function flushQQBotCredentialLossNotification () {
  state.credentialLossNotifierReady = true
  const pending = state.pendingCredentialLoss
  if (!pending || typeof state.credentialLossNotifier !== 'function') return false
  if (state.credentialLossInFlight) return false
  state.credentialLossInFlight = true
  const current = () => state.pendingCredentialLoss === pending
  try {
    if (pending.checkMarker) {
      const notified = (await readOptionalText(LOSS_NOTIFICATION))?.trim() === pending.signature
      if (notified) {
        if (current()) state.pendingCredentialLoss = null
        return false
      }
      pending.checkMarker = false
    }
    if (!current()) return false
    if (pending.release) await releaseCredentialLossClaim(pending)
    if (!current()) return false
    // Persist the attempt before transport. A restart cannot distinguish
    // an accepted notification from a lost receipt.
    await updateCredentialLossMarker(() => writeAtomic(LOSS_NOTIFICATION, pending.signature, 0o600, () => {
      if (!current()) throw new Error('凭据丢失状态已变化')
    }))
    if (!current()) return false
    let complete
    try { complete = await state.credentialLossNotifier([...pending.appids], current) } finally {
      if (complete !== false && current()) state.pendingCredentialLoss = null
    }
    if (complete !== false) return complete === true
    pending.release = true
    await releaseCredentialLossClaim(pending)
    return false
  } catch (err) {
    globalThis.logger?.error?.('[QQBot-Plugin] QQBot凭据丢失主人通知失败:', err.message)
    return false
  } finally {
    state.credentialLossInFlight = false
    if (state.pendingCredentialLoss && !current()) void flushQQBotCredentialLossNotification()
  }
}

function updateCredentialLossMarker (work) {
  const next = (state.credentialLossMarkerQueue || Promise.resolve()).catch(() => {}).then(work)
  state.credentialLossMarkerQueue = next
  return next
}

async function removeCredentialLossMarker () {
  try { await originalUnlink(LOSS_NOTIFICATION) } catch (error) { if (error.code !== 'ENOENT') throw error }
  await syncDirectory(BACKUP_DIR)
}

async function releaseCredentialLossClaim (pending) {
  await updateCredentialLossMarker(async () => {
    if ((await readOptionalText(LOSS_NOTIFICATION))?.trim() === pending.signature) await removeCredentialLossMarker()
  })
  pending.release = false
}

function setQQBotCredentialLossNotifier (notifier) {
  state.credentialLossNotifier = typeof notifier === 'function' ? notifier : null
}

function setQQBotCredentialLossSync (sync) {
  state.credentialLossSync = typeof sync === 'function' ? sync : null
}

async function queueCredentialLossNotification (appids, tokens = []) {
  appids = [...new Set(appids.map(String).filter(Boolean))].sort()
  if (!appids.length) return
  state.credentialLossSync?.([...tokens])
  const signature = hashText(appids.join(','))
  if (state.credentialLossSignature !== signature) {
    // The marker stands for the previous process's current episode, not every
    // future loss of the same AppIDs after a change has already been observed.
    const checkMarker = state.credentialLossSignature === undefined
    state.credentialLossSignature = signature
    state.pendingCredentialLoss = { appids, signature, checkMarker }
  }
  if (state.credentialLossNotifierReady) await flushQQBotCredentialLossNotification()
}

async function clearCredentialLossNotification () {
  state.pendingCredentialLoss = null
  state.credentialLossSignature = ''
  try {
    await updateCredentialLossMarker(async () => {
      const marker = (await readOptionalText(LOSS_NOTIFICATION))?.trim()
      if (marker && marker !== LOSS_RESOLVED) await writeIfChanged(LOSS_NOTIFICATION, LOSS_RESOLVED)
    })
  } catch (error) {
    globalThis.logger?.warn?.('[QQBot-Plugin] 无法保存凭据丢失已恢复状态，下次检查会重试:', error.message)
  }
}

async function preserveBrokenConfig () {
  const text = await originalReadFile(CONFIG_FILE, 'utf8')
  await originalMkdir(BACKUP_DIR, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await writeAtomic(join(BACKUP_DIR, `broken-${stamp}.yaml`), text)
}

async function prepareQQBotConfig () {
  const text = await readPrimaryText()
  await reconcileRemovalBaseline(text)
  const restore = async backup => {
    await writeAtomic(CONFIG_FILE, backup.text, 0o600, async () => {
      if (await readPrimaryText() !== text) throw new Error('QQBot配置在恢复期间已变化')
    })
  }
  if (text === undefined) {
    const backup = await findRecoveryBackup(await readRemovalAuthorization())
    if (backup) {
      await restore(backup)
      await clearCredentialLossNotification()
    }
    return
  }
  let current, invalid, authorization, authorizedRemoval, credentialBackup, missingAppids = []
  try { current = parseValidConfig(text) } catch (error) { invalid = error }
  if (!invalid) {
    try {
      authorization = await readRemovalAuthorization()
      authorizedRemoval = await matchesRemovalAuthorization(text, authorization)
      if (authorization.some(isPendingRemoval) && authorization.includes(hashText(text)) && !authorization.some(entry => entry.startsWith(`pending:${hashText(text)}:`))) {
        if (hasCredentials(current)) await originalUnlink(REMOVAL_AUTHORIZATION)
        else await writeIfChanged(REMOVAL_AUTHORIZATION, hashText(text))
        await originalUnlink(REMOVAL_BASELINE).catch(error => { if (error.code !== 'ENOENT') throw error })
        authorization = await readRemovalAuthorization()
        authorizedRemoval = await matchesRemovalAuthorization(text, authorization)
      }
    } catch (error) {
      if (!hasCredentials(current)) throw error
      globalThis.logger?.warn?.('[QQBot-Plugin] QQBot主配置有效，但无法读取凭据移除标记，已暂缓备份检查')
      return
    }
    try {
      if (!authorizedRemoval) credentialBackup = authorization.length ? await findRecoveryBackup(authorization) : await findCredentialBackup()
    } catch (error) {
      if (!hasCredentials(current)) throw error
      globalThis.logger?.warn?.('[QQBot-Plugin] QQBot主配置有效，但无法读取凭据备份，已暂缓备份检查')
      return
    }
    missingAppids = credentialBackup ? getMissingCredentialAppids(current, credentialBackup.value) : []
    if (missingAppids.length && !hasCredentials(current)) invalid = new Error('QQBot配置中的全部凭据均已丢失')
  }
  if (invalid) {
    const backup = await findRecoveryBackup(authorization ?? await readRemovalAuthorization())
    if (!backup) throw new Error(`QQBot配置损坏且没有有效备份，已拒绝使用默认配置覆盖: ${invalid.message}`)
    await preserveBrokenConfig()
    await restore(backup)
    await clearCredentialLossNotification()
    globalThis.logger?.warn?.('[QQBot-Plugin] QQBot配置损坏，已恢复最近有效备份')
    return
  }
  let validSettings = true
  try { validateBackupSettings(current) } catch { validSettings = false }
  if (validSettings) {
    if (missingAppids.length) await queueCredentialLossNotification(missingAppids, current.token)
    else await clearCredentialLossNotification()
  }
  const stillEmpty = Array.isArray(current.token) && !current.token.length && credentialBackup && !hasCredentials(credentialBackup.value)
  const finalizeAuthorization = authorizedRemoval || (authorization.length && !authorization.some(isPendingRemoval) && !missingAppids.length && (hasCredentials(current) || stillEmpty))
  try {
    // An external edit can add an account even when the primary's WS settings
    // prevent publishing the live list or saving a full configuration backup.
    if (!authorization.length) await preserveCredentialBaseline(credentialBackup, current, missingAppids)
    let backupText = text
    if (!validSettings) {
      if (!finalizeAuthorization) return
      // A committed rename can outlive promotion of its pending marker.
      // Use only the verified primary's accounts, never pre-removal copies.
      if (authorizedRemoval && hasCredentials(current) && authorization.some(entry => entry.startsWith(`pending:${hashText(text)}:`))) {
        validateBackupLayout(current)
        backupText = YAML.stringify(credentialRecoveryConfig(current, {}))
      } else {
        if (!credentialBackup) return
        backupText = await backupAfterRemoval(text, current, authorization, credentialBackup)
      }
      if (backupText === text) return
    }
    if (finalizeAuthorization) {
      const hash = hashText(backupText)
      const older = authorization.filter(entry => entry !== hash && isRemovalHash(entry))
      await writeIfChanged(REMOVAL_AUTHORIZATION, [...older, hash].join('\n'))
    }
    await saveBackup(backupText, !missingAppids.length)
  } catch {
    globalThis.logger?.warn?.('[QQBot-Plugin] QQBot主配置有效，但备份更新失败；请检查备份目录权限和磁盘空间')
    return
  }
  if (finalizeAuthorization) {
    try {
      if (hasCredentials(current)) await originalUnlink(REMOVAL_AUTHORIZATION)
      else await writeIfChanged(REMOVAL_AUTHORIZATION, hashText(text))
    } catch {}
  }
}

async function safeConfigWrite (file, data, options) {
  let text = Buffer.isBuffer(data) ? data.toString(options?.encoding || 'utf8') : String(data)
  let next
  try { next = parseValidConfig(text) } catch (err) {
    throw err
  }
  // A verified scan may deliberately re-add a previously removed account. The
  // exception is limited to this exact token and this one serialized write.
  const credentialUpsert = options?.credentialUpsert
  const verifyUpsert = value => {
    if (credentialUpsert === undefined) return
    const id = typeof credentialUpsert === 'string' ? credentialUpsert.split(':')[0] : ''
    const matches = Array.isArray(value.token) ? value.token.filter(token => String(token || '').split(':')[0]?.trim() === id) : []
    if (!id || matches.length !== 1 || credentialTokenMap(value).get(id) !== credentialUpsert) {
      throw Object.assign(new Error('无法确认扫码凭据已写入QQBot.yaml'), { code: 'QQBOT_CREDENTIAL_NOT_SAVED' })
    }
  }
  const verifySavedUpsert = async identity => {
    // A transient I/O fault after rename is not evidence that the write failed.
    // Still verify the actual primary, so a concurrent external edit cannot
    // keep a scanned account in memory when it was removed from disk.
    let saved
    try { saved = await readPrimaryText().catch(() => readPrimaryText()) } catch (error) {
      if (identity && await fileIdentity(CONFIG_FILE) === identity) return
      throw error
    }
    verifyUpsert(parseValidConfig(saved))
  }
  verifyUpsert(next)
  const allowRemoval = state.allowedCredentialRemovalHash === hashText(text) && state.allowedCredentialRemovalUntil >= Date.now()
  if (allowRemoval || state.allowedCredentialRemovalUntil < Date.now()) {
    state.allowedCredentialRemovalHash = ''
    state.allowedCredentialRemovalUntil = 0
  }
  state.writeQueue = state.writeQueue.catch(() => {}).then(async () => {
    options?.beforeCommit?.()
    const conflict = () => Object.assign(new Error('QQBot.yaml 已在外部修改，请先刷新配置再保存'), { code: 'QQBOT_CONFIG_EDITED' })
    const expected = options?.expectedRevision?.()
    const assertRevision = expected === undefined ? undefined : async () => {
      if (expected !== await readQQBotConfigRevision()) throw conflict()
    }
    if (assertRevision) await assertRevision()
    let current = await readPrimaryText(), currentValue
    try { if (current !== undefined) currentValue = parseValidConfig(current) } catch {}
    if (!currentValue) {
      await prepareQQBotConfig()
      current = await readPrimaryText()
      if (current !== undefined) currentValue = parseValidConfig(current)
    }
    await reconcileRemovalBaseline(current)
    const oldAuthorization = await readRemovalAuthorization()
    const currentAuthorizedRemoval = current && await matchesRemovalAuthorization(current, oldAuthorization)
    const credentialBackup = currentAuthorizedRemoval ? null : oldAuthorization.length ? await findRecoveryBackup(oldAuthorization) : await findCredentialBackup()
    const baseline = credentialBackup?.value
    const currentMissingAppids = currentValue && !currentAuthorizedRemoval && baseline ? getMissingCredentialAppids(currentValue, baseline) : []
    if (!allowRemoval && currentMissingAppids.length && baseline && getMissingCredentialAppids(next, baseline).length < currentMissingAppids.length) {
      next.token = preserveCurrentCredentialRemovals(next, currentValue, baseline, credentialUpsert)
      text = YAML.stringify(next)
    }
    verifyUpsert(next)
    const credentialBaseline = currentAuthorizedRemoval ? currentValue : baseline
    const missingAppids = !allowRemoval && credentialBaseline ? getMissingCredentialAppids(next, credentialBaseline) : []
    if (missingAppids.length && !hasCredentials(next)) {
      if (expected !== undefined) throw new Error('QQBot配置保存将丢失全部凭据，拒绝写入')
      const recoveryText = currentAuthorizedRemoval ? current : credentialBackup.text
      if (current !== recoveryText) await writeAtomic(CONFIG_FILE, recoveryText, 0o600, async () => {
        if (await readPrimaryText() !== current) throw conflict()
      })
      await saveBackup(recoveryText)
      await clearCredentialLossNotification()
      globalThis.logger?.warn?.('[QQBot-Plugin] QQBot配置中的全部凭据均已丢失，已恢复最近完整凭据备份')
      return
    }
    if (current && hashText(current) !== hashText(text)) {
      await saveBackup(current, currentAuthorizedRemoval || currentMissingAppids.length === 0)
    }
    if (assertRevision) await assertRevision()
    const authorize = allowRemoval || (oldAuthorization.length && !missingAppids.length)
    const currentHash = current ? hashText(current) : oldAuthorization.filter(isRemovalHash).at(-1)
    const nextHash = hashText(text)
    const checkCurrent = async () => {
      if (assertRevision) await assertRevision()
      else if (await readPrimaryText() !== current) throw conflict()
      options?.beforeCommit?.()
    }
    let pending, identity, committedIdentity, removalIntent
    try {
      if (current !== text) committedIdentity = await writeAtomic(CONFIG_FILE, text, 0o600, async tmp => {
        await checkCurrent()
        if (!authorize) return
        // Only the prepared file can prove this authorization survived a rename.
        // A failed commit must not authorize a later external edit with identical text.
        identity = await fileIdentity(tmp)
        if (!identity) throw new Error('无法核实待提交的 QQBot 配置文件')
        if (allowRemoval && baseline) {
          // An unrelated invalid WS setting prevents backing up the primary.
          // Carry the removal into the last valid settings without changing
          // the user's primary. Retry both backup copies after a restart.
          const recovery = credentialRecoveryConfig(next, baseline)
          if (currentMissingAppids.length || recovery !== next) {
            removalIntent = {
              hash: nextHash, identity,
              recovery: recovery === next ? undefined : YAML.stringify(recovery),
              baseline: YAML.stringify({ ...recovery, token: recoveryTokenRows(baseline, next, currentValue) })
            }
            await writeIfChanged(REMOVAL_BASELINE, JSON.stringify(removalIntent))
          }
        }
        pending = [currentHash, `pending:${nextHash}:${identity}`].filter(Boolean).join('\n')
        await writeIfChanged(REMOVAL_AUTHORIZATION, pending)
        await checkCurrent()
      })
      else options?.beforeCommit?.()
    } catch (error) {
      if (pending) {
        try {
          if (await fileIdentity(CONFIG_FILE) !== identity && await readOptionalText(REMOVAL_AUTHORIZATION) === pending) {
            if (!oldAuthorization.length) await originalUnlink(REMOVAL_AUTHORIZATION)
            else await writeIfChanged(REMOVAL_AUTHORIZATION, oldAuthorization.join('\n'))
            await originalUnlink(REMOVAL_BASELINE).catch(error => { if (error.code !== 'ENOENT') throw error })
          }
        } catch { /* An unverified pending authorization still requires the prepared file's identity. */ }
      }
      throw error
    }
    if (credentialUpsert !== undefined) await verifySavedUpsert(committedIdentity)
    // The primary file is committed now. Ancillary backup/notification failures
    // must not roll memory back to the previous YAML or leave its revision stale.
    options?.onCommitted?.(nextHash)
    if (removalIntent) {
      try {
        await reconcileRemovalBaseline(text)
        if (currentMissingAppids.length) await queueCredentialLossNotification(currentMissingAppids, next.token)
        else await clearCredentialLossNotification()
      } catch { globalThis.logger?.warn?.('[QQBot-Plugin] 账号移除已保存，下次检查将继续更新恢复备份与提醒') }
      return
    }
    try {
      const backupText = authorize && !allowRemoval ? await backupAfterRemoval(text, next, oldAuthorization, credentialBackup) : text
      if (authorize) {
        const prior = backupText === text ? [currentHash] : oldAuthorization.filter(isRemovalHash)
        await writeIfChanged(REMOVAL_AUTHORIZATION, [...new Set([...prior, hashText(backupText)].filter(Boolean))].join('\n'))
      }
      if (!authorize && !oldAuthorization.length) await preserveCredentialBaseline(credentialBackup, next, missingAppids)
      await saveBackup(backupText, !missingAppids.length)
      if (authorize && hasCredentials(next)) { try { await originalUnlink(REMOVAL_AUTHORIZATION) } catch {} }
      else if (authorize) await writeIfChanged(REMOVAL_AUTHORIZATION, nextHash)
    } catch {
      globalThis.logger?.warn?.('[QQBot-Plugin] QQBot主配置已保存，但备份更新失败；请检查备份目录权限和磁盘空间，下次检查会重试')
    }
    try {
      if (missingAppids.length) await queueCredentialLossNotification(missingAppids, next.token)
      else await clearCredentialLossNotification()
    } catch {
      globalThis.logger?.warn?.('[QQBot-Plugin] QQBot主配置已保存，但凭据状态维护未完成；请检查备份目录权限和磁盘空间')
    }
    if (credentialUpsert !== undefined) await verifySavedUpsert(committedIdentity)
  })
  return state.writeQueue
}

function allowNextQQBotCredentialRemoval (nextConfig) {
  const text = typeof nextConfig === 'string' ? nextConfig : YAML.stringify(nextConfig)
  state.allowedCredentialRemovalHash = hashText(text)
  state.allowedCredentialRemovalUntil = Date.now() + 60000
}

function installQQBotConfigSafetyHook () {
  const baseWriteFile = globalThis[HOOK_KEY]?.originalWriteFile || originalWriteFile
  const hookedWriteFile = function (file, data, options) {
    const target = resolve(String(file))
    if (target !== CONFIG_FILE) return baseWriteFile(file, data, options)
    if (globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.reject(new Error('维护期间无法保存 QQBot 配置'))
    return safeConfigWrite(target, data, options)
  }
  fsPromises.writeFile = hookedWriteFile
  const hookState = { configFile: CONFIG_FILE, backupDir: BACKUP_DIR, originalWriteFile: baseWriteFile }
  globalThis[HOOK_KEY] = hookState
  return hookState
}

function startQQBotConfigBackupCheck (onExternalChange) {
  if (globalThis[Symbol.for('QQBotPlugin.maintenance')]?.active) return
  if (onExternalChange) state.onExternalChange = onExternalChange
  state.backupCheck = prepareQQBotConfig
  if (!state.watcher) {
    state.watcher = fs.watch(dirname(CONFIG_FILE), { persistent: false }, (eventType, fileName) => {
      if (fileName && basename(String(fileName)) !== basename(CONFIG_FILE)) return
      if (state.watchTimer) clearTimeout(state.watchTimer)
      state.watchTimer = setTimeout(() => {
        state.watchTimer = null
        state.writeQueue = state.writeQueue.catch(() => {}).then(async () => {
          // Ignore our own fully validated atomic rename, but still inspect
          // external deletion/corruption even immediately after an internal save.
          try { if (await originalReadFile(CONFIG_FILE, 'utf8') === state.internalConfigText) return } catch {}
          state.internalConfigText = undefined
          await state.backupCheck()
          // Reload outside this write queue. The validated reload may itself
          // flush a queued settings write before reading the new revision.
          if (state.onExternalChange) void Promise.resolve().then(state.onExternalChange).catch(error => globalThis.logger?.warn?.('[QQBot-Plugin] 外部配置刷新失败', error.message))
        })
        state.writeQueue.catch(err => globalThis.logger?.error?.('[QQBot-Plugin] QQBot配置变更校验失败:', err.message))
      }, 500)
      state.watchTimer.unref?.()
    })
  }
  if (state.interval || globalThis[TIMER_KEY]) return
  state.interval = setInterval(() => {
    state.writeQueue = state.writeQueue.catch(() => {}).then(() => state.backupCheck())
    state.writeQueue.catch(err => {
      globalThis.logger?.error?.('[QQBot-Plugin] QQBot配置定期校验失败:', err.message)
    })
  }, 6 * 60 * 60 * 1000)
  state.interval.unref?.()
  globalThis[TIMER_KEY] = state.interval
}

function stopQQBotConfigBackupCheck (drain = false) {
  if (state.watchTimer) {
    clearTimeout(state.watchTimer)
    state.watchTimer = null
  }
  if (state.watcher) {
    try { state.watcher.close() } catch {}
    state.watcher = null
  }
  if (state.interval) {
    clearInterval(state.interval)
    state.interval = null
  }
  if (globalThis[TIMER_KEY]) globalThis[TIMER_KEY] = null
  if (drain) return state.writeQueue
}

async function readQQBotConfigRevision () {
  try { return hashText(await originalReadFile(CONFIG_FILE, 'utf8')) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return hashText('')
  }
}

async function reloadSafeQQBotConfig ({ withRevision = false } = {}) {
  await prepareQQBotConfig()
  const text = await originalReadFile(CONFIG_FILE, 'utf8')
  const config = parseValidConfig(text)
  validateFullMessageDB(config.fullMessageDB)
  return withRevision ? { config, revision: hashText(text) } : config
}

async function loadInitialQQBotConfig () {
  await prepareQQBotConfig()
  const text = await readPrimaryText()
  return { value: text === undefined ? {} : parseValidConfig(text), revision: hashText(text ?? '') }
}

export {
  loadInitialQQBotConfig,
  CONFIG_FILE,
  BACKUP_DIR,
  installQQBotConfigSafetyHook,
  allowNextQQBotCredentialRemoval,
  prepareQQBotConfig,
  readQQBotConfigRevision,
  reloadSafeQQBotConfig,
  startQQBotConfigBackupCheck,
  stopQQBotConfigBackupCheck,
  setQQBotCredentialLossNotifier,
  setQQBotCredentialLossSync,
  flushQQBotCredentialLossNotification
}
