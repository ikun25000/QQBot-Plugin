import { setImmediate as yieldToIO } from 'node:timers/promises'
import { backupRows, getMany, migrationBatches, readBackup, readProgress, saveProgress, recordFailure, rowsIn } from './dataMigration.js'

const ID = 'active-v1'
const USER_MARK = 'meta:activeUserCase:v1', PAGE_MARK = 'meta:activePages:v1'
const PENDING = 'activeMigration:pending'
const BUILD = 'activeMigration:building'
const SORT = 'activeMigration:sort:'
const phases = ['user:', 'activeIds:', 'evidence:', 'activeRecount:']
const range = prefix => ({ gte: prefix, lt: `${prefix}\uffff` })

async function get (db, key) {
  try { return await db.get(key) } catch (error) {
    if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
  }
}

async function * originalRows (db, report) {
  let count = 0
  for (const prefix of ['stats:', 'user:', 'evidence:', 'activeIds:', 'prune:']) {
    for await (const row of db.iterator(range(prefix))) {
      if (++count % 500 === 0) report('扫描备份', count)
      yield row
    }
  }
  for (const key of [USER_MARK, PAGE_MARK]) {
    const value = await get(db, key)
    if (value !== undefined) yield [key, value]
  }
}

// Export from a quiescent, upgraded store. Alias and parent IDs are already
// escaped. Re-encoding them here would break subsequent late @ corrections.
export async function * exportLegacyActiveRows (db) {
  for (const prefix of ['stats:', 'user:', 'evidence:']) yield * rowsIn(db, range(prefix))
  for await (const [key, page] of rowsIn(db, range('activeIds:'))) {
    if (page === true) continue
    const [, depth, ...parts] = key.split(':')
    const owner = parts.slice(0, Number(depth)).join(':')
    for (const [id, value] of Object.entries(page)) {
      yield [`evidence:${owner}:${id}`, typeof value === 'string' ? { parent: value } : { at: value === 1 }]
    }
  }
}

async function needsMigration (db, marked) {
  // Older releases could leave both markers alongside restored v1 rows.
  // Inspect these ranges once, never on the normal completed startup path.
  for await (const key of db.keys(range('user:'))) {
    if (!marked || /:all:[a-f\d]{32}$/i.test(key) && /[a-f]/.test(key.slice(-32))) return true
  }
  for await (const [, value] of db.iterator(range('evidence:'))) {
    if (!marked || typeof value === 'object') return true
  }
  if (!marked) {
    for await (const key of db.keys({ ...range('activeIds:'), limit: 1 })) if (key) return true
  }
  return false
}

async function verify (db, puts) {
  if (!puts.length) return
  const keys = puts.map(op => op.key)
  const rows = db.getMany ? await db.getMany(keys) : await Promise.all(keys.map(key => get(db, key)))
  if (puts.some(({ value }, i) => JSON.stringify(rows[i]) !== JSON.stringify(value))) {
    throw new Error('活跃证据迁移批次回读校验失败')
  }
}

