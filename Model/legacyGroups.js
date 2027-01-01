import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { getMany, legacyMigrationCheckpoint, migrationBatches, readProgress, runLegacyMigration, saveProgress } from './dataMigration.js'
import { isKnownQQBotOpenid } from './messageIdentity.js'
import { recordConflict } from './legacyScope.js'

const isRow = row => row && typeof row === 'object' && !Array.isArray(row)
const counts = () => ({ processed: 0, verified: 0, conflicts: 0 })
const result = ({ status, processed, verified, conflicts, conflictKeys, unconfirmed, lastError, levelSupplement, supplemented }) => ({
  status, processed, verified, conflicts, ...(unconfirmed && { unconfirmed }), ...(conflictKeys && { conflictKeys }), ...(lastError && { lastError }), ...(levelSupplement && { levelSupplement, supplemented })
})
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right)

// Only other migrations wait for this task. Live writers never wait for a pause.
const migrations = new WeakMap()
async function serializeMigration (store, runtime, work) {
  const previous = migrations.get(store) || Promise.resolve()
  const task = previous.catch(() => {}).then(() => runtime ? runLegacyMigration(runtime, work) : work())
  migrations.set(store, task)
  try { return await task } finally {
    if (migrations.get(store) === task) migrations.delete(store)
  }
}

function checkpoint (name, state, stage, current, total) {
  return legacyMigrationCheckpoint(name, { ...state, status: 'running', stage, current, total, unit: '条' })
}

export function canMigrateGroups (selfId, scope) {
  let owner
  try { owner = JSON.parse(scope) } catch { return false }
  return Boolean(selfId && Array.isArray(owner) && owner[1] && scope === JSON.stringify([String(selfId), String(owner[1]), false]))
}

export function failedMigration (error, state) {
  return { ...(state || counts()), status: 'failed', lastError: String(error?.code || error?.message || error || '群数据尚未就绪或归属不符').slice(0, 160) }
}

function verify (actual, expected) {
  if (!equal(actual, expected)) throw Error('群数据迁移回读不一致')
}

function legacyGroup (id, key) {
  if (!key.startsWith(`${id}:`)) return
  const group = key.slice(id.length + 1)
  if (!isKnownQQBotOpenid(group) || /^%5B.*%5D:/i.test(group)) return
  return group
}

function legacyTarget (id, key, row) {
  if (!isRow(row) || row.account_scope || (row.self_id != null && String(row.self_id) !== id)) return
  const group = legacyGroup(id, key)
  if (row.group_openid && String(row.group_openid) !== group) return
  return group
}

