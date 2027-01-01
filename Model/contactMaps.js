import { compareNickname, userInfoOpenid } from './userInfoService.js'

// The framework opens Level on every getMap call and returns a plain, empty
// Map if opening fails. Serialize ownership of each physical contact DB.
const handles = new Map()

export async function contactDatabases () {
  const pending = [...handles]
  const maps = await Promise.all(pending.map(([, entry]) => entry.opened))
  if (pending.length !== handles.size || pending.some(([slot, entry]) => handles.get(slot) !== entry)) throw Error('联系人数据库正在切换')
  return maps.map(map => map.db)
}

export function openContactMap (slot, path, open, owner) {
  const maintenance = globalThis[Symbol.for('QQBotPlugin.maintenance')]
  if (maintenance?.active || maintenance?.sealed) return Promise.reject(Error('维护期间不能打开联系人数据库'))
  const previous = handles.get(slot)
  if (previous?.path === path && previous.owner === owner && (!previous.map || previous.map.db.status === 'open')) return previous.opened
  const entry = { path, owner }
  entry.opened = (async () => {
    const old = await previous?.opened.catch(() => null)
    if (old) await old.db.close()
    const map = await open(path)
    if (map?.db?.status !== 'open') throw new Error(`联系人数据库未打开：${path}`)
    entry.map = map
    return map
  })()
  handles.set(slot, entry)
  entry.opened.catch(() => {
    if (handles.get(slot) !== entry) return
    if (previous?.map?.db.status === 'open') handles.set(slot, previous)
    else handles.delete(slot)
  })
  return entry.opened
}

// A runtime can disappear while getMap is still opening, or be replaced
// before its last close. The registry owns those handles as well.
export async function closeAllContactMaps () {
  while (handles.size) {
    const [slot, entry] = handles.entries().next().value
    const map = await entry.opened
    if (handles.get(slot) !== entry) continue
    await map.db.close()
    if (handles.get(slot) === entry) handles.delete(slot)
  }
}

export async function closeContactMaps (owner) {
  await Promise.all([...handles].map(async ([slot, entry]) => {
    if (entry.owner !== owner) return
    const map = await entry.opened.catch(error => {
      if (globalThis[Symbol.for('QQBotPlugin.maintenance')]?.active) throw error
      return null
    })
    if (handles.get(slot) !== entry) return
    await map?.db.close()
    if (handles.get(slot) === entry) handles.delete(slot)
  }))
}

export async function syncFriendContact (fl, selfId, sep, openid, state, sender, messageAt = 0, messageEvent, avatarProof) {
  if (!fl || !/^[a-f\d]{32}$/i.test(openid)) return
  const prefix = `${selfId}${sep}`, canonical = openid.toUpperCase(), key = prefix + canonical
  const aliases = new Set([canonical, openid, openid.toLowerCase()].flatMap(id => [prefix + id, id]))
  const existing = [...aliases].filter(id => fl.has(id))
  if (state?.friend === false) {
    await Promise.all(existing.map(id => fl.delete(id)))
    return
  }
  const rows = existing.map(id => fl.get(id))
  const previous = rows.sort((a, b) => compareNickname(b?.nickname_at, b?.nickname_event, a?.nickname_at, a?.nickname_event))[0]
  if (!previous && state?.friend !== true && !sender) return
  const contact = { ...previous, ...sender, user_id: key }
  let name = previous?.nickname, at = previous?.nickname_at || 0
  let evidence = previous?.nickname_event
  if (sender?.nickname && String(sender.nickname).toUpperCase() !== canonical && compareNickname(messageAt, messageEvent, at, evidence) >= 0) {
    name = sender.nickname
    at = messageAt
    evidence = messageEvent
  }
  if (state?.username && compareNickname(state.nickname_at, state.nickname_event, at, evidence) >= 0) {
    name = state.username
    at = state.nickname_at || 0
    evidence = state.nickname_event
  }
  if (evidence) contact.nickname_event = evidence
  else delete contact.nickname_event
  if (name) contact.nickname = contact.card = name
  if (at) contact.nickname_at = at
  let picture
  for (const row of [...rows, avatarProof, state]) {
    if (row?.avatar && (!picture || compareNickname(row.avatar_at, row.avatar_event, picture.avatar_at, picture.avatar_event) >= 0)) picture = row
  }
  if (picture) {
    contact.avatar = picture.avatar
    if (picture.avatar_at) contact.avatar_at = picture.avatar_at
    if (picture.avatar_event) contact.avatar_event = picture.avatar_event
    else delete contact.avatar_event
  }
  const write = !fl.has(key) || Object.keys(contact).some(field => fl.get(key)?.[field] !== contact[field])
  if (write) await fl.set(key, contact)
  await Promise.all(existing.filter(id => id !== key).map(id => fl.delete(id)))
}

