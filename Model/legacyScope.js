import { mkdir, readFile, readdir, link, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readProgress } from './dataMigration.js'

export function productionScope (selfId, scope) {
  try {
    const [id, app] = JSON.parse(scope)
    return id === String(selfId) && typeof app === 'string' && !!app && scope === JSON.stringify([id, app, false])
  } catch { return false }
}

async function optional (operation, fallback) {
  try { return await operation() } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

// Bind the unpartitioned source once, before any store publishes a copy. Do
// not let a later change of AppID claim the same archive on another restart.
async function claim (root, data, id, scope, stores) {
  const dir = join(root, 'legacy-owners-v1'), file = join(dir, `${id}.json`)
  const read = () => readFile(file, 'utf8').then(JSON.parse)
  const saved = await optional(read)
  if (saved !== undefined) return saved === scope
  const foreign = value => {
    try {
      const parts = JSON.parse(value)
      return Array.isArray(parts) && parts[0] === id && value !== scope
    } catch { return false }
  }
  for (const folder of [root, join(data, 'QQBotDAU')]) {
    for (const key of await optional(() => readdir(join(folder, 'scopes-v3')), [])) {
      if (foreign(decodeURIComponent(key))) return false
    }
  }
  for (const key of stores.active?._stats?.keys() || []) {
    const parts = key.split(':')
    if (parts.length === 3 && parts[0] === id && foreign(decodeURIComponent(parts[1]))) return false
  }
  for (const row of Object.values(stores.users?._data?.groups || {})) {
    if (row?.account_scopes?.some(foreign) || Object.keys(row?.profile_scopes || {}).some(foreign)) return false
  }
  await mkdir(dir, { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(scope), { flag: 'wx', mode: 0o600, flush: true })
    try { await link(temp, file) } catch (error) { if (error.code !== 'EEXIST') throw error }
  } finally { await unlink(temp).catch(() => {}) }
  return await read() === scope
}

export const moduleNames = {
  errors: '错误日志',
  users: '用户与历史', chat: '群发言', active: '群活跃', full: '全量消息',
  groups: '群资料', invite: '邀请与好友', welcome: '群欢迎'
}

// Keep the journal small even for large histories. Only identifiers, reason
// codes and positions belong here, never the source row or message payload.
export const reviewLimit = 60
export function reviewId (id) {
  if (typeof id === 'string' && /^[\w-]{1,80}$/.test(id)) return id
}

export function recordConflict (state, reason, id, { phase, seq, count = 1 } = {}) {
  const review = state.review ||= { counts: {}, details: [], recorded: 0 }
  const reasons = Array.isArray(reason) ? reason : [reason]
  state.conflicts += count
  review.recorded += count
  for (const code of reasons) review.counts[code] = (review.counts[code] || 0) + count
  if (review.details.length < reviewLimit) {
    review.details.push({ reasons, ...(reviewId(id) && { id }), ...(phase && { phase }),
      ...(Number.isSafeInteger(seq) && seq > 0 && { seq }), ...(count > 1 && { count }) })
  }
}

function progressText (state) {
  if (!state) return '未返回状态'
  const parts = [`状态=${state.status || 'unknown'}`]
  if (Number.isFinite(state.processed)) parts.push(`已处理=${state.processed}`)
  if (Number.isFinite(state.verified)) parts.push(`已校验=${state.verified}`)
  if (Number.isFinite(state.conflicts) && state.conflicts) parts.push(`冲突=${state.conflicts}`)
  if (state.unconfirmed) parts.push(`无法区分旧版漏迁和主动删除，已保留旧档=${state.unconfirmed}`)
  if (state.phase && state.phase !== 'done') parts.push(`阶段=${state.phase}`)
  if (state.lastError) parts.push(`错误=${String(state.lastError).slice(0, 120)}`)
  return parts.join('，')
}

async function moduleProgress (store, key, scope) {
  if (key === 'errors') return store.legacyProgress(scope)
  const db = key === 'users' ? store._diskHistory?.() || store._db?.db : store._db?.db
  if (key === 'full') {
    const saved = store.meta?.legacyGroups?.[scope]
    return store.needsLegacyReview?.(saved) ? { ...saved, status: 'waiting', reviewOnly: true } : saved
  }
  if (key === 'groups' && !db) {
    const saved = store._legacyGroups?.[scope]
    if (saved?.status === 'completed' && await store.needsLegacySupplement?.(scope, saved)) return { ...saved, status: 'waiting' }
    return saved
  }
  if (key === 'chat' && !db) return readProgress({ get: name => store._data?.[name] }, `legacy-chat:${scope}`)
  if (key === 'invite' || key === 'welcome') {
    const marker = `meta:legacy-${key === 'invite' ? 'invites' : 'welcome'}:${encodeURIComponent(scope)}`
    const saved = db?.get ? await db.get(marker) : key === 'invite' ? store._data?.[marker] : store._data?.legacyOwners?.[scope]
    // v1 did not include complaints. Both the scheduler and the store must
    // allow that upgrade, including after an interrupted retry.
    if (key === 'welcome' && saved?.status === 'completed' && !(saved.version >= 2)) return { ...saved, status: 'waiting' }
    return saved
  }
  if (db?.get) return readProgress(db, `legacy-${key}:${scope}`)
}

function accountGroups (accounts) {
  const results = new Map(), apps = new Map()
  for (const { selfId, appid } of accounts) {
    if (!apps.has(selfId)) apps.set(selfId, new Set())
    apps.get(selfId).add(appid)
  }
  return { results, apps }
}

// A scoped list, including an explicitly empty one, wins over old YAML.
// Keep the source intact. Publish the setting before accepting group events.
async function inheritIcebreaker (config, save, id, scope, sep) {
  const entries = source => source?.icebreaker?.bots?.[id]
  const needed = ib => Array.isArray(ib?.disabledGroups) && ib.disabledGroups.length && !Object.hasOwn(ib.disabledGroupsByScope || {}, scope)
  if (!needed(entries(config))) return
  await save.stage(snapshot => {
    const ib = entries(snapshot)
    if (!needed(ib)) return
    const prefix = id + sep
    const groups = new Set()
    for (const value of ib.disabledGroups) {
      if (typeof value !== 'string') continue
      const group = value.startsWith(prefix) && !/^[a-f\d]{32}$/i.test(value) ? value.slice(prefix.length) : value
      if (/^[a-f\d]{32}$/i.test(group) || (/^[\w-]+$/.test(group) && !/[a-f\d]{32}/i.test(group))) groups.add(group)
    }
    ib.disabledGroupsByScope = { ...ib.disabledGroupsByScope, [scope]: [...groups] }
    return ib.disabledGroupsByScope
  }, patch => { if (patch) entries(config).disabledGroupsByScope = patch })
}

export async function prepareLegacyAccounts ({ accounts, environment, stores, root, data, report, config, saveConfig, sep = ':' }) {
  const { results, apps } = accountGroups(accounts)
  for (const [id, appids] of apps) {
    const result = { confirmed: false, modules: {} }
    results.set(id, result)
    try {
      const sandbox = environment(id)
      if (sandbox !== false) {
        result.reason = sandbox ? '沙箱环境' : '环境未确认'
        continue
      }
      const scope = JSON.stringify([id, [...appids][0], false])
      if (appids.size !== 1 || !/^\d+$/.test(id) || !productionScope(id, scope) || !await claim(root, data, id, scope, stores)) {
        result.reason = '存在其他账号或环境记录，保留旧档'
        continue
      }
      await inheritIcebreaker(config, saveConfig, id, scope, sep)
      Object.assign(result, { confirmed: true, scope })
    } catch (error) {
      result.reason = '归属核对失败，重启后重试'
      result.failed = true
      report(id, 'scope', error)
    }
  }
  return results
}

export async function migrateLegacyAccounts (options) {
  const { stores, report, log, onProgress, prepared, runtime } = options
  const results = prepared || await prepareLegacyAccounts(options)
  // Populate all accounts before beginning a potentially long module.
  for (const [id, result] of results) {
    if (!result.confirmed) continue
    for (const [key, store] of Object.entries(stores)) {
      let saved
      try { saved = await moduleProgress(store, key, result.scope) } catch { /* retry under the store lock */ }
      const prior = result.modules[key]
      const latest = saved || prior || {}
      result.modules[key] = latest.status === 'completed' ? latest : { ...latest, status: 'waiting' }
    }
    try { onProgress?.(id, result) } catch {}
  }
  for (const [id, result] of results) {
    const publish = () => { try { onProgress?.(id, result) } catch {} }
    publish()
    const info = (message, extra) => {
      try { log?.(id, `[旧版数据迁移] ${message}`, extra) } catch {}
    }
    if (!result.confirmed) continue
    try {
      const scope = result.scope
      const pending = Object.entries(stores).filter(([key]) => result.modules[key].status !== 'completed')
      if (!pending.length) continue
      await runtime?.gate()
      info(`开始迁移，已确认正式环境，待处理模块=${pending.length}`)
      for (const [key, store] of pending) {
        const name = moduleNames[key] || key
        await runtime?.gate()
        const prior = result.modules[key]
        info(`开始${name}${prior.processed ? `，上次已处理=${prior.processed}` : ''}`)
        const started = Date.now()
        result.modules[key] = { processed: 0, verified: 0, ...prior, status: 'running', startedAt: started, rate: 0, etaMs: 0 }
        publish()
        try {
          const state = runtime ? await store.migrateLegacy(id, scope, runtime) : await store.migrateLegacy(id, scope)
          if (state?.status !== 'completed') {
            result.modules[key] = { ...result.modules[key], ...state }
            throw Error(state?.lastError || '迁移未完成')
          }
          const full = key === 'full' && store.meta?.legacyGroups?.[scope]
          result.modules[key] = { ...state, ...(full?.version === 2 && { version: 2, review: full.review, reviewedV1: full.reviewedV1 }), total: state.processed ?? state.total }
          publish()
          info(`${name}迁移完成，${progressText(state)}，耗时=${Date.now() - started}ms`)
        } catch (error) {
          const lastError = String(error?.code || error?.message || error).slice(0, 160)
          result.modules[key] = { ...result.modules[key], status: 'failed', lastError, rate: 0, etaMs: 0 }
          publish()
          info(`${name}迁移失败，${lastError}`)
          report(id, key, error)
          if (runtime && /ENOSPC|磁盘空间不足|SQLITE_FULL|database or disk is full/i.test(lastError)) {
            runtime.outOfSpace()
            info('磁盘空间不足，已停止后台迁移，腾出空间后使用 #QQBot数据迁移继续')
            return results
          }
        }
      }
      const failed = Object.values(result.modules).filter(state => state?.status === 'failed').length
      publish()
      info(failed ? `迁移结束，失败模块=${failed}` : '迁移结束，全部模块完成')
    } catch (error) {
      result.failed = true
      result.reason = '后台迁移调度失败'
      report(id, 'scope', error)
    }
  }
  return results
}
