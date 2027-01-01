import fs from 'node:fs'
import { join } from 'node:path'
import { getTime, pluginPath } from './common.js'
import { isKnownQQBotOpenid } from './messageIdentity.js'

const JSON_DATA_DIR = join(process.cwd(), 'data', 'QQBotChat')
const LEVEL_DATA_DIR = join(pluginPath, 'db', 'chat')
const RECORD_TTL_MS = 31 * 24 * 60 * 60 * 1000
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000
const LEVEL_CACHE_MAX = 20000
const STATS_CACHE_MAX = 5000
const STATS_CACHE_TTL_MS = 60 * 1000
const DELETE_BATCH_SIZE = 1000
const UPDATE_LANE_COUNT = 256
const MEMBER_RETRY_LIMIT = 4096
const migrationKey = key => key.startsWith('migration:v1:') || key.startsWith('migration-copy:v1:')
const accountKey = (selfId, accountScope) => accountScope ? `${selfId}:${encodeURIComponent(accountScope)}` : selfId
const userIdentity = id => typeof id === 'string' && /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id

function dayKey (offset = 0, time = Date.now()) {
  return new Date(time + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10)
}

function parseTimestamp (value) {
  if (!value) return new Date()
  const numeric = Number(value)
  if (Number.isFinite(numeric) && String(value).trim()) {
    return new Date(numeric > 10000000000 ? numeric : numeric * 1000)
  }
  return new Date(value)
}

function periodDays (period, time) {
  const size = period === 'month' ? 30 : period === 'week' ? 7 : 1
  const start = period === 'yesterday' ? 1 : 0
  return Array.from({ length: size }, (_, index) => dayKey(-(index + start), time))
}

function rankDay (item) {
  // nickname_at dates one event in a legacy bucket. Processing timestamps
  // (first_time, last_time and updated_at) cannot date the remaining speech.
  if (!item.business_day && !item.legacy_utc && Number.isFinite(item.nickname_at) && Math.abs(item.nickname_at) <= 8640000000000000 &&
      new Date(item.nickname_at).toISOString().slice(0, 10) === item.day) return dayKey(0, item.nickname_at)
  return item.day
}

function rankReceiptMessage (row) {
  return typeof row?.message === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.day) ? row.message : ''
}

function rankRootOrder (a, b) {
  return a.day.localeCompare(b.day) || a.user.localeCompare(b.user) || a.id.localeCompare(b.id)
}

// Older transfers left their UTC receipts intact. Only an existing forward
// path to a counted root proves that an ID was already reconciled. A new
// link or a reverse lookup can bring in a separately counted UTC message.
function unreconciledRankIds (receipts, counted) {
  if (!counted.length) return [...receipts.keys()]
  const covered = new Set(counted.map(row => row.id))
  if (covered.size === receipts.size) return []
  const children = new Map()
  for (const [id, copies] of receipts) {
    for (const row of copies.values()) {
      const parent = rankReceiptMessage(row)
      if (!parent || parent === id) continue
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push(id)
    }
  }
  for (const parent of covered) for (const id of children.get(parent) || []) covered.add(id)
  return [...receipts.keys()].filter(id => !covered.has(id))
}

// Keep one row in the common case. A staged update replaces its own saved
// spelling before the different spellings are compared.
function addMemberMarker (map, id, marker) {
  const previous = map.get(id)
  if (!previous || previous.user_openid === marker.user_openid) return map.set(id, marker)
  if (!Array.isArray(previous)) return map.set(id, [previous, marker])
  const index = previous.findIndex(row => row.user_openid === marker.user_openid)
  if (index < 0) previous.push(marker)
  else previous[index] = marker
}

function memberMarkerTime (marker) {
  return marker.event_at ?? (Date.parse(marker.updated_at) || 0)
}

function compareObservation (at, event, priorAt, prior) {
  if (event?.stream && event.stream === prior?.stream && Number.isSafeInteger(event.seq) && Number.isSafeInteger(prior.seq)) return event.seq - prior.seq
  return (at ?? -Infinity) - (priorAt ?? -Infinity)
}

function afterMembership (at, event, marker) {
  return compareObservation(at, event, memberMarkerTime(marker), marker.member_event || marker.kick_after) > 0
}

function rankBoundary (marker) {
  return marker?.member_boundary || (marker?.member_event || marker?.left || marker?.speech_at !== marker?.event_at ? marker : null)
}

function currentRankCard (at, event, boundary) {
  if (!boundary) return true
  const prior = boundary.member_event || boundary.kick_after
  if (prior?.stream && prior.stream === event?.stream && Number.isSafeInteger(prior.seq) && Number.isSafeInteger(event.seq)) return event.seq > prior.seq
  return boundary.left ? at > memberMarkerTime(boundary) : at >= memberMarkerTime(boundary)
}

function newerRankName (at, event, priorAt, prior) {
  return Math.floor(at / 1000) === Math.floor(priorAt / 1000)
    ? compareObservation(at, event, priorAt, prior) >= 0 : at > (priorAt || 0)
}

function retainSpeech (marker, previous) {
  if (compareObservation(previous?.speech_at, previous?.speech_event, marker.speech_at, marker.speech_event) > 0) {
    marker.speech_at = previous.speech_at
    marker.speech_event = previous.speech_event
  }
  return marker
}

function recordMemberSpeech (marker, at, event) {
  // Scoped rows also receive joins and departures without a checkpoint.
  // Keep their time separate from speech, just like sequenced events.
  const membership = marker.member_event || (marker.account_scope && marker.event_at != null &&
    (marker.left || marker.event_at !== marker.speech_at))
  if (!membership) {
    marker.left = false
    marker.event_at = at
    marker.updated_at = new Date().toISOString()
  }
  marker.speech_at = at
  if (event) marker.speech_event = event
  else delete marker.speech_event
  return marker
}

function withSpeechPresence (marker, speech) {
  if (!speech || !afterMembership(speech.speech_at, speech.speech_event, marker)) return marker
  // Speech proves presence without replacing the membership event. Keep the actual
  // join/leave selected across spellings available to the role cache.
  const present = { ...speech, left: false, event_at: speech.speech_at, member_boundary: memberEvidence(marker) }
  delete present.member_event
  delete present.kick_after
  return present
}

function newerMemberMarker (marker, previous) {
  // The HTTP request observed a gateway watermark, not a synthetic event.
  // A later join in that Session can have a whole-second timestamp.
  if (marker.kick_after && marker.kick_after.stream === previous.member_event?.stream) return marker.kick_after.seq >= previous.member_event.seq
  if (previous.kick_after && previous.kick_after.stream === marker.member_event?.stream) return marker.member_event.seq > previous.kick_after.seq
  const at = memberMarkerTime(marker), prior = memberMarkerTime(previous)
  if (at !== prior) return at > prior
  if (marker.left !== previous.left) return marker.left
  // Point reads visit the canonical spelling first, lists may scan in any order.
  return marker.user_openid < previous.user_openid
}

// Reduce by Session first. A later timestamp cannot restore a lower sequence,
// even when another Session has since become the visible event on that key.
function resolveMemberMarkers (markers) {
  const sessions = new Map()
  let speech
  const consider = marker => {
    const event = marker.member_event
    const stream = event?.stream && Number.isSafeInteger(event.seq) ? event.stream : null
    const prior = sessions.get(stream)
    const ordered = prior && stream && event.seq !== prior.member_event.seq
    if (ordered ? event.seq > prior.member_event.seq : !prior || newerMemberMarker(marker, prior)) sessions.set(stream, marker)
  }
  for (const marker of markers) {
    if (compareObservation(marker.speech_at, marker.speech_event, speech?.speech_at, speech?.speech_event) > 0) speech = marker
    if (marker.member_event || marker.left || marker.speech_at == null || marker.speech_at !== marker.event_at) consider(marker)
    for (const other of marker.member_alternates || []) {
      consider({ ...marker, ...memberEvidence(other) })
    }
  }
  let latest
  for (const marker of sessions.values()) {
    if (!latest || newerMemberMarker(marker, latest)) latest = marker
  }
  return { latest: latest || speech, sessions, speech }
}

function memberEvidence (marker) {
  return { member_event: marker.member_event, kick_after: marker.kick_after, left: marker.left, event_at: memberMarkerTime(marker), updated_at: marker.updated_at }
}

