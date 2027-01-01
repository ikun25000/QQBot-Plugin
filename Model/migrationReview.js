import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { commandInput } from './commandInput.js'
import { readProgress } from './dataMigration.js'
import { productionScope, reviewId, reviewLimit } from './legacyScope.js'
import { migrationProgressText, phases, reviewStatus, verifiedCount } from './legacyMigrationWorker.js'

const command = '#QQBot迁移核对'
const modules = { 成员及历史: 'users', 全量群: 'full', 群欢迎: 'welcome', DAU: 'dau' }
const pageSize = 5
const labels = {
  aliases: '旧档同一对象多条合并', existing: '当前账号已有记录', removed: '已有移除标记',
  duplicateMessage: '同方向消息 ID 重复', historySkipped: '未写入历史，具体原因未记录',
  cleared: '有清空或停记保护标记', removedRecord: '已有删除标记', afterCopy: '迁移后记录缺失，未恢复',
  differentRecord: '现用群记录不同', recordStartTimes: '记录开始时间不同', botNicknames: '机器人昵称不同',
  memberNicknames: '成员昵称记录不同', blackGroups: '群黑名单记录不同', removedBlackGroup: '群黑名单已移除',
  unconfirmed: '无法区分漏迁和主动删除', members: '已有进退群统计', delivery: '已有发送或活跃记录',
  mixedActivity: '活跃数据混有其他账号', sends: '发送记录不同', failures: '已有发送失败记录', sendWindow: '发送时间窗口不一致',
  complaints: '投诉或撤回记录冲突', switch: '欢迎开关配置冲突', complaintBlack: '已有投诉黑名单记录', changedGroup: '核对期间群数据已变更',
  scoped: 'scoped（现用账号已有数据）', future: '日期在未来', time: '月档缺少日期', duplicate: '同日月档内容不同',
  'level/redis': 'Level 和 Redis 同日都有记录', 'month/daily': '月档与日表收发数不同', incomplete: '活跃明细不足',
  unknown: '历史原因未记录'
}
const occupied = { pending: '待归档', archive: '已有月档', receipt: '已有发送回执', groups: '已有群变动', daily: '已有日表或明细', activity: '已有活跃成员' }
const fields = { user: '用户', user_full: '全量用户', user_at: '@用户', group: '群', group_full: '全量群', group_at: '@群' }
const number = n => Number.isSafeInteger(n) && n >= 0 ? n : 0
const label = code => Object.hasOwn(labels, code) ? labels[code] : labels.unknown
const button = (text, callback) => ({ text, callback })

function render (lines, rows, raw) {
  rows.push([button('返回迁移菜单', '#QQBot数据迁移菜单')])
  for (const row of rows) lines.push(row.map(({ callback, text }) => commandInput(callback, text, raw)).join('  '))
  return { text: lines.join('\n'), rows }
}

function statusLine (kind, state, worker) {
  if (!state) return `${kind} · 待检查`
  if (state.unavailable) return `${kind} · 暂时无法读取`
  const review = kind === '全量群' && (state.reviewOnly || state.reviewedV1 || state.unconfirmed)
  const version = review ? ' v2 复核' : number(state.version) ? ` v${state.version}` : ''
  const parts = [kind + version, reviewStatus(state, worker)]
  if (state.status === 'waiting') return parts.join(' · ')
  if (state.status === 'running' && kind !== 'DAU') {
    parts.push(migrationProgressText(worker?.paused || worker?.waitingForMessages ? { ...state, rate: 0, etaMs: 0 } : state))
  }
  if (verifiedCount(state) !== undefined) parts.push(`已核对 ${verifiedCount(state)}/${state.processed}${kind === 'DAU' ? ' 天' : ' 条'}`)
  if (state.conflicts != null) parts.push(`需核对 ${number(state.conflicts)} 项`)
  if (state.unconfirmed) parts.push(`未确认 ${number(state.unconfirmed)} 条`)
  return parts.join(' · ')
}

