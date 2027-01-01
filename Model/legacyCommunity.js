import { readFile } from 'node:fs/promises'
import { productionScope, recordConflict } from './legacyScope.js'
import { hasExistingLevel } from './levelDirectory.js'
import { withOfflineGroups } from './legacyGroups.js'
import { getMany, legacyMigrationCheckpoint, migrationBatches, runLegacyMigration } from './dataMigration.js'

const read = async path => JSON.parse(await readFile(path, 'utf8'))
const put = (key, value) => ({ type: 'put', key, value })
const completed = (processed, conflicts) => ({ status: 'completed', processed, verified: processed, conflicts })
function verify (expected, actual) {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw Error('旧版社群数据回读不一致')
}

async function writeRows (db, ops) {
  await db.batch(ops, { sync: true })
  const saved = await getMany(db, ops.map(op => op.key))
  for (const [i, op] of ops.entries()) verify(op.value, saved[i])
}

// Multiple callers for the same owner share the scan, never a business lock.
function migrate (store, name, runtime, work) {
  const jobs = store._legacyCommunityJobs ||= new Map()
  if (!jobs.has(name)) {
    const task = Promise.resolve().then(() => runtime ? runLegacyMigration(runtime, work) : work())
    jobs.set(name, task.finally(() => jobs.delete(name)))
  }
  return jobs.get(name)
}

async function copyTables (name, tables, copy) {
  const checkpoint = (stage, current, total, processed) => legacyMigrationCheckpoint(name, {
    status: 'running', stage, current, total, unit: '条', processed, verified: processed
  })
  // Keep only keys across a pause. In particular, a backend switch can replace
  // the invitation tables, and live events can create scoped rows at any time.
  let scanned = 0, total = 0, processed = 0
  for (const table of tables) table.keys = Object.keys(table.rows() || {})
  const size = tables.reduce((sum, table) => sum + table.keys.length, 0)
  for (const table of tables) {
    const selected = []
    for await (const keys of migrationBatches(table.keys)) {
      const rows = table.rows()
      for (const key of keys) if (table.include(key, rows?.[key])) selected.push(key)
      scanned += keys.length
      await checkpoint('scan', scanned, size, 0)
    }
    table.keys = selected
    total += selected.length
  }
  for (const table of tables) {
    function * entries () {
      for (const key of table.keys) yield [key, table.rows()?.[key]]
    }
    for await (const batch of migrationBatches(entries())) {
      await copy(table.name, batch.map(([key]) => key))
      processed += batch.length
      await checkpoint('copy', processed, total, processed)
    }
  }
  return processed
}

// Keep readback and publication ahead of any queued whole-file writer.
async function writeJson (store, path, queue, snapshot, check) {
  const write = store._writeJsonAtomic(path, snapshot, queue, true)
  store[queue] = write.then(async () => check(await read(path)))
  await store[queue]
}

// Legacy invitation maps identify groups exactly. Unknown overlaps between
// counter-only totals are retained in the source and reported for review.
function combine (store, prior, old) {
  if (!prior) return structuredClone(old)
  const merged = store._mergeInviteRows(prior, old)
  for (const [field, map] of [['number', 'groups'], ['kick', 'kickGroups'], ['otherkick', 'otherkickGroups']]) {
    merged[field] = Math.max(Object.keys(merged[map]).length, Number(prior[field]) || 0, Number(old[field]) || 0)
  }
  return merged
}

async function copyContacts (store, table, id, owner, keys) {
  const at = table === 'atid', rows = at ? store._atId : store._c2c
  const changes = {}, db = store._userDb()
  for (const key of keys) {
    const source = rows[id]?.[key]
    if (!source || rows[owner]?.[key]) continue
    // History must never grant wake-up permission or import delivery receipts.
    changes[key] = at ? structuredClone(source) : {
      firstTime: source.firstTime || '', lastActive: source.lastActive || '', friendDeleted: !!source.friendDeleted,
      ...(source.friendDeletedTime && { friendDeletedTime: source.friendDeletedTime }), legacyContact: true
    }
  }
  const entries = Object.entries(changes)
  if (!entries.length) return
  const publish = () => {
    const dest = rows[owner] ||= {}
    Object.assign(dest, changes)
    if (at) for (const [, value] of entries) store._atIdReverse.delete(store._atLookupKey(owner, value.id || value))
    else store._friendListVersions.delete(dest)
  }
  if (db) {
    await writeRows(db, entries.map(([key, value]) => put(`row:${table}:${owner}:${key}`, value)))
    publish()
  } else {
    const path = at ? store._atIdJsonPath() : store._c2cJsonPath()
    await writeJson(store, path, at ? '_atIdWriteQueue' : '_c2cWriteQueue',
      () => ({ ...rows, [owner]: { ...rows[owner], ...changes } }), saved => {
        for (const [key, value] of entries) verify(value, saved[owner]?.[key])
        publish()
      })
  }
}

