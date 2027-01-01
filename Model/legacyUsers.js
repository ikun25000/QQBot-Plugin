import { createHash } from 'node:crypto'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { getMany, legacyMigrationCheckpoint, migrationBatches, readProgress, recordFailure, runLegacyMigration, saveProgress } from './dataMigration.js'
import { recordConflict } from './legacyScope.js'

const put = (key, value) => ({ type: 'put', key, value })
const range = (prefix, cursor) => ({ ...(cursor ? { gt: cursor } : { gte: prefix }), lt: prefix + '\uffff' })
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const tables = ['blackUser', 'blackGroup', 'cancel', 'pendingCancel', 'fullBinding', 'fullGroupEvent']
const phases = [...tables, 'user', 'group', 'groupHistory', 'userHistory']

function profile (type, row, scope) {
  // The shared last_seen_at continues to change on scoped observations. It
  // cannot establish an old nickname's age or override newer scoped fields.
  const fields = type === 'group'
    ? ['name', 'remark_name', 'real_group_id', 'group_finger_memo', 'group_class_text', 'group_tags', 'group_member_num']
    : ['nickname', 'official_nickname', 'avatar']
  const legacy = Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
  const memberships = Object.entries(row.groups || {})
  if (!Object.keys(legacy).length && !memberships.length && (row.account_scopes || row.profile_scopes || row.group_scopes || row.user_info_scopes || row.user_info?.scope)) return
  for (const key of ['first_seen_at', 'last_seen_at']) if (row[key]) legacy[key] = row[key]
  const merged = { ...legacy, ...row.profile_scopes?.[scope] }
  if (Date.parse(legacy.first_seen_at) < Date.parse(merged.first_seen_at)) merged.first_seen_at = legacy.first_seen_at
  const result = { ...row, profile_scopes: { ...row.profile_scopes, [scope]: merged } }
  if (type === 'group') {
    result.account_scopes = [...new Set([...(row.account_scopes || []), scope])]
  } else if (memberships.length) {
    const groups = { ...row.group_scopes?.[scope] }
    for (const [id, member] of memberships) {
      if (groups[id]) continue
      const at = Date.parse(member.last_seen_at)
      groups[id] = { group_openid: id, ...(at > 0 && { event_at: at }), ...member }
    }
    result.group_scopes = { ...row.group_scopes, [scope]: groups }
  }
  return result
}

// Management tables are already memory-resident in UserManageStore. Fold
// the physical spellings before batching so two aliases cannot race a put.
async function * managementRows (store, selfId, scope, identity, type, cursor, progress, pause) {
  const db = store._diskHistory(), groups = new Map(), existing = new Set()
  const keyOf = row => type === 'fullBinding'
    ? store._fullBindingKey(selfId, row.user_openid, row.group_openid, scope)
    : store._scopedEntityKey(selfId, type === 'fullGroupEvent' ? row.group_openid : type === 'blackGroup' ? row.openid : identity(row.openid), scope)
  let scanned = 0
  for await (const [, row] of db.iterator(range(`${type}:[${JSON.stringify(scope)},`))) {
    existing.add(keyOf(row))
    if (++scanned % 500 === 0) await pause()
  }
  for await (const [key, row] of db.iterator(range(`${type}:${selfId}:`))) {
    if (++scanned % 500 === 0) await pause()
    if (row.account_scope || String(row.self_id) !== selfId) continue
    const name = keyOf(row)
    progress.total++
    if (cursor && name <= cursor) { progress.current++; continue }
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push([key, row])
  }
  progress.stage = 'copy'
  await pause()
  for (const name of [...groups.keys()].sort()) {
    const rows = groups.get(name)
    // A scoped withdrawal is an explicit decision, even when an old forced
    // cancellation has more time left. Preserve its original timestamps too.
    let value = rows[0][1]
    if (type === 'cancel') value = store._preferredCancel(rows)?.[1] || value
    else if (type === 'pendingCancel') value = store._latestPendingCancel(rows.map(([, row]) => row))
    else if (type === 'blackUser') value = rows.sort(([, a], [, b]) => Date.parse(b.time) - Date.parse(a.time))[0][1]
    else if (type === 'fullBinding' && rows.length > 1) {
      const ordered = rows.map(([, row]) => row).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
      value = ordered.find(row => row.troop_uin) || ordered[0]
      const latest = ordered.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0]
      value = { ...value, nickname: latest.nickname || value.nickname, updated_at: latest.updated_at }
    }
    const occupied = existing.has(name)
    yield [name, value && !occupied ? put(`${type}:${name}`, { ...value, self_id: selfId, account_scope: scope }) : null,
      rows.length, occupied, rows[0][1].openid || rows[0][1].group_openid]
  }
}

