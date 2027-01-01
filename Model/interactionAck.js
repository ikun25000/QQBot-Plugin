const codes = new Set([0, 1, 2, 3, 4, 5, 66, 99])
const text = value => typeof value === 'string' || typeof value === 'number' ? String(value) : ''

// Only copy scalars. In particular do not expose the SDK event, callback
// cache, live member getters, reply methods or framework permission flags.
function snapshot (input) {
  const group = input.notice_type === 'group' && input.group_openid && input.operator_id
  const role = group && ['admin', 'owner'].includes(input.role) ? input.role : 'member'
  return Object.freeze({
    self_id: text(input.self_id), appid: text(input.appid), sandbox: input.sandbox === true,
    notice_type: text(input.notice_type), notice_id: text(input.notice_id),
    interaction_id: text(input.notice_id), operator_openid: text(input.operator_id),
    scene: text(input.scene) || ({ group: 'group', friend: 'c2c', direct: 'c2c', guild: 'guild' })[input.notice_type] || '',
    button_id: text(input.button_id), button_data: text(input.button_data),
    message_id: text(input.message_id), command: text(input.command),
    operator_id: text(input.operator_id), user_id: text(input.user_id), isMaster: input.isMaster === true,
    group_id: text(input.group_id), group_openid: text(input.group_openid),
    guild_id: text(input.guild_id), channel_id: text(input.channel_id),
    member: Object.freeze({ role, is_admin: role !== 'member', is_owner: role === 'owner' })
  })
}

export async function beforeInteractionAck (handler, getInput, warn, timeoutMs = 500) {
  const timeout = Symbol('timeout')
  const fail = reason => {
    warn?.(reason)
    return { code: 1, dispatch: false }
  }
  let timer
  try {
    const input = snapshot(getInput())
    const start = performance.now()
    const result = await Promise.race([
      new Promise(resolve => { timer = setTimeout(() => resolve(timeout), timeoutMs) }),
      handler.call('QQBot.beforeInteractionAck', input)
    ])
    if (result === timeout || performance.now() - start >= timeoutMs) return fail('处理超时')
    if (result == null || result === false) return
    const { code, dispatch = code === 0 } = typeof result === 'number' ? { code: result } : result
    if (!codes.has(code) || typeof dispatch !== 'boolean') return fail('返回值无效')
    return { code, dispatch }
  } catch {
    return fail('处理异常')
  } finally {
    clearTimeout(timer)
  }
}