// Large legacy maps can revisit the same page thousands of times. Sort the
// independent roots on disk first, then emit each branch and leaf just once.
// The build marker is durable before creating any destination pages. Until
// verification finishes, every input is still available for a clean restart.
export async function buildActivePages (db, owner, prefix, hash, limit) {
  const pending = await db.get(BUILD)
  if (pending && pending !== owner) throw Error('活跃分页迁移归属不一致')
  if (!pending && await db.get(prefix) !== undefined) return false
  const source = `evidence:${owner}:`
  let count = 0
  for await (const [key, row] of db.iterator(range(source))) {
    if (typeof row?.at !== 'boolean' || row.parent || key.slice(source.length).includes(':')) return false
    count++
  }
  if (!count) return false
  if (!pending) await db.batch([{ type: 'put', key: BUILD, value: owner }], { sync: true })
  async function * sorted () {
    for await (const [key, row] of db.iterator(range(source))) {
      const id = key.slice(source.length)
      yield { type: 'put', key: SORT + hash(id) + ':' + id, value: Number(row.at) }
    }
  }
  for await (const ops of migrationBatches(sorted())) await db.batch(ops)
  let written = 0
  async function * pages () {
    const entries = db.iterator(range(SORT))
    let current = await entries.next()
    async function * emit (path, held = []) {
      while (current && current[0].startsWith(SORT + path) && held.length <= limit) {
        held.push(current)
        current = await entries.next()
      }
      if (held.length <= limit) {
        const value = Object.fromEntries(held.map(([key, state]) => [key.slice(SORT.length + 17), state]))
        written += held.length
        yield { type: 'put', key: prefix + path, value }
        return
      }
      yield { type: 'put', key: prefix + path, value: true }
      if (path.length === 16) {
        while (held.length || current?.[0].startsWith(SORT + path)) {
          const [key, state] = held.shift() || current
          if (key === current?.[0]) current = await entries.next()
          written++
          yield { type: 'put', key: prefix + key.slice(SORT.length), value: { [key.slice(SORT.length + 17)]: state } }
        }
        return
      }
      for (const digit of '0123') {
        const child = path + digit
        const part = held.filter(([key]) => key.startsWith(SORT + child))
        if (part.length || current?.[0].startsWith(SORT + child)) yield * emit(child, part)
      }
    }
    try { yield * emit('') } finally { await entries.close() }
  }
  for await (const ops of migrationBatches(pages())) {
    await db.batch(ops, { sync: true })
    await verify(db, ops)
  }
  if (written !== count) throw Error('活跃消息分页数量不一致')
  // Verify actual identifiers and classifications independently against the
  // sorted source, including IDs on the boundaries between page batches.
  const entries = db.iterator(range(SORT))
  let verified = 0
  try {
    for await (const [key, page] of db.iterator(range(prefix))) {
      if (page === true) continue
      const ids = Object.keys(page).map(id => hash(id) + ':' + id).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      for (const id of ids) {
        const pair = await entries.next()
        if (!pair || pair[0] !== SORT + id || pair[1] !== page[id.slice(17)] || !id.startsWith(key.slice(prefix.length))) throw Error('活跃标识与原始记录不一致')
        verified++
      }
    }
    if (verified !== count || await entries.next()) throw Error('活跃分页回读数量不一致')
  } finally { await entries.close() }
  for await (const keys of migrationBatches(db.keys(range(SORT)))) await db.batch(keys.map(key => ({ type: 'del', key })))
  await db.batch([{ type: 'del', key: BUILD }], { sync: true })
  return true
}

// A later split can affect aliases verified in an earlier batch. Before
// recounting members, prove that every backed-up identifier is reachable
// from the root of its canonical owner's tree, including mixed-format input.
async function verifyAliases (db, canonical, pagePrefix, hash, repair, report) {
  async function * observations () {
    let scanned = 0
    for await (const [key, row] of readBackup(db, ID)) {
      if (++scanned % 500 === 0) report('核对备份', scanned)
      let source, entries
      if (key.startsWith('evidence:') && typeof row === 'object') {
        const pos = key.lastIndexOf(':')
        source = key.slice(9, pos)
        entries = [[key.slice(pos + 1), row.parent || Number(row.at)]]
      } else if (key.startsWith('activeIds:') && row !== true) {
        const [, depth, ...parts] = key.split(':')
        source = parts.slice(0, Number(depth)).join(':')
        entries = Object.entries(row)
      } else continue
      const pos = source.lastIndexOf(':') + 1
      const owner = source.slice(0, pos) + canonical(source.slice(pos))
      for (const [id, value] of entries) yield { owner, id, value }
    }
  }
  const branches = new Set()
  let repaired = 0
  for (const pass of [0, 1]) {
    if (pass && !repaired) return
    for await (const records of migrationBatches(observations())) {
      let pending = records.map(record => ({ ...record, base: pagePrefix(record.owner), path: hash(record.id), depth: 0 }))
      while (pending.length) {
        const requests = new Map()
        for (const item of pending) {
          let key
          do {
            if (item.depth > 17) throw Error('活跃分页分支无效')
            key = item.base + (item.depth === 17 ? `${item.path}:${item.id}` : item.path.slice(0, item.depth))
            item.depth++
          } while (branches.has(key))
          if (!requests.has(key)) requests.set(key, [])
          requests.get(key).push(item)
        }
        const keys = [...requests.keys()], pages = await getMany(db, keys)
        pending = []
        for (const [i, key] of keys.entries()) {
          const page = pages[i]
          if (page === true) {
            if (branches.size >= 32768) branches.delete(branches.values().next().value)
            branches.add(key)
            pending.push(...requests.get(key))
          } else for (const item of requests.get(key)) {
            if (page && Object.hasOwn(page, item.id)) continue
            if (pass) throw Error('活跃标识回读缺失，保留原始备份')
            await repair(item)
            repaired++
          }
        }
      }
    }
  }
}

