import { createHash } from 'node:crypto'
import { dauGroupDay } from './dauGroupChanges.js'
import { backupRows, getMany } from './dataMigration.js'
import { migrateInteractions } from './interactionMigration.js'
import { isKnownQQBotOpenid } from './messageIdentity.js'
import { hasQQBotMessageId, isQQBotMessageRejected, qqbotAuditReceipt } from './passiveReplies.js'

const DAY = 86400000
const HOUR = 3600000
const SESSION = 30 * 60000
const RETENTION = 732
const dateOf = time => dauGroupDay(0, time)
const hourOf = time => (Math.floor(time / HOUR) + 8) % 24
const hourKey = (date, hour) => `hour:${date}:${hour}`
// DAU follows the process calendar. Keep it separate from Beijing interaction
// windows even when both clocks currently show the same date.
const localDate = time => {
  const d = new Date(time)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const activityKey = time => `activity:${localDate(time)}:${new Date(time).getHours()}`
const activityFields = ['user_count', 'user_full_count', 'user_at_count', 'group_count', 'group_full_count', 'group_at_count',
  'receive_msg_count', 'receive_msg_full_count', 'receive_msg_at_count', 'send_msg_count', 'send_private_count', 'send_group_count']
// Legacy windows have no hour suffix. Keep counting them for days only.
const waitingKey = (item, key) => `waiting:${item.strictDay}:${item.deadline}:${key}` + (item.strictHour == null ? '' : `:h${item.strictHour}`)
const offset = (date, days) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10)
// Local DAU archives can stand in for a Beijing day only when both
// midnight boundaries coincide. Never move an aggregate across a year.
const alignedDay = date => {
  const start = Date.parse(`${date}T00:00:00+08:00`)
  return new Date(start).getTimezoneOffset() === -480 && new Date(start + DAY - 1).getTimezoneOffset() === -480
}
const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const canonical = id => /^[a-f\d]{32}$/i.test(id) ? id.toUpperCase() : id
const range = prefix => ({ gte: prefix, lt: `${prefix}\uffff` })
const put = (key, value) => ({ type: 'put', key, value })
const del = key => ({ type: 'del', key })
const strictBackupId = (scope, date) => `interaction:${scope}:${date}`
const ratio = (n, d) => d > 0 ? n / d : null
const strictCounts = row => (row.strict ||= { total: 0, success: 0, pending: 0, mixed: !!(row.receive_group_count || row.receive_private_count) })
const failure = (code, message) => ({ ok: false, code, message })
const counters = () => ({ sessions: 0, firstSuccess: 0, firstPending: 0, participants: 0, success: 0, failed: 0, pending: 0, latency: 0 })
const empty = () => ({ receive_private_count: 0, receive_group_count: 0, send_private_count: 0, send_group_count: 0, ...counters() })

function quality (row, observing, waiting) {
  const strict = row.strict
  return { replyRate: ratio(row.success, row.success + row.failed),
    strictReplyRate: strict && !strict.mixed ? ratio(strict.success, strict.total - strict.pending - waiting) : null,
    firstReplyRate: ratio(row.firstSuccess, row.sessions - observing - row.firstPending),
    responseSeconds: ratio(row.latency, row.success * 1000), turnsPerUser: ratio(row.success, row.participants),
    pendingReplies: row.pending }
}

function changeFirst (row, state, delta) {
  row.sessions += delta
  if (state === 'success') row.firstSuccess += delta
  if (state === 'pending') row.firstPending += delta
}

function changeReply (row, item, state, time) {
  if (item.state) row[item.state]--
  row[state]++
  if (item.first && item.state === 'pending') row.firstPending--
  if (item.first && state === 'pending') row.firstPending++
  if (item.first && state === 'success') row.firstSuccess++
  if (state === 'success') row.latency += Math.max(0, time - item.time)
}

function annualCoverage (row, enabled) {
  if (enabled && !row.annual && (row.last || row.receive_group_count || row.receive_private_count)) row.annualPartial = true
  if (!enabled && row.annual) row.annualPartial = true
  row.annual ||= enabled
}

// One serialized writer per account, shared across reconnects. A message marker,
// its counters and the optional year index are committed in the same batch.
export class InteractionStats {
  constructor ({ scope, store, enabled, annual, now = Date.now, contacts, cancellation, onError, lookupAudit }) {
    this.prefix = `${encodeURIComponent(scope)}!`
    this.scope = scope
    this.store = store
    this.enabled = enabled
    this.annual = annual
    this.now = now
    this.contacts = contacts
    this.cancellation = cancellation
    this.onError = onError
    this.lookupAudit = lookupAudit
    this.incomplete = new Set()
  }

  async saveGaps (db) {
    if (!this.incomplete.size) return
    const ops = [], dates = [...this.incomplete]
    for (const date of dates) this.remember(ops, `gap:${date}`, true, offset(date, RETENTION))
    await db.batch(ops, { sync: true })
    for (const date of dates) this.incomplete.delete(date)
  }

  serial (action, failedDay) {
    this.filteredBatch = null
    return this.store.serial(`interactions:${this.scope}`, async () => {
      try {
        const db = await this.store.db('interactionStats')
        // Failing to persist a warning should not prevent reading the rest of
        // the report. partial() also checks the unflushed markers in memory.
        if (this.incomplete.size) {
          try { await this.saveGaps(db) } catch (error) { this.onError?.(error) }
        }
        return await action(db)
      } catch (error) {
        if (!failedDay) throw error
        // A failed batch may have committed. Only retry the independent
        // coverage marker, before a queued flush or reconnect can overtake it.
        this.incomplete.add(typeof failedDay === 'function' ? failedDay() : failedDay)
        try { await this.saveGaps(await this.store.db('interactionStats')) } catch {}
        this.onError?.(error)
      }
    })
  }