async function copyInviters (store, id, scope, keys) {
  const groups = store._groupInviters[id], changes = {}, db = store._db?.db
  for (const group of keys) {
    const key = JSON.stringify([scope, group])
    if (groups?.[group] && !groups[group].membership_event?.scope && !groups[key]) changes[key] = structuredClone(groups[group])
  }
  if (!Object.keys(changes).length) return
  const next = { ...groups, ...changes }
  if (db) await writeRows(db, [put(`__group_inviters__${id}`, next)])
  else await writeJson(store, store._groupInvitersJsonPath(), '_groupInvitersWriteQueue',
    () => ({ ...store._groupInviters, [id]: next }), saved => verify(next, saved[id]))
  Object.assign(groups, changes)
}

async function writeInvites (store, ops) {
  if (!ops.length) return
  const changes = Object.fromEntries(ops.map(({ key, value }) => [key, value]))
  if (store._db?.db) {
    await writeRows(store._db.db, ops)
    Object.assign(store._data, changes)
  } else await writeJson(store, store._dataJsonPath(), '_writeQueue', () => ({ ...store._data, ...changes }), saved => {
    for (const { key, value } of ops) verify(value, saved[key])
    Object.assign(store._data, changes)
  })
}

export async function importInvites (store, id, scope, runtime) {
  if (!productionScope(id, scope)) throw Error('邀请旧档归属不符')
  const owner = encodeURIComponent(scope), marker = `meta:legacy-invites:${owner}`
  return migrate(store, marker, runtime, async () => {
    if (store._data[marker]?.status === 'completed') return store._data[marker]
    const openid = key => /^[a-f\d]{32}$/i.test(key)
    let conflicts = 0
    const processed = await copyTables(`legacy-invite:${scope}`, [
      { name: 'c2c', rows: () => store._c2c[id], include: (_, row) => !!row },
      { name: 'atid', rows: () => store._atId[id], include: (_, row) => !!row },
      { name: 'groups', rows: () => store._groupInviters[id], include: (key, row) => openid(key) && row && !row.membership_event?.scope },
      { name: 'rank', rows: () => store._data, include: (key, row) => row && key.startsWith(`${id}:`) && openid(key.slice(id.length + 1)) }
    ], (table, keys) => store._writeLegacyInvites(table, owner, keys, async () => {
      if (table === 'groups') return copyInviters(store, id, scope, keys)
      if (table !== 'rank') return copyContacts(store, table, id, owner, keys)
      const ops = []
      for (const key of keys) {
        const old = store._data[key], target = `${owner}:${key.slice(id.length + 1)}`, prior = store._data[target]
        // Persist the decision with the row. A restart must not treat our own
        // counter-only import as a new overlap or replay it over newer events.
        if (prior?.legacy_owner === scope) { if (prior.legacy_conflict) conflicts++; continue }
        const value = combine(store, prior, old)
        value.legacy_owner = scope
        if (prior && ['number', 'kick', 'otherkick'].some(field => [old, prior].some(item =>
          item[field] > Object.keys(item[field === 'number' ? 'groups' : `${field}Groups`] || {}).length))) {
          value.legacy_conflict = true
          conflicts++
        }
        ops.push(put(target, value))
      }
      await writeInvites(store, ops)
    }))
    const state = completed(processed, conflicts)
    await store._writeLegacyInvites('rank', owner, [], () => writeInvites(store, [put(marker, state)]))
    return state
  })
}

