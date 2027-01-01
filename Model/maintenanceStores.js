import { closeAllContactMaps } from './contactMaps.js'
import { viewers } from './viewerStore.js'

// The caller has stopped dispatch, session writes and business jobs. Keep the
// receipt stores open until the last consumer of each one has drained.
export async function closeMaintenanceStores ({ stores, bots, wsStore, callStatsStore, errorLogStore,
  media, announcements, proactive, members, configSave, flushCounting, progress }) {
  const { userManageStore, activeStore, chatStore, advancedWelcomeStore, groupInfoStore,
    inviteStore, fullMessageStore, joinRequestStore } = stores
  const runtimes = [...new Set(bots)]
  const phase = label => progress?.(label)
  const check = async result => {
    if (await result === false) throw Error('维护期间存储操作未完成')
  }
  const close = async (store, flush = false) => {
    store._maintenanceClosing = true
    if (flush) await check(store.flush())
    await check(store.close())
    // Cover late callbacks even while subsequent stores are still closing.
    store._maintenanceClosed = true
  }
  const flushAndClose = store => close(store, true)

  await phase('保存群成员变动和入站统计')
  for (const bot of runtimes) {
    bot.dauReady = false
    await bot._cancelDauRetry?.()
  }
  await check(members.flush({ maintenance: true }))
  const inbound = userManageStore.inboundStatistics
  if (inbound) {
    try { await check(inbound.flush({ maintenance: true })) } finally { await check(inbound.stop()) }
  }
  await check(flushCounting({ maintenance: true }))

  await phase('保存调用统计、互动统计和 DAU 归档')
  for (const bot of runtimes) {
    await check(bot._callStats?.flush())
    await check(bot._interactionStats?.flush({ maintenance: true }))
    if (bot.dau) await close(bot.dau)
  }
  // CallStatsStore borrows its Level handle from wsStore, including for
  // accounts that no longer have a runtime. Do not close that handle twice.
  await check(callStatsStore.flush())
  if (callStatsStore.incomplete?.size) throw Error('调用统计缺失标记未保存')
  callStatsStore._maintenanceClosed = true

  await phase('停止群公告、群主动和媒体存储')
  await close(announcements)
  await flushAndClose(proactive)
  await close(media)

  await phase('保存群资料、邀请召回和加群申请')
  await flushAndClose(groupInfoStore)
  await flushAndClose(inviteStore)
  await flushAndClose(joinRequestStore)

  await phase('保存全量消息、活跃度和群排行')
  for (const store of [fullMessageStore, activeStore, chatStore]) {
    await flushAndClose(store)
  }

  await phase('关闭历史记录、用户资料、高级群欢迎和联系人数据库')
  await flushAndClose(userManageStore)
  await flushAndClose(advancedWelcomeStore)
  for (const bot of runtimes) {
    if (bot.closeContactMaps) await check(bot.closeContactMaps())
    else {
      for (const db of new Set([bot.fl?.db, bot.gl?.db, bot.gml?.db])) if (db) await check(db.close())
    }
  }
  await closeAllContactMaps()

  await phase('关闭 WS、错误日志和配置写入队列')
  await close(wsStore)
  await flushAndClose(errorLogStore)
  await viewers.flush()
  await check(configSave.flush())
}