  write (day, action) {
    if (this._maintenanceClosing || this.store._maintenanceClosed || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.resolve()
    return this.serial(action, day)
  }

  async flush ({ maintenance = false } = {}) {
    if (maintenance) {
      this._maintenanceClosing = true
      await this.cleaning
    }
    this.filteredBatch = null
    return this.store.serial(`interactions:${this.scope}`, async () => {
      if (this.incomplete.size) await this.saveGaps(await this.store.db('interactionStats'))
    })
  }

  remember (ops, key, value, expires) {
    ops.push(put(this.prefix + key, value), put(`${this.prefix}expire:${expires}:${key}`, true))
  }

  saveDay (ops, date, row) {
    if (this.incomplete.has(date)) row.partial = true
    this.remember(ops, `day:${date}`, row, offset(date, RETENTION))
  }

  saveHour (ops, date, hour, row, fresh = false) {
    // Hour keys never renew. Register expiry only on creation, alongside
    // the first counters, for the same eight days as inbound markers.
    const key = hourKey(date, hour)
    if (fresh) this.remember(ops, key, row, offset(date, 8))
    else ops.push(put(this.prefix + key, row))
  }

  // A separate receipt is needed here: a normal full and @ pair contributes
  // two DAU packets but only one interactive turn. A shared poke keeps its
  // first persisted DAU row. Never split a daily total into estimated hours.
  activity (row) {
    if (!this.enabled() || !row || !Number.isFinite(row.receivedAt)) return
    const { receivedAt: stamp, metric, identity, delivery, memberships } = row
    const now = this.now(), day = localDate(stamp)
    if (stamp > now + 60000 || day < offset(localDate(now), -1) || day !== row.day) return
    const name = activityKey(stamp), key = this.prefix + name
    const receipt = `packet:${hash(metric, delivery || identity)}`
    const members = memberships.map(([kind, id]) => `${name}:${kind}:${hash(id)}`)
    return this.write(dateOf(stamp), async db => {
      const [saved, seen, ...known] = await getMany(db, [key, this.prefix + receipt, ...members.map(m => this.prefix + m)])
      if (seen) return
      const ops = [], bucket = saved || {}, expires = offset(day, 3)
      const increment = field => { bucket[field] = (bucket[field] || 0) + 1 }
      increment('receive_msg_count')
      increment(`${metric}_count`)
      for (const [i, member] of members.entries()) if (!known[i]) {
        increment(`${memberships[i][0]}_count`)
        this.remember(ops, member, true, expires)
      }
      this.remember(ops, receipt, true, expires)
      if (saved) ops.push(put(key, bucket))
      else this.remember(ops, name, bucket, expires)
      await db.batch(ops)
    })
  }

  async activityHours (dates) {
    const slots = dates.flatMap(date => Array.from({ length: 24 }, (_, hour) => ({ date, hour })))
    return this.serial(async db => {
      const now = this.now()
      const saved = await getMany(db, slots.map(({ date, hour }) => `${this.prefix}activity:${date}:${hour}`))
      const starts = slots.map(({ date, hour }) => new Date(`${date}T${String(hour).padStart(2, '0')}:00:00`).getTime())
      const days = [...new Set(starts.flatMap(start => [dateOf(start), dateOf(start + HOUR - 1)]))]
      const warnings = await getMany(db, days.map(day => `${this.prefix}gap:${day}`))
      const gaps = new Set(days.filter((day, i) => warnings[i] || this.incomplete.has(day)))
      return slots.map(({ date, hour }, i) => {
        const row = saved[i], start = starts[i]
        if (!row || start > now) return { date, hour, status: 'missing' }
        const gap = gaps.has(dateOf(start)) || gaps.has(dateOf(start + HOUR - 1))
        const partial = gap || !row.started || row.partial || start + HOUR > now || start + HOUR - row.last > 31 * 60000
        const counts = Object.fromEntries(activityFields.map(field => [field, row[field] ?? (row.started && !gap ? 0 : null)]))
        return { date, hour, ...counts, status: partial ? 'partial' : 'ok' }
      })
    })
  }

  async backupInteractionDay (db, date, row) {
    const id = strictBackupId(this.scope, date), expires = offset(date, RETENTION)
    // Register expiry before the first backup page, even if the process stops
    // before the manifest is published. A single day always fits one entry.
    await db.batch([put(`${this.prefix}expire:${expires}:strictBackup:${date}`, true)], { sync: true })
    return backupRows(db, id, [[`${this.prefix}day:${date}`, row]], { expires: Date.parse(`${expires}T00:00:00+08:00`) })
  }

  async cleanup (date) {
    const stats = this.cleanupStats = { started: Date.now(), scanned: 0 }
    try { await this.cleanupPages(date, stats) } catch (error) {
      stats.failed = true
      throw error
    } finally { stats.lastAt = Date.now() }
  }

  async cleanupPages (date, stats) {
    const prefix = `${this.prefix}expire:`
    // Release the account writer between pages. Recheck renewable sessions
    // in the same serialized operation as their deletion.
    for (const bounds of [
      { gte: `${this.prefix}waiting:`, lt: `${this.prefix}waiting:${offset(date, -1)}:` },
      { gte: prefix, lt: `${prefix}${date};` }
    ]) {
      // Starting every page at the first deleted key repeatedly walks Level's
      // tombstones. Seek past committed pages and wrap once at the tail to
      // catch concurrent writes that sorted before the cursor.
      let cursor = bounds.gte
      while (!this._maintenanceClosing && await this.serial(async db => {
        const ops = [], sessions = []
        let n = 0, last
        for await (const key of db.keys({ gte: cursor, lt: bounds.lt, limit: 256, fillCache: false })) {
          last = key
          if (key.startsWith(prefix)) {
            const name = key.slice(prefix.length + 11)
            if (name.startsWith('session:')) sessions.push(this.prefix + name)
            else if (name.startsWith('strictBackup:')) {
              const id = strictBackupId(this.scope, name.slice('strictBackup:'.length))
              const copy = `migration-copy:v1:${encodeURIComponent(id)}`
              ops.push(del(copy), del(`${copy}:0`))
            } else ops.push(del(this.prefix + name))
          }
          ops.push(del(key))
          if (++n === 256) break
        }
        if (sessions.length) {
          const times = await getMany(db, sessions), cutoff = this.now() - SESSION
          for (const [i, time] of times.entries()) if (time < cutoff) ops.push(del(sessions[i]))
        }
        if (ops.length) await db.batch(ops)
        stats.scanned += n
        if (n === 256) cursor = last + '\0'
        else if (cursor !== bounds.gte) cursor = bounds.gte
        else return false
        return true
      })) await new Promise(resolve => setTimeout(resolve, 3))
    }
    this.cleaned = date
  }

  async checkpoint (ready = () => true, annual = this.annual()) {
    if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return
    const now = this.now(), date = dateOf(now), connected = ready()
    let totals
    if (this.enabled() && connected) {
      try { totals = await this.contacts?.() } catch (error) { this.onError?.(error) }
    }
    if (this.cleaned !== date) {
      this.cleaning ||= this.cleanup(date).catch(error => this.onError?.(error)).finally(() => { this.cleaning = null })
      await this.cleaning
    }
    await this.write(date, async db => {
      if (!this.enabled()) return
      if (!connected || !ready()) {
        this.incomplete.add(date)
        return this.saveGaps(db)
      }
      const hour = hourOf(now)
      const local = activityKey(now)
      const [daily, hourly, activity] = await getMany(db, [`${this.prefix}day:${date}`, this.prefix + hourKey(date, hour), this.prefix + local])
      const localHour = activity || {}
      const row = daily || empty(), bucket = hourly || counters()
      const ops = []
      Object.assign(row, totals)
      const midnight = Date.parse(`${date}T00:00:00+08:00`)
      annualCoverage(row, annual)
      for (const [record, start] of [[row, midnight], [bucket, midnight + hour * HOUR], [localHour, new Date(now).setMinutes(0, 0, 0)]]) {
        if (!record.started) {
          record.started = now
          record.partial ||= now - start > 16 * 60000
        }
        if (record.last && now - record.last > 31 * 60000) record.partial = true
        record.last = Math.max(record.last || 0, now)
      }
      this.remember(ops, local, localHour, offset(localDate(now), 3))
      this.saveDay(ops, date, row)
      this.saveHour(ops, date, hour, bucket, !hourly)
      await db.batch(ops)
    })
    if (this.enabled()) {
      this.migration ||= migrateInteractions(this).catch(error => {
        this.migration = null
        this.onError?.(error)
      })
      await this.migration
      if (this.lookupAudit) await this.recoverAudits()
    }
  }

  trackWindow (ops, row, bucket, item, key, deadline, now) {
    // Total minus unresolved audits and still-open windows gives the
    // settled denominator without a timer or a second write at timeout.
    strictCounts(row).total++
    strictCounts(bucket).total++
    item.strictDay = item.day
    item.strictHour = hourOf(item.time)
    if (deadline > now) {
      item.deadline = deadline
      ops.push(put(this.prefix + waitingKey(item, key), true))
    }
  }

  // During bursts, share a read and a commit across consecutive filtered
  // arrivals. Any other queue operation seals the page before it is enqueued.
  filteredInbound (day, message) {
    const pending = this.filteredBatch
    if (pending?.day === day && pending.messages.length < 64) {
      pending.messages.push(message)
      return pending.work
    }
    const page = { day, messages: [message] }
    page.work = this.write(day, async db => {
      if (this.filteredBatch === page) this.filteredBatch = null
      const keys = [...new Set(page.messages.flatMap(m => m.keys))]
      const hours = [...new Set(page.messages.map(m => hourOf(m.time)))]
      const [daily, ...saved] = await getMany(db, [`day:${day}`, ...keys, ...hours.map(hour => hourKey(day, hour))].map(key => this.prefix + key))
      const seen = new Map(keys.map((key, i) => [key, saved[i]]))
      const buckets = new Map(hours.map((hour, i) => [hour, saved[keys.length + i]]))
      const ops = [], expires = offset(day, 8), row = daily || empty()
      const changed = new Map()
      for (const { keys, person, time, deadline, now } of page.messages) {
        const cancel = this.cancellation?.(person)
        if (cancel && cancel.cancel_at <= now && time <= cancel.block_until) continue
        const prior = keys.find(key => seen.get(key))
        const key = seen.get(prior)?.alias || prior || keys[0]
        if (!prior) {
          const item = { day, time, filtered: true }, hour = hourOf(time)
          const bucket = changed.get(hour) || buckets.get(hour) || counters()
          this.trackWindow(ops, row, bucket, item, key, deadline, now)
          this.remember(ops, key, item, expires)
          seen.set(key, item)
          changed.set(hour, bucket)
        }
        for (const alias of keys) if (!seen.get(alias)) {
          const link = { alias: key }
          this.remember(ops, alias, link, expires)
          seen.set(alias, link)
        }
      }
      if (changed.size) this.saveDay(ops, day, row)
      for (const [hour, bucket] of changed) this.saveHour(ops, day, hour, bucket, !buckets.get(hour))
      if (ops.length) await db.batch(ops)
    })
    this.filteredBatch = page
    const release = () => { if (this.filteredBatch === page) this.filteredBatch = null }
    page.work.then(release, release)
    return page.work
  }

  inbound ({ type, group, user, id, received, sequence, interactive, aliases = [], filtered = false, strict = true, inboundAt }) {
    if (!this.enabled() || !id || !['group', 'private'].includes(type)) return
    const now = this.now(), time = Number(received) || now
    if (time > now + 60000 || time < now - 7 * DAY) return
    const day = dateOf(time)
    const person = isKnownQQBotOpenid(user) ? canonical(String(user)) : ''
    const target = type === 'group' ? group : person
    const conversation = hash(this.scope, type, target)
    const keys = [...new Set([id, ...aliases].filter(Boolean))].map(value => `in:${hash(conversation, value)}`)
    const deadline = Math.min(Number(inboundAt) || time, time) + (type === 'private' ? 60 : 5) * 60000
    if (filtered) {
      if (strict && target && person) return this.filteredInbound(day, { keys, person, time, deadline, now })
      return
    }
    const annual = this.annual(), who = person && hash(this.scope, person)
    return this.write(day, async db => {
      const ops = [], expires = offset(day, 8)
      const saved = await getMany(db, keys.map(key => this.prefix + key))
      const prior = saved.findIndex(Boolean)
      let key = keys[0], item
      if (prior >= 0) {
        // A resumed delivery may carry a replacement message ID. Bind new
        // aliases to the original turn without counting a second arrival.
        key = saved[prior].alias || keys[prior]
        for (const [i, alias] of keys.entries()) if (!saved[i]) this.remember(ops, alias, { alias: key }, expires)
        item = saved[prior].alias ? await db.get(this.prefix + key) : saved[prior]
        // A filtered full-group event may precede a dispatchable @ event.
        // Only the latter contributes to the original activity counters.
        if (!item?.filtered) {
          if (ops.length) await db.batch(ops)
          return
        }
        if (item.day !== day) ops.push(del(`${this.prefix}expire:${offset(item.day, 8)}:${key}`))
        delete item.filtered
      }
      const cancel = who && this.cancellation?.(person)
      const excluded = cancel && cancel.cancel_at <= now && time <= cancel.block_until
      const eligible = strict && target && who && !excluded
      const active = !!(interactive && target && who && !excluded), hour = hourOf(time)
      const recordHour = active || (!item && eligible)
      const read = [`${this.prefix}day:${day}`]
      if (recordHour) read.push(this.prefix + hourKey(day, hour))
      const [daily, hourly] = await getMany(db, read)
      const row = daily || empty(), bucket = hourly || counters()
      strictCounts(row)
      if (!item) {
        item = { day, time }
        for (const alias of keys.slice(1)) this.remember(ops, alias, { alias: key }, expires)
        if (eligible) this.trackWindow(ops, row, bucket, item, key, deadline, now)
      }
      annualCoverage(row, annual)
      row[`receive_${type}_count`]++
      if (annual) {
        const year = day.slice(0, 4), until = offset(`${year}-12-31`, RETENTION)
        if (who && !excluded) {
          const key = `personal:${who}:${day}`
          this.remember(ops, key, (await db.get(this.prefix + key) || 0) + 1, offset(day, RETENTION))
          this.remember(ops, `users:${year}:${who}`, true, until)
        } else row.unknownUser = true
        if (type === 'group') {
          if (group) this.remember(ops, `groups:${year}:${conversation}`, true, until)
          else row.unknownGroup = true
        }
      }
      Object.assign(item, { day, time, interactive: active })
      if (item.interactive) {
        item.hour = hour
        const pair = hash(who, conversation), session = `session:${pair}`, participant = `person:${day}:${who}`
        const hourlyPerson = `hourPerson:${day}:${hour}:${who}`
        const [last, seen, seenHour] = await getMany(db, [this.prefix + session, this.prefix + participant, this.prefix + hourlyPerson])
        if (!seen) {
          row.participants++
          this.remember(ops, participant, true, expires)
        }
        if (!seenHour) {
          bucket.participants++
          this.remember(ops, hourlyPerson, true, expires)
        }
        const first = !last || time - last >= SESSION
        const order = Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : 0
        const prefix = `turn:${pair}:`, position = `${prefix}${time}:${String(order).padStart(16, '0')}`
        const late = last && time <= last
        if (!late || !await db.get(this.prefix + position)) {
          this.remember(ops, position, key, expires)
          item.first = late ? await this.insertTurn(db, ops, row, bucket, item, prefix, position) : first
        }
        if (item.state) {
          // The formal reply can precede dispatch of a late @ copy.
          for (const record of [row, bucket]) {
            record[item.state]++
            if (item.state === 'success') record.latency += Math.max(0, item.successAt - time)
          }
          delete item.successAt
        }
        if (item.first) {
          changeFirst(row, item.state, 1)
          changeFirst(bucket, item.state, 1)
          item.observing = `observe:${day}:${time}:${key}:h${hour}`
          if (!item.state) this.remember(ops, item.observing, true, expires)
        }
        if (!last || time > last) this.remember(ops, session, time, expires)
      }
      this.remember(ops, key, item, expires)
      this.saveDay(ops, day, row)
      if (recordHour) this.saveHour(ops, day, hour, bucket, !hourly)
      await db.batch(ops)
    })
  }

  // Only an out-of-order insert can change the next turn's first status.
  // The predecessor and successor may be on opposite sides of Beijing midnight.
  async insertTurn (db, ops, row, bucket, item, prefix, position) {
    const point = this.prefix + position
    let first = true
    for await (const _ of db.keys({ gte: `${this.prefix}${prefix}${item.time - SESSION + 1}:`, lt: point, limit: 1 })) first = false
    for await (const index of db.keys({ gte: point, lt: `${this.prefix}${prefix}${item.time + SESSION}:`, limit: 1 })) {
      const key = await db.get(index), next = await db.get(this.prefix + key)
      if (!next?.first) break
      const target = next.day === item.day ? row : await db.get(`${this.prefix}day:${next.day}`)
      changeFirst(target, next.state, -1)
      if (next.hour != null) {
        const same = next.day === item.day && next.hour === item.hour
        const later = same ? bucket : await db.get(this.prefix + hourKey(next.day, next.hour))
        if (later) {
          changeFirst(later, next.state, -1)
          if (!same) this.saveHour(ops, next.day, next.hour, later)
        }
      }
      ops.push(del(this.prefix + next.observing))
      delete next.first
      delete next.observing
      ops.push(put(this.prefix + key, next))
      if (target !== row) this.saveDay(ops, next.day, target)
      break
    }
    return first
  }

  // Only a QQ passive reply's msg_id can promote a turn. Active pushes, event
  // replies, retries and extra packets cannot create a new conversation.
  observe (request, payload, response, receipt) {
    if (!this.enabled() || !payload?.msg_id) return
    const match = /\/v2\/(users|groups)\/([^/?]+)\/messages(?:\?|$)/.exec(request.url)
    if (!match) return
    let target
    try { target = decodeURIComponent(match[2]) } catch { return }
    const type = match[1] === 'users' ? 'private' : 'group'
    const conversation = hash(this.scope, type, type === 'private' ? canonical(target) : target)
    const key = `in:${hash(conversation, payload.msg_id)}`
    let body = response?.data
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      try { body = JSON.parse(body) } catch { body = null }
    }
    const audit = qqbotAuditReceipt(receipt)?.audit_id
    const state = hasQQBotMessageId(receipt) ? 'success' : audit ? 'pending'
      : isQQBotMessageRejected(response?.status, body) ? 'failed' : 'unknown'
    return this.reply(key, state, audit, this.now(), conversation, type === 'private' ? 'user' : type, target)
  }

