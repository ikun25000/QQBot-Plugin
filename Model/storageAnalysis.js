import { constants } from 'node:fs'
import { lstat, open, opendir, statfs } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setImmediate as yieldToIO, setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { compactCopies } from './historyCompact.js'

const TTL = 5 * 60 * 1000
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const PAGE = 8
const TOP = 100
const labels = new Map(Object.entries({
  userManage: '用户管理与历史', active: '群活跃', chat: '群发言与排行', 'scopes-v3': '分环境 DAU',
  interactionStats: '互动统计', 'legacy-owners-v1': '迁移归属',
  groupInfo: '群资料', fullMessage: '全量消息', advancedWelcome: '高级欢迎',
  invite: '邀请与好友', joinRequest: '入群申请', mediaImages: '素材记录', callStats: '接口调用',
  groupProactiveResults: '主动消息', 'group-announcements': '群公告', errorLog: '错误日志',
  wsConfig: '连接配置', wsSession: '会话', 'history-export': '历史导出',
  'announcement-export': '公告导出', 'errorLog-export': '日志导出', dau: '日活'
}))

function fileType (name) {
  if (/\.ldb$/i.test(name)) return 'LDB'
  if (/\.sst$/i.test(name)) return 'SST'
  if (/^\d+\.log$/.test(name)) return 'WAL'
  if (/^MANIFEST-\d+$/.test(name)) return 'MANIFEST'
  if (/^(CURRENT|LOCK)$/.test(name)) return '控制文件'
  if (/^LOG(\.old)?$|\.log$/i.test(name)) return '日志'
  if (/\.jsonl?$/i.test(name)) return 'JSON'
  if (/\.txt$/i.test(name)) return '文本'
  if (/\.(tmp|dbtmp)$/i.test(name)) return '临时文件'
  return '其他'
}

function size (n) {
  if (n == null) return '未知'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return `${i ? n.toFixed(2) : n} ${units[i]}`
}

function percent (n, total) {
  const value = total ? n * 100 / total : 0
  return value > 0 && value < 0.1 ? '<0.1%' : `${value.toFixed(1)}%`
}

const time = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false })
function fresh (at) {
  const age = Date.now() - at
  return age >= 0 && age < TTL
}
const totals = () => ({ files: 0, bytes: 0, allocated: 0, modifiedAt: 0 })

function add (row, file) {
  row.files += file.files ?? 1
  row.bytes += file.bytes
  row.allocated = row.allocated == null || file.allocated == null ? null : row.allocated + file.allocated
  row.modifiedAt = Math.max(row.modifiedAt, file.modifiedAt)
}

// Keep only the largest rows, even when the tree contains millions of entries.
function rank (list, item) {
  if (list.length === TOP && list.at(-1).bytes >= item.bytes) return
  const index = list.findIndex(row => row.bytes < item.bytes)
  if (index === -1) list.push(item)
  else list.splice(index, 0, item)
  if (list.length > TOP) list.pop()
}

function progress () {
  return {
    ...totals(), running: false, startedAt: null, finishedAt: null, directories: 0,
    symlinks: 0, hardLinks: 0, special: 0, changed: 0, errors: 0, waitingForMessages: false
  }
}

