const openid = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value) ? value : ''
const text = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)

// The store creates a distinct epoch per account, group and transition. Wait
// only for its membership write, never for refresh, DAU or the join notice.
const membershipWrites = new WeakMap()
export function pendingRobotMembership (epoch) { return membershipWrites.get(epoch) }

// Avoid the SDK constructor's premature, ID-only log, preserving the full raw
// payload (notably dismiss) and seconds-based official timestamps.
export function parseGroupRobotNotice (event, payload = {}) {
  const increase = event === 'notice.group.increase'
  const group = openid(payload.group_openid) || openid(payload.group_id)
  const value = payload._rawTimestamp || payload.timestamp || payload.time
  const number = Number(value)
  const milliseconds = Number.isFinite(number) && number > 0 ? (number > 10000000000 ? number : number * 1000) : Date.parse(value)
  return {
    bot: this, post_type: 'notice', notice_type: 'group', sub_type: increase ? 'increase' : 'decrease',
    raw: payload, group_id: group, group_openid: group,
    ...(payload.union_group_openid !== undefined && { union_group_openid: payload.union_group_openid }),
    operator_id: openid(payload.op_member_openid), dismiss: !increase && payload.dismiss === true,
    notice_id: payload.id || payload.event_id || '', event_id: payload.event_id || '',
    _rawTimestamp: value || '', time: Math.floor((Number.isFinite(milliseconds) ? milliseconds : Date.now()) / 1000)
  }
}

// One bounded dedupe/log coordinator; no persistence, requests or timers on import.
export function createGroupRobotEvents ({ refresh, groupName, userName, log, isCurrent = () => true, now = Date.now, waitMs = 3000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const seen = new Map()
  const activeLogs = new Set()
  const inviteWrites = new Map()
  const begin = (selfId, event, prepare) => {
    const group = openid(event.group_openid || event.raw?.group_openid || event.group_id)
    const operator = openid(event.operator_id || event.raw?.op_member_openid)
    const dismiss = event.sub_type === 'decrease' && (event.dismiss === true || event.raw?.dismiss === true)
    const stamp = event._rawTimestamp || event.raw?.timestamp || event.time || ''
    const delivery = event._qqbotInboundDelivery, checkpoint = delivery?.robotMembershipEvent
    // Resume can reuse the delivery object and replace its isCurrent callback.
    const dispatchCurrent = event._qqbotInboundIsCurrent || delivery?.isCurrent
    const active = () => dispatchCurrent?.() !== false && isCurrent(selfId, event.bot, checkpoint?.scope)
    const identity = event._qqbotOriginalEvent?.id || event.notice_id || event.event_id || event.raw?.id
    const key = identity ? JSON.stringify([selfId, checkpoint?.scope, 'id', identity])
      : checkpoint ? JSON.stringify([selfId, checkpoint.scope, checkpoint.stream, checkpoint.seq])
        : stamp ? JSON.stringify([selfId, event.sub_type, group, operator, stamp, dismiss]) : ''
    const time = now()
    let entry = key ? seen.get(key) : null
    if (entry && (entry.status === 'pending' || entry.expires > time)) {
      if (entry.status !== 'failed') return { duplicate: true, group, operator, dismiss, active, completion: entry.completion }
    } else entry = null
    if (!entry) {
      if (key && seen.size >= 10000 && !seen.has(key)) {
        const removable = [...seen].find(([, value]) => value.status !== 'pending')
        if (!removable) throw new Error('群事件处理队列已满，请稍后重试')
        seen.delete(removable[0])
      }
      entry = { steps: new Map() }
    }
    entry.status = 'pending'; entry.expires = time + 10 * 60000
    let resolve, reject
    entry.completion = new Promise((yes, no) => { resolve = yes; reject = no })
    entry.completion.catch(() => {})
    if (key) { seen.delete(key); seen.set(key, entry) }
    let retryNotice = false
    const finish = error => {
      const interrupted = !error && !active()
      // A session change can make the notice claim return false before it
      // writes. On Resume consult the durable claim again before either send.
      if ((interrupted || retryNotice) && checkpoint) entry.steps.delete('join-notice')
      entry.status = error || interrupted || retryNotice ? 'failed' : 'done'; entry.expires = now() + 10 * 60000
      if (error) reject(error); else resolve(interrupted)
    }
    const step = async (name, work) => {
      if (entry.steps.has(name)) return entry.steps.get(name)
      // Keep invitation cycles in membership commit order without waiting for
      // a previous DAU write or its welcome message.
      const inviteKey = name === 'invite' && JSON.stringify([selfId, checkpoint?.scope, group])
      const previous = inviteKey && inviteWrites.get(inviteKey)?.catch(() => {})
      // Register the epoch synchronously, before the next buffered WS frame.
      const task = name === 'membership' ? Promise.resolve(work()) : (previous || Promise.resolve()).then(work).then(() => undefined)
      if (inviteKey) inviteWrites.set(inviteKey, task)
      entry.steps.set(name, task)
      try { return await task } catch (error) {
        entry.steps.delete(name)
        throw error
      } finally {
        if (inviteKey && inviteWrites.get(inviteKey) === task) inviteWrites.delete(inviteKey)
      }
    }
    const change = { duplicate: false, group, operator, dismiss, active, finish, step, retryJoinNotice () { retryNotice = true } }
    if (prepare && group) {
      change.prepared = step('membership', () => prepare(change))
      const epoch = event._qqbotInboundDelivery?.robotMembershipEpoch
      if (epoch?.pending && !membershipWrites.has(epoch)) {
        membershipWrites.set(epoch, change.prepared)
        const clear = () => membershipWrites.delete(epoch)
        change.prepared.then(clear, clear)
      }
    }
    const logged = (async () => {
      const membership = change.prepared && await change.prepared
      const valid = () => membership !== false && active() && membership?.isCurrent?.() !== false
      if (!valid()) return
      if (event.sub_type === 'increase' && group) {
        let task, timer
        try {
          task = change.prepared ? step('refresh', () => refresh(selfId, group)) : Promise.resolve(refresh(selfId, group))
          if (activeLogs.size < 100) {
            await Promise.race([task, new Promise(resolve => { timer = setTimer(resolve, waitMs); timer?.unref?.() })])
          } else void task.catch(() => {})
        } catch {} finally { if (timer) clearTimer(timer) }
      }
      if (entry.logged || !valid()) return
      entry.logged = true
      const name = group ? text(groupName(selfId, group) || event.raw?.group_name || event.group_name) : ''
      const target = group ? (name ? `${name}(${group})` : group) : '未知群聊'
      const actorName = operator ? text(userName(selfId, operator)) : ''
      const actor = operator ? ` 操作人：${actorName ? `${actorName}(${operator})` : operator}` : ''
      log(selfId, `群${event.sub_type === 'increase' ? '新增' : dismiss ? '解散' : '减少'}：${target}${actor}`)
    })()
    activeLogs.add(logged)
    void logged.finally(() => activeLogs.delete(logged)).catch(() => {})
    return { ...change, logged }
  }
  const run = async (selfId, event, work, prepare) => {
    const change = begin(selfId, event, prepare)
    if (change.duplicate) {
      const interrupted = await change.completion
      if (interrupted && change.active()) return run(selfId, event, work, prepare)
      return
    }
    try {
      const membership = change.prepared && await change.prepared
      change.stale = membership === false
      change.membershipEpoch = membership?.epoch
      change.priorInvite = membership?.priorInvite
      const result = change.active() ? await work(change) : undefined
      change.finish()
      return result
    } catch (error) { change.finish(error); throw error }
  }
  return { begin, run }
}