  reply (key, state, audit, time, conversation, type, target) {
    let day = dateOf(time)
    return this.write(() => day, async db => {
      const ref = await db.get(this.prefix + key)
      if (ref?.alias) key = ref.alias
      const item = ref?.alias ? await db.get(this.prefix + key) : ref
      if ((!item?.interactive && !item?.strictDay) || item.state === 'success') return
      day = item.day
      const ops = []
      if (audit) {
        const marker = `audit:${hash(audit)}:${conversation}`
        const existing = await db.get(this.prefix + marker) || await db.get(`${this.prefix}audit:${hash(audit)}:unbound`)
        if (existing?.state) { state = existing.state; time = existing.time }
        else if (existing) return
        else {
          item.audits = (item.audits || 0) + 1
          this.remember(ops, marker, { key }, offset(item.day, 8))
          this.remember(ops, `pending:${marker}`, { audit, type, target }, offset(item.day, 8))
        }
      }
      await this.updateReply(db, ops, key, item, state, time)
    })
  }

  // Applied QQ decisions leave the delivery recovery queue before the
  // optional stats writer necessarily commits. Recheck only outstanding IDs.
  async recoverAudits () {
    const bounds = range(`${this.prefix}pending:audit:`)
    for (;;) {
      const pending = await this.serial(async db => {
        const keys = []
        for await (const key of db.keys({ ...bounds, limit: 64 })) {
          keys.push(key)
          if (keys.length === 64) break
        }
        if (!keys.length) return []
        bounds.gte = keys.at(-1) + '\0'
        return getMany(db, keys)
      })
      for (let i = 0; i < pending.length; i += 4) {
        await Promise.all(pending.slice(i, i + 4).map(async ({ audit, type, target }) => {
          try {
            const decision = await this.lookupAudit(audit, target, type)
            if (decision?.account_scope === this.scope && decision.audit_id === audit) await this.settle(decision)
          } catch (error) { this.onError?.(error) }
        }))
      }
      if (pending.length < 64) break
    }
  }