async function collect (root, state, busy) {
  const files = [], directories = [], stores = [], types = new Map(), linked = new Set()
  const storeTotal = { ...totals(), count: 0 }
  const loose = { ...totals(), label: '根目录散文件' }
  let unknown = 0, entries = 0, free = null, capacity = null, readable = false

  function skipped (err) {
    if (['ENOENT', 'ENOTDIR', 'ESTALE', 'ELOOP'].includes(err.code)) state.changed++
    else state.errors++
  }

  async function visit (path, group, nested = false) {
    // Attribute only direct files to a Level directory. Child stores have
    // their own totals, while the first-level ranking includes descendants.
    const direct = totals()
    let handle, level = false
    try {
      // Anchor child lookups to the opened directory on Linux, including when
      // a directory is renamed or replaced after lstat during a live scan.
      if (process.platform === 'linux') {
        handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        path = `/proc/self/fd/${handle.fd}`
      }
      const dir = await opendir(path, { bufferSize: 32 })
      if (!group) {
        readable = true
        try {
          const disk = await statfs(path)
          free = disk.bavail * disk.bsize
          capacity = disk.blocks * disk.bsize
        } catch { state.errors++ }
      }
      for await (const entry of dir) {
        if (++entries % 32 === 0) {
          await yieldToIO()
          if (busy()) {
            state.waitingForMessages = true
            await delay(50)
            state.waitingForMessages = false
          }
        }
        const child = join(path, entry.name)
        let stat
        try { stat = await lstat(child, { bigint: true }) } catch (err) { skipped(err); continue }
        if (stat.isSymbolicLink()) { state.symlinks++; continue }
        if (stat.isDirectory()) {
          state.directories++
          const row = group || { ...totals(), label: labels.get(entry.name) || (/^\d{5,20}$/.test(entry.name) ? `旧 DAU · 匿名目录 ${++unknown}` : `匿名目录 ${++unknown}`) }
          await visit(child, row, Boolean(group))
          if (!group) rank(directories, row)
          continue
        }
        if (!stat.isFile()) { state.special++; continue }
        const type = fileType(entry.name)
        if (type === 'LDB' || type === 'SST' || type === 'MANIFEST' || type === 'WAL' || entry.name === 'CURRENT') level = true
        if (stat.nlink > 1n) {
          const id = `${stat.dev}:${stat.ino}`
          if (linked.has(id)) { state.hardLinks++; continue }
          linked.add(id)
        }
        const row = group || loose
        const file = {
          label: `${row.label} · ${type}`, bytes: Number(stat.size),
          allocated: stat.blocks == null ? null : Number(stat.blocks) * 512,
          modifiedAt: Number(stat.mtimeMs)
        }
        if (!types.has(type)) types.set(type, { ...totals(), label: type })
        add(types.get(type), file)
        add(direct, file)
        add(row, file)
        add(state, file)
        rank(files, file)
      }
    } catch (err) { skipped(err) } finally { await handle?.close().catch(skipped) }
    if (level) {
      storeTotal.count++
      add(storeTotal, direct)
      const label = group?.label || '根目录'
      rank(stores, { ...direct, label: nested ? `${label} · 子库 ${storeTotal.count}` : label })
    }
  }

  try {
    const source = root instanceof URL ? fileURLToPath(root) : root
    if (typeof source !== 'string' || !source.trim()) throw new TypeError('缺少存储目录')
    const path = resolve(source)
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) state.symlinks++
    else if (stat.isDirectory()) await visit(path)
    else state.errors++
  } catch (err) { skipped(err) }
  if (loose.files) rank(directories, loose)
  state.finishedAt = Date.now()
  state.running = false
  return {
    ...state, free, capacity, readable, topFiles: files, topDirectories: directories, topStores: stores, storeTotal,
    types: [...types.values()].sort((a, b) => b.bytes - a.bytes)
  }
}

