import { setImmediate as yieldToIO } from 'node:timers/promises'
import { dauGroupDay } from './dauGroupChanges.js'
import { getMany, readProgress, recordFailure, saveProgress } from './dataMigration.js'

const PAGE = 256
const count = n => Number.isSafeInteger(n) && n >= 0
const validDate = date => /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) && dauGroupDay(0, Date.parse(date)) === date
const validStrict = s => s && [s.total, s.success, s.pending].every(count) && s.success + s.pending <= s.total && s.mixed === false
const recent = (date, now) => date > dauGroupDay(-8, now) && date <= dauGroupDay(0, now)

function inspectDay (progress, date, row) {
  progress.processed++
  const { coverage, candidates, asOf } = progress
  if (row?.strict?.mixed) coverage.mixed++
  else if (validStrict(row?.strict)) coverage.existing++
  else if (!row || row.strict != null || ![row.receive_group_count, row.receive_private_count].every(count)) coverage.unavailable++
  else if (recent(date, asOf) && !row.partial) {
    candidates[date] = { received: 0, total: 0, success: 0, pending: 0, waiting: 0, indexed: 0,
      interactive: { success: 0, failed: 0, pending: 0 } }
  } else if (row.receive_group_count || row.receive_private_count) coverage.unavailable++
  else coverage.empty++
}

// Legacy interactive, first and state describe dispatched interactions only.
// They cannot establish eligibility or account for filtered full-group traffic.
// Only an explicit strictDay on the canonical message proves membership.
async function inspectMessage (db, prefix, progress, key, item) {
  if (item?.alias && !item.day && !item.strictDay) return
  const { candidates, asOf } = progress
  const dispatched = Object.hasOwn(candidates, item?.day) && candidates[item.day]
  const original = Object.hasOwn(candidates, item?.strictDay) && candidates[item.strictDay]
  if (!dispatched && !original) return
  if (dispatched && !item.filtered) dispatched.received++
  // A promoted filtered arrival can have a different day and time, and
  // its expiry moves with the dispatch. Do not infer either day's coverage.
  if (item.alias || item.strictDay !== item.day || !count(item.time) || item.time > 8e15 || dauGroupDay(0, item.time) !== item.day ||
    (item.filtered ? item.filtered !== true || item.interactive : typeof item.interactive !== 'boolean') ||
    ![undefined, 'success', 'failed', 'pending'].includes(item.state) ||
    (item.audits !== undefined && !count(item.audits)) ||
    (item.state !== 'success' && !!(item.audits || item.unknown) !== (item.state === 'pending')) ||
    (!item.state && item.deadline === undefined && item.time + 3600000 > asOf) ||
    (item.deadline !== undefined && (!count(item.deadline) || item.deadline > item.time + 3600000 || item.state))) {
    if (dispatched) dispatched.invalid = true
    if (original) original.invalid = true
    return
  }
  if (!original || original.invalid) return
  original.total++
  if (item.interactive && item.state) original.interactive[item.state]++
  if (item.state === 'success' || item.state === 'pending') original[item.state]++
  if (item.deadline > asOf) {
    const suffix = item.strictHour == null ? '' : `:h${item.strictHour}`
    const waiting = `${prefix}waiting:${item.strictDay}:${item.deadline}:${key.slice(prefix.length)}${suffix}`
    if (await db.get(waiting) !== true) original.invalid = true
    original.waiting++
  }
}