  settle ({ account_scope: scope, status, audit_id: audit, time, decision_time, target_id, type, bound_target_id, bound_type }) {
    if (scope !== this.scope || !audit || !['passed', 'rejected'].includes(status) || !this.enabled()) return
    const target = bound_target_id || target_id
    type = bound_type || type
    if (type && !['user', 'group'].includes(type)) return
    const state = status === 'passed' ? 'success' : 'failed'
    const at = Date.parse(decision_time || time) || this.now()
    let day = dateOf(at)
    return this.write(() => day, async db => {
      const prefix = `audit:${hash(audit)}:`
      let marker = prefix + 'unbound'
      if (target && type) {
        marker = prefix + hash(this.scope, type === 'user' ? 'private' : 'group', type === 'user' ? canonical(target) : target)
      } else {
        let found = false
        for await (const key of db.keys(range(this.prefix + prefix))) {
          if (found) return
          marker = key.slice(this.prefix.length)
          found = true
        }
      }
      const prior = await db.get(this.prefix + marker)
      if (prior?.state) return
      const ops = []
      if (prior?.key) ops.push(del(`${this.prefix}pending:${marker}`))
      this.remember(ops, marker, { state, time: at }, offset(dateOf(this.now()), 8))
      const item = prior?.key && await db.get(this.prefix + prior.key)
      if (!item || item.state === 'success') return db.batch(ops)
      day = item.day
      item.audits--
      await this.updateReply(db, ops, prior.key, item, state, at)
    })
  }