function format (result, kind = '总览', page = 1, reused = false) {
  const r = result, lines = []
  const rows = kind === '目录' ? r.topDirectories : kind === '库' ? r.topStores : kind === '文件' ? r.topFiles : null
  const pageCount = rows ? Math.max(1, Math.ceil(rows.length / PAGE)) : 1
  page = Math.min(pageCount, Math.max(1, Math.trunc(page) || 1))
  const share = row => `${size(row.bytes)} (${percent(row.bytes, r.bytes)})`
  if (!r.readable) lines.push('存储目录不可读、不存在或为符号链接，未统计。')
  else if (rows) {
    const start = (page - 1) * PAGE
    lines.push(`存储${kind}排行 · ${page}/${pageCount} 页（前 ${TOP}）`,
      `${kind === '目录' ? '一级目录含子目录' : kind === '库' ? '按 Level 文件特征识别，限本层文件' : '已隐藏文件名'} · 表观大小（占比）/ 实际占用`)
    rows.slice(start, start + PAGE).forEach((row, i) => {
      const count = kind !== '文件' ? ` · ${row.files} 个文件` : ''
      lines.push(`${start + i + 1}. ${row.label}${count}\n${share(row)} / ${size(row.allocated)}`)
    })
    if (!rows.length) lines.push(`暂无${kind}`)
  } else {
    lines.push('存储总览', `表观大小 ${size(r.bytes)} · 实际占用 ${size(r.allocated)}`,
      `文件 ${r.files} 个 · 目录 ${r.directories} 个`, `磁盘剩余 ${size(r.free)} / ${size(r.capacity)}`)
    if (r.files) {
      lines.push(`最近修改 ${time(r.modifiedAt)}`, '文件类型 · 数量 / 表观大小（占比）')
      for (const row of r.types) lines.push(`${row.label} ${row.files} / ${share(row)}`)
      lines.push('一级目录（含子目录）· 表观大小（占比）/ 实际占用')
      for (const row of r.topDirectories.slice(0, PAGE)) lines.push(`${row.label} ${share(row)} / ${size(row.allocated)}`)
      const stores = r.storeTotal
      lines.push(`各库空间 · 识别到 ${stores.count} 个 Level 库 · ${share(stores)} / ${size(stores.allocated)}`)
      for (const row of r.topStores.slice(0, 3)) lines.push(`${row.label} ${share(row)} / ${size(row.allocated)}`)
      lines.push('库仅计本层文件，前三项与一级目录可能重叠，勿相加。')
    }
  }
  if (r.hardLinks || r.symlinks || r.special) lines.push(`已跳过重复硬链接 ${r.hardLinks}、符号链接 ${r.symlinks}、特殊文件 ${r.special}`)
  if (r.changed || r.errors) lines.push(`扫描期间变化 ${r.changed}、错误 ${r.errors}，统计可能不完整`)
  lines.push(`扫描完成 ${time(r.finishedAt)} · 耗时 ${((r.finishedAt - r.startedAt) / 1000).toFixed(2)} 秒`)
  if (r.readable) {
    const remaining = Math.max(0, Math.min(TTL, TTL - (Date.now() - r.finishedAt)))
    lines.push(`${reused ? '本次复用缓存' : '本次重新扫描'} · 结果缓存 ${TTL / 60000} 分钟，剩余 ${Math.ceil(remaining / 1000)} 秒。发送 #QQBot存储分析 刷新 可重新统计。`)
  }
  return { text: lines.join('\n'), page, pageCount }
}

const history = {
  '用户资料': ['user:'],
  '群资料': ['group:'],
  '群聊记录': [['historyItem:0', 'historyItem:;'], ['history:0', 'history:;']],
  '私聊记录': ['historyItem:user:', 'history:user:'],
  '原始消息': ['historyRaw:'],
  '搜索主索引': ['historySearch:1:'],
  '搜索镜像索引': ['historySearch:check:1:'],
  '搜索文档': ['historySearchDoc:'],
  '群时间线主索引': ['historyGroupTime:'],
  '群时间线镜像索引': ['historyGroupCheck:'],
  '时间与会话索引': ['historyTime:', 'historyScopeSeq:', 'historyReceivedGroup:', 'historyAlias:', 'historyHead:', 'historySeq:'],
  '回执与待发送': ['historyReceipt:', 'historyOutboundReceipt:', 'historyOutboundPending:', 'historyLegacyOutbound:'],
  '删除与审计': ['historyAudit:', 'historyDeleteRequest:', 'historyDeleteBoundary:']
}

const noCost = '历史每万条成本：数据不足，需可靠的全库历史条数和完整的历史空间估算。'

function historyCost (rows, total, historyCount) {
  // Only accept an explicitly verified global count from the same provider.
  // Search progress, sequence numbers and loaded conversation heads are partial.
  const count = historyCount?.count
  const bytes = total - rows.get('用户资料') - rows.get('群资料')
  if (historyCount?.reliable !== true || !Number.isSafeInteger(count) || count <= 0 || !(bytes > 0)) return
  return `历史每万条成本约 ${size(Math.round(bytes * 10000 / count))}（共 ${count} 条，含索引等，不含用户及群资料）`
}

