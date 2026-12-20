// The child process side of browser_exec. The script runs inside a QuickJS WASM
// runtime that has only the JavaScript built-ins: no V8 host realm, process, require,
// module loader, fetch, or host timers. No host Node objects can ever reach the guest:
// the guest prelude only receives a minimal bridge whose functions accept and return
// strings/null and guest callbacks. The prelude keeps its own copies of the built-ins
// it uses, so a script that rewrites JSON, String, Array, or Promise cannot subvert
// the bridge. It is a separate process (and spawned under Node --permission) so the
// host can kill a non-yielding script and an OOM only ends this worker.
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import variant from '@jitl/quickjs-ng-wasmfile-release-sync'
import { MEM_CHECK_INTERVAL_MS, readMemoryUsedBytes } from '../sandbox-permission.js'

const HEAP_LIMIT_BYTES = 128 * 1024 * 1024
const STACK_LIMIT_BYTES = 1024 * 1024

const quickjsPromise = newQuickJSWASMModuleFromVariant(variant)

const PRELUDE = `'use strict';
(function (bridge, namesJson, body) {
  for (const name of ['SharedArrayBuffer', 'process', 'fs', 'fetch', 'Bun', 'Deno', 'WebAssembly']) {
    try { delete globalThis[name] } catch {}
  }
  const { call, finish, scheduleTimer, cancelTimer } = bridge
  const { parse, stringify } = JSON
  const toText = String
  const PromiseOf = Promise
  const PromiseThen = PromiseOf.prototype.then
  const ErrorOf = Error
  const SetOf = Set
  const ArrayPush = Array.prototype.push
  const ArrayJoin = Array.prototype.join
  const StringSlice = String.prototype.slice
  const SetAdd = SetOf.prototype.add
  const SetDelete = SetOf.prototype.delete
  const names = parse(namesJson)
  // QuickJS has no V8 Error.prepareStackTrace hook, but locking both properties
  // defensively keeps user scripts from attaching custom stack-hook fields.
  Object.defineProperty(ErrorOf, 'prepareStackTrace', { value: undefined, writable: false, configurable: false })
  Object.defineProperty(ErrorOf, 'stackTraceLimit', { value: 0, writable: false, configurable: false })
  const describe = error => {
    try {
      if (error !== null && typeof error === 'object' && 'message' in error) {
        const msg = toText(error.message)
        if (error.name === 'SyntaxError' && StringSlice.call(msg, 0, 11) !== 'SyntaxError') return msg ? 'SyntaxError: ' + msg : 'SyntaxError'
        return msg
      }
      return toText(error)
    } catch { return 'Script failed.' }
  }
  const ask = name => (...args) => new PromiseOf((resolve, reject) => {
    // JSON turns a trailing undefined into null, which would defeat a helper's default.
    while (args.length > 0 && args[args.length - 1] === undefined) args.length -= 1
    const json = stringify(args)
    // Several copies of a huge argument would exhaust this process's heap mid-call.
    if (typeof json === 'string' && json.length > 4_000_000) {
      reject(new ErrorOf('Helper arguments are larger than 4 MB.'))
      return
    }
    call(name, json, value => {
      try { resolve(value === null ? undefined : parse(value)) } catch (error) { reject(error) }
    }, message => reject(new ErrorOf(message)))
  })
  const helpers = []
  for (let index = 0; index < names.length; index += 1) helpers[index] = ask(names[index])
  let answer
  const done = value => { answer = value }
  const timers = new SetOf()
  let lastTimer = 0
  const setTimeout = (fn, ms, ...rest) => {
    const id = ++lastTimer
    SetAdd.call(timers, id)
    scheduleTimer(stringify([+ms || 0, id]), () => { if (SetDelete.call(timers, id) && typeof fn === 'function') fn(...rest) })
    return id
  }
  const clearTimeout = id => {
    if (SetDelete.call(timers, id)) cancelTimer(stringify([id]))
  }
  const noop = () => {}
  const logs = []
  let logChars = 0
  const LOG_LIMIT = 16_000
  const serialize = value => {
    if (typeof value === 'string') return value
    if (value !== null && typeof value === 'object') {
      try {
        const encoded = stringify(value)
        if (typeof encoded === 'string') return encoded
      } catch {}
    }
    return toText(value)
  }
  const recordLog = (...args) => {
    if (logChars >= LOG_LIMIT) return
    const parts = []
    for (let i = 0; i < args.length; i += 1) {
      try { ArrayPush.call(parts, serialize(args[i])) } catch { ArrayPush.call(parts, '[unprintable]') }
    }
    const line = StringSlice.call(ArrayJoin.call(parts, ' '), 0, LOG_LIMIT - logChars)
    if (line.length > 0) {
      ArrayPush.call(logs, line)
      logChars += line.length + 1
    }
  }
  const console = { log: recordLog, info: recordLog, warn: recordLog, error: recordLog, debug: noop }
  const settle = value => {
    let text = null
    try {
      const resolved = value === undefined ? (logs.length > 0 ? ArrayJoin.call(logs, '\\n') : undefined) : value
      text = resolved === undefined ? null : serialize(resolved)
    } catch (error) { finish(null, describe(error)); return }
    finish(text, null)
  }
  let run
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    run = new AsyncFunction(...names, 'done', 'setTimeout', 'clearTimeout', 'console', '"use strict";\\n' + body)
  } catch (error) {
    finish(null, describe(error))
    return
  }
  PromiseThen.call(
    run(...helpers, done, setTimeout, clearTimeout, console),
    value => settle(answer ?? value),
    error => finish(null, describe(error)),
  )
})`