function reasons (counts) {
  return Object.entries(counts).filter(([, count]) => number(count)).map(([code, count]) => `${label(code)} ${count}`).join('、')
}

function moduleDetails (kind, state, lines) {
  const review = state.review
  const counts = { ...review?.counts }
  const details = Array.isArray(review?.details) ? review.details.slice(0, reviewLimit) : []
  let known = number(review?.recorded)
  if (kind === '全量群') {
    if (state.reviewOnly || state.reviewedV1 || state.unconfirmed) lines.push('v2 复核只检查旧群记录是否仍在名单中，不回填缺项。')
    if (state.unconfirmed) {
      lines.push(`有 ${number(state.unconfirmed)} 条无法区分漏迁和主动删除，保留旧档，未写入当前名单。`)
      if (!review) {
        counts.unconfirmed = known = number(state.unconfirmed)
        if (Array.isArray(state.conflictKeys)) {
          for (const id of state.conflictKeys.slice(0, reviewLimit)) details.push({ id, reasons: ['unconfirmed'] })
        }
      }
    }
  }
  if (kind === '群欢迎' && state.conflicts) lines.push('群欢迎按冲突记录计数，同一条可能涉及多项配置或统计。已保留现用设置。')
  if (number(state.conflicts) > known) counts.unknown = number(counts.unknown) + state.conflicts - known
  const summary = reasons(counts)
  if (summary) lines.push(`原因分类 · ${summary}`)
  return details.map(item => {
    const phase = Object.hasOwn(phases, item?.phase) ? phases[item.phase] : ''
    const codes = Array.isArray(item?.reasons) ? item.reasons.slice(0, 9).map(label) : []
    const target = reviewId(item?.id)
    return [phase, target, number(item?.seq) && `序号 ${item.seq}`, codes.join('、') || labels.unknown,
      number(item?.count) > 1 && `${item.count} 条`].filter(Boolean).join(' · ')
  })
}

// A v2 row may have only a conflict flag. Inspect the already loaded group
// objects without opening databases or treating today's switch as the cause.
async function welcomeDetails (store, id, scope, state, lines, start) {
  const journal = moduleDetails('群欢迎', state, lines)
  const items = journal.slice(start, start + pageSize)
  const details = state.review?.details || []
  const seen = new Set(details.filter(row => !row.reasons?.includes('complaintBlack')).map(row => row.id))
  const switchName = value => value === true ? '关闭' : value === false ? '开启' : '未知'
  const compare = row => {
    if (store.isGroupChangeUnconfirmed?.(id, row.group_openid)) return '当前开关待确认'
    const active = store.getGroupSwitch?.(row, scope)
    return `未分环境开关 ${switchName(row.disabled)} · 当前 ${switchName(active?.disabled)}`
  }
  let total = journal.length
  if (!store || !state.conflicts || state.status !== 'completed') return { items, total }
  for (const [i, text] of items.entries()) {
    const detail = details[start + i]
    if (!reviewId(detail?.id) || detail.reasons?.includes('complaintBlack')) continue
    const row = store.getGroup?.(id, detail.id)
    if (row?.legacy_owner === scope && row.legacy_conflict) items[i] = `${text}\n${compare(row)}`
  }
  if (state.conflicts > total) {
    let visited = 0
    for (const key in store._data?.groups) {
      if (++visited % 512 === 0) await yieldLoop()
      const row = store._data.groups[key]
      const group = reviewId(row?.group_openid)
      if (!group || seen.has(group) || !row.legacy_conflict || row.legacy_owner !== scope ||
          String(row.self_id) !== id || key !== store._groupKey(id, group) || row.account_scope) continue
      if (total >= start && items.length < pageSize) {
        const codes = Array.isArray(row.legacy_conflict_reasons) ? row.legacy_conflict_reasons.map(label).join('、') : ''
        items.push(`${group} · ${codes || labels.unknown}\n${compare(row)}`)
      }
      if (++total >= state.conflicts) break
    }
  }
  if (total) lines.push('开关来自现存记录，可能已变化。开关差异不能证明当时的冲突原因。')
  return { items, total }
}