  async updateReply (db, ops, key, item, state, time) {
    // A late @ can move the interactive turn without moving the original
    // strict window. Read shared rows once; never infer buckets for old items.
    const daily = `day:${item.day}`, originalDay = item.strictDay && `day:${item.strictDay}`
    const hourly = item.hour != null && hourKey(item.day, item.hour)
    const originalHour = item.strictHour != null && hourKey(item.strictDay, item.strictHour)
    const names = [...new Set([daily, originalDay, hourly, originalHour].filter(Boolean))]
    const values = await getMany(db, names.map(name => this.prefix + name))
    const rows = new Map(names.map((name, i) => [name, values[i]]))
    const row = rows.get(daily)
    if (!row) return
    if (state === 'unknown') item.unknown = true
    if (state !== 'success' && (item.audits || item.unknown)) state = 'pending'
    if (item.strictDay) {
      const original = rows.get(originalDay)
      if (item.deadline) {
        ops.push(del(this.prefix + waitingKey(item, key)))
        delete item.deadline
      }
      for (const strict of [original?.strict, rows.get(originalHour)?.strict]) {
        if (!strict) continue
        if (item.state === 'pending') strict.pending--
        if (state !== 'failed') strict[state]++
      }
      if (original?.strict) {
        if (original !== row) this.saveDay(ops, item.strictDay, original)
      } else {
        // Preserve ordinary reply settlement even if the strict aggregate was
        // lost. A concurrent coverage scan cannot use the earlier item state.
        this.remember(ops, `gap:${item.strictDay}`, true, offset(item.strictDay, RETENTION))
      }
    }
    if (item.interactive) {
      changeReply(row, item, state, time)
      if (rows.get(hourly)) changeReply(rows.get(hourly), item, state, time)
    }
    if (item.first) ops.push(del(this.prefix + item.observing))
    item.state = state
    if (item.filtered && state === 'success') item.successAt = time
    this.saveDay(ops, item.day, row)
    if (rows.get(hourly)) this.saveHour(ops, item.day, item.hour, rows.get(hourly))
    if (originalHour !== hourly && rows.get(originalHour)) this.saveHour(ops, item.strictDay, item.strictHour, rows.get(originalHour))
    ops.push(put(this.prefix + key, item))
    await db.batch(ops)
  }