const memberFields = ['join_count', 'leave_count', 'joins', 'leaves']
const failureFields = ['failed_count', 'consecutive_failed_count', 'last_failed_at', 'last_failed_reason', 'last_counted_failure_at']
const switchFields = ['disabled', 'switch_time', 'switch_source', 'auto_disabled_reason']
const pick = (row, fields) => structuredClone(Object.fromEntries(fields.filter(key => row[key] !== undefined).map(key => [key, row[key]])))
const hasRows = rows => rows && Object.keys(rows).length > 0
const hasMembers = row => row.join_count || row.leave_count || hasRows(row.joins) || hasRows(row.leaves)
const hasSends = row => row.sent_count || row.last_sent_at || row.sent_times?.length
const hasActivity = row => hasSends(row) || row.full_message_create_count || row.speech_since_sent
const hasFailure = row => failureFields.some(field => row[field])
const hasComplaints = row => hasRows(row.complaints) || hasRows(row.withdrawn_complaints)

function hasWelcomeHistory (row) {
  return hasMembers(row) || row.disabled || row.switch_time || hasActivity(row) || hasFailure(row) || hasComplaints(row)
}

// Two successful sends may share a timestamp. Require the complete scoped
// multiset before extending a partial v1 window from the aggregate.
function containsWindow (times, scoped) {
  const counts = new Map()
  for (const at of times) counts.set(at, (counts.get(at) || 0) + 1)
  for (const at of scoped) {
    if (!counts.get(at)) return false
    counts.set(at, counts.get(at) - 1)
  }
  return true
}

const welcomeReasons = ['members', 'delivery', 'mixedActivity', 'sends', 'failures', 'sendWindow', 'complaints', 'switch', 'unknown']

function deliveryHistory (row, scope, reasons) {
  const prior = row.delivery_scopes?.[scope] || {}, state = {}
  const v1 = row.legacy_owner === scope && !row.legacy_conflict
  // New speech and successful sends also update the unscoped aggregate. Never
  // assign a mixed account's times, event IDs or speech to this account.
  const mixed = Object.keys(row.delivery_scopes || {}).some(key => key !== scope)
  const sameSend = prior.sent_count === row.sent_count && prior.last_sent_at === row.last_sent_at &&
    (!prior.last_sent_event_id || prior.last_sent_event_id === row.last_sent_event_id)
  if (mixed && hasActivity(row)) reasons.add('mixedActivity')
  if (!mixed && hasActivity(row)) {
    if ((prior.sent_count === undefined && !hasSends(prior) && !prior.last_sent_event_id) || sameSend) {
      Object.assign(state, pick(row, ['sent_count', 'last_sent_at', 'last_sent_event_id', 'sent_times', 'speech_since_sent']))
    } else if (hasSends(row)) reasons.add('sends')
    // Live authorization, message IDs, pending codes and audit receipts are
    // deliberately excluded. Activity counts alone confer no authorization.
    if (row.full_message_create_count !== undefined) state.full_message_create_count = row.full_message_create_count
  }
  if (hasFailure(row)) {
    if (prior.last_failed_at || prior.last_failed_reason || prior.last_counted_failure_at || prior.consecutive_failed_count ||
        (prior.failed_count !== undefined && prior.failed_count !== row.failed_count)) reasons.add('failures')
    else {
      Object.assign(state, pick(row, failureFields))
      // A scoped success resets the streak, even if the old total survived.
      if (prior.last_sent_at && (!v1 || prior.last_sent_event_id) && !(Date.parse(row.last_failed_at) > Date.parse(prior.last_sent_at))) {
        state.consecutive_failed_count = 0
      }
    }
  }
  const result = { ...state, ...prior }
  if (v1 && sameSend && Array.isArray(state.sent_times) && Array.isArray(prior.sent_times) && state.sent_times.length > prior.sent_times.length) {
    if (containsWindow(state.sent_times, prior.sent_times)) result.sent_times = state.sent_times
    else reasons.add('sendWindow')
  }
  return result
}

