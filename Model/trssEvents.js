import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { compileFunction } from 'node:vm'
import { redactErrorText } from './errorLog.js'
import { outboundHistoryReceipt } from './historyRaw.js'
import { isQQBotCompleteReply, qqbotMessageOutcome, qqbotAuditReceipt } from './passiveReplies.js'

const previewHook = Symbol.for('qqbot.trss.event-preview.v1')
const commandHook = Symbol.for('qqbot.trss.command.v1')
const installedHook = Symbol.for('qqbot.trss.events.v1')
const receipts = new WeakMap()
const dispatches = new WeakMap()
const traces = new WeakMap()
const handlers = new AsyncLocalStorage()
const replies = new AsyncLocalStorage()
const replyDelays = new AsyncLocalStorage()
const emptyReply = Symbol('qqbot.emptyReply')

const segmentLabels = new Map([
  ['image', '图片'], ['file', '文件'], ['application', '文件'], ['record', '语音'], ['audio', '语音'], ['video', '视频'], ['at', '@'],
  ['reply', '引用'], ['face', '表情'], ['markdown', 'Markdown'], ['button', '按钮']
])
const noticeLabels = new Map([
  ['group.bot.permission_change', '群管理员配置变更'], ['group.bot.proactive_msg_change', '群主动消息开关变更'],
  ['group.bot.recv_scope_change', '群接收消息范围变更'], ['group.member.role_change', '群成员角色变更'],
  ['group.receive_open', '群消息接收开启'], ['group.receive_close', '群消息接收关闭'],
  ['group.increase', '群成员增加'], ['group.decrease', '群成员减少'], ['group.member.increase', '群成员增加'],
  ['group.member.decrease', '群成员减少'], ['group.member_add', '群成员增加'], ['group.member_remove', '群成员减少'],
  ['friend.increase', '好友增加'], ['friend.decrease', '好友减少'],
  ['friend.add', '好友增加'], ['friend.delete', '好友删除'], ['group', '群通知'], ['friend', '好友通知'],
  ['message_audit', '消息审核'], ['claw_cfg', '加群设置']
])

function truncatePreview (text) {
  if (text.length <= 100) return text
  // Stop at 101 code points without splitting the full text.
  let end = 0, cut = 0, length = 0
  for (const char of text) {
    if (++length === 101) return `${text.slice(0, cut)}...`
    end += char.length
    if (length === 97) cut = end
  }
  return text
}

const boundedPreview = text => truncatePreview(redactErrorText(truncatePreview(text)))

function isPokeNotice (event) {
  return event?.post_type === 'notice' && (event.notice_type === 'group' || event.notice_type === 'friend') &&
    event.sub_type === 'poke' && Boolean(event.nudge)
}

export function qqbotEventPreview (event) {
  if (event.post_type === 'notice') {
    if (isPokeNotice(event)) return event.notice_type === 'group' ? '群戳一戳' : '好友戳一戳'
    return noticeLabels.get(`${event.notice_type}.${event.sub_type}`) || noticeLabels.get(event.notice_type) || '通知'
  }
  if (event.post_type === 'request') return '请求'
  const attachments = event.raw?._qqbotOriginalEvent?.d?.attachments?.length ||
    event.raw?.attachments?.length || event.raw?.raw?.attachments?.length
  if (!attachments && typeof event.msg === 'string' && event.msg) return boundedPreview(event.msg)

  // The SDK's raw_message can contain rendered attachment URLs and metadata.
  // A text/* attachment is also parsed as a text segment, but carries a URL.
  let labels
  if (Array.isArray(event.message)) {
    for (let index = 0; index < Math.min(event.message.length, 8); index++) {
      const segment = event.message[index]
      if (segment?.type === 'text' && !segment.url && typeof segment.text === 'string' && segment.text) {
        return boundedPreview(segment.text)
      }
      const label = segmentLabels.get(segment?.type) || (segment?.url ? '附件' : undefined)
      if (label) (labels ??= new Set()).add(label)
    }
  }
  if (event.sub_type === 'callback') return '按钮'
  if (labels) return [...labels].join('/')
  return attachments ? '附件' : '无正文'
}