async function recover (db, tracker, id, progress) {
  const { prefix } = tracker, { coverage, candidates, asOf } = progress
  const ops = [], backups = []
  for (const [date, evidence] of Object.entries(candidates)) {
    const key = `${prefix}day:${date}`, row = await db.get(key)
    const { total, success, pending, received, waiting, invalid, interactive } = evidence
    // Live arrivals can create a new (possibly mixed) aggregate between pages.
    // Never replace it or merge a partial reconstruction into it.
    if (row?.strict?.mixed) { coverage.mixed++; continue }
    if (validStrict(row?.strict)) { coverage.existing++; continue }
    if (!row || row.strict != null || invalid || evidence.indexed !== total || !recent(date, tracker.now()) || row.partial ||
      tracker.incomplete.has(date) || await db.get(`${prefix}gap:${date}`) ||
      received !== row.receive_group_count + row.receive_private_count ||
      Object.entries(interactive).some(([state, n]) => row[state] !== n)) {
      coverage.unavailable++
      continue
    }
    if (!total) { coverage.empty++; continue }
    const start = `${prefix}waiting:${date}:`
    let open = 0
    for await (const _ of db.keys({ gte: `${start}${asOf + 1}:`, lt: start + '\uffff' })) open++
    if (open !== waiting || open + pending + success > total) { coverage.unavailable++; continue }
    backups.push(await tracker.backupInteractionDay(db, date, row))
    ops.push({ type: 'put', key, value: { ...row, strict: { total, success, pending, mixed: false } } })
  }
  if (ops.length) {
    await saveProgress(db, id, { status: 'running', phase: 'verify', backups,
      coverage, candidates: {}, restored: ops.map(op => op.key) }, ops)
    for (const { key, value } of ops) {
      if (JSON.stringify(await db.get(key)) !== JSON.stringify(value)) throw Error('严格应答统计恢复回读不一致')
    }
  }
  return complete(db, id, progress.processed, coverage, ops.length)
}

function complete (db, id, processed, coverage, recovered) {
  return saveProgress(db, id, { status: 'completed', phase: 'done', cursor: null, candidates: {}, checkDates: [], restored: [],
    processed, verified: processed, coverage: { ...coverage, recovered } })
}

async function page (db, tracker, id) {
  const old = await readProgress(db, id)
  if (old?.status === 'completed') return old
  if (old?.phase === 'verify') {
    for (const key of old.restored) {
      if (!validStrict((await db.get(key))?.strict)) throw Error('严格应答统计恢复回读不一致')
    }
    return complete(db, id, old.processed, old.coverage, old.restored.length)
  }
  const progress = { phase: 'day', asOf: tracker.now(), processed: 0, candidates: {},
    coverage: { existing: 0, mixed: 0, unavailable: 0, empty: 0 }, ...structuredClone(old), status: 'running' }
  const checking = progress.phase === 'expire', checkDate = progress.checkDates?.[0]
  const prefix = checking ? `${tracker.prefix}expire:${dauGroupDay(8, Date.parse(checkDate))}:in:` : `${tracker.prefix}${progress.phase}:`
  const keys = []
  const gte = progress.cursor ? progress.cursor + '\0' : prefix
  for await (const key of db.keys({ gte, lt: prefix + '\uffff', limit: PAGE })) {
    keys.push(key)
    if (keys.length === PAGE) break
  }
  const records = checking ? keys.map(key => `${tracker.prefix}in:${key.slice(prefix.length)}`) : keys
  const rows = records.length ? await getMany(db, records) : []
  for (const [i, key] of keys.entries()) {
    if (checking) {
      // Filtered arrivals are absent from receive_*_count. A dangling expiry
      // index is evidence of lost details even when all dispatches survived.
      const item = rows[i], evidence = progress.candidates[checkDate]
      if (item?.alias) continue
      if (item?.day !== checkDate) evidence.invalid = true
      else evidence.indexed++
    } else if (progress.phase === 'day') {
      const date = key.slice(prefix.length)
      if (validDate(date)) inspectDay(progress, date, rows[i])
    } else await inspectMessage(db, tracker.prefix, progress, key, rows[i])
  }
  if (keys.length === PAGE) progress.cursor = keys.at(-1)
  else if (progress.phase === 'day' && Object.keys(progress.candidates).length) {
    progress.phase = 'in'
    progress.cursor = null
  } else {
    if (checking) progress.checkDates.shift()
    else progress.checkDates = Object.keys(progress.candidates).filter(date => {
      const evidence = progress.candidates[date]
      return evidence.total && !evidence.invalid
    })
    if (!progress.checkDates.length) return recover(db, tracker, id, progress)
    progress.phase = 'expire'
    progress.cursor = null
  }
  return saveProgress(db, id, progress)
}

export async function migrateInteractions (tracker) {
  const id = `interaction:${tracker.scope}`
  for (;;) {
    const progress = await tracker.serial(async db => {
      try { return await page(db, tracker, id) } catch (error) {
        await recordFailure(db, id, error).catch(() => {})
        throw error
      }
    })
    if (progress.status === 'completed') return progress
    await yieldToIO()
  }
}