  outbound ({ account_scope: scope, type, target_id: target, message_id: id, decision_time: time }) {
    if (scope !== this.scope || !id || !['user', 'group', 'channel', 'direct'].includes(type)) return
    const stamp = Date.parse(time) || this.now(), day = dateOf(stamp)
    const key = `sent:${hash(type, target, id)}`
    return this.write(day, async db => {
      if (await db.get(this.prefix + key)) return
      const ops = [], name = activityKey(stamp), kind = type === 'group' ? 'send_group_count' : type === 'user' ? 'send_private_count' : null
      if (kind) {
        const row = await db.get(`${this.prefix}day:${day}`) || empty()
        row[kind]++
        this.saveDay(ops, day, row)
      }
      if (localDate(stamp) >= offset(localDate(this.now()), -1)) {
        const saved = await db.get(this.prefix + name), bucket = saved || {}
        bucket.send_msg_count = (bucket.send_msg_count || 0) + 1
        if (kind) bucket[kind] = (bucket[kind] || 0) + 1
        if (saved) ops.push(put(this.prefix + name, bucket))
        else this.remember(ops, name, bucket, offset(localDate(stamp), 3))
      }
      this.remember(ops, key, true, offset(day, RETENTION))
      await db.batch(ops)
    })
  }

  async day (date) {
    return (await this.days([date]))[0]
  }

  windows (db, date, now, sessions, strict) {
    const since = (kind, start) => {
      const prefix = `${this.prefix}${kind}:${date}:`
      return db.keys({ ...range(prefix), gte: `${prefix}${start}:` })
    }
    return { first: sessions && date >= dateOf(now - SESSION) ? since('observe', now - SESSION) : [],
      open: strict && date >= dateOf(now - HOUR) ? since('waiting', now + 1) : [] }
  }