// Project every Map read from the same source. A missing projected row is
// absent from routing (has), framework lists (keys) and aggregate maps alike.
export function projectContactMap (source, project, target = source) {
  const get = source.get.bind(source), entries = source.entries.bind(source)
  function * visibleEntries () {
    for (const [key, value] of entries()) {
      const row = project(key, value)
      if (row !== undefined) yield [key, row]
    }
  }
  Object.defineProperties(target, {
    get: { value: key => project(key, get(key)) },
    has: { value: key => target.get(key) !== undefined },
    entries: { value: visibleEntries },
    [Symbol.iterator]: { value: visibleEntries },
    keys: { value: function * () { for (const [key] of visibleEntries()) yield key } },
    values: { value: function * () { for (const [, row] of visibleEntries()) yield row } },
    size: { get () { let count = 0; for (const _ of visibleEntries()) count++; return count } },
    forEach: { value: (callback, receiver) => {
      if (typeof callback !== 'function') throw new TypeError('Map.forEach requires a callback')
      for (const [key, row] of visibleEntries()) callback.call(receiver, row, key, target)
    } }
  })
  return target
}

// Framework iterators, keys, has and size all operate on public contact IDs.
// Only the backing Map uses the scope prefix, including older Member rows.
export class ScopedContactMap extends Map {
  #backing
  #prefix

  constructor (backing, scope) {
    super()
    this.#backing = backing
    this.accountScope = scope
    this.#prefix = `${encodeURIComponent(scope)}:`
    for (const [key, value] of backing) {
      if (key.startsWith(this.#prefix)) super.set(key.slice(this.#prefix.length), value)
    }
  }

  async set (key, value) {
    super.set(key, value)
    await this.#backing.set(this.#prefix + key, value)
    return this
  }

  async delete (key) {
    const removed = super.delete(key), physical = this.#prefix + key
    Map.prototype.delete.call(this.#backing, physical)
    await this.#backing.db.del(physical, { sync: true })
    return removed
  }

  async clear () {
    await Promise.all([...super.keys()].map(key => this.delete(key)))
  }

  saveMembers (key, members) {
    return this.#backing.db.put(this.#prefix + key, { map_array: [...members] }, { sync: true })
  }
}

export class ScopedMemberMap extends ScopedContactMap {
  constructor (backing, scope, selfId, sep, present) {
    super(backing, scope)
    const views = new WeakMap()
    projectContactMap(this, (key, members) => {
      const group = userInfoOpenid(key, selfId, sep)
      if (!members || String(key).startsWith('qg_')) return members
      if (!group || !present(group)) return undefined
      if (views.has(members)) return views.get(members)
      // Framework writes serialize the original nested Map, including legacy
      // alias rows. Only verified OpenID keys can be read as member identities.
      const current = () => this.getStoredMembers(key) === members && present(group)
      const view = projectContactMap(members, (id, row) => current() && userInfoOpenid(id, selfId, sep) ? row : undefined, new Map())
      // Index only legacy spellings. New official entries have a canonical key.
      // Re-read each row through the view so an eviction immediately takes effect.
      const aliases = new Map()
      const note = id => {
        const user = userInfoOpenid(id, selfId, sep).toUpperCase()
        if (!user || id === `${selfId}${sep}${user}`) return
        if (!aliases.has(user)) aliases.set(user, new Set())
        aliases.get(user).add(id)
      }
      for (const id of members.keys()) note(id)
      view.memberKeys = user => [`${selfId}${sep}${user}`, ...(aliases.get(user) || [])]
      view.set = async (id, row) => {
        if (!current()) throw new Error('群成员列表已失效')
        note(id)
        await members.set(id, row)
        return view
      }
      view.delete = id => current() && members.delete(id)
      view.clear = () => Promise.all([...view.keys()].map(id => members.delete(id)))
      views.set(members, view)
      return view
    })
  }

  getStoredMembers (key) { return Map.prototype.get.call(this, key) }
}