// Scoped records and their time index are written through the existing bulk
// importer. Never give LevelDB's index or a different account to the importer.
async function copyRecords (store, id, scope, state, { recordPrefix, recordOrderKey }, batch) {
  const db = store._db?.db, target = recordPrefix(id, scope)
  const prior = store.meta.legacyGroups?.[scope]
  const pending = new Map(), writes = {}
  const sources = db && await getMany(db, batch)
  const existing = db && await getMany(db, batch.map(key => target + key.slice(id.length + 1)))
  for (const [i, key] of batch.entries()) {
    const row = db ? sources[i] : store.records[key]
    const group = legacyTarget(id, key, row)
    if (!group) continue
    state.processed++
    const name = `${target}${group}`
    const current = db ? existing[i] : store.records[name]
    if (prior.recordsCleared || prior.removedRecords?.[name]) {
      recordConflict(state, prior.recordsCleared ? 'cleared' : 'removedRecord', group)
      state.verified++
      continue
    }
    if (prior.reviewOnly) {
      // v1 did not journal individual skips or deletions. Even an exact
      // 500-row prefix can result from clearing an earlier preview. Never
      // infer permission to republish an absent row from the batch shape.
      if (current) state.verified++
      else {
        recordConflict(state, 'unconfirmed', group)
        state.conflictKeys ||= []
        if (state.conflictKeys.length < 4) state.conflictKeys.push(group)
      }
      continue
    }
    if (prior.metaCopied && !current) {
      recordConflict(state, 'afterCopy', group)
      state.verified++
      continue
    }
    const copy = { ...row, self_id: id, account_scope: scope, group_openid: group }
    if (current) {
      if (!equal(current, copy)) recordConflict(state, 'differentRecord', group)
    } else writes[name] = copy
    pending.set(name, current || copy)
  }
  if (!pending.size) return
  if (db) {
    try {
      await store.migrateFromConfig(writes, true)
    } catch (error) {
      // A failed acknowledgement can follow a successful Level batch. Keep
      // the same read-back barrier as a normal record update before a retry.
      for (const [key, value] of Object.entries(writes)) store._unverifiedRecordUpdates.set(key, { value })
      await store._reconcileRecordUpdates(target)
      throw error
    }
    const keys = [...pending.keys()]
    const rows = await getMany(db, keys)
    const order = await getMany(db, keys.map(key => recordOrderKey(key, pending.get(key))))
    for (const [i, key] of keys.entries()) {
      verify(rows[i], pending.get(key))
      verify(order[i], key)
      state.verified++
    }
    return
  }
  // One atomic file replacement even for large JSON installations. Include
  // scoped updates still waiting on the normal deferred flush.
  const added = await store.migrateFromConfig(writes, true)
  if (!added) await store._writeJsonAtomic(store._jsonPath(), store.records, '_jsonWriteQueue', true)
  await store._jsonWriteQueue
  const saved = JSON.parse(await fs.readFile(store._jsonPath(), 'utf8'))
  for (const [key, value] of pending) {
    verify(saved[key], value)
    state.verified++
  }
}

function copyMeta (meta, id, scope, state, { memberNicknameKey, blackGroupKey, legacyNames }, members, groups) {
  const next = { ...meta }
  const put = (field, key, value, target) => {
    if (next[field] === meta[field]) next[field] = { ...meta[field] }
    state.processed++
    if (!Object.hasOwn(next[field], key)) next[field][key] = value
    else if (!equal(next[field][key], value)) recordConflict(state, field, target)
  }
  const time = meta.recordStartTimes?.[id] ?? meta.recordStartTime
  if (time) put('recordStartTimes', scope, time)
  if (meta.botNicknames?.[id]) put('botNicknames', scope, meta.botNicknames[id])
  for (const key of members) {
    const row = meta.memberNicknames?.[key]
    if (!key.startsWith(`${id}:`) || !row?.nickname || row.account_scope) continue
    const member = key.slice(id.length + 1)
    const selected = legacyNames.get(memberNicknameKey(id, member))
    if ((!selected || selected === key) && isKnownQQBotOpenid(member)) put('memberNicknames', memberNicknameKey(id, member, scope), { ...row, legacy_source: key }, member)
  }
  for (const key of groups) {
    const row = meta.blackGroups?.[key]
    const group = legacyTarget(id, key, row)
    if (!group) continue
    const target = blackGroupKey(id, group, scope)
    // The blacklist was published in the same commit as metaCopied. A
    // missing entry after that commit is a removal, even on a failed retry.
    const prior = meta.legacyGroups?.[scope]
    if ((prior?.metaCopied || prior?.removedBlackGroups?.[target]) && !Object.hasOwn(meta.blackGroups, target)) {
      state.processed++
      recordConflict(state, 'removedBlackGroup', group)
    } else put('blackGroups', target, { ...row, self_id: id, group_openid: group, account_scope: scope }, group)
  }
  return next
}

export function migrateFullGroups (store, id, scope, keys, runtime) {
  return serializeMigration(store, runtime, () => migrateFull(store, id, scope, keys))
}

