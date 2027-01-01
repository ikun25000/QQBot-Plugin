import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:os'

// Keep other signal handlers in registration order, including once wrappers.
function replaceSignalListener (target, signal, listener, replacement) {
  const listeners = target.rawListeners(signal)
  const index = listeners.indexOf(listener)
  if (index < 0) return
  for (const fn of listeners.slice(index)) target.off(signal, fn)
  target.on(signal, replacement)
  for (const fn of listeners.slice(index + 1)) target.on(signal, fn)
}

// The framework's signal handler calls process.exit(), skipping beforeExit.
// Bound orderly exit flushing; fatal exits and second requests stay immediate.
export function installWsShutdown ({ process: target = process, framework, flush, recover, timeoutMs = 1500, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const key = Symbol.for('QQBotPlugin.wsShutdown')
  if (target[key]) { Object.assign(target[key], { flush, recover }); return target[key] }
  const original = target.exit
  const state = { flush, recover, exiting: false }
  const frameworkExit = new AsyncLocalStorage()
  let draining, restarting
  function drain () {
    if (draining) return draining
    let timer
    const active = new AbortController()
    state.drainController = active
    draining = Promise.race([
      Promise.resolve().then(() => state.flush(() => !active.signal.aborted)),
      new Promise(resolve => { timer = setTimer(resolve, timeoutMs) })
    ]).catch(() => {}).finally(() => clearTimer(timer))
    return draining
  }
  const exit = function (code) {
    const status = Number(code ?? target.exitCode ?? 0)
    if (state.exiting || (status !== 0 && status !== frameworkExit.getStore())) return original.call(target, code)
    state.exiting = true
    return drain().then(() => original.call(target, code))
  }
  target.exit = exit
  // TRSS config/init.js forwards Node's second signal argument (1 or 15).
  // Scope the exception to that synchronous callback, even if other listeners
  // or unrelated tasks exit with the very same code.
  const signalHandlers = []
  const interrupt = () => frameworkExit.run(130, () => target.exit(130))
  const handleInterrupt = !target.rawListeners('SIGINT').length
  if (handleInterrupt) target.on('SIGINT', interrupt)
  for (const signal of ['SIGHUP', 'SIGTERM']) {
    const listener = target.rawListeners(signal).find(fn => /^\(\s*signal\s*,\s*code\s*\)\s*=>\s*process\.exit\(code\)$/.test(Function.prototype.toString.call(fn)))
    if (!listener) continue
    function orderlySignal (name, code) {
      return frameworkExit.run(name === signal ? constants.signals[signal] : undefined, () => listener.call(this, name, code))
    }
    replaceSignalListener(target, signal, listener, orderlySignal)
    signalHandlers.push([signal, orderlySignal, listener])
  }
  // TRSS resolves restart from its class through a proxy; assigning Bot.restart
  // would only create a shadow entry in the bot registry.
  const prototype = framework?.constructor?.prototype
  const exitOwner = prototype?.exit && prototype.exit === framework.exit ? prototype : framework
  const originalExit = exitOwner?.exit
  function orderlyExit (code = 0, ...args) {
    // In external mode TRSS maps Bot.exit(0) to process.exit(255) after Redis.
    return frameworkExit.run(Number(code) === 0 ? 255 : undefined, () => originalExit.call(this, code, ...args))
  }
  if (typeof originalExit === 'function') exitOwner.exit = orderlyExit
  const owner = prototype?.restart && prototype.restart === framework.restart ? prototype : framework
  const originalRestart = owner?.restart
  const waitsForRedis = typeof originalRestart === 'function' &&
    /await\s+this\.redisExit\(\)/.test(Function.prototype.toString.call(originalRestart))
  function restart (...args) {
    restarting ||= Promise.resolve().then(async () => {
      if (waitsForRedis) {
        // TRSS can spend seconds saving Redis before execve. Drain after that
        // final await so events acknowledged during Redis shutdown are included.
        const host = this
        const redisExit = async (...args) => {
          const result = await host.redisExit(...args)
          await drain()
          return result
        }
        const receiver = new Proxy(host, { get: (target, key) => key === 'redisExit' ? redisExit : Reflect.get(target, key, target) })
        return originalRestart.apply(receiver, args)
      }
      await drain()
      return originalRestart.apply(this, args)
    }).catch(error => {
      if (draining && !state.exiting) { state.drainController.abort(); state.recover?.() }
      throw error
    }).finally(() => {
      restarting = draining = undefined
    })
    return restarting
  }
  if (typeof originalRestart === 'function') owner.restart = restart
  const beforeExit = code => { if (!code && !state.exiting && !restarting) void drain() }
  // A flush can itself schedule I/O and cause another natural beforeExit.
  target.once('beforeExit', beforeExit)
  state.uninstall = () => {
    if (target.exit === exit) target.exit = original
    if (exitOwner?.exit === orderlyExit) exitOwner.exit = originalExit
    if (owner?.restart === restart) owner.restart = originalRestart
    for (const args of signalHandlers) replaceSignalListener(target, ...args)
    target.off('beforeExit', beforeExit)
    if (handleInterrupt) target.off('SIGINT', interrupt)
    delete target[key]
  }
  target[key] = state
  return state
}
