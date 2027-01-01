import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { syncFriendContact } from './contactMaps.js'
import { getQQBotAccountScope } from './messageIdentity.js'

const batchSize = 128
const active = new Set()
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validId = id => typeof id === 'string' && /^[a-f\d]{32}$/i.test(id)
const validTime = time => Number.isSafeInteger(time) && time >= 0 && time <= 9999999999
const compare = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
const kinds = kind => {
  if (kind === 'all') return ['group', 'friend']
  if (kind === 'group' || kind === 'friend') return [kind]
  throw Error('关系类型无效')
}

function check (ctx) {
  const runtimeScope = getQQBotAccountScope(ctx.id, ctx.bot)
  if (!ctx.id || !ctx.appid || typeof ctx.sandbox !== 'boolean' || !ctx.bot || !ctx.current() ||
      ctx.scope !== JSON.stringify([String(ctx.id), String(ctx.appid), ctx.sandbox]) ||
      (runtimeScope && runtimeScope !== ctx.scope) || (ctx.bot.gl?.accountScope && ctx.bot.gl.accountScope !== ctx.scope)) {
    throw Error('关系任务所属账号或环境已变化')
  }
}

function normalize (kind, source, keepGroupId = false) {
  const result = {}
  for (const type of kinds(kind)) {
    if (!Array.isArray(source?.[type])) throw Error('关系列表缺失')
    const seen = new Set()
    result[type] = source[type].map(row => {
      if (!validId(row?.id) || !validTime(row.time)) throw Error('关系 OpenID 或时间无效')
      const id = row.id.toUpperCase()
      if (seen.has(id)) throw Error('关系列表含重复 OpenID')
      seen.add(id)
      return { id, time: row.time, ...(keepGroupId && type === 'group' && { raw: row.id }) }
    }).sort(compare)
  }
  return result
}