async function migrateFull (store, id, scope, keys) {
  const state = counts(), name = `legacy-full:${scope}`, backend = store._db
  const commit = run => store._withRecordWriteLock(async () => {
    if (!store._ready || store._db !== backend) throw Error('全量消息存储已变更')
    if (store._unverifiedRecordClear) await store._reconcileRecordClear()
    await store._reconcileRecordUpdates(keys.recordPrefix(id))
    await store.reconcileStatus()
    return run()
  })
  const save = async (meta, progress) => {
    const next = { ...meta, legacyGroups: { ...meta.legacyGroups, [scope]: progress } }
    await store._writeMeta(() => next, true)
    store.meta = next
  }
  try {
    const completed = await commit(async () => {
      const prior = store.meta.legacyGroups?.[scope]
      const reviewOnly = prior?.reviewOnly || store.needsLegacyReview(prior)
      if (prior?.status === 'completed' && !reviewOnly) return result(prior)
      // Mark the interval in which a live clear or unban must survive a restart.
      // Only an old empty timestamp with no explicit decision is ambiguous.
      await save(store.meta, { ...state, ...prior, status: 'running', reviewOnly,
        recordsCleared: prior?.recordsCleared ?? (!reviewOnly && store.meta.recordStartTimes?.[scope] === '') })
    })
    if (completed) return completed

    // Snapshot keys only. Do not pin an open Level iterator across a pause.
    const records = [], members = [], groups = [], prefix = keys.recordPrefix(id)
    const inputs = [[Array.from(store._recordKeys), records]]
    if (!store.meta.legacyGroups[scope].reviewOnly) inputs.push([Object.keys(store.meta.memberNicknames || {}), members],
      [Object.keys(store.meta.blackGroups || {}), groups])
    let current = 0
    const total = inputs.reduce((sum, [list]) => sum + list.length, 0)
    for (const [list, selected] of inputs) {
      for await (const batch of migrationBatches(list)) {
        for (const key of batch) {
          if (!key.startsWith(prefix)) continue
          if (selected === records && !legacyGroup(id, key)) continue
          selected.push(key)
        }
        current += batch.length
        await checkpoint(name, state, 'scan', current, total)
      }
    }
    const copy = batch => commit(() => copyRecords(store, id, scope, state, keys, batch))
    current = 0
    if (backend) {
      for await (const batch of migrationBatches(records)) {
        await copy(batch)
        current += batch.length
        await checkpoint(name, state, 'copy', current, records.length)
      }
    } else if (records.length) {
      await copy(records)
      await checkpoint(name, state, 'copy', records.length, records.length)
    }
    return await commit(async () => {
      const prior = store.meta.legacyGroups[scope]
      if (prior.reviewOnly) {
        // A repeat scan cannot recover the missing v1 deletion history. Keep
        // this distinction visible without retrying a successful read forever.
        state.reviewedV1 = true
        if (state.processed !== state.verified) state.unconfirmed = state.processed - state.verified
      } else {
        const next = copyMeta(store.meta, id, scope, state, keys, members, groups)
        if (state.processed > state.verified) {
          await save(next, { ...state, recordsCleared: prior.recordsCleared, status: 'running', metaCopied: true })
          verify(await store._readMeta(), store.meta)
          state.verified = state.processed
        }
      }
      await save(store.meta, { ...state, version: 2, status: 'completed' })
      return result(store.meta.legacyGroups[scope])
    })
  } catch (error) {
    const failed = failedMigration(error, state)
    await commit(() => {
      const prior = store.meta.legacyGroups?.[scope]
      // A failure entering review must not turn an old completion into a
      // normal failed import that is allowed to recreate missing records.
      if (prior?.status !== 'completed') return save(store.meta, { ...prior, ...failed })
    }).catch(() => {})
    return result(failed)
  }
}

function historicalBot (state, scope) {
  // Neither a role nor a proactive permission survives an offline import.
  return { account_scope: scope, member_openid: state.member_openid || '', joined_at: state.joined_at || '',
    allow_proactive_msg: false, allow_proactive_msg_known: false, member_role_received: false }
}