async function * profileRows (db, selfId, type, cursor, progress, pause) {
  const prefix = `${type}:${selfId}:`
  // Open both snapshots before yielding. New live keys must not inflate the
  // copy count after the denominator has been published.
  const entries = db.iterator({ ...range(prefix, cursor), fillCache: false })
  try {
    const bounds = { ...range(prefix), fillCache: false }
    for await (const entry of db.keys?.(bounds) || db.iterator(bounds)) {
      const key = Array.isArray(entry) ? entry[0] : entry
      if (cursor && key <= cursor) progress.current++
      if (++progress.total % 500 === 0) await pause()
    }
    progress.stage = 'copy'
    await pause()
    // The iterator supplies batch sizes only. Its values may already be stale.
    yield * entries
  } finally {
    await entries.close?.()
  }
}

async function migrateProfiles (store, selfId, scope, phase, batch, progress, commit) {
  const keys = batch.map(([key]) => key)
  await store._queueLegacyEntities(keys, async () => {
    const rows = await getMany(store._diskHistory(), keys), ops = []
    for (const [i, row] of rows.entries()) {
      if (!row || String(row.self_id) !== selfId || (row.account_scope && row.account_scope !== scope)) continue
      const next = profile(phase, row, scope)
      if (next) ops.push(put(keys[i], { ...next, self_id: selfId }))
    }
    progress.current += keys.length
    progress.total = Math.max(progress.current, progress.total)
    try {
      await commit({ ...progress, cursor: keys.at(-1) }, ops.length, [], ops)
    } catch (error) {
      // A lost acknowledgement can leave both a cached value and a pending
      // read older than the committed row. Force the next writer to reload.
      for (const { key } of ops) {
        store._entityCaches[phase].delete(key.slice(phase.length + 1))
        store._entityReads.delete(key)
      }
      throw error
    }
    // Refresh concurrent readers and hot rows without evicting the live
    // working set to cache thousands of archive-only profiles.
    for (const { key, value } of ops) {
      const name = key.slice(phase.length + 1)
      if (store._entityReads.has(key) || store._entityCaches[phase].has(name)) store._cacheEntity(phase, name, value)
    }
  })
}

async function migrateManagement (store, selfId, phase, batch, progress, commit) {
  const keys = phase === 'pendingCancel' || phase === 'cancel' ? [`cancel:${selfId}`]
    : phase === 'fullBinding' ? [`fullBinding:${selfId}`] : batch.map(([name]) => `${phase}:${name}`)
  await store._queueLegacyEntities(keys, async () => {
    const planned = batch.map(([, op]) => op).filter(Boolean)
    const targets = planned.map(op => op.key)
    // Check removals under the same reservation as the live rows. An add and
    // removal may both have completed since the scan, even before a restart.
    const blacklist = phase === 'blackUser' || phase === 'blackGroup'
    const checks = blacklist ? targets.concat(targets.map(key => store._blacklistRemovalKey(key))) : targets
    const saved = checks.length ? await getMany(store._diskHistory(), checks) : []
    const ops = [], conflicts = []
    let processed = 0, i = 0
    for (const [, op, count, occupied, id] of batch) {
      processed += count
      if (count > 1) conflicts.push({ reason: 'aliases', id, count: count - 1 })
      if (occupied || (op && saved[i] !== undefined)) conflicts.push({ reason: 'existing', id })
      else if (op && blacklist && saved[targets.length + i] !== undefined) conflicts.push({ reason: 'removed', id })
      else if (op) ops.push(op)
      if (op) i++
    }
    progress.current += processed
    try {
      await commit({ ...progress, cursor: batch.at(-1)[0] }, processed, conflicts, ops)
    } catch (error) {
      // Reconcile just this batch under its lanes. Reloading all metadata
      // would discard unrelated live writes while iterating the database.
      const current = ops.length ? await getMany(store._diskHistory(), ops.map(op => op.key)) : []
      for (const [i, value] of current.entries()) if (value) store._setByKey(ops[i].key, value)
      throw error
    }
    for (const op of ops) store._setByKey(op.key, op.value)
  })
}