// Rebind the original TRSS methods only after verifying their exact source.
const trssVersions = [
  {
    dealEvent: '45d804a536de8263c51f548c032e8d5c217a789b38de1a4bfdb5efa40e2319b6',
    deal: '910f8c16fefcda2ccd071f18147c5795c376cce12a6b3e8a7cb26d5bd2f89a23',
    checkLimit: '0a8e344976c339d4399d422fa89853a4ba2d7de2e67cbffb5687f5930e09d1e2',
    preview: 'lodash.truncate(e.msg || e.raw_message || Bot.String(e), { length: 100 })'
  },
  {
    dealEvent: '16160ca0747974d44efbeb18100b143175bbd6442aa0dd475af4e44776f33127',
    deal: '9b90960d280e8ae48b97b050ecaff62367076e48f1b6e25991ccc76ce2a43506',
    checkLimit: '4ce4aed3a03e9592efa0ec7f580310c22ca71dc66c2b50d7e5601291b54096f4',
    sharedConfig: true,
    preview: 'lodash.truncate(e.msg || e.raw_message || [e.post_type, e.notice_type, e.sub_type].filter(i => i).join("."), { length: 100 })'
  }
]
const methodSource = method => Function.prototype.toString.call(method).replace(/\r\n/g, '\n')

function methodVersion (name, source) {
  const hash = createHash('sha256').update(source).digest('hex')
  return trssVersions.find(version => version[name] === hash)
}

// Keep the framework's parameter list, including the shared group configuration.
function bindMethod (name, source, bindings) {
  const factory = compileFunction(`'use strict';\nreturn ({${source}})`, Object.keys(bindings))
  return factory(...Object.values(bindings))[name]
}

const attachmentTypes = new Set(['image', 'file', 'application', 'video', 'audio', 'record'])

// An interaction's message_id can identify the keyboard shared by many clicks.
// Only its own interaction receipt can distinguish those clicks.
function textIdentity (event) {
  if (event.post_type !== 'message' || !Array.isArray(event.message) ||
    !event.message.some(part => part?.type === 'text' && !part.url && typeof part.text === 'string' && part.text.trim()) ||
    event.message.some(part => part?.url || !['text', 'at', 'reply'].includes(part?.type)) ||
    event.raw?._qqbotOriginalEvent?.d?.attachments?.length || event.raw?.attachments?.length || event.raw?.raw?.attachments?.length) return
  if (event.sub_type === 'callback') {
    const notice = event.raw?.notice_id
    const id = typeof notice === 'string' && notice.trim().replace(/^INTERACTION_CREATE:/, '')
    if (id) return ['interaction', id]
    return
  }
  const frameId = event.raw?._qqbotOriginalEvent?.d?.id
  const id = frameId || event.message_id
  if (typeof id === 'string' && id.trim() && (frameId || id !== event.raw?.event_id) &&
    !/^(?:[A-Z0-9_]+_CREATE:|REFIDX_|TMP_|event_|msg_auditid_)/i.test(id.trim())) return ['message', id.trim()]
}

function throttleKey (event) {
  // checkLimit runs before dealEvent sets isPrivate/isGroup. The normalized
  // text may be empty for media. Keep the ordered attachment identities too.
  const group = event.message_type === 'group' ? String(event.group_id ?? event.group_openid) : null
  const scope = [String(event.self_id), String(event.bot?.sdk?.config?.appid ?? ''), event.bot?.wsEnvironment === true, String(event.user_id), group]
  const identity = textIdentity(event)
  if (identity) return `qqbot-id:${JSON.stringify([...scope, ...identity])}`
  const attachments = []
  if (Array.isArray(event.message)) for (const part of event.message) {
    if (!attachmentTypes.has(part?.type)) continue
    const file = typeof part.file === 'string' ? part.file : undefined
    attachments.push([part.type, part.url || file || part.file_id || part.id || event.message_id, part.filename || part.name])
  }
  return `qqbot:${JSON.stringify([...scope, attachments])}:${event.raw_message}`
}