  async days (dates) {
    // Open the Level iterators with the counters in one ordered snapshot.
    // Walk their ranges outside the writer so new events need not wait.
    const snapshots = await this.serial(async db => {
      const now = this.now()
      const rows = await getMany(db, dates.flatMap(date => [`${this.prefix}day:${date}`, `${this.prefix}gap:${date}`]))
      return dates.map((date, i) => {
        const row = rows[2 * i], gap = rows[2 * i + 1]
        return { row, partial: row && (gap || this.partial(row, date)),
          ...this.windows(db, date, now, row?.sessions, row?.strict) }
      })
    })
    const count = async keys => { let n = 0; for await (const _ of keys) n++; return n }
    return Promise.all(snapshots.map(async ({ row, partial, first, open }) => {
      if (!row) return unavailable('missing')
      const [observing, waiting] = await Promise.all([count(first), count(open)])
      const { receive_private_count, receive_group_count, send_private_count, send_group_count } = row
      return { receive_private_count, receive_group_count, send_private_count, send_group_count,
        user_total: row.user_total ?? null, group_total: row.group_total ?? null, friend_total: row.friend_total ?? null,
        ...quality(row, observing, waiting), status: partial ? 'partial' : 'ok' }
    }))
  }

  async hours (dates) {
    const ordered = [...dates].sort()
    const snapshots = await this.serial(async db => {
      const now = this.now()
      const keys = ordered.flatMap(date => [`${this.prefix}gap:${date}`,
        ...Array.from({ length: 24 }, (_, hour) => this.prefix + hourKey(date, hour))])
      const saved = await getMany(db, keys)
      return ordered.map((date, i) => {
        const gap = saved[i * 25] || this.incomplete.has(date)
        const rows = Array.from({ length: 24 }, (_, hour) => saved[i * 25 + 1 + hour])
        return { date, now, gap, rows,
          ...this.windows(db, date, now, rows.some(row => row?.sessions), rows.some(row => row?.strict)) }
      })
    })
    // Walk only the two live ranges per date, outside the serialized writer.
    // A deadline may be based on inboundAt, so it cannot identify the hour.
    const count = async keys => {
      const totals = Array(24).fill(0)
      for await (const key of keys) {
        const suffix = key.lastIndexOf(':h')
        if (suffix >= 0) totals[Number(key.slice(suffix + 2))]++
      }
      return totals
    }
    const days = await Promise.all(snapshots.map(async ({ date, now, gap, rows, first, open }) => {
      const [observing, waiting] = await Promise.all([count(first), count(open)])
      const midnight = Date.parse(`${date}T00:00:00+08:00`)
      return rows.map((row, hour) => {
        const start = midnight + hour * HOUR, end = start + HOUR
        if (!row || start > now) return { date, hour, status: 'missing' }
        const partial = gap || !row.started || row.partial || now < end || end - row.last > 31 * 60000
        return { date, hour, status: partial ? 'partial' : 'ok', ...quality(row, observing[hour], waiting[hour]) }
      })
    }))
    return days.flat()
  }

  partial (row, date) {
    return !row.started || row.partial || this.incomplete.has(date) ||
      Math.min(this.now(), Date.parse(`${date}T23:59:59+08:00`)) - row.last > 31 * 60000
  }

  async erase (openid, before = this.now()) {
    const who = hash(this.scope, canonical(openid)), through = dateOf(before)
    return this.serial(async db => {
      const prefix = `${this.prefix}personal:${who}:`, ops = [], years = new Set()
      for await (const key of db.keys({ gte: prefix, lte: prefix + through })) {
        const date = key.slice(prefix.length)
        years.add(date.slice(0, 4))
        ops.push(del(key), del(`${this.prefix}expire:${offset(date, RETENTION)}:${key.slice(this.prefix.length)}`))
        const row = await db.get(`${this.prefix}day:${date}`)
        if (row) this.saveDay(ops, date, { ...row, unknownUser: true })
      }
      for (const year of years) {
        const key = `users:${year}:${who}`
        ops.push(del(this.prefix + key), del(`${this.prefix}expire:${offset(`${year}-12-31`, RETENTION)}:${key}`))
      }
      if (ops.length) await db.batch(ops, { sync: true })
    })
  }