// The journal only references primary rows. On restart a later edit, code
// consumption or audited deletion supersedes the original readback. Never
// replay the batch over it or retain message bodies in the checkpoint.
async function verifyPending (store, scope, { proof, dialog }) {
  if (!proof) return
  const saved = await getMany(store._diskHistory(), proof.keys)
  if (digest(saved) === proof.hash) return
  for (const [index, row] of saved.entries()) {
    const key = proof.keys[index]
    if (key.startsWith('historyItem:')) {
      const seq = Number(key.slice(key.lastIndexOf(':') + 1))
      if (!row && await store._historyGet(store._historyRawKey(dialog, seq)) === undefined) continue
      store._checkHistoryItemKey(dialog, key, row)
      await store._validateLegacyRawReference(dialog, row)
      if ((row.local_bot ? row.outbound_scope : row.inbound_scope) === scope) continue
    } else if (key.startsWith('user:') || key.startsWith('group:')) {
      if (row?.profile_scopes?.[scope]) continue
    } else if (!row || row.account_scope === scope) continue
    throw Error('用户管理迁移回读不一致')
  }
}

function checkpoint (db, id, state) {
  return async (position, processed, conflicts, ops) => {
    const rows = ops.filter(op => op.type === 'put' && !op.key.startsWith('historySearch:'))
    const primary = position.dialog ? rows.filter(op => op.key.startsWith('historyItem:')) : rows
    const proof = primary.length ? { keys: primary.map(op => op.key), hash: digest(primary.map(op => op.value)) } : null
    const fields = { ...position, status: 'running', processed: state.processed + processed, conflicts: state.conflicts,
      verified: state.processed, proof, lastError: null }
    // The review and cursor must commit together, including on a lost ack.
    if (conflicts.length && state.review) fields.review = structuredClone(state.review)
    for (const { reason, id, seq, count } of conflicts) recordConflict(fields, reason, id, { phase: position.phase, seq, count })
    await saveProgress(db, id, fields, ops)
    if (rows.length && digest(await getMany(db, rows.map(op => op.key))) !== digest(rows.map(op => op.value))) throw Error('用户管理迁移回读不一致')
    Object.assign(state, fields, { verified: fields.processed })
  }
}

const messageKey = row => row.message_id && `${row.local_bot ? 'out' : 'in'}:${row.message_id}`

async function migrateDialog (store, scope, key, progress, state, commit, pause) {
  const { phase } = progress
  const db = store._diskHistory(), bounds = store._historyItemRange(key)
  let after = state.phase === phase && state.dialog === key ? state.after : ''
  const queue = work => store._queueHistoryWrite(key, work)
  const page = {}
  do {
    await queue(() => store._migrateHistoryArray(key, { page }))
    if (page.more) await pause()
  } while (page.more)
  // Only retain identifiers of old rows, never conversation bodies. The old
  // writer kept at most 500 per dialog. Scoped deliveries take precedence.
  const candidates = new Set(), duplicates = new Set()
  let scanned = 0, through
  for await (const [itemKey, row] of db.iterator(range(bounds.prefix, after))) {
    if (++scanned % 128 === 0) await pause()
    if (row.inbound_scope || row.outbound_scope) continue
    store._checkHistoryItemKey(key, itemKey, row)
    through = itemKey
    progress.dialogTotal++
    if (row.message_id) candidates.add(messageKey(row))
  }
  if (!through && !after) return
  const visit = row => {
    if ((row.local_bot ? row.outbound_scope : row.inbound_scope) === scope && candidates.has(messageKey(row))) duplicates.add(messageKey(row))
  }
  // Repair the header in pages before publishing any scope changes. Appends
  // beyond the cursor will be scanned normally. A deletion or adoption in an
  // already counted page invalidates that partial count, never the live head.
  let layout = { visit }
  store._legacyHistoryScan = {
    key,
    change (item, removed) {
      if (item) visit(item)
      const counted = row => store._historyItemKey(key, row.seq) <= layout.after
      if (layout?.after && ((item && counted(item)) || removed.some(counted))) layout = { visit }
    }
  }
  try {
    while (layout) {
      await pause()
      await queue(async () => {
        if (await store._historyLayout(key, { checkTimeEntries: true, page: layout })) layout = null
      })
    }
    while (through && (!after || after < through)) {
      await pause()
      await queue(async () => {
        const write = store.historySearch.beginWrite(), ops = []
        const conflicts = []
        let processed = 0, visited = 0
        try {
          const rows = db.iterator({ ...(after ? { gt: after } : { gte: bounds.prefix }), lte: through, limit: 64 })
          for await (const [itemKey, row] of rows) {
            after = itemKey
            visited++
            if (row.inbound_scope || row.outbound_scope) continue
            store._checkHistoryItemKey(key, itemKey, row)
            const identity = messageKey(row)
            const changes = duplicates.has(identity) ? null : await store._legacyHistoryOps(key, itemKey, row, scope, write.id)
            if (changes) {
              for (const op of changes) ops.push(op)
              if (identity) duplicates.add(identity)
            } else conflicts.push({ reason: duplicates.has(identity) ? 'duplicateMessage' : 'historySkipped',
              id: key.slice(key.lastIndexOf(':') + 1), seq: row.seq })
            processed++
            if (ops.length >= 2048) break
          }
          if (!visited) after = through
          if (!processed) return
          if (ops.length) await store._legacyHistoryHeadOp(key, ops)
          progress.dialogCurrent += processed
          await commit({ ...progress, dialog: key, after }, processed, conflicts, ops)
        } finally {
          store._historyHeads.delete(key)
          write.done()
        }
      })
    }
  } finally {
    store._legacyHistoryScan = null
  }
}