const waiting = new Map()
const activeTimers = new Map()
let lastCall = 0
let waitLimit = 0
let qjsRuntime = null
let ctx = null
let ended = false
let disposed = false
let oomTriggered = false

const send = message => {
  try { process.send(message) } catch {}
}

function clearAllTimers() {
  for (const entry of activeTimers.values()) {
    clearTimeout(entry.handle)
    if (entry.cb?.alive) entry.cb.dispose()
  }
  activeTimers.clear()
}

function disposeRuntime() {
  if (disposed) return
  disposed = true
  ended = true
  clearAllTimers()
  for (const entry of waiting.values()) {
    if (entry.resolve?.alive) entry.resolve.dispose()
    if (entry.reject?.alive) entry.reject.dispose()
  }
  waiting.clear()
  if (qjsRuntime) {
    try { qjsRuntime.removeInterruptHandler() } catch {}
    try { qjsRuntime.setMemoryLimit(-1) } catch {}
  }
  if (ctx) {
    try { ctx.dispose() } catch {}
    ctx = null
  }
  if (qjsRuntime) {
    try { qjsRuntime.dispose() } catch {}
    qjsRuntime = null
  }
}

function scheduleDispose() {
  setImmediate(disposeRuntime)
}

function sendDone(answer, error) {
  if (ended) return
  ended = true
  clearAllTimers()
  const valid = (typeof answer === 'string' || answer === null) && (typeof error === 'string' || error === null)
  send(valid ? { type: 'done', answer, error } : { type: 'done', answer: null, error: 'Script produced an answer that is not text.' })
}

function readStringOrNull(handle) {
  if (!ctx || !handle) return undefined
  const t = ctx.typeof(handle)
  if (t === 'string') return ctx.getString(handle)
  if (t === 'object' && ctx.dump(handle) === null) return null
  return undefined
}

function readGuestError(errHandle) {
  if (oomTriggered) return 'out of memory'
  if (!ctx || !qjsRuntime || !errHandle) return 'Script failed.'
  try { qjsRuntime.removeInterruptHandler() } catch {}
  try { qjsRuntime.setMemoryLimit(-1) } catch {}
  try {
    if (ctx.typeof(errHandle) === 'object' && ctx.dump(errHandle) !== null) {
      const msgH = ctx.getProp(errHandle, 'message')
      try {
        if (ctx.typeof(msgH) === 'string') {
          const msg = ctx.getString(msgH)
          if (msg) return msg
        }
      } finally {
        msgH.dispose()
      }
    }
    const dumped = ctx.dump(errHandle)
    return dumped != null ? String(dumped) : 'Script failed.'
  } catch {
    return 'Script failed.'
  }
}

function pumpJobs() {
  if (ended || !qjsRuntime) {
    if (ended) disposeRuntime()
    return
  }
  const jobRes = qjsRuntime.executePendingJobs()
  if (jobRes.error) {
    const errH = jobRes.error
    const msg = readGuestError(errH)
    if (errH.alive) errH.dispose()
    sendDone(null, msg)
    disposeRuntime()
    return
  }
  if (oomTriggered && !ended) {
    sendDone(null, 'out of memory')
    disposeRuntime()
    return
  }
  if (ended) disposeRuntime()
}