function * cacheRows (store, id, scope, keys) {
  for (const key of keys) {
    const row = store._data.get(key)
    const group = legacyTarget(id, key, row)
    if (!group) continue
    const oldInfo = isRow(row.info) && !row.info_scope && !row.info.account_scope && (!row.info.group_openid || row.info.group_openid === group)
    const oldState = isRow(row.bot_state) && !row.bot_state.account_scope
    if (!oldInfo && !oldState) continue
    const current = row.account_cache?.[scope] || {}, patch = {}
    if (oldInfo && !Object.hasOwn(current, 'info')) patch.info = { ...row.info }
    if (oldState && !Object.hasOwn(current, 'bot_state')) {
      // Keep the original snapshot on the row. Only identity and join time
      // carry over. Roles, permissions and freshness require a live lookup.
      patch.bot_state = historicalBot(row.bot_state, scope)
    }
    const conflict = (oldInfo && !patch.info) || (oldState && !patch.bot_state)
    const value = Object.keys(patch).length ? { ...row, self_id: id, group_openid: group,
      account_cache: { ...row.account_cache, [scope]: { ...current, ...patch } } } : row
    yield [key, value, conflict, row]
  }
}

async function saveJsonGroups (store, file, scope, progress, rows) {
  const journal = { ...store._legacyGroups, [scope]: progress }
  const data = Object.fromEntries(store._data)
  for (const [key, row] of rows) data[key] = row
  data.__legacyGroups = journal
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await fs.writeFile(tmp, JSON.stringify(data), { flush: true })
    verify(JSON.parse(await fs.readFile(tmp, 'utf8')), data)
    try { await fs.rename(tmp, file) } catch (error) {
      // A lost rename acknowledgement must not let the next JSON writer
      // overwrite the new rows and journal with its stale in-memory view.
      const saved = await fs.readFile(file, 'utf8').catch(() => null)
      if (saved !== JSON.stringify(data)) throw error
    }
  } catch (error) {
    await fs.unlink(tmp).catch(() => {})
    throw error
  }
  for (const [key, row] of rows) store._data.set(key, row)
  store._legacyGroups = journal
}

// LevelDB takes a POSIX record lock, not a BSD flock. Node's fs API cannot
// acquire that lock. Hold a shared lock in the copying process itself until
// all files have been closed. Never open Level on the original directory.
const copyOfflineLevel = String.raw`
import fcntl, os, re, shutil, stat, sys
source, dest = sys.argv[1:]
os.fchdir(os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW))
def reader(name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        raise ValueError('not a regular LevelDB file')
    return os.fdopen(fd, 'rb')
with reader('LOCK') as lock:
    try:
        fcntl.lockf(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(73)
    with reader('CURRENT') as current:
        header = current.read(256)
    if not re.fullmatch(b'MANIFEST-[0-9]+\n', header):
        raise ValueError('invalid CURRENT')
    manifest = header.decode('ascii').strip()
    files = [n for n in os.listdir('.') if re.fullmatch(r'[0-9]+\.(log|ldb|sst)', n)]
    if not any(n.endswith('.log') for n in files):
        raise ValueError('missing LevelDB journal')
    with open(os.path.join(dest, 'CURRENT'), 'xb') as output:
        output.write(header)
    for name in [manifest] + files:
        with reader(name) as src, open(os.path.join(dest, name), 'xb') as dst:
            shutil.copyfileobj(src, dst)
`

export async function withOfflineGroups (directory, read) {
  const work = await fs.mkdtemp(resolve(tmpdir(), 'qqbot-groups-'))
  try {
    try {
      await promisify(execFile)('python3', ['-I', '-S', '-c', copyOfflineLevel, directory, work])
    } catch (error) {
      if (error.code === 73) throw Error('旧 LevelDB 正在使用，请停用旧库后重试')
      if (error.code === 'ENOENT') throw Error('未找到 python3，无法安全锁定旧 LevelDB')
      if (error.stderr?.includes('Errno 28')) throw Error('ENOSPC，旧 LevelDB 工作副本磁盘空间不足')
      throw Error('无法只读锁定或复制旧 LevelDB，请核对 POSIX 锁、权限、CURRENT、LOCK 和数据文件')
    }
    const { Level } = await import('level')
    const db = new Level(work, { valueEncoding: 'json', createIfMissing: false, paranoidChecks: true })
    try {
      await db.open()
      return await read(db)
    } finally { await db.close() }
  } finally { await fs.rm(work, { recursive: true, force: true }) }
}