async function syncDirectory (dir) {
  const handle = await open(dir, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function save (dir, name, data) {
  const tmp = join(dir, `${name}.${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, JSON.stringify({ data, checksum: digest(data) }), { mode: 0o600, flag: 'wx', flush: true })
    await rename(tmp, join(dir, name))
    await syncDirectory(dir)
  } finally { await unlink(tmp).catch(() => {}) }
}

async function load (dir, name) {
  let text
  try { text = await readFile(join(dir, name), 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const record = JSON.parse(text)
  if (!record?.data || record.checksum !== digest(record.data)) throw Error('关系任务文件校验失败')
  return record.data
}

// The immutable plan is durable before the first mutation. Only the small
// cursor is replaced per batch, after all stores and contact maps have saved.
async function readJob (dir, scope) {
  const job = await load(dir, 'plan.json')
  if (!job) return null
  if (job.schema !== 1 || job.scope !== scope || !job.id || !Array.isArray(job.rows) ||
      job.rows.some(row => !kinds(job.kind).includes(row.type) || !validId(row.id) || !validTime(row.time) || typeof row.present !== 'boolean')) {
    throw Error('关系任务格式或所属环境无效')
  }
  const cursor = await load(dir, 'cursor.json')
  const { done, skipped } = cursor?.id === job.id ? cursor : { done: 0, skipped: 0 }
  if (![done, skipped].every(Number.isSafeInteger) || skipped < 0 || skipped > done || done > job.rows.length) throw Error('关系任务进度无效')
  return { ...job, done, skipped }
}

function summary ({ kind, backupId, done, skipped, rows }) {
  return { kind, backupId, done, total: rows.length, skipped }
}

export function createRelationService ({ groupInfoStore, userManageStore, inviteStore, qqbotUserInfo,
  root = fileURLToPath(new URL('../db/relations/', import.meta.url)) }) {
  const directory = ctx => resolve(root, 'tasks', digest(ctx.scope))
  const previews = new WeakMap()

  async function scan (ctx, kind) {
    check(ctx)
    if (userManageStore._ready === false) throw Error('用户资料存储尚未就绪')
    const { id, scope } = ctx, result = {}, sources = {}
    for (const type of kinds(kind)) {
      const rows = sources[type] = new Map()
      if (type === 'group') {
        const observed = new Set()
        for await (const row of userManageStore.iterateGroups(id, scope)) {
          if (validId(row.openid) && row.account_scopes?.includes(scope)) observed.add(row.openid)
        }
        for (const [raw, relation] of await groupInfoStore.readGroupRelations(id, scope, observed)) {
          const key = raw.toUpperCase(), prior = rows.get(key)
          if (!prior || raw === key) rows.set(key, { ...relation, raw })
        }
      } else {
        const owner = encodeURIComponent(scope)
        await inviteStore.reconcileRecallDeletions(owner)
        inviteStore.checkSelection()
        const friends = await userManageStore.readFriendRelations(id, scope)
        // Only a scoped, committed user relation contributes to the snapshot.
        // An orphaned recall row still needs to be retired on replacement.
        for (const key of new Set([...friends.keys(), ...Object.keys(inviteStore.getC2cUsers(owner))])) {
          if (!validId(key)) continue
          const contact = inviteStore.friendProjection(owner, key)
          rows.set(key, { ...friends.get(key), projection: contact?.version ?? null, listed: contact?.present })
        }
      }
      result[type] = []
      for (const [key, row] of rows) if (row.present === true) result[type].push({ id: key, time: validTime(row.time) ? row.time : 0 })
      result[type].sort(compare)
      check(ctx)
    }
    // Fingerprint event heads too. A DEL followed by ADD in the same second
    // may produce exactly the same public preview. No event IDs leave here.
    // The operator's confirmation is itself a private message. Its activity
    // timestamp can change between preview and confirmation without a notice.
    const stamp = digest([ctx.scope, ...kinds(kind).map(type => Array.from(sources[type], ([id, row]) =>
      ({ id, version: type === 'group' ? row.version : row.notice })).sort(compare))])
    return { result, sources, stamp }
  }

  async function snapshot (ctx, kind) {
    const { result, sources, stamp } = await scan(ctx, kind)
    // Export the physical spelling while keeping scan order and comparisons
    // independent of casing, including for previously exported backups.
    for (const row of result.group || []) row.id = sources.group.get(row.id).raw
    previews.set(result, stamp)
    return result
  }

  function plan (kind, sources, target) {
    const rows = []
    for (const type of kinds(kind)) {
      const previous = sources[type], wanted = new Map(target[type].map(row => [row.id, row]))
      const ids = new Set(wanted.keys())
      for (const [key, old] of previous) if (old.present || old.listed) ids.add(key)
      for (const key of ids) {
        // Existing group records and new gateway messages use the raw OpenID
        // as a physical key. Fold case only for matching across snapshots.
        const old = previous.get(key), next = wanted.get(key), id = old?.raw || next?.raw || key
        const version = old?.version ?? null
        rows.push({ type, id, present: !!next, time: next?.time ?? 0, version,
          ...(type === 'group' ? { observed: !!old?.observed } : { projection: old?.projection ?? null }) })
      }
    }
    return rows
  }

  async function batch (ctx, job, targets) {
    const { id, scope, bot } = ctx, sep = bot.adapter?.sep || ':', owner = encodeURIComponent(scope)
    const guard = () => check(ctx)
    if (targets[0].type === 'group') {
      return groupInfoStore.applyGroupRelations(id, scope, targets, job, guard, async ({ id: group, present }) => {
        const key = `${id}${sep}${group}`, map = bot.gl
        if (!map) return
        const aliases = new Set([group, group.toUpperCase(), group.toLowerCase()].flatMap(raw => [raw, `${id}${sep}${raw}`]))
        if (present && !map.has(key)) {
          const previous = [...aliases].map(alias => map.get(alias)).find(Boolean)
          await map.set(key, { ...previous, group_id: key, group_openid: group })
        }
        for (const alias of aliases) {
          if ((present && alias === key) || !map.has(alias)) continue
          guard()
          await map.delete(alias)
        }
      })
    }
    const matches = target => {
      const row = inviteStore.friendProjection(owner, target.id)
      return row?.job === job || (row?.version ?? null) === target.projection
    }
    return userManageStore.applyFriendRelations(id, scope, targets, job, guard, matches, async accepted => {
      for (const row of accepted) if (row.changed) qqbotUserInfo?.relationCommitted?.(id, scope, row.id, row.value)
      guard()
      await inviteStore.applyFriendProjections(owner, accepted, job)
      for (const row of accepted) {
        guard()
        await syncFriendContact(bot.fl, id, sep, row.id, row.state)
      }
    })
  }

  async function run (ctx, dir, job, progress) {
    const report = async () => {
      check(ctx)
      await progress?.({ done: job.done, total: job.rows.length })
      check(ctx)
    }
    await report()
    while (job.done < job.rows.length) {
      const start = job.done, type = job.rows[start].type
      let end = start + 1
      while (end < start + batchSize && job.rows[end]?.type === type) end++
      const targets = job.rows.slice(start, end)
      job.skipped += await batch(ctx, job.id, targets)
      job.done += targets.length
      await save(dir, 'cursor.json', { id: job.id, done: job.done, skipped: job.skipped })
      await report()
      await yieldTurn()
      check(ctx)
    }
    // Verify the committed sets through the same readers used for preview. A
    // new gateway notice during the job is authoritative. Report any remaining
    // differences without reapplying old rows over the live notice.
    const actual = (await scan(ctx, job.kind)).result
    const verified = {}
    for (const type of kinds(job.kind)) {
      const expected = new Set(job.rows.filter(r => r.type === type && r.present).map(r => r.id.toUpperCase()))
      let extra = 0
      for (const row of actual[type]) if (!expected.delete(row.id.toUpperCase())) extra++
      verified[type] = { count: actual[type].length, missing: expected.size, extra }
    }
    check(ctx)
    await unlink(join(dir, 'plan.json'))
    await syncDirectory(dir)
    await unlink(join(dir, 'cursor.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
    return { ...summary(job), verified }
  }

  async function exclusive (ctx, work) {
    check(ctx)
    const dir = directory(ctx)
    if (active.has(dir)) throw Error('当前账号已有关系任务正在执行')
    active.add(dir)
    try { return await work(dir, await readJob(dir, ctx.scope)) } finally { active.delete(dir) }
  }

  async function pending (ctx) {
    check(ctx)
    const job = await readJob(directory(ctx), ctx.scope)
    check(ctx)
    return job && summary(job)
  }

  function apply (ctx, kind, target, { before, backupId, progress } = {}) {
    return exclusive(ctx, async (dir, existing) => {
      if (existing) throw Error('当前账号有未完成的关系任务，请先恢复')
      if (typeof backupId !== 'string' || !backupId.trim() || basename(backupId) !== backupId || ['.', '..'].includes(backupId)) throw Error('缺少有效关系备份')
      const expected = normalize(kind, before), wanted = normalize(kind, target, true)
      const { result, sources, stamp } = await scan(ctx, kind)
      if (digest(expected) !== digest(result) || (previews.has(before) && previews.get(before) !== stamp)) throw Error('关系已变化，请重新预览')
      const job = { schema: 1, scope: ctx.scope, kind, id: randomUUID(), backupId, rows: plan(kind, sources, wanted) }
      await mkdir(dir, { recursive: true, mode: 0o700 })
      check(ctx)
      await save(dir, 'plan.json', job)
      return run(ctx, dir, { ...job, done: 0, skipped: 0 }, progress)
    })
  }

  function resume (ctx, { progress } = {}) {
    return exclusive(ctx, (dir, job) => job && run(ctx, dir, job, progress))
  }

  return { snapshot, apply, pending, resume }
}