  async year (bot, options, personal) {
    const today = dateOf(this.now()), current = Number(today.slice(0, 4))
    const { year = current, openid } = options
    if (!Number.isInteger(year) || year > current || year < 2010) return failure('INVALID_YEAR', '请指定有效年份，不能查询未来年份')
    if (!this.enabled()) return failure('DAU_DISABLED', 'DAU统计未开启')
    if (personal) {
      if (typeof openid !== 'string' || !/^[a-f0-9]{32}$/i.test(openid)) return failure('INVALID_OPENID', '请输入用户 OpenID')
      if (!this.annual()) return failure('ANNUAL_DISABLED', '个人年报未开启，请联系管理员')
      const cancel = this.cancellation?.(openid)
      if (cancel && cancel.cancel_at <= this.now() && this.now() < cancel.block_until) return failure('CANCELLED', '用户已注销')
    }
    const end = year === current ? today : `${year}-12-31`, dates = []
    for (let day = `${year}-01-01`; day <= end; day = offset(day, 1)) dates.push(day)
    const who = personal && hash(this.scope, canonical(openid))
    const snapshot = await this.serial(async db => {
      const rows = await getMany(db, dates.map(date => `${this.prefix}day:${date}`))
      const gaps = await getMany(db, dates.map(date => `${this.prefix}gap:${date}`))
      for (const [i, gap] of gaps.entries()) if (gap && rows[i]) rows[i].partial = true
      if (personal) return { rows, counts: await getMany(db, dates.map(date => `${this.prefix}personal:${who}:${date}`)) }
      // Opening both iterators here fixes their Level snapshots without blocking incoming writes during traversal.
      return { rows, users: db.keys(range(`${this.prefix}users:${year}:`)), groups: db.keys(range(`${this.prefix}groups:${year}:`)) }
    })
    const missing = [], incomplete = [], records = []
    const aligned = !personal && dates.map(alignedDay)
    let deferred, history
    let users = null, groups = null
    if (!personal) {
      const count = async iterator => { let n = 0; for await (const _ of iterator) n++; return n }
      const [u, g] = await Promise.all([count(snapshot.users), count(snapshot.groups)])
      if (snapshot.rows.every((row, i) => row?.annual && !row.annualPartial && !this.partial(row, dates[i]))) {
        if (!snapshot.rows.some(row => row.unknownUser)) users = u
        if (!snapshot.rows.some(row => row.unknownGroup)) groups = g
      }
      if (users == null) missing.push('缺少完整的年度用户去重记录')
      if (groups == null) missing.push('缺少完整的年度群去重记录')
      if (aligned.some(Boolean)) {
        await bot.dau.ensureCurrentDay()
        deferred = await bot.dau._deferredSnapshot?.(dates)
        // Parse each archive month once, keeping the live day separate.
        const past = dates.length - Number(end === bot.dau.today)
        if (past && bot.dau.recentStats) {
          const rows = await bot.dau.recentStats(offset(dates[past - 1], 1), past, deferred)
          history = new Map(rows.map(row => [row.time, row]))
        }
      }
    }
    for (const [i, date] of dates.entries()) {
      const row = snapshot.rows[i]
      let count
      if (personal) {
        if (!row?.annual || date < offset(today, 1 - RETENTION)) continue
        count = snapshot.counts[i] ?? 0
        if (row.annualPartial || this.partial(row, date)) incomplete.push(date)
      } else if (!aligned[i]) {
        if (!row) continue
        count = row.receive_group_count + row.receive_private_count
        if (row.annualPartial || this.partial(row, date)) incomplete.push(date)
      } else {
        const stats = history && date !== bot.dau.today ? history.get(date) : await bot.dau.getStats(date, date, { deferred })
        count = stats?.receive_msg_count ?? (row && row.receive_group_count + row.receive_private_count)
        if (stats?.activity_count_basis === 'deferred' || row?.annualPartial || (row && this.partial(row, date))) incomplete.push(date)
        if (row && count !== row.receive_group_count + row.receive_private_count) {
          users = groups = null
          if (!missing.includes('日报与年度明细覆盖不一致')) missing.push('日报与年度明细覆盖不一致')
        }
      }
      if (Number.isSafeInteger(count) && count >= 0) records.push({ date, count })
    }
    if (today !== dateOf(this.now())) return failure('DATE_CHANGED', '查询期间日期发生变化，请重试')
    if (records.length < dates.length) missing.push(`缺少 ${dates.length - records.length} 天记录`)
    if (incomplete.length) missing.push(`${incomplete.length} 天仅覆盖部分时段`)
    const coverage = { startDate: records.at(0)?.date ?? null, endDate: records.at(-1)?.date ?? null, days: records.length,
      complete: !missing.length, missing, partialDays: incomplete, timezone: 'Asia/Shanghai' }
    const data = summarizeYear(records, year)
    if (!personal) Object.assign(data, { activeUsers: users, activeGroups: groups })
    return { ok: true, data, coverage }
  }
}

function summarizeYear (records, year) {
  const months = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, count: null }))
  let longestStreak = null, streak, firstInteraction = null, peakDay = null, activeDays = 0, messageCount = 0
  for (const { date, count } of records) {
    const month = months[Number(date.slice(5, 7)) - 1]
    month.count = (month.count ?? 0) + count
    if (!count) continue
    firstInteraction ||= date
    messageCount += count
    activeDays++
    if (!peakDay || count > peakDay.count) peakDay = { date, count }
    streak = streak && offset(streak.end, 1) === date ? { ...streak, days: streak.days + 1, end: date } : { start: date, end: date, days: 1 }
    if (!longestStreak || streak.days > longestStreak.days) longestStreak = streak
  }
  const peakMonth = months.reduce((best, m) => m.count > (best?.count ?? 0) ? { ...m } : best, null)
  return { year, months, messageCount: records.length ? messageCount : null, activeDays: records.length ? activeDays : null,
    averagePerActiveDay: ratio(messageCount, activeDays), firstInteraction, longestStreak, peakDay, peakMonth }
}

function unavailable (status) {
  return { receive_private_count: null, receive_group_count: null, send_private_count: null, send_group_count: null,
    user_total: null, group_total: null, friend_total: null, replyRate: null, strictReplyRate: null, firstReplyRate: null,
    responseSeconds: null, turnsPerUser: null, pendingReplies: null, status }
}

export async function readInteractionDay (bot, date) {
  const tracker = bot?._interactionStats
  if (!tracker?.enabled()) return unavailable('disabled')
  try { return await tracker.day(date) } catch { return unavailable('error') }
}