function supplementalCache (key, row, id, scope, completed) {
  const group = legacyGroup(id, key)
  if (!group || !isRow(row) || (row.self_id != null && String(row.self_id) !== id) ||
      (row.group_openid && row.group_openid !== group)) throw Error('旧 LevelDB 群资料与存储键不符')
  if (row.account_scope && row.account_scope !== scope) return
  const membership = row.robot_memberships?.[scope]
  const owner = row.robot_membership_scope || row.robot_membership_event?.scope
  if (membership?.present === false || (!membership && (!owner || owner === scope) && row.robot_present === false)) return
  const cache = row.account_cache?.[scope]
  // An already migrated source may have retired the original unscoped
  // snapshot. Never reconstruct a missing scoped value from that snapshot.
  const field = (name, tag) => {
    if (Object.hasOwn(cache || {}, name)) return cache[name]
    if (tag === scope || (!tag && !completed && !Object.hasOwn(row, 'account_cache'))) return row[name]
  }
  const info = field('info', row.info_scope || row.info?.account_scope || row.account_scope)
  const state = field('bot_state', row.bot_state?.account_scope || row.account_scope)
  const patch = {}
  if (info != null && (!isRow(info) || (info.group_openid && info.group_openid !== group))) throw Error('旧 LevelDB 群资料内容与群号不符')
  if (state != null && !isRow(state)) throw Error('旧 LevelDB 群身份格式无效')
  if (info && (!info.account_scope || info.account_scope === scope)) patch.info = info
  if (isRow(state) && (!state.account_scope || state.account_scope === scope)) patch.bot_state = historicalBot(state, scope)
  if (patch.info || patch.bot_state) return { group, patch }
}

async function supplementGroups (store, id, scope, file, directory, prior) {
  const name = `legacy-groups:${scope}`, pending = [], original = new Map(store._data)
  try {
    await withOfflineGroups(directory, async db => {
      const completed = (await readProgress(db, name))?.status === 'completed'
      const prefix = `group:${id}:`
      let scanned = 0
      for await (const batch of migrationBatches(db.iterator({ gte: prefix, lt: prefix + '\uffff', fillCache: false }))) {
        for (const [raw, row] of batch) {
          const key = raw.slice(6), candidate = supplementalCache(key, row, id, scope, completed)
          if (candidate) pending.push({ key, ...candidate })
        }
        scanned += batch.length
        await checkpoint(name, prior, 'scan', scanned, 0)
      }
    })
    return await store._withLegacyWrite([], async () => {
      if (store._db || store._legacyGroups[scope] !== prior) throw Error('群资料存储已变更')
      const rows = []
      // JSON is authoritative, including explicit nulls, cleared scopes and
      // membership changes committed while the independent copy was read.
      for (const { key, group, patch } of pending) {
        const row = store._data.get(key)
        if (row !== original.get(key) || store.membershipEpoch(id, group, scope)) continue
        if (store._data.has(key)) {
          if (!legacyTarget(id, key, row) || row.robot_present === false || row.robot_memberships?.[scope] ||
              row.robot_membership_scope === scope || row.robot_membership_event?.scope === scope) continue
          // A removed cache must stay removed. Fill only a genuinely missing
          // component, never individual fields of a current snapshot.
          const current = row.account_cache?.[scope]
          if (Object.hasOwn(row, 'account_cache') && (!isRow(current) || !Object.keys(current).length)) continue
          for (const field of Object.keys(patch)) {
            if (Object.hasOwn(current || {}, field) || Object.hasOwn(row, field)) delete patch[field]
          }
          if (!Object.keys(patch).length) continue
        }
        rows.push([key, { ...row, self_id: id, group_openid: group, account_cache: {
          ...row?.account_cache, [scope]: { ...row?.account_cache?.[scope], ...patch }
        } }])
      }
      const state = { ...prior, levelSupplement: 1, supplemented: rows.length,
        processed: (prior.processed || 0) + pending.length, verified: (prior.verified || 0) + pending.length,
        conflicts: (prior.conflicts || 0) + pending.length - rows.length }
      await saveJsonGroups(store, file, scope, state, rows)
      return result(state)
    })
  } catch (error) {
    const message = `旧群资料 LevelDB 补迁移未完成，已保留现用 JSON 和旧库：${error.message}`
    globalThis.logger?.warn?.(`[QQBot-Plugin] ${message}`)
    return failedMigration(Error(message), result(prior))
  }
}