export function migrateLegacyUsers (store, selfId, scope, identity, runtime) {
  const work = () => migrateUsers(store, selfId, scope, identity)
  return runtime ? runLegacyMigration(runtime, work) : work()
}

async function migrateUsers (store, selfId, scope, identity) {
  const db = store._diskHistory(), id = `legacy-users:${scope}`
  const account = JSON.parse(scope)
  if (!Array.isArray(account) || account.length !== 3 || String(account[0]) !== selfId || !account[1] || account[2] !== false) throw Error('用户管理迁移需要同一 QQ 的正式环境')
  const state = { processed: 0, conflicts: 0, ...await readProgress(db, id) }
  if (state.status === 'completed') return state
  const commit = checkpoint(db, id, state)
  try {
    if (!state.status) await saveProgress(db, id, { status: 'running', conflicts: 0 })
    const verify = () => verifyPending(store, scope, state)
    if (state.dialog) await store._queueHistoryWrite(state.dialog, verify)
    else await verify()
    state.verified = state.processed
    for (const phase of phases.slice(state.phase ? phases.indexOf(state.phase) : 0)) {
      const history = phase.endsWith('History')
      const progress = { phase, stage: 'scan', current: 0, total: 0, unit: history ? '会话' : '条' }
      const pause = async () => {
        await yieldToIO()
        const counts = progress.stage === 'scan' ? { current: progress.total, total: 0 } : {}
        await legacyMigrationCheckpoint(id, { ...progress, ...counts, status: 'running', processed: state.processed, verified: state.verified,
          conflicts: state.conflicts, review: state.review })
      }
      await pause()
      if (history) {
        const { keys } = await store._historyDialogKeys(selfId, phase === 'userHistory' ? 'user' : 'group', async count => {
          progress.total = count
          await pause()
        })
        progress.total = keys.size
        progress.stage = 'copy'
        progress.dialogTotal = progress.dialogCurrent = 0
        for (const key of [...keys].sort()) {
          if (state.phase !== phase || !state.dialog || key >= state.dialog) {
            await pause()
            await migrateDialog(store, scope, key, progress, state, commit, pause)
            progress.dialogTotal = progress.dialogCurrent = 0
          }
          progress.current++
        }
      } else {
        const cursor = state.phase === phase ? state.cursor : ''
        const management = tables.includes(phase)
        const entries = management ? managementRows(store, selfId, scope, identity, phase, cursor, progress, pause)
          : profileRows(db, selfId, phase, cursor, progress, pause)
        for await (const batch of migrationBatches(entries)) {
          if (management) await migrateManagement(store, selfId, phase, batch, progress, commit)
          else await migrateProfiles(store, selfId, scope, phase, batch, progress, commit)
          await pause()
        }
      }
      if (history && progress.total) await pause()
    }
    return await saveProgress(db, id, { status: 'completed', phase: 'done', cursor: null, dialog: null, after: null, proof: null,
      stage: 'copy', current: state.processed, total: state.processed, unit: '条',
      processed: state.processed, verified: state.processed, conflicts: state.conflicts, ...(state.review && { review: state.review }) })
  } catch (error) {
    await recordFailure(db, id, error)
    return readProgress(db, id)
  } finally {
    store._entityCaches.user.clear()
    store._entityCaches.group.clear()
    store._userAliases.clear()
    store._dialogPages.clear()
    store._recentSnapshots.clear()
    store._friendCounts.clear()
    store._managementAliases = new WeakMap()
  }
}
