import { InteractionStats } from './interactionStats.js'

// Older store adapters only expose the paged query and the contact stream.
function * cancellationRows (users, id, scope) {
  if (users.activeCancels) return yield * users.activeCancels(id, scope, { requireVerified: true })
  for (let page = 1; ; page++) {
    const { list, pageCount } = users.listCancels(id, page, 100, scope)
    yield * list
    if (page >= pageCount) return
  }
}

async function friendCount (users, id, scope) {
  if (users.friendCount) return users.friendCount(id, scope)
  let total = 0
  for await (const row of users.friendContacts(id, scope)) if (row.friend === true) total++
  return total
}

export function createStatsApi (bot, { checkAccount, overview, calls, tracker }) {
  const guarded = read => async (options = {}) => {
    const stale = () => ({ ok: false, code: 'STALE_ACCOUNT', message: '机器人账号或环境已变更，请重新获取操作对象' })
    try { checkAccount() } catch { return stale() }
    if (!options || typeof options !== 'object' || Array.isArray(options)) return { ok: false, code: 'INVALID_OPTIONS', message: '请使用对象传入查询参数' }
    try {
      const result = await read(bot, { ...options })
      try { checkAccount() } catch { return stale() }
      return structuredClone(result)
    } catch {
      return { ok: false, code: 'STATS_UNAVAILABLE', message: '统计读取失败，无法确认数据是否完整' }
    }
  }
  return Object.freeze({
    getOverview: guarded(overview), getCalls: guarded(calls),
    getUserYear: guarded((bot, params) => tracker.year(bot, params, true)),
    getBotYear: guarded((bot, params) => tracker.year(bot, params, false))
  })
}

export function installStats (bot, { scope, checkAccount, store, users, annual, onError, calls, overview, lookupAudit }) {
  const id = bot.uin
  const tracker = new InteractionStats({ scope, store, annual, onError, lookupAudit,
    enabled: () => ['level', 'redis'].includes(bot.dau?.dauDB),
    cancellation: openid => users.getCancel(id, openid, scope),
    async contacts () {
      const friends = await friendCount(users, id, scope)
      checkAccount()
      return { user_total: bot.fl.size, group_total: bot.gl.size, friend_total: friends }
    }
  })
  let api, generation, socket
  Object.defineProperty(bot, 'stats', { enumerable: true, get () {
    const currentSocket = bot.sdk?._sessionLifecycle?.readySocket
    if (!api || generation !== bot.connectionGeneration || socket !== currentSocket) {
      const epoch = generation = bot.connectionGeneration
      socket = currentSocket
      api = createStatsApi(bot, { overview, calls, tracker, checkAccount () {
        checkAccount()
        if (epoch !== bot.connectionGeneration || currentSocket !== bot.sdk?._sessionLifecycle?.readySocket) throw Error('连接已变更')
      } })
    }
    return api
  } })
  Object.defineProperty(bot, '_interactionStats', { value: tracker })
  const removed = new Map()
  bot._checkpointStats = async () => {
    try {
      checkAccount()
      const current = bot.sdk?._sessionLifecycle?.readySocket, revision = bot.readOnlyRevision
      const ready = () => !!current && current === bot.sdk?._sessionLifecycle?.readySocket &&
        !bot.readOnlyMode && !bot.disabledRuntime && revision === bot.readOnlyRevision && (current.readyState == null || current.readyState === 1)
      const connected = ready(), enabled = annual()
      await users.reconcileCancellationList(id, scope)
      let visited = 0
      for (const row of cancellationRows(users, id, scope)) {
        if (row.cancel_at <= Date.now() && removed.get(row.openid) !== row.cancel_at) {
          checkAccount()
          await tracker.erase(row.openid, row.cancel_at)
          removed.set(row.openid, row.cancel_at)
        }
        if (++visited % 100 === 0) {
          await new Promise(resolve => setImmediate(resolve))
          checkAccount()
        }
      }
      checkAccount()
      await tracker.checkpoint(() => connected && ready(), enabled)
    } catch (error) { onError(error) }
  }
}