export function migrateGroupCache (store, id, scope, file, runtime, directory) {
  return serializeMigration(store, runtime, async () => {
    const primary = await migrateCache(store, id, scope, file)
    const prior = store._legacyGroups[scope]
    if (primary.status !== 'completed' || !store.needsLegacySupplement(scope, prior)) return primary
    return supplementGroups(store, id, scope, file, directory, prior)
  })
}

async function migrateCache (store, id, scope, file) {
  const db = store._db?.db, name = `legacy-groups:${scope}`, state = counts()
  const commit = (keys, run) => store._withLegacyWrite(keys, () => {
    if (db !== store._db?.db) throw Error('群资料存储已变更')
    return run()
  })
  // Include rows being created when migration starts, without blocking new writes.
  await Promise.allSettled(store._updateQueues.values())
  await commit([...store._unverifiedLevelWrites.keys()], () => {})
  const prior = db ? await readProgress(db, name) : store._legacyGroups[scope]
  if (prior?.status === 'completed') return result(prior)
  try {
    const keys = [...store._data.keys()], pending = []
    // Include row sizes in migrationBatches' byte limit, but never use a
    // sampled value to overwrite a later update inside the write queue.
    function * samples () {
      for (const key of keys) yield [key, key.startsWith(`${id}:`) ? store._data.get(key) : null]
    }
    let current = 0
    for await (const batch of migrationBatches(samples())) {
      const selected = batch.filter(([, row]) => row).map(([key]) => key)
      if (!db) pending.push(...cacheRows(store, id, scope, selected))
      else if (selected.length) {
        await commit(selected, () => copyCacheBatch(store, id, scope, selected, state))
      }
      current += batch.length
      await checkpoint(name, state, db ? 'copy' : 'scan', current, keys.length)
    }
    if (!db) return await commit([], async () => {
      // _update replaces the row object. Rebuild only changed proposals
      // after entering the queue, including updates to unrelated fields.
      const rows = []
      for (const proposal of pending) {
        const [key, , , original] = proposal
        if (store._data.get(key) === original) rows.push(proposal)
        else rows.push(...cacheRows(store, id, scope, [key]))
      }
      state.processed = rows.length
      state.conflicts = rows.filter(([, , conflict]) => conflict).length
      const completed = { ...state, status: 'completed', verified: state.processed }
      await saveJsonGroups(store, file, scope, completed, rows)
      return completed
    })
    const completed = { ...state, status: 'completed', verified: state.processed }
    await saveProgress(db, name, completed)
    return completed
  } catch (error) {
    const failed = failedMigration(error, state)
    if (db) await saveProgress(db, name, failed).catch(() => {})
    else await commit([], () => saveJsonGroups(store, file, scope, failed, [])).catch(() => {})
    return result(failed)
  }
}

async function copyCacheBatch (store, id, scope, keys, state) {
  const db = store._db.db, batch = [...cacheRows(store, id, scope, keys)]
  if (!batch.length) return
  state.processed += batch.length
  state.conflicts += batch.filter(([, , conflict]) => conflict).length
  const ops = batch.filter(([key, row]) => row !== store._data.get(key)).map(([key, value]) => ({ type: 'put', key: `group:${key}`, value }))
  try {
    if (ops.length) await db.batch(ops, { sync: true })
    const saved = await getMany(db, batch.map(([key]) => `group:${key}`))
    for (const [i, [key, row]] of batch.entries()) {
      verify(saved[i], row)
      store._data.set(key, row)
      state.verified++
    }
  } catch (error) {
    for (const op of ops) store._unverifiedLevelWrites.set(op.key.slice(6), { value: op.value })
    for (const op of ops) await store._reconcileLevelWrite(op.key.slice(6))
    throw error
  }
}