function welcomePatch (store, row, scope) {
  const patch = { legacy_owner: scope, legacy_version: 2 }
  const reasons = new Set()
  if (row.legacy_conflict) reasons.add('unknown')
  if (hasMembers(row)) {
    if (!row.member_scopes?.[scope]) patch.member_scopes = { ...row.member_scopes, [scope]: pick(row, memberFields) }
    else if (row.legacy_owner !== scope) reasons.add('members')
  }
  if (hasActivity(row) || hasFailure(row)) {
    if (row.legacy_owner !== scope && row.delivery_scopes?.[scope]) reasons.add('delivery')
    const state = deliveryHistory(row, scope, reasons)
    if (hasRows(state)) patch.delivery_scopes = { ...row.delivery_scopes, [scope]: state }
  }
  if (hasComplaints(row)) {
    const { changed, conflict, next } = store._legacyComplaintState(row, scope)
    if (changed) patch.complaint_scopes = { ...row.complaint_scopes, [scope]: next }
    if (conflict) reasons.add('complaints')
  }
  if (row.disabled || row.switch_time) {
    const prior = row.switch_scopes?.[scope]
    if (!prior && !row.error_switches?.[scope] && !row.complaint_scopes?.[scope]?.switch) {
      patch.switch_scopes = { ...row.switch_scopes, [scope]: pick(row, switchFields) }
    } else if (row.legacy_owner === scope && prior?.disabled && row.disabled && prior.switch_time === row.switch_time &&
        prior.switch_source === row.switch_source && !prior.auto_disabled_reason && row.auto_disabled_reason) {
      patch.switch_scopes = { ...row.switch_scopes, [scope]: { ...prior, auto_disabled_reason: row.auto_disabled_reason } }
    } else if (row.legacy_owner !== scope || (typeof prior?.disabled === 'boolean' && typeof row.disabled === 'boolean' &&
      prior.disabled !== row.disabled)) reasons.add('switch')
  }
  if (reasons.size) {
    patch.legacy_conflict = true
    // Persist the decision with the row for retries before the final marker.
    patch.legacy_conflict_reasons = [...reasons]
  }
  return patch
}

async function writeWelcome (store, table, prefix, changes, commit) {
  const entries = Object.entries(changes)
  if (!entries.length) return
  if (store._db?.db) {
    await writeRows(store._db.db, entries.map(([key, value]) => put(`${prefix}:${key}`, value)))
    commit()
  } else await store.flushJson(true, {
    snapshot: current => ({ ...current, [table]: { ...current[table], ...changes } }),
    verify: async file => {
      const saved = await read(file)
      for (const [key, value] of entries) verify(value, saved[table][key])
    },
    commit
  })
}

// A surviving JSON fallback can hide an older Level archive. Copy only
// missing history, never a pending code, live delivery or approval record.
async function oldWelcomeRows (directory, id, scope, marker, owned) {
  const groups = Object.create(null), blacklist = Object.create(null)
  if (!directory || !hasExistingLevel(directory)) return { groups, blacklist }
  await withOfflineGroups(directory, async db => {
    const migrated = await db.get(marker)
    if (migrated?.version >= 2) throw Error('群欢迎双库已有独立的 v2 迁移记录，请核对旧库')
    let scanned = 0
    for (const [name, target] of [['complaintBlack', blacklist], ['group', groups]]) {
      const prefix = `${name}:${id}:`
      for await (const batch of migrationBatches(db.iterator({ gte: prefix, lt: prefix + '\uffff', fillCache: false }))) {
        for (const [key, row] of batch) {
          const bare = key.slice(name.length + 1)
          if (!owned(bare, row) || row.legacy_removed) continue
          if (name === 'complaintBlack') {
            if (await db.get(`complaintBlack:${JSON.stringify([scope, row.group_openid])}`)) continue
          } else if (row.legacy_version || !hasWelcomeHistory(row)) continue
          target[bare] = row
        }
        scanned += batch.length
        await legacyMigrationCheckpoint(`legacy-welcome:${scope}`, { stage: 'scan', current: scanned, total: 0, unit: '条' })
      }
    }
  })
  return { groups, blacklist }
}