function blocked (event, reason) {
  const dispatch = dispatches.get(event)
  if (dispatch) dispatch.stop = reason
  return false
}

// The SDK clones the gateway body. The delivery object survives parsing and
// local replay, so no trace field has to be added to externally visible data.
export function messageTrace (event, delivery = event?._qqbotInboundDelivery) {
  const key = delivery || event
  if (!key || typeof key !== 'object') return
  let trace = traces.get(key)
  if (!trace) traces.set(key, trace = randomUUID())
  return trace
}

function phase (dispatch, stage, detail) {
  if (!dispatch?.logTrace) return
  try {
    dispatch.logTrace({ trace: traceId(dispatch), stage, ...detail }, dispatch.selfId)
  } catch {} // A failed logger must never change a handler or reply result.
}

function replyResult (receipt) {
  try {
    if (isQQBotCompleteReply(receipt)) return 'confirmed'
    const outcome = qqbotMessageOutcome(receipt)
    if (outcome === 'sent') return 'partial'
    if (qqbotAuditReceipt(receipt)) return 'audit-pending'
    return outcome
  } catch { return 'unconfirmed' }
}

function observeFilter (loader, name, reason) {
  const filter = loader[name]
  if (typeof filter !== 'function') return
  loader[name] = function (event, ...args) {
    const result = filter.call(this, event, ...args)
    const dispatch = dispatches.get(event)
    if (!result && dispatch?.logTrace) dispatch.stop ||= reason
    return result
  }
}

function installConversationLimit (loader, adapters, cfg, warn) {
  const { checkLimit } = loader
  if (typeof checkLimit !== 'function' || !cfg?.getGroup) return
  const source = methodSource(checkLimit)
  if (!methodVersion('checkLimit', source)) { warn?.('limit'); return }
  // checkLimit runs before dealEvent. Skip only the group-specific cooldowns
  // for private messages, keeping the existing fallback for unidentified media.
  loader.checkLimit = function (event, ...args) {
    if (!adapters.has(event?.bot?.adapter) || (event.message_type !== 'group' && event.message_type !== 'private')) {
      return checkLimit.call(this, event, ...args)
    }
    const group = event.group
    if (group && (group.mute_left > 0 || (group.all_muted && !group.is_admin && !group.is_owner))) return blocked(event, 'muted')
    if (!event.message) return true
    if (event.message_type === 'group') {
      const config = args[0] || cfg.getGroup(event.self_id, event.group_id)
      if (config.groupCD && this.groupCD[event.group_id]) return blocked(event, 'group-cd')
      if (config.singleCD && this.singleCD[`${event.group_id}.${event.user_id}`]) return blocked(event, 'user-cd')
    }
    const key = throttleKey(event)
    if (this.msgThrottle[key]) return blocked(event, key.startsWith('qqbot-id:') ? 'duplicate-id' : 'duplicate-content')
    this.msgThrottle[key] = true
    setTimeout(() => delete this.msgThrottle[key], 1000)
    return true
  }
}

function instrumentOriginalDeal (deal, { Runtime, lodash, Bot }, logger, cfg) {
  const source = methodSource(deal)
  const version = methodVersion('deal', source)
  if (!Runtime?.init || !lodash?.isEmpty || !Bot?.makeLog || !version || (version.sharedConfig && !cfg?.getGroup)) return
  const instrumented = source
    .replace('await Object.assign(new i.class(e), { e })[fnc](context[fnc])', 'await command.run(e, "context", Object.assign(new i.class(e), { e }), fnc, context[fnc])')
    .replace('if (ret === "continue") continue', 'if (ret === "continue") continue\n        command.useContext(e)')
    .replace('await Object.assign(new i.class(e), { e }).accept(e)', 'await command.run(e, "accept", Object.assign(new i.class(e), { e }), "accept", e)')
    .replace('await plugin[v.fnc](e)', 'await command.run(e, "rule", plugin, v.fnc, e)')
    .replace('${e.logFnc}${logger.yellow("[开始处理]")}', '${e.logFnc}${command.ruleLog(e, true)}${logger.yellow("[开始处理]")}')
    .replace('${e.logFnc}${logger.green(', '${e.logFnc}${command.ruleLog(e)}${logger.green(')
    .replace('[`${e.logText}${e.logFnc}`, err]', '[`${e.logText}${e.logFnc}${command.ruleLog(e)}`, err]')
  return bindMethod('deal', instrumented, { Runtime, lodash, Bot, logger, command, cfg })
}