function parseDauKey (key) {
  if (typeof key !== 'string') return { code: 'unknown' }
  const month = /^(\d{4}-\d\d\.json#\d{1,10}):time$/.exec(key)
  if (month) return { code: 'time', date: month[1] }
  const match = /^(\d{4}-\d\d-\d\d):(?:(scoped|future|duplicate|month\/daily|level\/redis)|((?:user|group)(?:_full|_at)?)_count:incomplete)$/.exec(key)
  return match ? { date: match[1], code: match[2] || 'incomplete', field: fields[match[3]] } : { code: 'unknown' }
}

function metrics (row) {
  const parts = []
  for (const [name, title] of [['receive_msg_count', '收'], ['send_msg_count', '发'], ['user_count', '用户'], ['group_count', '群']]) {
    if (Number.isSafeInteger(row?.[name]) && row[name] >= 0) parts.push(title + row[name])
  }
  return parts.join(' ')
}

// Pre-sample journals can still be compared with an explicitly dated row in
// the old monthly archive. Do not enumerate files, open old databases or
// infer a date from a row's offset. The cache lives for this page only.
async function monthlyTotals (id, day, cache) {
  const month = day.slice(0, 7)
  if (!cache.has(month)) {
    cache.set(month, [])
    try {
      const file = await open(join(process.cwd(), 'data', 'QQBotDAU', id, month + '.json'), 'r')
      try {
        const info = await file.stat()
        if (info.isFile() && info.size <= 2 * 1024 * 1024) {
          const rows = JSON.parse(await file.readFile('utf8'))
          if (Array.isArray(rows)) cache.set(month, rows)
        }
      } finally { await file.close() }
    } catch { /* The source may have been retired since migration. */ }
  }
  const rows = cache.get(month).filter(row => typeof row?.time === 'string' && row.time.slice(0, 10) === day)
  return rows.length === 1 ? metrics(rows[0]) : ''
}

async function compareDay (dau, day, sample, cache) {
  const parts = []
  if (Object.hasOwn(occupied, sample?.reason)) parts.push(occupied[sample.reason])
  const before = parts.length
  for (const [source, title] of [['month', '旧月档'], ['level', '旧 Level'], ['redis', '旧 Redis']]) {
    const value = metrics(sample?.[source])
    if (value) parts.push(`${title} ${value}`)
  }
  if (parts.length === before) {
    const old = dau.legacyScopeConfirmed === true && /^\d+$/.test(dau.self_id) && await monthlyTotals(String(dau.self_id), day, cache)
    parts.push(old ? `现存旧月档 ${old}` : '旧值未记录或不可读')
  }
  try {
    const current = day === dau.today ? dau.stats : dau.getArchivedStats?.(day, { recovering: true })
    const row = current ?? (dau.dauDB === 'level' ? await dau._scopeDb.db.get(`dau_stats:${day}`) : null)
    const value = metrics(row)
    parts.push(value ? `当前 ${value}` : '当前值不可用')
  } catch { parts.push('当前值不可用') }
  return parts.join(' · ')
}

async function dauDetails (dau, state, lines, start) {
  const keys = Array.isArray(state.conflictKeys) ? state.conflictKeys : []
  const counts = {}
  for (const key of keys) {
    const { code } = parseDauKey(key)
    counts[code] = (counts[code] || 0) + 1
  }
  if (state.conflicts > keys.length) counts.unknown = (counts.unknown || 0) + state.conflicts - keys.length
  if (keys.length || state.conflicts) lines.push(`原因分类 · ${reasons(counts)}。同日可有多项。`)
  if (counts.scoped) lines.push('scoped 表示迁移时现用账号已有数据、回执或待归档记录，保留现用数据，跳过整日，不覆盖、不相加。对照仅列可读数值，当前值可能已变化。')
  if (state.redisChecked === false) lines.push('旧 Redis 尚未核对。')
  const page = [], cache = new Map()
  for (const key of keys.slice(start, start + pageSize)) {
    const { code, date, field } = parseDauKey(key)
    let text = [date, field, label(code)].filter(Boolean).join(' · ')
    if (code === 'scoped') text += '\n' + await compareDay(dau, date, state.scopedSamples?.[date], cache)
    page.push(text)
  }
  return { page, total: keys.length }
}

// The command handler restricts both messages and callbacks to the account
// owner's private chat. Recheck account scope before reading any journal.
export async function migrationReview ({ bot, legacy, worker, welcome, kind = '', page = 1, raw = true }) {
  if (typeof page === 'string' && /^\d+$/.test(page)) page = Number(page)
  if (typeof kind !== 'string' || (kind && !Object.hasOwn(modules, kind)) || !Number.isSafeInteger(page) || page < 1 ||
      !Number.isSafeInteger(page * pageSize) || (!kind && page !== 1)) {
    return render([`用法 ${command} [成员及历史/全量群/群欢迎/DAU] [正整数页码]`], [], raw)
  }
  const dau = bot?.dau, scope = bot?._interactionStats?.scope || dau?.accountScope
  let id
  try { id = JSON.parse(scope)[0] } catch {}
  worker = worker?.snapshot?.() || worker
  legacy ||= worker?.accounts?.get(id) || dau?.legacyMigration
  if (legacy?.confirmed !== true || legacy.scope !== scope || !/^\d+$/.test(id) || !productionScope(id, scope) ||
      (bot?.self_id != null && String(bot.self_id) !== id) || (dau?.accountScope && dau.accountScope !== scope) ||
      (dau?.self_id != null && String(dau.self_id) !== id)) {
    return render(['当前正式账号归属未确认，无法查看迁移核对记录。'], [], raw)
  }
  const states = { ...legacy.modules }
  if (!kind || kind === 'DAU') {
    try {
      const db = await dau?._scopeDb?.db
      states.dau = db && dau.accountScope === scope && dau.legacyScopeConfirmed !== false
        ? await readProgress(db, `legacy-dau:${scope}`) : { unavailable: true }
    } catch { states.dau = { unavailable: true } }
  }
  const lines = [`#[${id}] 迁移核对 · 只读 · 账号主人私聊`]
  if (!kind) {
    const buttons = Object.entries(modules).map(([name, key]) => {
      lines.push(statusLine(name, states[key], key === 'dau' ? null : worker))
      return button(name, `${command} ${name} 1`)
    })
    lines.push('需核对项可包含已保留现用数据的记录。请选择类别查看原因和明细。')
    return render(lines, [buttons.slice(0, 2), buttons.slice(2)], raw)
  }
  const state = states[modules[kind]], start = (page - 1) * pageSize
  lines.push(statusLine(kind, state, kind === 'DAU' ? null : worker))
  const rows = []
  if (state && !state.unavailable && state.status !== 'waiting') {
    let items, total
    if (kind === 'DAU') {
      const result = await dauDetails(dau, state, lines, start)
      items = result.page
      total = result.total
    } else if (kind === '群欢迎') {
      const result = await welcomeDetails(welcome, id, scope, state, lines, start)
      items = result.items
      total = result.total
    } else {
      const details = moduleDetails(kind, state, lines)
      items = details.slice(start, start + pageSize)
      total = details.length
    }
    const pages = Math.max(1, Math.ceil(total / pageSize))
    lines.push(`留存明细 ${total} 项 · 第 ${page}/${pages} 页`)
    if (state.conflicts > total) lines.push('部分或全部明细未留存，无法还原未记录的原因。')
    for (const [index, text] of items.entries()) lines.push(`${start + index + 1}. ${text}`)
    if (!items.length) lines.push(page > pages ? '本页暂无记录。' : '暂无留存明细。')
    const nav = []
    if (page > 1) nav.push(button('上一页', `${command} ${kind} ${Math.min(pages, page - 1)}`))
    if (page < pages) nav.push(button('下一页', `${command} ${kind} ${page + 1}`))
    if (nav.length) rows.push(nav)
  }
  rows.push([button('返回核对菜单', command)])
  return render(lines, rows, raw)
}