function invokeGuestCallback(fnHandle, value) {
  if (ended || !ctx || !fnHandle?.alive) return
  let argH = null
  let ownsArg = false
  try {
    if (value === null) {
      argH = ctx.null
    } else {
      argH = ctx.newString(String(value))
      ownsArg = true
    }
    const res = ctx.callFunction(fnHandle, ctx.undefined, argH)
    if (res.error) {
      const errH = res.error
      if (oomTriggered) {
        const msg = readGuestError(errH)
        if (errH.alive) errH.dispose()
        sendDone(null, msg)
        disposeRuntime()
        return
      }
      if (errH.alive) errH.dispose()
    } else if (res.value?.alive) {
      res.value.dispose()
    }
  } catch {
    if (oomTriggered && !ended) {
      sendDone(null, 'out of memory')
      disposeRuntime()
    }
  } finally {
    if (ownsArg && argH?.alive) argH.dispose()
  }
}

const start = async ({ body, names, wait }) => {
  waitLimit = wait
  let bridgeObj = null
  let installFn = null
  let namesH = null
  let bodyH = null
  const disposeLocalHandles = () => {
    if (bodyH?.alive) bodyH.dispose()
    if (namesH?.alive) namesH.dispose()
    if (installFn?.alive) installFn.dispose()
    if (bridgeObj?.alive) bridgeObj.dispose()
    bodyH = null
    namesH = null
    installFn = null
    bridgeObj = null
  }
  try {
    const quickjs = await quickjsPromise
    if (ended || disposed) return

    qjsRuntime = quickjs.newRuntime()
    qjsRuntime.setMemoryLimit(HEAP_LIMIT_BYTES)
    qjsRuntime.setMaxStackSize(STACK_LIMIT_BYTES)
    ctx = qjsRuntime.newContext()

    let nextMemCheckAt = Date.now() + MEM_CHECK_INTERVAL_MS
    // QuickJS-ng WASM lacks malloc_usable_size, so qjsRuntime.setMemoryLimit() only caps single
    // allocations; time-throttled dumpMemoryUsage() enforces cumulative heap limits.
    qjsRuntime.setInterruptHandler(() => {
      if (ended) return true
      const now = Date.now()
      if (now >= nextMemCheckAt) {
        nextMemCheckAt = now + MEM_CHECK_INTERVAL_MS
        if (readMemoryUsedBytes(qjsRuntime) > HEAP_LIMIT_BYTES) {
          oomTriggered = true
          return true
        }
      }
      return false
    })

    bridgeObj = ctx.newObject()

    const callFn = ctx.newFunction('call', (nameH, argsH, resolveH, rejectH) => {
      if (ended) return ctx.undefined
      if (
        !nameH || ctx.typeof(nameH) !== 'string' ||
        !argsH || ctx.typeof(argsH) !== 'string'
      ) {
        if (rejectH && ctx.typeof(rejectH) === 'function') {
          const errH = ctx.newString('Helper arguments must be plain JSON values.')
          try {
            const res = ctx.callFunction(rejectH, ctx.undefined, errH)
            if (res.error) res.error.dispose()
            else res.value.dispose()
          } finally {
            errH.dispose()
          }
        }
        return ctx.undefined
      }
      const name = ctx.getString(nameH)
      const args = ctx.getString(argsH)
      const id = ++lastCall
      waiting.set(id, {
        resolve: resolveH && ctx.typeof(resolveH) === 'function' ? resolveH.dup() : null,
        reject: rejectH && ctx.typeof(rejectH) === 'function' ? rejectH.dup() : null,
      })
      send({ type: 'call', id, name, args })
      return ctx.undefined
    })
    ctx.setProp(bridgeObj, 'call', callFn)
    callFn.dispose()

    const finishFn = ctx.newFunction('finish', (answerH, errorH) => {
      const answer = readStringOrNull(answerH)
      const error = readStringOrNull(errorH)
      sendDone(answer, error)
      // Defer disposal until QuickJS returns from the current host callback frame.
      scheduleDispose()
      return ctx.undefined
    })
    ctx.setProp(bridgeObj, 'finish', finishFn)
    finishFn.dispose()

    const scheduleTimerFn = ctx.newFunction('scheduleTimer', (argsH, cbH) => {
      if (ended || !cbH || ctx.typeof(cbH) !== 'function') return ctx.undefined
      let ms = 0
      let timerId
      if (argsH && ctx.typeof(argsH) === 'string') {
        try {
          const parsed = JSON.parse(ctx.getString(argsH))
          ms = Number(parsed?.[0])
          if (Number.isInteger(parsed?.[1])) timerId = parsed[1]
        } catch {}
      }
      const delay = Number.isFinite(ms) ? Math.min(Math.max(ms, 0), waitLimit) : 0
      const dupCb = cbH.dup()
      const handle = setTimeout(() => {
        if (timerId !== undefined) activeTimers.delete(timerId)
        try {
          invokeGuestCallback(dupCb, null)
        } finally {
          if (dupCb.alive) dupCb.dispose()
        }
        pumpJobs()
      }, delay)
      if (timerId !== undefined) {
        const prev = activeTimers.get(timerId)
        if (prev !== undefined) {
          clearTimeout(prev.handle)
          if (prev.cb?.alive) prev.cb.dispose()
        }
        activeTimers.set(timerId, { handle, cb: dupCb })
      } else {
        activeTimers.set(Symbol(), { handle, cb: dupCb })
      }
      return ctx.undefined
    })
    ctx.setProp(bridgeObj, 'scheduleTimer', scheduleTimerFn)
    scheduleTimerFn.dispose()

    const cancelTimerFn = ctx.newFunction('cancelTimer', (argsH) => {
      if (ended || !argsH || ctx.typeof(argsH) !== 'string') return ctx.undefined
      try {
        const timerId = JSON.parse(ctx.getString(argsH))?.[0]
        if (Number.isInteger(timerId)) {
          const entry = activeTimers.get(timerId)
          if (entry !== undefined) {
            clearTimeout(entry.handle)
            if (entry.cb?.alive) entry.cb.dispose()
            activeTimers.delete(timerId)
          }
        }
      } catch {}
      return ctx.undefined
    })
    ctx.setProp(bridgeObj, 'cancelTimer', cancelTimerFn)
    cancelTimerFn.dispose()

    const evalRes = ctx.evalCode(PRELUDE, 'browser_exec')
    if (evalRes.error) {
      const errH = evalRes.error
      const msg = readGuestError(errH)
      if (errH.alive) errH.dispose()
      disposeLocalHandles()
      sendDone(null, msg)
      disposeRuntime()
      return
    }

    installFn = evalRes.value
    namesH = ctx.newString(JSON.stringify(names))
    bodyH = ctx.newString(body)
    let callRes
    try {
      callRes = ctx.callFunction(installFn, ctx.undefined, bridgeObj, namesH, bodyH)
    } finally {
      disposeLocalHandles()
    }

    if (callRes.error) {
      const errH = callRes.error
      const msg = readGuestError(errH)
      if (errH.alive) errH.dispose()
      sendDone(null, msg)
      disposeRuntime()
      return
    }
    if (callRes.value?.alive) callRes.value.dispose()

    pumpJobs()
  } catch (error) {
    disposeLocalHandles()
    const msg = oomTriggered
      ? 'out of memory'
      : String(error?.message ?? error ?? 'Failed to start script runtime.')
    sendDone(null, msg)
    disposeRuntime()
  }
}

let started = false
process.on('message', message => {
  if (message?.type === 'start') {
    if (started || typeof message.body !== 'string' || !Array.isArray(message.names)) return
    started = true
    start(message).catch(error => {
      sendDone(null, String(error?.message ?? error ?? 'Failed to start script runtime.'))
      disposeRuntime()
    })
    return
  }
  if (ended) return
  const waiter = waiting.get(message?.id)
  if (waiter === undefined) return
  waiting.delete(message.id)
  const ok = message.ok === true && (typeof message.value === 'string' || message.value === null)
  try {
    if (ok) invokeGuestCallback(waiter.resolve, message.value)
    else invokeGuestCallback(waiter.reject, typeof message.error === 'string' ? message.error : 'The helper failed.')
  } finally {
    if (waiter.resolve?.alive) waiter.resolve.dispose()
    if (waiter.reject?.alive) waiter.reject.dispose()
  }
  pumpJobs()
})
// The host went away: nothing is left to answer the script.
process.on('disconnect', () => {
  disposeRuntime()
  process.exit(0)
})
// A helper promise the script never awaited can reject; its reason belongs to the
// guest runtime and needs no handling here, and it must not end the run.
process.on('unhandledRejection', () => {})