// Older loaders catch rule exceptions inside deal(). Observe the plugin method
// itself for this dispatch, keeping the registered classes and rule order intact.
function observeLegacyDeal (loader, deal, event, args) {
  if (!Array.isArray(loader.priority)) return deal.call(loader, event, ...args)
  const receiver = new Proxy(loader, { get (target, key) {
    if (key !== 'priority') return Reflect.get(target, key, target)
    return target.priority.map(entry => {
      if (typeof entry.class !== 'function') return entry
      const methods = new Set(['accept', ...(entry.plugin?.rule || []).map(rule => rule.fnc)])
      return { ...entry, class: new Proxy(entry.class, { construct (Class, params) {
        const plugin = Reflect.construct(Class, params)
        for (const name of methods) {
          const fn = plugin[name]
          if (typeof fn !== 'function') continue
          const failed = error => {
            dispatches.get(event).commandError ||= error || new Error('TRSS 处理失败')
            throw error
          }
          Object.defineProperty(plugin, name, { configurable: true, writable: true, value: function (...values) {
            try {
              const result = fn.apply(this, values)
              return result?.then ? Promise.resolve(result).catch(failed) : result
            } catch (error) { return failed(error) }
          } })
        }
        return plugin
      } }) }
    })
  } })
  return deal.call(receiver, event, ...args)
}

// TRSS uses the same filter for plugin declarations and individual rules.
// Match the exact alias in that pass so priority and stop conditions stay native.
function installPokeAlias (loader, state) {
  const { filtEvent } = loader
  if (typeof filtEvent !== 'function' || filtEvent === state.filtEvent) return
  state.filtEvent = loader.filtEvent = function (event, v, ...args) {
    if (v?.event === 'notice.notify.poke' && state.adapters.has(event?.bot?.adapter) && isPokeNotice(event)) return true
    return filtEvent.call(this, event, v, ...args)
  }
}

