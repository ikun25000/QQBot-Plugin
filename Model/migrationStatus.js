import { readProgress } from './dataMigration.js'
import { migrationProgressText, reviewStatus, verifiedCount } from './legacyMigrationWorker.js'
import { reviewId } from './legacyScope.js'

export async function migrationStatus (bot, active, calls, legacyOverride, worker) {
  const tracker = bot._interactionStats
  const scope = tracker?.scope || bot.dau?.accountScope
  const lines = ['数据迁移状态']
  async function describe (label, handle, id, saved) {
    try {
      const db = await handle
      if (!db && !saved) { lines.push(`${label} · 未打开`); return }
      const state = saved || await readProgress(db, id)
      if (!state) { lines.push(`${label} · 待检查`); return }
      const status = reviewStatus(state, saved && worker)
      const fullReview = label === '全量群' && (state.reviewOnly || state.reviewedV1 || state.unconfirmed)
      if (state.status === 'waiting' && (!state.processed || fullReview)) { lines.push(`${label}${fullReview ? ' v2 复核' : ''} · ${status}`); return }
      const backup = state.backup || state.backupId || state.backups?.length ? ' · 已建立逻辑备份' : ''
      const conflicts = state.conflicts ? ` · 需核对 ${state.conflicts}` : ''
      let count = `已核对 ${verifiedCount(state) ?? '未知'}/${state.processed ?? '未知'}${label === '旧版 DAU' ? ' 天' : ''}`
      if (state.status === 'completed' && state.processed === 0 && !state.conflicts) count = '未发现待转换记录'
      if (saved && state.status === 'running') count = migrationProgressText(worker?.paused || worker?.waitingForMessages ? { ...state, rate: 0, etaMs: 0 } : state)
      lines.push(`${label} v${fullReview ? '2 复核' : state.version ?? 1} · ${status} · ${count}${conflicts}${backup}`)
      if (state.imported != null && label === '旧版错误日志') lines.push(`日志补入 ${state.imported} 条，超出留存范围 ${state.excluded || 0} 条`)
      if (state.redisChecked === false) lines.push('旧 Redis 尚未核对，恢复连接后重启补查')
      if (label === '全量群' && state.unconfirmed) lines.push(`旧版有 ${state.unconfirmed} 条无法区分漏迁和主动删除，已保留旧档，未写入当前名单。`)
      if (label === '全量群' && state.conflictKeys?.length) {
        const keys = state.conflictKeys.slice(0, 3).filter(reviewId)
        if (keys.length) lines.push(`旧档待核对 ${keys.join('、')}${state.conflictKeys.length > 3 ? ' 等' : ''}`)
      }
      if (state.status === 'failed') {
        const fix = /ENOSPC|磁盘空间不足|SQLITE_FULL|database or disk is full/i.test(state.lastError) ? '磁盘空间不足，请腾出空间' : '请检查存储和启动日志'
        lines.push(fix + (saved ? '，恢复后发送 #QQBot数据迁移继续' : '，恢复后重启'))
      }
      const c = state.coverage
      if (c && state.status === 'completed') lines.push(`严格统计恢复 ${c.recovered} 天，混合口径 ${c.mixed} 天，依据不足 ${c.unavailable} 天`)
    } catch { lines.push(`${label} · 暂时无法读取`) }
  }
  if (bot.dau?.dauDB === 'redis') lines.push('DAU · 使用 Redis，保留原生统计集合')
  else await describe('DAU', bot.dau?.db?.db, 'dau')
  await describe('接口调用', scope && calls?.db, `calls:${scope}`)
  await describe('群活跃', active?._db?.db, 'active-v1')
  await describe('互动历史', tracker?.store?.databases?.get('interactionStats'), `interaction:${scope}`)
  const legacy = legacyOverride || bot.dau?.legacyMigration
  if (legacy?.confirmed && legacy.scope === scope) {
    const labels = { users: '成员及历史', chat: '发言及排行', active: '累计活跃', full: '全量群', groups: '群资料', invite: '邀请', welcome: '群欢迎' }
    if (legacy.modules.errors) labels.errors = '旧版错误日志'
    const rows = Object.keys(labels).map(key => legacy.modules[key] || { status: 'waiting' })
    const done = rows.filter(row => row.status === 'completed').length
    lines.push(`旧版正式账号补迁移 · 已完成 ${done}/${rows.length} 个模块`)
    if (worker?.diskFull) lines.push('磁盘空间不足，后台迁移已停止')
    else if (worker?.paused) lines.push(worker.status === 'paused' ? '后台迁移已暂停' : '等待当前批次结束后暂停')
    else if (worker?.waitingForMessages) lines.push('后台迁移等待消息积压回落，稍后自动继续')
    // A phase total can count dialogs, scanned keys or just one table. It is
    // never a denominator for the cumulative verified record count.
    if (done === rows.length && rows.every(row => verifiedCount(row) !== undefined)) {
      const total = rows.reduce((sum, row) => sum + row.processed, 0)
      const count = rows.reduce((sum, row) => sum + verifiedCount(row), 0)
      if (total) {
        const percent = count === total ? 100 : Math.floor(count * 10000 / total) / 100
        lines.push(`总体核对进度 ${percent}%（${count}/${total} 条，不含独立 DAU）`)
      }
    }
    for (const [i, label] of Object.values(labels).entries()) {
      await describe(label, null, null, rows[i])
    }
    await describe('旧版 DAU', bot.dau?._scopeDb?.db, `legacy-dau:${scope}`)
    lines.push('账号主人私聊发送 #QQBot迁移核对 查看原因和留存明细。')
  } else lines.push(`旧版补迁移 · ${legacy?.reason || '尚未核对账号，重启后检查'}`)
  return lines.join('\n')
}