export async function migrateActive (db, run) {
  const marked = await get(db, USER_MARK) && await get(db, PAGE_MARK)
  let state = await readProgress(db, ID)
  if (marked && state?.status === 'completed') return
  let logged = 0
  const report = (stage, count) => {
    if (count && Date.now() - logged < 10000) return
    logged = Date.now()
    try { globalThis.Bot?.makeLog?.('info', `[群活跃证据初始化] ${stage}${count ? `，已扫描 ${count} 条` : ''}`, 'QQBot-Plugin') } catch {}
  }
  const save = async (fields, ops) => {
    const next = { ...state, ...fields }
    await saveProgress(db, ID, next, ops)
    state = next
  }
  const complete = () => save({ status: 'completed', cursor: '' }, [
    { type: 'put', key: USER_MARK, value: true }, { type: 'put', key: PAGE_MARK, value: true }
  ])
  // Keep only one bounded batch of intended writes. Its checkpoint and page
  // writes commit together. No input key is removed until read-back succeeds.
  const confirm = async ops => {
    await verify(db, ops.filter(op => op.type === 'put'))
    await save({ verified: state.processed }, [...ops.filter(op => op.type === 'del'), { type: 'del', key: PENDING }])
  }
  try {
    if (!state?.backupId || state.status === 'completed') {
      state = { status: 'running', processed: 0, verified: 0, cursor: '' }
      if (!await needsMigration(db, marked)) return await complete()
      report('开始备份旧记录')
      const backupId = await backupRows(db, ID, originalRows(db, report))
      await save({ backupId })
    } else {
      report('恢复上次进度')
      await save({ status: 'running', lastError: null })
      if (state.verified !== state.processed) {
        const ops = await get(db, PENDING)
        if (!Array.isArray(ops)) throw new Error('缺少待校验的活跃证据迁移批次')
        const puts = ops.filter(op => op.type === 'put')
        if (puts.length) await db.batch(puts, { sync: true })
        await confirm(ops)
      }
    }
    report('转换并核对成员和活跃证据')
    await run({
      async verifyAliases (canonical, prefix, hash, repair) {
        if (state.aliasesVerified) return
        report('核对备份中的消息标识')
        await verifyAliases(db, canonical, prefix, hash, repair, report)
        await save({ aliasesVerified: true })
      },
      async * rows (prefix, keysOnly = false) {
        const cursor = state.cursor
        if (phases.findIndex(p => cursor.startsWith(p)) > phases.indexOf(prefix)) return
        const bounds = cursor.startsWith(prefix) ? { gt: cursor, lt: `${prefix}\uffff` } : range(prefix)
        yield * (keysOnly ? db.keys(bounds) : db.iterator(bounds))
      },
      async commit (cursor, count, ops) {
        const puts = ops.filter(op => op.type === 'put')
        const processed = state.processed + count
        if (!puts.length) await save({ cursor, processed, verified: processed }, ops)
        else {
          await save({ cursor, processed }, [...puts, { type: 'put', key: PENDING, value: ops }])
          await confirm(ops)
        }
        await yieldToIO()
      }
    })
    await complete()
  } catch (error) {
    try { await recordFailure(db, ID, error) } catch {}
    throw error
  }
}