export function installTRSSEvents (loader, { adapter, config, logger, framework = {}, warn, logSlow, logTrace, traceEnabled }) {
  const installed = loader?.[installedHook]
  if (installed && installed.dealEvent === loader.dealEvent) {
    installed.adapters.add(adapter)
    installed.logSlow = logSlow
    installed.logTrace = logTrace
    installed.traceEnabled = traceEnabled
    installPokeAlias(loader, installed)
    return true
  }
  if (typeof loader?.dealEvent !== 'function') return false
  const original = loader.dealEvent
  const adapters = new WeakSet([adapter])
  const preview = event => adapters.has(event?.bot?.adapter) ? qqbotEventPreview(event) : undefined
  const source = methodSource(original)
  let optimized = original
  if (!source.includes('this[qqbotEventPreview]?.(e)')) {
    const version = methodVersion('dealEvent', source)
    if (!config || typeof logger?.cyan !== 'function' || typeof logger?.red !== 'function' || !version) {
      warn?.('preview')
      if (typeof loader.deal !== 'function') return false
    } else {
      const dealEvent = bindMethod('dealEvent', source.replace(version.preview, 'preview(e)'), { cfg: config, logger, preview: qqbotEventPreview })
      optimized = function (event, ...args) {
        return adapters.has(event?.bot?.adapter)
          ? dealEvent.call(this, event, ...args)
          : original.call(this, event, ...args)
      }
    }
  }
  installConversationLimit(loader, adapters, config, warn)
  loader[previewHook] = preview
  loader.dealEvent = optimized
  const state = { adapters, dealEvent: optimized, logSlow, logTrace, traceEnabled }
  loader[installedHook] = state
  installPokeAlias(loader, state)

  const { deal, dealMessage, reply } = loader
  if (typeof deal !== 'function') return true
  const nativeCommand = typeof dealMessage === 'function' && methodSource(dealMessage).includes('this[qqbotCommand]')
  const instrumented = nativeCommand ? deal : instrumentOriginalDeal(deal, framework, logger, config)
  if (instrumented) {
    observeFilter(loader, 'checkBlack', 'framework-list')
    observeFilter(loader, 'checkLimit', 'framework-limit')
    observeFilter(loader, 'filtPermission', 'permission')
  }
  if (!instrumented) warn?.('command')
  if (nativeCommand) loader[commandHook] = command
  loader.deal = function (event, ...args) {
    const dispatch = dispatches.get(event)
    if (!dispatch || !adapters.has(event.bot?.adapter)) return deal.call(this, event, ...args)
    dispatch.logSlow = instrumented && dispatch.receivedAt !== undefined ? state.logSlow : undefined
    if (event.post_type === 'message' && state.logTrace) {
      try { if (state.traceEnabled?.() !== false) dispatch.logTrace = state.logTrace } catch {}
    }
    phase(dispatch, 'framework-entered')
    const work = (async () => {
      try {
        const result = instrumented ? await instrumented.call(this, event, ...args) : await observeLegacyDeal(this, deal, event, args)
        if (dispatch.commandError) throw dispatch.commandError
        if (dispatch.logTrace) {
          const stage = dispatch.stop || (!instrumented ? 'legacy-returned' : event.only_reply_at === false ? 'at-required' : dispatch.rule ? 'rules-declined' : 'no-match')
          phase(dispatch, stage, { rules: dispatch.rule || 0, replies: dispatch.replyCount || 0 })
        }
        return result
      } catch (error) {
        phase(dispatch, 'framework-error')
        throw error
      } finally {
        const { handled, replied } = dispatch
        if (handled && dispatch.logSlow) {
          observe('gateway-to-command', handled.commandAt - dispatch.receivedAt)
          observe('framework-to-command', handled.commandAt - dispatch.dispatchedAt)
          handled.selected = true
          reportSlow(handled)
        }
        // An earlier handler can reply and still let another rule handle the event.
        if (replied && replied !== handled) {
          replied.selected = true
          reportSlow(replied)
        }
      }
    })()
    if (dispatch.work) {
      dispatch.work.push(work)
      work.catch(() => {}) // TRSS's EventEmitter does not await its listener.
    }
    return work
  }
  if (typeof reply !== 'function') return true
  loader.reply = function (event, ...args) {
    // TRSS tests message_id for truthiness before scheduling both recalls.
    // Hide an empty array only from that check and return the original receipt to callers.
    const original = adapters.has(event?.bot?.adapter) && event.reply
    if (typeof original === 'function') {
      event.reply = async function (...args) {
        // TRSS forwards only msg. Bind the delay to the adapter send, leaving
        // the loader's own timer and any later failure reports outside it.
        const seconds = replyDelays.getStore()
        const receipt = seconds
          ? await outboundHistoryReceipt.run({
            checkAccount: event._qqbotCheckReply || event._qqbotCheckAccount,
            ...outboundHistoryReceipt.getStore(), replyRecall: { selfId: event.self_id, seconds }
          }, () => original.apply(this, args))
          : await original.apply(this, args)
        return Array.isArray(receipt?.message_id) && !receipt.message_id.length
          ? { ...receipt, message_id: undefined, [emptyReply]: receipt } : receipt
      }
    }
    const result = reply.call(this, event, ...args)
    if (typeof original === 'function' && typeof event.reply === 'function') {
      const wrapped = event.reply
      const dispatch = dispatches.get(event)
      event.reply = async function (...args) {
        const seconds = Number(args[2]?.recallMsg)
        const delay = Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
        const reply = dispatch?.logTrace && (dispatch.replyCount = (dispatch.replyCount || 0) + 1)
        if (reply) phase(dispatch, 'reply-start', { reply })
        try {
          const receipt = await replyDelays.run(delay, () => wrapped.apply(this, args))
          const value = receipt?.[emptyReply] ?? receipt
          if (reply) phase(dispatch, 'reply-result', { reply, outcome: replyResult(value) })
          return value
        } catch (error) {
          if (reply) phase(dispatch, 'reply-result', { reply, outcome: 'error' })
          throw error
        }
      }
    }
    const dispatch = dispatches.get(event)
    if (!dispatch?.logSlow || typeof event.reply !== 'function') return result
    const send = event.reply
    event.reply = function (...replyArgs) {
      const timing = handlers.getStore()
      if (!replyArgs[0] || timing?.dispatch !== dispatch || timing.reported) return send.apply(this, replyArgs)
      dispatch.replied ??= timing
      timing.replyAt ??= performance.now()
      timing.pendingReplies++
      const done = () => {
        timing.pendingReplies--
        timing.replyFinishedAt = performance.now()
        reportSlow(timing)
      }
      try {
        const sent = replies.run(timing, () => send.apply(this, replyArgs))
        if (sent?.then) return Promise.resolve(sent).finally(done)
        done()
        return sent
      } catch (error) {
        done()
        throw error
      }
    }
    return result
  }
  return true
}