async function measure (kind, databases, busy) {
  const isHistory = kind === '历史'
  const title = isHistory ? '发言历史' : '迁移备份'
  const rows = new Map(), seen = new Set()
  let total = 0, failed = 0, skipped = 0
  const dbs = await databases(kind)
  const entries = isHistory ? [['userManage', dbs?.userManage]] : Object.entries(dbs || {})
  for (const [name, db] of entries) {
    if (name === 'historyCount' || seen.has(db)) continue
    if (db?.status !== 'open' || typeof db.approximateSize !== 'function') { skipped++; continue }
    seen.add(db)
    const groups = isHistory ? { ...history, ...(dbs.compact && { '紧凑主索引': [compactCopies[0]], '紧凑镜像索引': [compactCopies[1]] }) }
      : { [labels.get(name.split(':')[0]) || '其他已打开库']: ['migration-copy:v1:'] }
    for (const [label, prefixes] of Object.entries(groups)) {
      for (const bounds of prefixes) {
        await yieldToIO()
        if (busy()) await delay(50)
        try {
          // Group dialog keys start with a numeric QQ, private dialogs with
          // 'user:'. Do not count the private portion a second time.
          if (db.status !== 'open') { failed++; continue }
          const [start, end] = Array.isArray(bounds) ? bounds : [bounds, bounds.slice(0, -1) + ';']
          const bytes = await db.approximateSize(start, end)
          if (!Number.isFinite(bytes) || bytes < 0) { failed++; continue }
          rows.set(label, (rows.get(label) || 0) + bytes)
          total += bytes
        } catch { failed++ }
      }
    }
  }
  if (!rows.size) return { text: `${title}空间暂无法估算，请确认相关 Level 库已打开且支持估算。` }
  const lines = [`${title}空间估算 · 约 ${size(total)}`]
  for (const [label, bytes] of [...rows].sort((a, b) => b[1] - a[1])) {
    lines.push(`${label} ${size(bytes)} (${percent(bytes, total)})`)
  }
  if (skipped || failed) lines.push(`跳过 ${skipped} 个库，${failed} 个范围估算失败，仅含成功部分。`)
  const complete = !skipped && !failed
  const cost = isHistory && complete && historyCost(rows, total, dbs.historyCount)
  const indexBytes = isHistory && complete ? rows.get('搜索主索引') + rows.get('搜索镜像索引') + (rows.get('紧凑主索引') || 0) + (rows.get('紧凑镜像索引') || 0) : undefined
  if (isHistory && complete && rows.get('原始消息') > 0) {
    lines.push(`搜索索引合计 ${size(indexBytes)}，约为原始消息的 ${(indexBytes / rows.get('原始消息')).toFixed(2)} 倍。`)
  }
  if (isHistory) lines.push(cost || noCost, '镜像索引用于校验。仅合计所列范围，含资料，不含搜索构建状态等元数据。')
  lines.push(`仅统计已打开的 Level 库 · ${time(Date.now())}`, '按键范围估算，受压缩与落盘进度影响，零值也可能有数据，不能视为可释放空间。')
  return { text: lines.join('\n'), complete, cost, indexBytes }
}

function change (now, before) {
  if (now == null || before == null) return '未知'
  const delta = now - before
  return `${delta < 0 ? '-' : delta > 0 ? '+' : ''}${size(Math.abs(delta))}`
}

function remainingTime (latest, base, label) {
  if (latest.free <= 0) return '已无剩余空间'
  const growth = latest.allocated - base.allocated
  if (growth <= 0) return `近 ${label} 实际占用未增长，无法推算`
  const days = latest.free / growth * ((latest.at - base.at) / DAY)
  let duration
  if (days > 36500) duration = '超过 100 年'
  else if (days < 1 / 24) duration = '不足 1 小时'
  else if (days < 1) duration = `约 ${(days * 24).toFixed(1)} 小时`
  else duration = `约 ${days.toFixed(1)} 天`
  return `${duration}（按近 ${label} 实际占用净增速）`
}

