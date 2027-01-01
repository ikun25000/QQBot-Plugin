const RECENT_LIMIT = 4096
const UNKNOWN_COOLDOWN = 60000
const MUTE_COOLDOWN = 600000

export function createWelcomeDelivery ({ concurrency = 4, queueLimit = 32, waitMs = 3000, now = Date.now, observe = () => {} } = {}) {
  const accounts = new Map()

  function remember (map, key, until) {
    map.delete(key)
    map.set(key, until)
    if (map.size > RECENT_LIMIT) map.delete(map.keys().next().value)
  }

  function finish (id, lane, item, result) {
    lane.groups.delete(item.group)
    observe(id, result)
    item.resolve(result)
  }

  function drain (id, lane) {
    while (lane.active < concurrency && lane.queue.size) {
      const item = lane.queue.values().next().value
      lane.queue.delete(item)
      clearTimeout(item.timer)
      lane.active++
      Promise.resolve().then(() => {
        if (!item.current || !item.isCurrent()) return 'stale'
        if (now() >= item.deadline) return 'queue-expired'
        return item.send()
      }).then(result => {
        // Durable pending audits reserve their own quota and only deduplicate this event.
        if (['sent', 'pending', 'unknown'].includes(result)) remember(lane.events, item.key, now() + MUTE_COOLDOWN)
        if (item.current && item.isCurrent() && (result === 'muted' || result === 'unknown' || result === 'not-member')) {
          remember(lane.hold, item.group, now() + (result === 'unknown' ? UNKNOWN_COOLDOWN : MUTE_COOLDOWN))
        }
        finish(id, lane, item, result)
      }, () => finish(id, lane, item, 'failed')).finally(() => {
        lane.active--
        drain(id, lane)
      })
    }
  }

  return {
    clearGroup (id, group, scope) {
      const lane = accounts.get(scope || id)
      if (!lane) return
      lane.hold.delete(group)
      const item = lane.groups.get(group)
      if (!item) return
      item.current = false
      if (lane.queue.delete(item)) {
        clearTimeout(item.timer)
        finish(id, lane, item, 'stale')
      }
    },
    submit (id, group, eventId, send, isCurrent = () => true, scope) {
      let lane = accounts.get(scope || id)
      if (!lane) accounts.set(scope || id, lane = { active: 0, groups: new Map(), queue: new Set(), hold: new Map(), events: new Map() })
      const key = `${group}:${eventId}`
      const skip = (lane.events.get(key) > now() && 'duplicate') || (lane.hold.get(group) > now() && 'cooldown') ||
        (lane.groups.has(group) && 'group-busy') || (lane.active >= concurrency && lane.queue.size >= queueLimit && 'queue-full')
      if (skip) { observe(id, skip); return Promise.resolve(skip) }
      return new Promise(resolve => {
        const item = { group, key, send, resolve, deadline: now() + waitMs, current: true, isCurrent }
        lane.groups.set(group, item)
        lane.queue.add(item)
        item.timer = setTimeout(() => {
          lane.queue.delete(item)
          finish(id, lane, item, 'queue-expired')
        }, waitMs)
        item.timer.unref?.()
        drain(id, lane)
      })
    }
  }
}