const command = {
  ruleLog (event, start = false) {
    const dispatch = dispatches.get(event)
    if (!dispatch?.logSlow && !dispatch?.logTrace) return ''
    if (start) dispatch.rule = (dispatch.rule ?? 0) + 1
    return ` [QQBot trace=${traceId(dispatch)} rule=${dispatch.rule}]`
  },
  useContext (event) {
    const dispatch = dispatches.get(event)
    if (dispatch?.context) {
      dispatch.handled = dispatch.context
      dispatch.stop = 'context-handled'
    }
  },
  run (event, handler, plugin, method, arg) {
    const dispatch = dispatches.get(event)
    if (!dispatch?.logSlow && !dispatch?.logTrace) {
      if (!dispatch?.work) return plugin[method](arg)
      return (async () => {
        try { return await plugin[method](arg) } catch (error) {
          dispatch.commandError ||= error || new Error('TRSS 处理失败')
          throw error
        }
      })()
    }
    const timing = { dispatch, handler, rule: handler === 'rule' ? dispatch.rule : undefined, pendingReplies: 0, commandAt: performance.now() }
    if (dispatch.logTrace) {
      try { phase(dispatch, 'handler-start', { handler, rule: timing.rule, plugin: plugin.constructor?.name, method }) } catch {}
    }
    if (handler === 'context') dispatch.context = timing
    return handlers.run(timing, async () => {
      try {
        const returned = plugin[method](arg)
        const result = returned?.then ? await returned : returned
        if ((handler === 'rule' && result !== false) || (handler === 'accept' && result)) dispatch.handled = timing
        if (handler === 'rule' && result !== false) dispatch.stop = 'rule-handled'
        if (handler === 'accept' && result === 'return') dispatch.stop = 'accept-stopped'
        if (dispatch.logTrace) phase(dispatch, 'handler-end', { handler, rule: timing.rule, continued: handler === 'rule' ? result === false : handler === 'context' ? result === 'continue' : result !== 'return' })
        return result
      } catch (error) {
        dispatch.handled = timing
        if (dispatch.work) dispatch.commandError ||= error || new Error('TRSS 处理失败')
        throw error
      } finally { timing.finishedAt = performance.now() }
    })
  }
}