function storageTrend () {
  // Keep one baseline per hour at most, plus the latest complete scan.
  // Incomplete results and repeated cache hits never become observations.
  const samples = [], indexes = []
  let latest, lastIndex
  function addSample (list, row) {
    while (list.length && row.at - list[0].at > 30 * DAY + HOUR) list.shift()
    if (!list.length || row.at - list.at(-1).at >= HOUR) list.push(row)
  }
  function recordIndex (bytes, at) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return
    if (lastIndex && at < lastIndex.at) indexes.length = 0
    lastIndex = { bytes, at }
    addSample(indexes, lastIndex)
  }
  function record ({ readable, errors, changed, finishedAt: at, bytes, allocated, free, capacity, types }) {
    if (!readable || errors || changed) return
    if (latest && (at < latest.at || capacity !== latest.capacity)) samples.length = 0
    const files = types.filter(row => row.label === 'LDB' || row.label === 'SST').reduce((sum, row) => sum + row.files, 0)
    latest = { at, bytes, allocated, free, capacity, files }
    addSample(samples, latest)
  }

  function report (historyEstimate) {
    const lines = ['存储趋势 · 自本次启动以来，仅保留按需扫描的内存样本']
    if (latest) lines.push(`截至 ${time(latest.at)} · 磁盘剩余 ${size(latest.free)}`)
    if (latest && !fresh(latest.at)) lines.push('上次完整扫描已过期，以下数据以当时为准，可刷新总览。')
    lines.push('净增长 · 表观大小 / 实际占用')
    let available = '数据不足'
    for (const [label, period] of [['24 小时', DAY], ['7 天', 7 * DAY], ['30 天', 30 * DAY]]) {
      const base = samples.findLast(s => latest.at - s.at >= period)
      if (!base || latest.at - base.at > period + HOUR) {
        lines.push(`最近 ${label}：数据不足`)
        continue
      }
      const elapsed = latest.at - base.at
      const span = elapsed === period ? '' : `（实际间隔 ${(elapsed / HOUR).toFixed(2)} 小时）`
      const files = latest.files - base.files
      lines.push(`最近 ${label}${span}：${change(latest.bytes, base.bytes)} / ${change(latest.allocated, base.allocated)} · LDB/SST ${files > 0 ? '+' : ''}${files} 个`)
      if (latest.allocated == null || base.allocated == null || latest.free == null) continue
      // Prefer the longest covered interval to reduce the effect of short bursts.
      available = remainingTime(latest, base, label)
    }
    lines.push(`预计磁盘可用时间：${available}。仅考虑本目录，其他写入和压实会影响结果。`)
    if (lastIndex) {
      const changes = [['24 小时', DAY], ['7 天', 7 * DAY], ['30 天', 30 * DAY]].map(([label, period]) => {
        const base = indexes.findLast(s => lastIndex.at - s.at >= period)
        return `${label} ${base && lastIndex.at - base.at <= period + HOUR ? change(lastIndex.bytes, base.bytes) : '数据不足'}`
      })
      lines.push(`搜索主索引和镜像估算净增 · 截至 ${time(lastIndex.at)}\n${changes.join(' · ')}`)
    } else lines.push('搜索索引增长需要历史分析样本。')
    if (historyEstimate?.cost && fresh(historyEstimate.at)) {
      lines.push(`${historyEstimate.cost} · 估算于 ${time(historyEstimate.at)}`)
    } else lines.push(noCost)
    lines.push('仅比较完整扫描，基准最多提前 1 小时。查看总览或刷新可积累样本，重启后清空。')
    return lines.join('\n')
  }
  return { record, recordIndex, report }
}

export function createStorageAnalysis ({ root, busy = () => false, databases = () => ({}) }) {
  let state = progress(), task, cached, reused = false
  const estimates = new Map(), pending = new Map()
  const trend = storageTrend()
  function scan (force = false) {
    if (force) estimates.clear()
    if (task) return task
    if (!force && cached && fresh(cached.finishedAt)) {
      reused = true
      return Promise.resolve(cached)
    }
    reused = false
    state = { ...progress(), running: true, startedAt: Date.now() }
    task = collect(root, state, busy).then(result => {
      cached = result.readable ? result : null
      trend.record(result)
      return result
    }).finally(() => { state.running = false; task = null })
    return task
  }
  function estimate (kind) {
    if (kind !== '历史' && kind !== '迁移') return Promise.resolve('仅支持历史或迁移空间估算。')
    if (pending.has(kind)) return pending.get(kind)
    const last = estimates.get(kind)
    if (last && fresh(last.at)) return Promise.resolve(last.text)
    const promise = measure(kind, databases, busy).then(({ text, complete, cost, indexBytes }) => {
      if (complete) {
        const at = Date.now()
        estimates.set(kind, { at, text, cost })
        if (kind === '历史') trend.recordIndex(indexBytes, at)
      }
      return text
    }).catch(() => '暂无法估算，未能获取已打开的数据库。').finally(() => pending.delete(kind))
    pending.set(kind, promise)
    return promise
  }
  return {
    scan, snapshot: () => ({ ...state }), estimate,
    format: (result, kind, page) => format(result, kind, page, reused && result === cached),
    trend: () => trend.report(estimates.get('历史'))
  }
}
