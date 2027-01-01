const WINDOW_MS = 10000
const REPLAY_MS = 10 * 60 * 1000
const REPLAY_CAPACITY = 20000

export function hasMemberCheckpoint (saved, event) {
  return Boolean(event && saved?.[event.scope]?.[event.stream]?.includes(event.seq))
}

export function addMemberCheckpoint (checkpoints, event, overlapAt) {
  if (!event) return
  const key = JSON.stringify([event.scope, event.stream])
  if (!checkpoints.has(key)) checkpoints.set(key, { ...event, sequences: new Set() })
  const entry = checkpoints.get(key)
  entry.sequences.add(event.seq)
  // A single window can span several HTTP calibrations. Keep replay times
  // with the window until its business receipt commits, not on disk.
  if (event.replay) (entry.replayTimes ??= new Set()).add(event.at || 0)
  else if (overlapAt != null) (entry.replayTimes ??= new Set()).add(overlapAt)
}

// Store exact sequences alongside each aggregate until the WS snapshot has
// durably confirmed them. A newer saved Session supersedes the older stream.
export function saveMemberCheckpoints (saved, events) {
  const result = { ...saved }
  for (const { scope, stream, sequences, confirmed } of events.values()) {
    const through = confirmed()
    const previous = result[scope]?.[stream] || []
    result[scope] = {
      ...(through === undefined ? result[scope] : {}),
      [stream]: [...new Set([...previous, ...sequences])].filter(seq => through === undefined || seq > through)
    }
  }
  return result
}

export function createGroupMemberWindows ({ stage, persist, onError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  const windows = new Map(), seen = new Map(), writes = new Map(), waiting = new Map()
  let stopped = false

  function prepare (window, entry, work) {
    if (entry.prepared && !entry.prepareFailed) return
    entry.work = work || entry.work
    if (!entry.work) return
    entry.prepareFailed = false
    window.preparations.add(entry)
    entry.prepared = Promise.resolve().then(entry.work)
    entry.prepared.then(() => { window.preparations.delete(entry); delete entry.work }, () => { entry.prepareFailed = true; entry.retryBusiness = true })
  }

  function submit (key, window) {
    window.failed = false
    const task = (writes.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
      const backlog = waiting.get(key)
      while (!window.saved) {
        const head = backlog[0]
        if (head.attempted) for (const entry of head.preparations) prepare(head, entry)
        head.attempted = true
        await Promise.all([...head.preparations].map(entry => entry.prepared))
        await persist(head.state)
        head.saved = true
        head.state = undefined
        backlog.shift()
      }
      if (backlog && !backlog.length) waiting.delete(key)
    }).catch(error => {
      window.failed = true
      onError(error)
      throw error
    })
    window.pending = task
    writes.set(key, task)
    void task.finally(() => { if (writes.get(key) === task) writes.delete(key) }).catch(() => {})
    return task
  }

  function drain (key, window) {
    if (windows.get(key) !== window) return
    clearTimer(window.timer)
    windows.delete(key)
    if (!waiting.has(key)) waiting.set(key, [])
    waiting.get(key).push(window)
    const task = submit(key, window)
    task.then(window.resolve, window.reject)
    return task.catch(() => {})
  }

  return {
    record (selfId, group, eventId, change) {
      if (stopped || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('群成员变动窗口已关闭')
      const scope = change.checkpoint?.scope ?? change.scope, key = JSON.stringify([selfId, group, scope])
      let botEvents, eventKey, time
      if (eventId) {
        botEvents = seen.get(selfId)
        if (!botEvents) { botEvents = new Map(); seen.set(selfId, botEvents) }
        time = now(); eventKey = JSON.stringify([group, scope, eventId])
        for (const [id, entry] of botEvents) {
          if (entry.expires > time) break
          if (entry.window.saved) botEvents.delete(id)
        }
        const entry = botEvents.get(eventKey)
        if (entry) {
          const previous = entry.window
          const retryBusiness = entry.retryBusiness === true
          entry.retryBusiness = false
          if (!previous.saved) prepare(previous, entry, change.prepare)
          return { fresh: false, retryBusiness, prepared: entry.prepared, persisted: previous.saved ? Promise.resolve() : previous.failed ? submit(key, previous) : previous.pending }
        }
        if (botEvents.size >= REPLAY_CAPACITY) {
          throw Object.assign(new Error('群成员变更待去重记录已达上限，等待重放'), { code: 'QQBOT_HISTORY_RETRY' })
        }
      }
      let window = windows.get(key)
      if (!window) {
        const { promise, resolve, reject } = Promise.withResolvers()
        promise.catch(() => {})
        window = { state: { selfId, group, members: new Map(), welcome: [], checkpoints: new Map() }, preparations: new Set(), pending: promise, resolve, reject }
        windows.set(key, window)
        window.timer = setTimer(() => drain(key, window), WINDOW_MS)
        window.timer?.unref?.()
      }
      stage(window.state, change)
      const entry = { window, expires: time + REPLAY_MS }
      if (eventKey) botEvents.set(eventKey, entry)
      prepare(window, entry, change.prepare)
      return { fresh: true, prepared: entry.prepared, persisted: window.pending }
    },

    async flush ({ maintenance = false } = {}) {
      if (maintenance) stopped = true
      for (const [key, window] of windows) drain(key, window)
      for (const [key, backlog] of waiting) if (!writes.has(key)) submit(key, backlog.at(-1))
      const results = await Promise.allSettled([...writes.values()])
      if (maintenance) {
        const failed = results.find(result => result.status === 'rejected')
        if (failed) throw failed.reason
        if (waiting.size) throw Error('群成员变动尚未全部保存')
      }
    }
  }
}