function hasMemberEvent (marker) {
  return Boolean(marker?.member_event || marker?.member_alternates)
}

function keepMemberMarker (marker) {
  return marker.left || marker.account_scope || hasMemberEvent(marker) || marker.speech_at
}

// Only store the other Sessions' event fields. The physical row owns the
// exact account, group and user spelling, and carries speech independently.
function mergeMemberMarker (previous, incoming) {
  if (!previous) return incoming
  const { latest, sessions, speech } = resolveMemberMarkers([previous, incoming])
  const candidates = [...sessions.values()]
  if (!incoming.member_alternates && !candidates.includes(incoming) && speech !== incoming) return previous
  const merged = retainSpeech({ ...incoming, ...memberEvidence(latest) }, speech)
  if (candidates.length > 1) merged.member_alternates = candidates.filter(row => row !== latest).map(memberEvidence)
  else delete merged.member_alternates
  return merged
}

function latestMemberMarker (markers) {
  if (Array.isArray(markers) && markers.length < 2) markers = markers[0] || null
  const { latest, speech } = Array.isArray(markers) ? resolveMemberMarkers(markers) : { latest: markers, speech: markers }
  const marker = withSpeechPresence(latest, speech)
  if (!marker?.member_alternates) return marker
  const visible = { ...marker }
  delete visible.member_alternates
  return visible
}

class ChatStore {
  constructor () {
    this.type = 'level'
    this._data = {}
    this._db = null
    this._saveTimer = null
    this._writeQueue = Promise.resolve()
    this._migrationQueue = Promise.resolve()
    this._migrations = new Map()
    this._writeSeq = 0
    this._ready = false
    this._userRecords = new Map()
    this._legacyUsers = new Map()
    this._cacheOrder = new Map()
    this._statsCache = new Map()
    this._statsCacheByUser = new Map()
    this._updateLanes = Array.from({ length: UPDATE_LANE_COUNT }, () => Promise.resolve())
    this._lastCleanup = 0
    this._memberOverrides = new Map()
    this._memberWrites = new Map()
    this._memberRetries = new Map()
    this._memberRetryTimer = null
  }

  _jsonPath () { return join(JSON_DATA_DIR, 'chat.json') }

  get _sealed () { return this._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed }

  async init () {
    if (this._maintenanceClosing || this._sealed) throw Error('群排行存储已关闭')
    if (this._ready) return
    this.type = 'level'
    this._secondaryChat = false
    this._data = {}
    this._userRecords = new Map()
    this._legacyUsers.clear()
    this._cacheOrder = new Map()
    this._statsCache = new Map()
    this._statsCacheByUser = new Map()
    this._updateLanes = Array.from({ length: UPDATE_LANE_COUNT }, () => Promise.resolve())
    this._lastCleanup = Date.now()
    let data
    try {
      data = JSON.parse(fs.readFileSync(this._jsonPath(), 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('群排行 JSON 格式无效')
      this.type = 'json'
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      const marker = join(LEVEL_DATA_DIR, 'CURRENT'), existingLevel = fs.existsSync(marker)
      try {
        const { default: Level } = await import('./level.js')
        fs.mkdirSync(LEVEL_DATA_DIR, { recursive: true })
        this._db = new Level(LEVEL_DATA_DIR, { skipCleanupPrefixes: ['left:'] })
        await this._db.db.open()
      } catch (err) {
        if (this._db) { try { await this._db.close() } catch {} this._db = null }
        if (existingLevel || fs.existsSync(marker) || ['QQBOT_LEVEL_INCOMPLETE', 'EACCES', 'EPERM', 'EIO'].includes(err.code)) throw err
        logger.error('[QQBot-Plugin] chatStore LevelDB init failed, fallback to json:', err.message)
        this.type = 'json'
      }
    }
    if (this.type === 'json') {
      this._secondaryChat = fs.existsSync(join(LEVEL_DATA_DIR, 'CURRENT'))
      fs.mkdirSync(JSON_DATA_DIR, { recursive: true })
      for (const [key, value] of Object.entries(data || {})) {
        if (!migrationKey(key) && this._isExpired(value)) continue
        this._data[key] = value
        this._indexUserRecord(key, value)
      }
      if (data && Object.keys(data).length !== Object.keys(this._data).length) this._scheduleSave()
    }
    this._ready = true
  }

  migrateLegacy (selfId, scope, runtime) {
    if (this._maintenanceClosing || this._sealed) return Promise.reject(Error('群排行存储已关闭'))
    const run = this._migrationQueue.then(async () => {
      const { migrateLegacyChat } = await import('./legacyChat.js')
      return migrateLegacyChat(this, selfId, scope, LEVEL_DATA_DIR, mergeMemberMarker, runtime)
    })
    this._migrationQueue = run.catch(() => {})
    return run
  }

  // Only the read/modify/write of a Level batch or the final JSON rename
  // needs exclusion. Never wait for a migration checkpoint inside this gate.
  async _publishMigration (scope, work) {
    const prior = Promise.allSettled([...this._updateLanes, ...this._memberWrites.values()])
    const run = prior.then(work).finally(() => {
      this._legacyUsers.clear()
      this._statsCache.clear()
      this._statsCacheByUser.clear()
    })
    const done = run.catch(() => {})
    this._migrations.set(scope, done)
    try { return await run } finally {
      if (this._migrations.get(scope) === done) this._migrations.delete(scope)
    }
  }

  _withMessage (key, selfId, scope, work) {
    return this._withUser(key, async () => {
      if (!scope || !this._secondaryChat) return work()
      const { withLegacyChatSource } = await import('./legacyChat.js')
      return withLegacyChatSource(this, selfId, scope, LEVEL_DATA_DIR, work)
    })
  }

  _scheduleSave (delay = 1000) {
    if (this._maintenanceClosing || this._sealed) return
    if ((this.type === 'level' && this._db) || this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this.flush(true).catch(error => {
        logger.error('[QQBot-Plugin] chatStore JSON save error:', error.message)
      })
    }, delay)
  }

  _makeKey (selfId, userOpenid, scope, targetOpenid, day, accountScope) {
    return `${this._userIndexKey(selfId, userOpenid, accountScope)}:${scope}:${targetOpenid || '-'}:bj:${day}`
  }

  _makeRankKey (selfId, groupOpenid, userOpenid, day, accountScope) {
    return `rank:${accountKey(selfId, accountScope)}:${groupOpenid}:${userOpenid}:bj:${day}`
  }

  _makeLeftMemberKey (selfId, groupOpenid, userOpenid, accountScope) {
    return `left:${accountKey(selfId, accountScope)}:${groupOpenid}:${userOpenid}`
  }

  _userIndexKey (selfId, userOpenid, accountScope) {
    return `${accountKey(selfId, accountScope)}:${userIdentity(userOpenid)}`
  }

  _noteSpelling (aliases, name, group) {
    const id = userIdentity(name)
    if (id === name) return
    const key = group ? `${group}:${id}` : id
    if (!aliases.has(key)) aliases.set(key, new Set())
    aliases.get(key).add(name)
  }

  // Index noncanonical spellings once per account and store prefix. A cold
  // member lookup should not need to walk the account's message receipts.
  async _legacyAliases (selfId, accountScope, kind, group, secondary) {
    const owner = String(accountKey(selfId, accountScope))
    const db = secondary || (this.type === 'level' && this._db?.db)
    // Level can seek directly to one group's receipts. JSON has no range
    // iterator, so share its single key scan across groups in this account.
    const target = db && kind === 'rank' ? `${owner}:${group}` : owner
    const index = secondary ? `secondary:${kind}:${target}` : kind ? `${kind}:${target}` : owner
    if (!this._legacyUsers.has(index)) {
      const aliases = new Map()
      const load = async () => {
        // A pending change can finish writing while the cold key scan waits.
        if (kind === 'left') for (const item of this._memberOverrides.values()) {
          if (accountKey(item.self_id, item.account_scope) === owner) this._noteSpelling(aliases, item.user_openid, item.group_openid)
        }
        const ranges = kind === 'left' ? [['left:', /^([^:]+):([a-f\d]{32})$/i]]
          : kind === 'rank' ? [['rank:', /^([^:]+):([a-f\d]{32}):/i], ['rankid:', /^([^:]+):([a-f\d]{32}):[^:]+$/i]]
          : [['', /^([a-f\d]{32}):(?:group|private):/i]]
        for (const [kindPrefix, pattern] of ranges) {
          const prefix = `${kindPrefix}${target}:`, base = `${kindPrefix}${owner}:`
          const inspect = key => {
            if (!key.startsWith(prefix)) return
            const match = pattern.exec(key.slice(base.length))
            if (match) this._noteSpelling(aliases, kind ? match[2] : match[1], kind && match[1])
          }
          const range = this._prefixRange(prefix)
          const keys = db?.keys?.(range) || db?.iterator?.(range)
          if (keys) for await (const entry of keys) inspect(Array.isArray(entry) ? entry[0] : entry)
          else for (const key in this._data) inspect(key)
        }
      }
      const ready = load().catch(error => { this._legacyUsers.delete(index); throw error })
      this._legacyUsers.set(index, { ready, aliases })
    }
    const { ready, aliases } = this._legacyUsers.get(index)
    await ready
    return aliases
  }

  async _userSpellings (selfId, user, accountScope, kind, group, secondary) {
    if (typeof user !== 'string' || !/^[A-F\d]{32}$/.test(user)) return [user]
    const aliases = await this._legacyAliases(selfId, accountScope, kind, group)
    const key = group ? `${group}:${user}` : user
    const names = [user, ...(aliases.get(key) || [])]
    if (!secondary) return names
    const other = await this._legacyAliases(selfId, accountScope, kind, group, secondary)
    return [...new Set([...names, ...(other.get(key) || [])])]
  }

  // A member window can commit while speech is reading a cold marker. Only
  // serialize overlapping writes, and merge against the committed row.
  async _withMemberWrites (keys, work) {
    const prior = new Set(keys.map(key => this._memberWrites.get(key)).filter(Boolean))
    const write = Promise.allSettled(prior).then(work)
    for (const key of keys) this._memberWrites.set(key, write)
    try { return await write } finally {
      for (const key of keys) if (this._memberWrites.get(key) === write) this._memberWrites.delete(key)
    }
  }

  async _persistSpeech (selfId, group, user, at, rows, userKey, extra) {
    const { accountScope } = extra
    const key = this._makeLeftMemberKey(selfId, group, user, accountScope)
    const saved = await this._getRecord(key)
    return this._withMemberWrites([key], async () => {
      const current = this._data[key] || saved
      // One canonical row suffices: all membership views compare speech across
      // spellings. Never commit an unflushed window's gateway event here.
      const newer = Number.isFinite(at) && (!current || (compareObservation(at, extra.messageEvent, current.speech_at, current.speech_event) > 0 &&
        (current.member_event || current.kick_after || (!current.left && current.speech_at === current.event_at) || at > memberMarkerTime(current))))
      if (newer) {
        const marker = current ? { ...current } : { self_id: selfId, group_openid: group, user_openid: user,
          ...(accountScope && { account_scope: accountScope }) }
        rows.push([key, recordMemberSpeech(marker, at, extra.messageEvent)])
      }
      if (rows.length) await this._persistRecords(rows, userKey, extra)
      return newer
    })
  }

  _prefixRange (prefix) {
    const last = prefix.charCodeAt(prefix.length - 1)
    return { gte: prefix, lt: `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}` }
  }

  _indexUserRecord (key, item) {
    if (!item?.self_id || !item?.user_openid || !['group', 'private'].includes(item.scope)) return
    const indexKey = this._userIndexKey(item.self_id, item.user_openid, item.account_scope)
    let records = this._userRecords.get(indexKey)
    if (!records) {
      records = new Set()
      this._userRecords.set(indexKey, records)
    }
    records.add(key)
  }

  _unindexUserRecord (key, item) {
    if (!item?.self_id || !item?.user_openid || !['group', 'private'].includes(item.scope)) return
    const indexKey = this._userIndexKey(item.self_id, item.user_openid, item.account_scope)
    const records = this._userRecords.get(indexKey)
    if (!records) return
    records.delete(key)
    if (!records.size) this._userRecords.delete(indexKey)
  }

  _cacheRecord (key, item) {
    const previous = this._data[key]
    if (previous) this._unindexUserRecord(key, previous)
    this._data[key] = item
    this._indexUserRecord(key, item)
    if (this.type !== 'level') return item

    this._cacheOrder.delete(key)
    this._cacheOrder.set(key, true)
    while (this._cacheOrder.size > LEVEL_CACHE_MAX) {
      const oldestKey = this._cacheOrder.keys().next().value
      this._removeRecord(oldestKey)
    }
    return item
  }

  async _getRecord (key, source) {
    let item = this._data[key]
    if (item) {
      if (this._isExpired(item)) {
        this._removeRecord(key)
        await this._persistDeletes([key])
        return null
      }
      if (this.type === 'level') {
        this._cacheOrder.delete(key)
        this._cacheOrder.set(key, true)
      }
      return item
    }
    if (this.type !== 'level' || !this._db) return source ? source.get(key) : null

    try {
      item = await this._db.db.get(key)
    } catch (err) {
      if (err.notFound || err.code === 'LEVEL_NOT_FOUND') return null
      throw err
    }
    // A member window may have committed a newer marker while this read waited.
    item = this._data[key] || item
    if (!item) return null
    if (item?.expiredTime) {
      item = { ...item }
      delete item.expiredTime
    }
    if (this._isExpired(item)) {
      await this._persistDeletes([key])
      return null
    }
    return this._cacheRecord(key, item)
  }

  _withUser (key, work) {
    if (this._sealed) return Promise.reject(Error('群排行存储已关闭'))
    let lane = 0
    for (let index = 0; index < key.length; index++) lane = (lane * 31 + key.charCodeAt(index)) % UPDATE_LANE_COUNT
    const pending = this._updateLanes[lane].then(work)
    this._updateLanes[lane] = pending.then(() => undefined, error => { if (this._maintenanceClosing) this._maintenanceFailure = error })
    return pending
  }

  async _persistRecords (records, userKey, { durable, deliveryKey } = {}) {
    if (this.type === 'level' && this._db) {
      const expiredTime = getTime(30)
      const ops = records.map(([key, item]) => ({
        type: 'put',
        key,
        value: key.startsWith('left:') ? item : { ...item, expiredTime }
      }))
      try { await this._db.batchWithExpiry(ops, durable ? { sync: true } : undefined) } catch (error) {
        // The batch may have committed. Re-read these rows before another
        // update instead of publishing or rewriting a speculative total.
        for (const [key] of records) this._removeRecord(key)
        this._invalidateUserStats(userKey)
        const saved = await Promise.all(ops.map(({ key }) => this._db.db.get(key).catch(error => {
          if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
        })))
        if (ops.some(({ value }, index) => JSON.stringify(value) !== JSON.stringify(saved[index]))) throw error
      }
    }
    for (const [key, item] of records) this._cacheRecord(key, item)
    if (this.type !== 'level' || !this._db) {
      if (durable) {
        try { await this.flush(true) } catch (error) {
          // The retry will save these in-memory rows. A previously cached total
          // must be rebuilt even if the retry only flushes its delivery receipt.
          this._invalidateUserStats(userKey)
          throw error
        }
      }
      else if (!deliveryKey) this._scheduleSave() // The outbox flushes staged deliveries together.
    }
  }

  _statsCacheKey (selfId, userOpenid, scope, targetOpenid, accountScope, time) {
    return JSON.stringify([dayKey(0, time), selfId, userOpenid, scope, targetOpenid || '', accountScope || ''])
  }

  _invalidateUserStats (userKey) {
    for (const key of this._statsCacheByUser.get(userKey) || []) this._deleteStatsCache(key, this._statsCache.get(key))
  }

  _copyStats (stats) {
    return {
      ...stats,
      total: { ...stats.total },
      breakdown: Object.fromEntries(Object.entries(stats.breakdown).map(([period, value]) => [period, { ...value }]))
    }
  }

  _deleteStatsCache (key, entry) {
    this._statsCache.delete(key)
    const keys = this._statsCacheByUser.get(entry.userIndexKey)
    if (!keys) return
    keys.delete(key)
    if (!keys.size) this._statsCacheByUser.delete(entry.userIndexKey)
  }

  _getCachedStats (key, now = Date.now()) {
    const entry = this._statsCache.get(key)
    if (!entry) return null
    if (entry.expiresAt <= now) {
      this._deleteStatsCache(key, entry)
      return null
    }
    this._statsCache.delete(key)
    this._statsCache.set(key, entry)
    return this._copyStats(entry.value)
  }

  _setCachedStats (key, userIndexKey, scope, targetOpenid, value, now = Date.now()) {
    const previous = this._statsCache.get(key)
    if (previous) this._deleteStatsCache(key, previous)
    const entry = { userIndexKey, scope, targetOpenid: targetOpenid || '', value: this._copyStats(value), expiresAt: now + STATS_CACHE_TTL_MS }
    this._statsCache.set(key, entry)
    let keys = this._statsCacheByUser.get(userIndexKey)
    if (!keys) {
      keys = new Set()
      this._statsCacheByUser.set(userIndexKey, keys)
    }
    keys.add(key)
    while (this._statsCache.size > STATS_CACHE_MAX) {
      const oldestKey = this._statsCache.keys().next().value
      this._deleteStatsCache(oldestKey, this._statsCache.get(oldestKey))
    }
  }

  _incrementCachedStats (item) {
    const userIndexKey = this._userIndexKey(item.self_id, item.user_openid, item.account_scope)
    const keys = this._statsCacheByUser.get(userIndexKey)
    if (!keys) return
    const now = Date.now()
    const periods = ['today', 'yesterday', 'week', 'month']
    const matchingPeriods = periods.filter(period => periodDays(period, now).includes(item.day))

    for (const key of [...keys]) {
      const entry = this._statsCache.get(key)
      if (!entry || entry.expiresAt <= now) {
        if (entry) this._deleteStatsCache(key, entry)
        else keys.delete(key)
        continue
      }
      for (const period of matchingPeriods) {
        entry.value.total[period] += 1
        entry.value.breakdown[period][item.scope] += 1
        if (entry.scope && entry.scope === item.scope && (entry.scope !== 'group' || !entry.targetOpenid || entry.targetOpenid === item.target_openid)) {
          entry.value[period] += 1
        }
      }
      entry.expiresAt = now + STATS_CACHE_TTL_MS
    }
    if (!keys.size) this._statsCacheByUser.delete(userIndexKey)
  }

  async _forEachLevelPrefix (prefix, visit) {
    const cached = new Map()
    for (const key of this._cacheOrder.keys()) {
      if (key.startsWith(prefix) && this._data[key]) cached.set(key, this._data[key])
    }

    let deletes = []
    const inspect = async (key, item) => {
      if (this._isExpired(item)) {
        this._removeRecord(key)
        deletes.push(key)
        if (deletes.length >= DELETE_BATCH_SIZE) {
          await this._persistDeletes(deletes)
          deletes = []
        }
        return
      }
      visit(key, item)
    }

    for await (const [key, persisted] of this._db.db.iterator(this._prefixRange(prefix))) {
      const item = cached.get(key) || persisted
      cached.delete(key)
      await inspect(key, item)
    }
    for (const [key, item] of cached) await inspect(key, item)
    await this._persistDeletes(deletes)
  }

  _recordTime (item) {
    if (item?.day) return Date.parse(`${item.day}T00:00:00.000Z`) || 0
    return Date.parse(item?.updated_at || item?.last_time || '') || 0
  }

  _isExpired (item, now = Date.now()) {
    if (typeof item?.left === 'boolean' && item.group_openid && item.user_openid) return false
    const time = this._recordTime(item)
    return !time || now - time > RECORD_TTL_MS
  }

  _removeRecord (key) {
    const item = this._data[key]
    if (!item) return
    this._unindexUserRecord(key, item)
    delete this._data[key]
    this._cacheOrder.delete(key)
  }

  _removeExpired (now = Date.now()) {
    const deletes = []
    for (const [key, item] of Object.entries(this._data)) {
      if (migrationKey(key) || !this._isExpired(item, now)) continue
      this._removeRecord(key)
      deletes.push(key)
    }
    return deletes
  }

  async _persistDeletes (keys) {
    if (!keys.length) return
    if (this.type === 'level' && this._db) await this._db.db.batch([...new Set(keys)].map(key => ({ type: 'del', key })))
    else this._scheduleSave()
  }

  _maybeCleanup () {
    const now = Date.now()
    if (now - this._lastCleanup < CLEANUP_INTERVAL_MS) return
    this._lastCleanup = now
    this._persistDeletes(this._removeExpired(now)).catch(err => logger.error('[QQBot-Plugin] chatStore cleanup error:', err))
  }

  async setGroupMemberLeft (selfId = '', groupOpenid = '', userOpenid = '', left = false, { at, speech = false, accountScope } = {}) {
    if (!selfId || !groupOpenid || !isKnownQQBotOpenid(userOpenid)) return false
    if (this._migrations.has(accountScope)) await this._migrations.get(accountScope)
    this._maybeCleanup()
    if (speech) {
      // Include the cold point read in the writes drained before publication.
      const userKey = this._userIndexKey(selfId, userOpenid, accountScope)
      return this._withUser(userKey, () => this._persistSpeech(selfId, groupOpenid, userIdentity(userOpenid), at, [],
        userKey, { accountScope, durable: true }))
    }
    // Legacy unscoped clears can still be folded into an open window.
    if (!left && !accountScope) {
      const pending = this._memberOverrides.get(this._makeLeftMemberKey(selfId, groupOpenid, userOpenid))
      if (pending && !pending.writing && !hasMemberEvent(pending)) {
        pending.left = false
        return true
      }
    }
    const change = this.stageGroupMemberLeft(selfId, groupOpenid, userOpenid, left, at, accountScope)
    if (!change) return false
    await this.saveGroupMemberLeftBatch(new Map([[change.key, change]]), !left, true)
    return true
  }

  stageGroupMemberLeft (selfId, groupOpenid, userOpenid, left, timestamp, accountScope, checkpoint, kickAfter) {
    if (!selfId || !groupOpenid || !isKnownQQBotOpenid(userOpenid)) return null
    const index = this._legacyUsers.get(`left:${accountKey(selfId, accountScope)}`)
    if (index) this._noteSpelling(index.aliases, userOpenid, groupOpenid)
    const key = this._makeLeftMemberKey(selfId, groupOpenid, userOpenid, accountScope)
    const eventAt = parseTimestamp(timestamp).getTime()
    const change = { key, left, self_id: selfId, group_openid: groupOpenid, user_openid: userOpenid,
      ...(accountScope && { account_scope: accountScope }),
      ...(checkpoint && { member_event: { stream: checkpoint.stream, seq: checkpoint.seq } }),
      ...(kickAfter && { kick_after: kickAfter }),
      updated_at: new Date().toISOString(), event_at: Number.isFinite(eventAt) ? eventAt : Date.now() }
    const pending = this._memberOverrides.get(key), previous = pending || this._data[key]
    const merged = checkpoint || accountScope || hasMemberEvent(previous) ? mergeMemberMarker(previous, change) : retainSpeech(change, previous)
    if (merged === previous) return null
    // The window already holds this object. A losing Session still needs to
    // travel with it, without reporting a new visible join or departure.
    if (pending && !pending.writing && pending.member_event && merged.member_event === pending.member_event) {
      pending.member_alternates = merged.member_alternates
      return null
    }
    // A new Session head can require a write without becoming the visible
    // membership. This flag belongs to the staging result only.
    if (merged.member_event !== change.member_event || afterMembership(merged.speech_at, merged.speech_event, merged)) merged.evidenceOnly = true
    this._memberRetries.delete(key)
    this._memberOverrides.set(key, merged)
    return merged
  }

  async saveGroupMemberLeftBatch (changes, durable = false, retry = !durable) {
    if (!changes.size) return
    if (this._migrations.size) {
      const pending = new Set([...changes.values()].map(row => this._migrations.get(row.account_scope)).filter(Boolean))
      if (pending.size) await Promise.all(pending)
    }
    const rows = [...changes.values()].map(change => ({ change, value: {
      self_id: change.self_id, group_openid: change.group_openid, user_openid: change.user_openid,
      ...(change.account_scope && { account_scope: change.account_scope }),
      ...(change.speech_at != null && { speech_at: change.speech_at }),
      ...(change.speech_event && { speech_event: change.speech_event }),
      ...(change.kick_after && { kick_after: change.kick_after }),
      ...(change.member_alternates && { member_alternates: change.member_alternates }),
      ...(change.member_event && { member_event: change.member_event }), left: change.left, updated_at: change.updated_at, event_at: change.event_at
    } }))
    const write = this._withMemberWrites(rows.map(({ change }) => change.key), async () => {
      const accepted = []
      // Read cold keys together, independently of any stalled point read by
      // speech. Legacy stores without batch reads used cache-only windows for
      // unscoped events, while sequenced/scoped events require a disk check.
      const db = this.type === 'level' && this._db?.db
      const cold = []
      if (db?.getMany) for (const entry of rows) {
        entry.saved = this._data[entry.change.key]
        if (!entry.saved) cold.push(entry)
      }
      if (cold.length) {
        const saved = await db.getMany(cold.map(({ change }) => change.key))
        for (let i = 0; i < cold.length; i++) cold[i].saved = saved[i]
      }
      for (const entry of rows) {
        const { change, value } = entry
        const previous = db && !db.getMany && (hasMemberEvent(value) || value.account_scope)
          ? await this._getRecord(change.key) : this._data[change.key] || entry.saved
        entry.value = mergeMemberMarker(previous, value)
        // Repeat an identical sequenced write for a durable retry after an
        // uncertain acknowledgement, even if the row is already visible.
        if (entry.value !== previous || value.member_event && previous.member_event && previous.member_event.stream === value.member_event.stream &&
            previous.member_event.seq === value.member_event.seq && previous.left === value.left && previous.event_at === value.event_at) accepted.push(entry)
      }
      if (accepted.length && this.type === 'level' && this._db) await this._db.batchWithExpiry(accepted.map(({ change, value }) => keepMemberMarker(value)
        ? { type: 'put', key: change.key, value }
        : { type: 'del', key: change.key }), durable ? { sync: true } : undefined)
      for (const { change, value } of accepted) {
        if (keepMemberMarker(value)) this._cacheRecord(change.key, value)
        else this._removeRecord(change.key)
      }
      if (this.type !== 'level' || !this._db) {
        if (durable) await this.flush(true)
        else this._scheduleSave()
      }
      for (const { change } of rows) if (this._memberOverrides.get(change.key) === change) this._memberOverrides.delete(change.key)
    })
    for (const { change } of rows) change.writing = write
    try { await write } catch (error) {
      if (!retry) throw error // The original member window owns this retry.
      for (const { change } of rows) {
        if (this._memberOverrides.get(change.key) !== change) continue
        change.attempt = (change.attempt || 0) + 1
        if (change.attempt >= 3) { this._memberOverrides.delete(change.key); continue }
        if (this._memberRetries.size >= MEMBER_RETRY_LIMIT && !this._memberRetries.has(change.key)) {
          const [key, stale] = this._memberRetries.entries().next().value
          this._memberRetries.delete(key)
          if (this._memberOverrides.get(key) === stale) this._memberOverrides.delete(key)
        }
        this._memberRetries.set(change.key, change)
      }
      this._scheduleMemberRetries()
      throw error
    } finally { for (const { change } of rows) delete change.writing }
  }

  _scheduleMemberRetries () {
    if (this._maintenanceClosing || this._sealed) return
    if (this._memberRetryTimer || !this._memberRetries.size) return
    this._memberRetryTimer = setTimeout(() => {
      this._memberRetryTimer = null
      const batch = new Map()
      for (const [key, item] of this._memberRetries) {
        this._memberRetries.delete(key)
        if (this._memberOverrides.get(key) === item && !item.writing) batch.set(key, item)
        if (batch.size >= 128) break
      }
      void this.saveGroupMemberLeftBatch(batch).catch(error => globalThis.logger?.warn?.('[QQBot-Plugin] 群成员标记重试失败:', error.message)).finally(() => this._scheduleMemberRetries())
    }, 10000)
    this._memberRetryTimer.unref?.()
  }

  _latestMemberMarker (key, saved) {
    const pending = this._memberOverrides.get(key)
    if (!pending) return saved
    return hasMemberEvent(pending) || pending.account_scope || hasMemberEvent(saved) ? mergeMemberMarker(saved, pending) : retainSpeech(pending, saved)
  }

  async getGroupMemberMarker (selfId, groupOpenid, userOpenid, accountScope) {
    const user = userIdentity(userOpenid)
    const aliases = /^[A-F\d]{32}$/.test(user) && await this._legacyAliases(selfId, accountScope, 'left')
    const key = this._makeLeftMemberKey(selfId, groupOpenid, user, accountScope)
    const saved = await this._getRecord(key)
    // Iterate the live alias set after the cold read. A new spelling can be
    // staged while any of the marker reads is in flight.
    const names = aliases && aliases.get(`${groupOpenid}:${user}`)
    if (!names) return latestMemberMarker(this._latestMemberMarker(key, this._data[key] || saved))
    const records = new Map([[key, saved]])
    for (const name of names) {
      const other = this._makeLeftMemberKey(selfId, groupOpenid, name, accountScope)
      records.set(other, await this._getRecord(other))
    }
    const markers = []
    for (const [key, row] of records) {
      const marker = this._latestMemberMarker(key, this._data[key] || row)
      if (marker) markers.push(marker)
    }
    return latestMemberMarker(markers)
  }

  async isGroupMemberLeft (selfId = '', groupOpenid = '', userOpenid = '', accountScope) {
    return (await this.getGroupMemberMarker(selfId, groupOpenid, userOpenid, accountScope))?.left === true
  }

  async _visitMembership (selfId, groupOpenid, accountScope, accept, apply) {
    const prefix = groupOpenid === null ? `left:${accountKey(selfId, accountScope)}:` : this._makeLeftMemberKey(selfId, groupOpenid, '', accountScope)
    const saved = new Map()
    const visit = (key, item) => {
      if (!key.startsWith(prefix) || (item.account_scope || '') !== accountScope || !accept(item)) return
      apply(item)
      if (this._memberOverrides.has(key)) saved.set(key, item)
    }
    if (this.type === 'level' && this._db) await this._forEachLevelPrefix(prefix, visit)
    else for (const [key, item] of Object.entries(this._data)) visit(key, item)
    for (const [key, pending] of this._memberOverrides) {
      if (!key.startsWith(prefix) || (pending.account_scope || '') !== accountScope || !accept(pending)) continue
      const marker = this._latestMemberMarker(key, this._data[key] || saved.get(key))
      apply(marker)
    }
  }

  async getGroupMemberMarkers (selfId, groupOpenid, accountScope = '') {
    // A speech projection is not a join. Resolve the gateway rows
    // across all spellings first, just as in the single-member lookup.
    const members = new Map()
    await this._visitMembership(selfId, groupOpenid, accountScope, () => true, marker => {
      addMemberMarker(members, userIdentity(marker.user_openid), marker)
    })
    for (const [user, markers] of members) members.set(user, latestMemberMarker(markers))
    return members
  }

  async getLeftGroupMembers (selfId, groupOpenid, accountScope = '') {
    const members = await this.getGroupMemberMarkers(selfId, groupOpenid, accountScope)
    const left = new Set()
    for (const [user, marker] of members) if (marker.left) left.add(user)
    return left
  }

  async getUserGroupMarkers (selfId, accountScope, requested) {
    const users = new Map()
    const accept = marker => !requested || requested.has(userIdentity(marker.user_openid))
    if (accountScope) await this._visitMembership(selfId, null, accountScope, accept, marker => {
      const id = userIdentity(marker.user_openid)
      if (!users.has(id)) users.set(id, new Map())
      addMemberMarker(users.get(id), marker.group_openid, marker)
    })
    for (const groups of users.values()) for (const [group, entries] of groups) {
      const marker = latestMemberMarker(entries), { left, member_event } = marker
      groups.set(group, { left, event_at: memberMarkerTime(marker), ...(member_event && { member_event }),
        ...(marker.kick_after && { kick_after: marker.kick_after }),
        ...(marker.speech_at != null && { speech_at: marker.speech_at }), ...(marker.member_boundary && { member_boundary: marker.member_boundary }) })
    }
    return users
  }

  async getUserGroupIds (selfId, users, accountScope) {
    const groups = new Map(users.map(user => [user.openid, new Set(Object.keys(user.groups || {}))]))
    if (!groups.size || !accountScope) return groups
    const requested = new Set(users.map(user => userIdentity(user.openid)))
    const markers = await this.getUserGroupMarkers(selfId, accountScope, requested)
    for (const user of users) for (const [group, marker] of markers.get(userIdentity(user.openid)) || []) {
      const ids = groups.get(user.openid), speech = user.groups?.[group]
      if (marker.left && !afterMembership(speech?.event_at, speech?.member_message_event, marker)) ids.delete(group)
      else ids.add(group)
    }
    return groups
  }

  async recordUserMessage (selfId = '', userOpenid = '', scope = '', targetOpenid = '', timestamp = '', extra = {}) {
    if (!selfId || !isKnownQQBotOpenid(userOpenid) || !['group', 'private'].includes(scope)) return null
    userOpenid = userIdentity(userOpenid)
    const { accountScope } = extra
    if (this._migrations.has(accountScope)) await this._migrations.get(accountScope)
    const ownership = accountScope ? { account_scope: accountScope } : {}
    this._maybeCleanup()
    let date = parseTimestamp(timestamp)
    if (!Number.isNaN(date.getTime()) && date.getTime() > Date.now() + 24 * 60 * 60 * 1000) date = new Date()
    const day = dayKey(0, Number.isFinite(date.getTime()) ? date.getTime() : Date.now())
    if (this._isExpired({ day })) return this.getUserStats(selfId, userOpenid, scope, targetOpenid, accountScope)
    const userKey = this._userIndexKey(selfId, userOpenid, accountScope)
    const key = this._makeKey(selfId, userOpenid, scope, targetOpenid, day, accountScope)
    const now = new Date().toISOString()
    await this._withMessage(userKey, selfId, accountScope, async source => {
      const receipt = extra.deliveryKey && `chatdelivery:${extra.deliveryKey}`
      if (receipt && await this._getRecord(receipt)) {
        if (extra.durable && this.type === 'json') await this.flush(true)
        return
      }
      const previous = await this._getRecord(key, source)
      const item = { self_id: selfId, ...ownership, user_openid: userOpenid, scope, target_openid: targetOpenid || '', day,
        ...previous, count: (Number(previous?.count) || 0) + 1, first_time: previous?.first_time || now, last_time: now }
      const rows = [[key, item]]
      if (receipt) rows.push([receipt, { day }])
      if (scope === 'group' && targetOpenid) {
        rows.push(...await this._nextRankRows(selfId, targetOpenid, userOpenid, day, now, date.getTime(), extra, source))
        await this._persistSpeech(selfId, targetOpenid, userOpenid, date.getTime(), rows, userKey, extra)
      } else await this._persistRecords(rows, userKey, extra)
      // Existing cached queries are updated only after the same batch has landed.
      if (source) this._invalidateUserStats(userKey)
      else this._incrementCachedStats(item)
    })
    return this.getUserStats(selfId, userOpenid, scope, targetOpenid, accountScope)
  }

  async _legacyRankAliases (owner, users, utc, source) {
    const buckets = await Promise.all(users.map(user => this._getRecord(`rank:${owner}:${user}:${utc}`, source)))
    if (!buckets.some(row => row?.count > 0)) return new Map()
    const aliases = new Map(), prefixes = new Set(users.map(name => `rankid:${owner}:${name}:`))
    const collect = (key, row) => {
      const split = key.lastIndexOf(':') + 1
      if (!prefixes.has(key.slice(0, split))) return
      const id = key.slice(split), parent = rankReceiptMessage(row)
      if (!id || !parent || parent === id) return
      if (!aliases.has(parent)) aliases.set(parent, new Set())
      aliases.get(parent).add(id)
    }
    if (this.type === 'level' && this._db) {
      for (const prefix of prefixes) await this._forEachLevelPrefix(prefix, collect)
    } else {
      const prefix = `rankid:${owner}:`
      for (const key in this._data) if (key.startsWith(prefix)) collect(key, this._data[key])
      if (source) for (const prefix of prefixes) {
        for await (const [key, row] of source.rows(this._prefixRange(prefix))) {
          if (!this._data[key] && !this._isExpired(row)) collect(key, row)
        }
      }
    }
    return aliases
  }

  async _nextRankRows (selfId, groupOpenid, userOpenid, day, now, at, { accountScope, nickname, displayName, memberNickname, messageEvent, bot, messageId, aliases = [], linkOnly = false }, source) {
    const ids = [...new Set([messageId, ...aliases].filter(Boolean))].map(encodeURIComponent)
    const users = ids.length ? await this._userSpellings(selfId, userOpenid, accountScope, 'rank', groupOpenid, source?.db) : [userOpenid]
    const owner = `${accountKey(selfId, accountScope)}:${groupOpenid}`
    const receiptKey = (id, user) => `rankid:${owner}:${user}:${id}`
    const rankKey = (date, user) => this._makeRankKey(selfId, groupOpenid, user, date, accountScope)
    // An alias can lead to different roots in different legacy spellings.
    // Visit each ID once, retaining every physical receipt for the same batch.
    const linked = new Set(ids), receipts = new Map(), counted = []
    const utc = (Number.isFinite(at) ? new Date(at).toISOString() : now).slice(0, 10)
    let pendingRoot, aliasesByParent
    for (const id of linked) {
      const copies = new Map()
      receipts.set(id, copies)
      for (const user of users) {
        const receipt = await this._getRecord(receiptKey(id, user), source)
        if (!receipt) continue
        copies.set(user, receipt)
        const parent = rankReceiptMessage(receipt)
        if (!parent) continue
        if (parent !== id) linked.add(parent)
        else if (receipt.pending) pendingRoot ||= id
        else {
          const key = rankKey(receipt.day, user)
          if ((await this._getRecord(key, source))?.count > 0) counted.push({ id, user, day: receipt.day, key })
        }
      }
      // A pending root has no forward pointer to its UTC aliases. Find them
      // before redirecting it, even when another supplied ID is already counted.
      if (!aliasesByParent && receipts.size === linked.size && pendingRoot) {
        aliasesByParent = await this._legacyRankAliases(owner, users, utc, source)
        for (const seen of receipts.keys()) for (const alias of aliasesByParent.get(seen) || []) linked.add(alias)
      } else if (aliasesByParent) {
        for (const alias of aliasesByParent.get(id) || []) linked.add(alias)
      }
    }
    const first = counted.sort(rankRootOrder)[0]
    const message = first?.id || pendingRoot || ids[0]
    const countedDay = first?.day || day, rootUser = first?.user || userOpenid
    const target = rankKey(countedDay, rootUser)
    const rows = new Map()
    for (const { key, id } of counted.slice(1)) {
      const row = rows.get(key) || await this._getRecord(key, source)
      if (row?.count > (key === target ? 1 : 0)) {
        rows.set(key, { ...row, count: row.count - 1 })
        if (row.nickname_message === id) {
          if (row.nickname_is_card) memberNickname ||= row.nickname
          else nickname ||= row.nickname
        }
        bot ||= row.bot
      }
    }
    const previous = rows.get(target) || await this._getRecord(target, source)
    // Old receipts contain the UTC day only. Transfer just this verified
    // message into its Beijing bucket, leaving the undated remainder alone.
    const candidates = linkOnly && !counted.length ? [] : unreconciledRankIds(receipts, counted)
    if (candidates.length) {
      for (const user of users) {
        const legacyKey = `rank:${owner}:${user}:${utc}`
        const legacy = await this._getRecord(legacyKey, source)
        if (!(legacy?.count > 0)) continue
        const legacyReceipts = await Promise.all(candidates.map(id => this._getRecord(`rankmsg:${legacyKey}:${id}`, source)))
        if (legacyReceipts.some(row => row?.day === utc && !row.pending)) {
          rows.set(legacyKey, { ...legacy, count: legacy.count - 1, nickname_at: legacy.nickname_at === at ? undefined : legacy.nickname_at })
          bot ||= legacy.bot === true
          nickname ||= legacy.nickname
        }
      }
    }
    // A sparse view can arrive after a richer view of the same message.
    const nameAt = Number.isFinite(at) ? at : Date.parse(now)
    const boundary = memberNickname && previous?.nickname_is_card && rankBoundary(await this.getGroupMemberMarker(selfId, groupOpenid, userOpenid, accountScope))
    if (boundary && !currentRankCard(nameAt, messageEvent, boundary)) memberNickname = ''
    const replaceExpired = memberNickname && boundary && !currentRankCard(previous.nickname_at, previous.nickname_event, boundary)
    const name = memberNickname || nickname
    const previousAt = Number(previous?.nickname_at) || 0
    const eligibleName = memberNickname || (!counted.length && !previous?.nickname_is_card)
    const enrichSame = counted.length && memberNickname && !previous?.nickname_is_card && previous?.nickname_message === message
    const useName = name && (!previous?.nickname || replaceExpired || enrichSame || (eligibleName && (memberNickname && !previous.nickname_is_card ||
      newerRankName(nameAt, messageEvent, previousAt, previous.nickname_event))))
    const fallback = nickname && nickname !== memberNickname && newerRankName(nameAt, messageEvent, previous?.fallback_at, previous?.fallback_event)
    if ((!linkOnly || counted.length) && (!counted.length || useName || (bot && !previous?.bot))) {
      rows.set(target, { self_id: selfId, ...(accountScope && { account_scope: accountScope }), group_openid: groupOpenid,
        user_openid: userOpenid, day: countedDay, ...previous, business_day: true, count: (Number(previous?.count) || 0) + (counted.length ? 0 : 1),
        ...(useName && { nickname: name, nickname_at: nameAt, nickname_event: messageEvent, nickname_is_card: Boolean(memberNickname), nickname_message: message }),
        ...(fallback && { fallback_name: nickname, fallback_at: nameAt, fallback_event: messageEvent }),
        ...(displayName && { display_name: displayName }),
        bot: bot === true || previous?.bot === true, updated_at: now })
    }
    for (const [id, copies] of receipts) {
      if (!copies.size || (id === message && !copies.has(rootUser))) copies.set(rootUser, null)
      for (const [user, receipt] of copies) {
        // A same-ID duplicate has no different alias to redirect to. Leave it
        // uncounted so a cold replay finds only the surviving physical root.
        const pending = id === message && (user !== rootUser || (linkOnly && !counted.length))
        if (receipt?.message !== message || receipt?.day !== countedDay || Boolean(receipt.pending) !== pending) {
          rows.set(receiptKey(id, user), { day: countedDay, message, ...(pending && { pending: true }) })
        }
      }
    }
    return [...rows]
  }

  async recordGroupRank (selfId = '', groupOpenid = '', userOpenid = '', timestamp = '', extra = {}) {
    if (!selfId || !groupOpenid || !isKnownQQBotOpenid(userOpenid)) return false
    userOpenid = userIdentity(userOpenid)
    const { accountScope } = extra
    if (this._migrations.has(accountScope)) await this._migrations.get(accountScope)
    this._maybeCleanup()
    let date = parseTimestamp(timestamp)
    if (!Number.isNaN(date.getTime()) && date.getTime() > Date.now() + 24 * 60 * 60 * 1000) date = new Date()
    const day = dayKey(0, Number.isFinite(date.getTime()) ? date.getTime() : Date.now())
    if (this._isExpired({ day })) return false
    const userKey = this._userIndexKey(selfId, userOpenid, accountScope)
    await this._withMessage(userKey, selfId, accountScope, async source => {
      const receipt = extra.deliveryKey && `chatdelivery:${extra.deliveryKey}`
      if (receipt && await this._getRecord(receipt)) {
        if (extra.durable && this.type === 'json') await this.flush(true)
        return
      }
      const rows = await this._nextRankRows(selfId, groupOpenid, userOpenid, day, new Date().toISOString(), date.getTime(), extra, source)
      if (receipt) rows.push([receipt, { day }])
      if (!extra.linkOnly) await this._persistSpeech(selfId, groupOpenid, userOpenid, date.getTime(), rows, userKey, extra)
      else if (rows.length) await this._persistRecords(rows, userKey, extra)
    })
    return true
  }

  async getUserStats (selfId = '', userOpenid = '', scope = '', targetOpenid = '', accountScope = '') {
    if (!selfId || !userOpenid) return null
    if (this._migrations.has(accountScope)) await this._migrations.get(accountScope)
    userOpenid = userIdentity(userOpenid)
    const userIndexKey = this._userIndexKey(selfId, userOpenid, accountScope)
    return this._withUser(userIndexKey, () => this._getUserStats(selfId, userOpenid, scope, targetOpenid, accountScope, userIndexKey))
  }

  async _getUserStats (selfId, userOpenid, scope, targetOpenid, accountScope, userIndexKey) {
    this._maybeCleanup()
    const now = Date.now()
    const cacheKey = this._statsCacheKey(selfId, userOpenid, scope, targetOpenid, accountScope, now)
    const cachedStats = this._getCachedStats(cacheKey, now)
    if (cachedStats) return cachedStats

    const periods = ['today', 'yesterday', 'week', 'month']
    const periodSets = Object.fromEntries(periods.map(period => [period, new Set(periodDays(period, now))]))
    const stats = Object.fromEntries(periods.map(period => [period, { total: 0, group: 0, private: 0, current: 0 }]))
    const add = (key, item) => {
      if (!item || (item.account_scope || '') !== accountScope || !['group', 'private'].includes(item.scope)) return
      const count = Number(item.count) || 0
      if (!count) return

      for (const period of periods) {
        if (!periodSets[period].has(item.day)) continue
        stats[period].total += count
        stats[period][item.scope] += count
        if (scope && item.scope === scope && (scope !== 'group' || !targetOpenid || item.target_openid === targetOpenid)) {
          stats[period].current += count
        }
      }
    }

    if (this.type === 'level' && this._db) {
      for (const user of await this._userSpellings(selfId, userOpenid, accountScope)) {
        await this._forEachLevelPrefix(`${accountKey(selfId, accountScope)}:${user}:`, add)
      }
    } else {
      const recordKeys = this._userRecords.get(userIndexKey) || []
      for (const key of [...recordKeys]) {
        const item = this._data[key]
        if (!item || !['group', 'private'].includes(item.scope)) {
          recordKeys.delete?.(key)
          continue
        }
        add(key, item)
      }
      if (recordKeys instanceof Set && !recordKeys.size) this._userRecords.delete(userIndexKey)
    }

    const result = {
      user_openid: userOpenid,
      scope,
      target_openid: targetOpenid || '',
      today: stats.today.current,
      yesterday: stats.yesterday.current,
      week: stats.week.current,
      month: stats.month.current,
      total: {
        today: stats.today.total,
        yesterday: stats.yesterday.total,
        week: stats.week.total,
        month: stats.month.total
      },
      breakdown: {
        today: { group: stats.today.group, private: stats.today.private },
        yesterday: { group: stats.yesterday.group, private: stats.yesterday.private },
        week: { group: stats.week.group, private: stats.week.private },
        month: { group: stats.month.group, private: stats.month.private }
      }
    }
    this._setCachedStats(cacheKey, userIndexKey, scope, targetOpenid, result)
    return result
  }

  async _rankOverlaps (owner, buckets, mixed) {
    const duplicates = new Map()
    if (!mixed.size) return duplicates
    // Only case-split buckets need receipt reconciliation. Connect aliases
    // within this exact account and group, without changing historical data.
    const parents = new Map(), roots = [], legacy = []
    const find = id => {
      let root = id
      while (parents.has(root)) root = parents.get(root)
      if (root !== id) parents.set(id, root)
      return root
    }
    const prefix = `rankid:${owner}:`, utcPrefix = `rankmsg:rank:${owner}:`
    const hasUtc = Array.from(buckets.values()).some(item => !item.business_day && mixed.has(userIdentity(item.user_openid)))
    const collect = (key, row) => {
      if (hasUtc && key.startsWith(utcPrefix) && row && !row.pending) {
        const split = key.lastIndexOf(':'), id = key.slice(split + 1)
        const bucket = key.slice('rankmsg:'.length, split), item = buckets.get(bucket)
        if (item && id && !item.business_day && item.day === row.day && mixed.has(userIdentity(item.user_openid))) {
          legacy.push({ alias: `${userIdentity(item.user_openid)}:${id}`, id, user: item.user_openid, day: row.day, key: bucket })
        }
        return
      }
      if (!key.startsWith(prefix)) return
      const split = key.indexOf(':', prefix.length)
      const user = key.slice(prefix.length, split), identity = userIdentity(user)
      if (split < 0 || !mixed.has(identity)) return
      const id = key.slice(split + 1), parent = rankReceiptMessage(row)
      if (!id || !parent) return
      const alias = `${identity}:${id}`
      if (id !== parent) {
        const a = find(alias), b = find(`${identity}:${parent}`)
        if (a !== b) parents.set(a, b)
      } else if (!row.pending) {
        const bucket = `rank:${owner}:${user}:bj:${row.day}`
        if (buckets.get(bucket)?.day === row.day) roots.push({ alias, id, user, day: row.day, key: bucket })
      }
    }
    if (this.type === 'level' && this._db) {
      await this._forEachLevelPrefix(prefix, collect)
      if (hasUtc) await this._forEachLevelPrefix(utcPrefix, collect)
    } else for (const [key, row] of Object.entries(this._data)) collect(key, row)
    const winners = new Map()
    const count = entry => {
      const root = find(entry.alias), previous = winners.get(root)
      if (!previous) return winners.set(root, entry)
      const earlier = rankRootOrder(entry, previous) < 0
      const duplicate = earlier ? previous : entry
      if (earlier) winners.set(root, entry)
      duplicates.set(duplicate.key, (duplicates.get(duplicate.key) || 0) + 1)
    }
    for (const entry of roots) count(entry)
    // A verified transfer leaves the UTC receipts behind. Their counts have
    // already been moved, so they cannot justify another subtraction.
    for (const entry of legacy.filter(item => !winners.has(find(item.alias)))) count(entry)
    return duplicates
  }

  async getGroupRank (selfId = '', groupOpenid = '', includeBot = false, excludeOpenid = '', accountScope = '') {
    if (!selfId || !groupOpenid) return undefined
    excludeOpenid = userIdentity(excludeOpenid)
    this._maybeCleanup()
    const periods = ['today', 'yesterday', 'week', 'month']
    const now = Date.now()
    const periodSets = Object.fromEntries(periods.map(period => [period, new Set(periodDays(period, now))]))
    const rankMaps = Object.fromEntries(periods.map(period => [period, new Map()]))
    const knownBots = new Set(), buckets = new Map(), mixed = new Set()
    const owner = `${accountKey(selfId, accountScope)}:${groupOpenid}`
    const belongs = item => item?.self_id === selfId && item.group_openid === groupOpenid && (item.account_scope || '') === accountScope
    const add = (key, item) => {
      if (!key.startsWith('rank:') || !belongs(item)) return
      const user = userIdentity(item.user_openid)
      if (excludeOpenid && user === excludeOpenid) return
      if (item.bot === true) knownBots.add(user)
      if (item.count > 0) buckets.set(key, item)
    }
    if (this.type === 'level' && this._db) {
      await this._forEachLevelPrefix(`rank:${owner}:`, add)
    } else {
      for (const [key, item] of Object.entries(this._data)) add(key, item)
    }
    // A linkOnly spelling may never have had a bucket. Include receipt keys
    // in alias detection, but only positive buckets can supply counted roots.
    if (buckets.size) {
      const aliases = await this._legacyAliases(selfId, accountScope, 'rank', groupOpenid)
      for (const item of buckets.values()) {
        const user = userIdentity(item.user_openid)
        if (aliases.has(`${groupOpenid}:${user}`)) mixed.add(user)
      }
    }
    const duplicates = await this._rankOverlaps(owner, buckets, mixed)
    const members = await this.getGroupMemberMarkers(selfId, groupOpenid, accountScope)
    for (const [key, item] of buckets) {
      const user = userIdentity(item.user_openid)
      const marker = members.get(user)
      if (marker?.left) continue
      const expired = item.nickname_is_card && !currentRankCard(item.nickname_at, item.nickname_event, rankBoundary(marker))
      const count = Number(item.count) - (duplicates.get(key) || 0)
      if (count <= 0) continue
      const day = rankDay(item)
      for (const period of periods) {
        // Keep the undated remainder under its old UTC label. A dated legacy
        // event can belong to a different Beijing day, including another week.
        const days = periodSets[period]
        const amount = (days.has(item.day) ? count - 1 : 0) + Number(days.has(day))
        if (!amount) continue
        const map = rankMaps[period]
        const current = map.get(user) || { ...item, user_openid: user, count: 0, nickname: '' }
        current.count = (Number(current.count) || 0) + amount
        const nickname = expired ? item.fallback_name : item.nickname
        const nicknameAt = expired ? item.fallback_at : item.nickname_at || Date.parse(item.day) || 0
        const event = expired ? item.fallback_event : item.nickname_event
        const card = !expired && item.nickname_is_card === true
        if (nickname && (!current.nickname || (card !== current.nickname_is_card ? card : newerRankName(nicknameAt, event, current.nickname_at, current.nickname_event)))) {
          current.nickname = nickname
          current.nickname_is_card = card
          current.nickname_at = nicknameAt
          current.nickname_event = event
        }
        current.bot = item.bot === true || current.bot === true
        map.set(user, current)
      }
    }

    const result = {}
    for (const period of periods) {
      const sorted = [...rankMaps[period].values()].sort((a, b) => b.count - a.count)
      const build = bots => {
        const top = []
        for (const item of sorted) {
          const bot = knownBots.has(item.user_openid)
          if (!bots && bot) continue
          top.push({ openid: item.user_openid, user_id: item.user_openid,
            nickname: item.nickname || item.display_name || item.user_openid, count: item.count, bot })
          if (top.length === 10) break
        }
        return top
      }
      result[period] = build(includeBot === true)
      if (includeBot === 'both') result[`${period}WithBot`] = build(true)
    }
    return result
  }

  async close () {
    await this._migrationQueue
    if (this._memberRetryTimer) { clearTimeout(this._memberRetryTimer); this._memberRetryTimer = null }
    if (this._maintenanceClosing) {
      await Promise.all(this._memberWrites.values())
      const retries = new Map([...this._memberRetries].filter(([key, item]) => this._memberOverrides.get(key) === item))
      if (retries.size) await this.saveGroupMemberLeftBatch(retries, true)
    }
    this._memberRetries.clear()
    await Promise.all(this._updateLanes)
    if (this._maintenanceFailure) throw this._maintenanceFailure
    await this.flush(this.type === 'json' && this._ready)
    if (this._db) {
      try { await this._db.close() } catch (error) { if (this._maintenanceClosing) throw error }
      this._db = null
    }
    this._memberOverrides.clear()
    this._legacyUsers.clear()
    this._userRecords.clear()
    this._cacheOrder.clear()
    this._statsCache.clear()
    this._statsCacheByUser.clear()
    this._updateLanes = Array.from({ length: UPDATE_LANE_COUNT }, () => Promise.resolve())
    this._data = {}
    this._ready = false
  }

  async flush (durable = false, migration) {
    const dirty = !!this._saveTimer || durable
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null }
    if (dirty && this.type === 'json' && this._ready) {
      this._writeQueue = this._writeQueue.catch(() => {}).then(async () => {
        if (this._sealed) throw Error('群排行存储已关闭')
        const file = this._jsonPath()
        const tmp = `${file}.${process.pid}.${Date.now()}.${++this._writeSeq}.tmp`
        try {
          const snapshot = migration ? { ...this._data, ...migration } : this._data
          const contents = JSON.stringify(snapshot, null, 2)
          await fs.promises.writeFile(tmp, contents, { encoding: 'utf8', flush: durable })
          if (migration && await fs.promises.readFile(tmp, 'utf8') !== contents) throw Error('群发言 JSON 迁移回读不一致')
          if (this._sealed) throw Error('群排行存储已关闭')
          await fs.promises.rename(tmp, file)
          if (migration) for (const [key, value] of Object.entries(migration)) this._cacheRecord(key, value)
        } catch (error) {
          try { await fs.promises.unlink(tmp) } catch {}
          if (this._ready) this._scheduleSave(5000)
          throw error
        }
      })
    }
    await (durable ? this._writeQueue : this._writeQueue.catch(() => {}))
  }
}

const store = new ChatStore()
export default store