export function rememberTRSSGatewayReceipt (event, stamp, received) {
  const numeric = typeof stamp === 'number' || (typeof stamp === 'string' && /^\d{1,16}$/.test(stamp)) ? Number(stamp) : NaN
  const officialAt = Number.isFinite(numeric)
    ? (numeric < 1e10 ? numeric * 1000 : numeric)
    : typeof stamp === 'string' && stamp.length <= 64 ? Date.parse(stamp) : NaN
  const wall = received?.wall ?? Date.now()
  receipts.set(event, {
    receivedAt: received?.monotonic ?? performance.now(),
    gatewayAt: wall,
    officialAt: officialAt > 0 && officialAt <= wall ? officialAt : undefined,
    replay: received?.replay === true
  })
}

export function noteTRSSDispatch (data, event, track = false) {
  const receipt = receipts.get(event)
  if (!receipt && !track) return
  const trace = traces.get(event?._qqbotInboundDelivery || event)
  const dispatch = { ...receipt, trace, dispatchedAt: performance.now(), selfId: data.self_id, work: track ? [] : undefined }
  dispatches.set(data, dispatch)
  if (track) return () => {
    if (!dispatch.work.length) return
    const settled = Promise.allSettled(dispatch.work).then(results => {
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    })
    settled.catch(() => {})
    return settled
  }
}

function observe (stage, elapsed) {
  try { globalThis[Symbol.for('trss.performance.v1')]?.observe(`qqbot.command.${stage}`, elapsed) } catch {}
}

function traceId (dispatch) { return dispatch.trace ??= randomUUID() }

function reportSlow (timing) {
  if (!timing.selected || timing.reported) return
  const { dispatch } = timing
  const pending = timing.pendingReplies > 0
  if (pending && timing.reportedPending) return
  const deliveryMs = dispatch.officialAt === undefined ? undefined : dispatch.gatewayAt - dispatch.officialAt
  const end = Math.max(timing.finishedAt, timing.responseAt ?? 0, timing.replyFinishedAt ?? 0)
  const elapsed = end - dispatch.receivedAt
  if (elapsed < 10000) return
  if (pending) timing.reportedPending = true
  else timing.reported = true
  const offset = time => time === undefined ? undefined : Math.round(time - dispatch.receivedAt)
  try {
    dispatch.logSlow?.({
      trace: traceId(dispatch), phase: pending ? 'reply-pending' : 'complete', handler: timing.handler, rule: timing.rule,
      gatewayAt: new Date(dispatch.gatewayAt).toISOString(),
      officialAt: dispatch.officialAt === undefined ? undefined : new Date(dispatch.officialAt).toISOString(),
      replay: dispatch.replay, deliveryMs, dispatchMs: offset(dispatch.dispatchedAt),
      commandMs: offset(timing.commandAt), replyMs: offset(timing.replyAt),
      requestMs: offset(timing.requestAt), responseMs: offset(timing.responseAt), finishedMs: offset(timing.finishedAt),
      replyFinishedMs: offset(timing.replyFinishedAt),
      outcome: timing.outcome, observedMs: Math.round(elapsed)
    }, dispatch.selfId)
  } catch {} // Diagnostics must never change an accepted reply or a command result.
}

export function traceTRSSReplyRequest (selfId, config, getAdapter) {
  const timing = replies.getStore()
  if (!timing || timing.dispatch.selfId !== selfId || timing.reported || timing.requestAt !== undefined ||
      config.method !== 'post' || !/^\/v2\/(?:groups|users)\/[^/]+\/messages$/.test(config.url)) return
  const original = config.adapter
  config.adapter = async request => {
    const transport = getAdapter(original, request)
    if (timing.requestAt !== undefined) return transport(request)
    timing.requestAt = performance.now()
    try {
      const response = await transport(request)
      timing.outcome = 'response'
      return response
    } catch (error) {
      timing.outcome = 'error'
      throw error
    } finally {
      timing.responseAt = performance.now()
      observe('reply-http', timing.responseAt - timing.requestAt)
      reportSlow(timing)
    }
  }
}