export async function importWelcome (store, id, scope, runtime, directory) {
  if (!productionScope(id, scope)) throw Error('群欢迎旧档归属不符')
  const marker = `meta:legacy-welcome:${encodeURIComponent(scope)}`
  return migrate(store, marker, runtime, async () => {
    const db = store._db?.db, data = store._data
    const saved = db ? await store._readGroupValue(marker) : data.legacyOwners?.[scope]
    if (saved?.status === 'completed' && saved.version >= 2) return saved
    const summary = { conflicts: 0 }
    const owned = (key, row) => row?.group_openid && String(row.self_id) === id && !row.account_scope &&
      key === store._groupKey(id, row.group_openid) && (!row.legacy_owner || row.legacy_owner === scope)
    const extra = await oldWelcomeRows(!db && directory, id, scope, marker, owned)
    const blacklist = { ...extra.blacklist, ...data.complaintBlacklist }
    const groups = { ...extra.groups, ...data.groups }
    const processed = await copyTables(`legacy-welcome:${scope}`, [
      { name: 'blacklist', rows: () => blacklist, include: owned },
      { name: 'groups', rows: () => groups, include: (key, row) => owned(key, row) && hasWelcomeHistory(row) }
    ], (table, keys) => {
      if (table === 'blacklist') return store._queueGroupWrite(async () => {
        const rows = data.complaintBlacklist, changes = {}
        for (const key of keys) {
          const old = rows[key] || extra.blacklist[key]
          if (!owned(key, old) || old.legacy_removed) continue
          const target = store._complaintBlackKey(id, old.group_openid, scope)
          if (Object.hasOwn(rows, target)) {
            if (rows[target]?.legacy_owner !== scope) recordConflict(summary, 'complaintBlack', old.group_openid)
            continue
          }
          changes[target] = { ...pick(old, ['group_openid', 'operator', 'time']), self_id: id, account_scope: scope, legacy_owner: scope }
        }
        await writeWelcome(store, 'complaintBlacklist', 'complaintBlack', changes, () => Object.assign(rows, changes))
      })
      return store._writeLegacyGroups(keys, async () => {
        const changes = {}, patches = []
        for (const key of keys) {
          const old = data.groups[key] || extra.groups[key]
          if (!owned(key, old)) continue
          if (extra.groups[key] && data.groups[key] && data.groups[key] !== groups[key]) {
            recordConflict(summary, 'changedGroup', old.group_openid)
            continue
          }
          if (old.legacy_version >= 2 && old.legacy_owner === scope) {
            if (old.legacy_conflict) {
              const saved = old.legacy_conflict_reasons
              const known = welcomeReasons.filter(code => Array.isArray(saved) && saved.includes(code))
              recordConflict(summary, known.length ? known : 'unknown', old.group_openid)
            }
            continue
          }
          const patch = welcomePatch(store, old, scope)
          if (patch.legacy_conflict) recordConflict(summary, patch.legacy_conflict_reasons, old.group_openid)
          if (!data.groups[key]) {
            const item = store._defaultGroup(id, old.group_openid)
            // Confine the copy to this owner even if the secondary file has
            // accumulated data from other scoped accounts in the meantime.
            for (const field of ['delivery_scopes', 'member_scopes', 'switch_scopes', 'complaint_scopes']) {
              if (patch[field]) patch[field] = { [scope]: patch[field][scope] }
            }
            changes[key] = { ...item, ...patch }
            continue
          }
          patches.push([old, patch])
          changes[key] = structuredClone({ ...old, ...patch })
        }
        // Preserve live references and unrelated activity updated during I/O.
        await writeWelcome(store, 'groups', 'group', changes, () => {
          for (const [item, patch] of patches) Object.assign(item, patch)
          for (const key of keys) if (changes[key] && !data.groups[key]) data.groups[key] = changes[key]
        })
      })
    })
    const state = { ...completed(processed, summary.conflicts), ...summary, version: 2 }
    await store._queueGroupWrite(async () => {
      if (db) return writeRows(db, [put(marker, state)])
      const legacyOwners = { ...data.legacyOwners, [scope]: state }
      await store.flushJson(true, {
        snapshot: current => ({ ...current, legacyOwners }),
        verify: async file => verify(state, (await read(file)).legacyOwners?.[scope]),
        commit: () => { data.legacyOwners = legacyOwners }
      })
    })
    return state
  })
}
