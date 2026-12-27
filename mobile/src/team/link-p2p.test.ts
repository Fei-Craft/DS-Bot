import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import type { TeamState } from '../connection.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let useTeamLinkFn: any

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' || specifier === 'react-native' || specifier === '../connection.ts' || specifier === './gate' || specifier === '../ui/i18n.ts') {
        return { url: `mock-p2p-hook:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock-p2p-hook:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const useState = (...args) => globalThis.__p2pHookTestHooks.useState(...args)
            export const useRef = (...args) => globalThis.__p2pHookTestHooks.useRef(...args)
            export const useCallback = (...args) => globalThis.__p2pHookTestHooks.useCallback(...args)
            export const useEffect = (...args) => globalThis.__p2pHookTestHooks.useEffect(...args)
          `,
        }
      }
      if (url === 'mock-p2p-hook:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) }
            export const Platform = { OS: 'android', constants: {} }
          `,
        }
      }
      if (url === 'mock-p2p-hook:../connection.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const openLink = (...args) => globalThis.__p2pHookTestHooks.openLink(...args)
            export const callBot = (...args) => globalThis.__p2pHookTestHooks.callBot(...args)
            export const callBotBinary = (...args) => globalThis.__p2pHookTestHooks.callBot(...args)
            export const callBotState = async (_client, _endpoint, _payload, state) => ({ value: true, state })
          `,
        }
      }
      if (url === 'mock-p2p-hook:./gate') {
        return { format: 'module', shortCircuit: true, source: `export const ensureUnlock = async () => {}` }
      }
      if (url === 'mock-p2p-hook:../ui/i18n.ts') {
        return { format: 'module', shortCircuit: true, source: `export const t = (s) => s` }
      }
      return nextLoad(url, context)
    },
  })
  const mod = await import('./link.ts')
  useTeamLinkFn = mod.useTeamLink
})

after(() => {
  hooks?.deregister()
  delete (globalThis as Record<string, unknown>).__p2pHookTestHooks
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}

const tick = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms))

function mountHarness(options: {
  linkHooks: Record<string, unknown>
  openLinkImpl: (attempt: number, args: unknown[]) => Promise<unknown>
  callBotImpl?: (client: unknown, endpoint: string, payload?: unknown) => Promise<unknown>
}) {
  let states: any[] = []
  let refs: { current: any }[] = []
  let callbacks: { fn: unknown; deps?: unknown[] }[] = []
  let effects: { deps?: unknown[]; cleanup?: () => void }[] = []
  let cursor = 0
  let refCursor = 0
  let cbCursor = 0
  let effectCursor = 0
  let pendingEffects: (() => void)[] = []
  let opens = 0
  const openArgs: unknown[][] = []

  ;(globalThis as Record<string, unknown>).__p2pHookTestHooks = {
    useState(init: unknown) {
      const idx = cursor++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const set = (next: unknown) => { states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next }
      return [states[idx], set]
    },
    useRef(init: unknown) {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const idx = cbCursor++
      const prev = callbacks[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectCursor++
      const prev = effects[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) {
        effects[idx] = { deps, cleanup: prev?.cleanup }
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    openLink: async (...args: unknown[]) => {
      opens += 1
      openArgs.push(args)
      return options.openLinkImpl(opens, args)
    },
    callBot: async (client: unknown, endpoint: string, payload?: unknown) => {
      if (options.callBotImpl !== undefined) return options.callBotImpl(client, endpoint, payload)
      if (endpoint === 'state') return { revision: 1, liveKey: 'ok', bots: [], rooms: [] } as unknown as TeamState
      if (endpoint === 'hello') return { api: 1, capabilities: [], boot: 'boot-1', seq: 0 }
      if (endpoint === 'notices') return { reset: false, notices: [] }
      return {}
    },
  }

  const computer = { server: 'wss://relay.example', hostDeviceId: 'h1', hostKey: 'k1', name: 'PC' }
  const identity = { deviceId: 'p1', publicKey: 'k', privateKey: 's', accessToken: 't' }

  const render = () => {
    for (let pass = 0; pass < 4; pass += 1) {
      cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
      const out = useTeamLinkFn(computer, identity, options.linkHooks)
      if (pendingEffects.length === 0) return out
      for (const run of pendingEffects) run()
    }
    cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
    return useTeamLinkFn(computer, identity, options.linkHooks)
  }

  return {
    render,
    openArgs,
    cleanup: () => { for (const effect of effects) effect?.cleanup?.() },
  }
}

function makeClientMock(path: 'relay' | 'p2p' = 'relay') {
  let currentPath: 'relay' | 'p2p' = path
  const fallbackReasons: string[] = []
  const pathHandlers = new Set<(p: 'relay' | 'p2p') => void>()
  const mock = {
    closeReason: undefined as Error | undefined,
    fallbackReasons,
    get path() { return currentPath },
    transportPath: () => currentPath,
    supportsBinary: () => false,
    fallbackToRelay(reason = 'fallback') {
      fallbackReasons.push(reason)
      currentPath = 'relay'
      for (const h of pathHandlers) h('relay')
    },
    onPathChange(fn: (p: 'relay' | 'p2p') => void) {
      pathHandlers.add(fn)
      return () => pathHandlers.delete(fn)
    },
    onEvent() { return () => {} },
    onClose() { return () => {} },
    probe() {},
    closeCount: 0,
    close: async () => { mock.closeCount += 1 },
  }
  return mock
}

test('offP2pPref opt-out during in-flight openLink falls back to Relay immediately after openLink resolves', async (t) => {
  let p2pOn = true
  let prefListener: ((enabled: boolean) => void) | undefined
  const openGate = deferred()
  const cursorGate = deferred()
  const client = makeClientMock('p2p')
  let openDone = false

  const h = mountHarness({
    linkHooks: {
      p2pEnabled: () => p2pOn,
      p2pRuntime: () => ({ fake: 'runtime' }),
      subscribeP2pPref: (fn: (enabled: boolean) => void) => {
        prefListener = fn
        return () => { prefListener = undefined }
      },
      loadCursor: () => cursorGate.promise.then(() => null),
    },
    openLinkImpl: async () => {
      await openGate.promise
      openDone = true
      return client
    },
  })
  t.after(h.cleanup)
  h.render()
  await tick()
  assert.equal(h.openArgs.length, 1)
  assert.ok((h.openArgs[0][3] as { p2p?: { enabled: boolean } })?.p2p?.enabled === true, 'dial started with P2P enabled')

  // User turns Direct P2P OFF while openLink() is still awaiting the Relay handshake.
  p2pOn = false
  prefListener?.(false)
  assert.equal(client.fallbackReasons.length, 0, 'no client exists yet to fall back')

  openGate.resolve()
  await tick()
  assert.ok(openDone)
  assert.deepEqual(client.fallbackReasons, ['user_disabled'], 'post-openLink consent re-check drops P2P even before hello finishes')
  assert.equal(client.closeCount, 0, 'healthy Relay session is kept instead of reconnecting')

  cursorGate.resolve()
  await tick(30)
  const view = h.render()
  assert.equal(view.online, true)
  assert.equal(view.transportPath, 'relay')
  assert.equal(h.openArgs.length, 1, 'opt-out falls back in place without reconnect churn')
})

test('offP2pPref opt-in during in-flight cold-start openLink reconnects once with P2P enabled', async (t) => {
  let p2pOn = false
  let prefListener: ((enabled: boolean) => void) | undefined
  const openGate = deferred()
  const clients: ReturnType<typeof makeClientMock>[] = []

  const h = mountHarness({
    linkHooks: {
      p2pEnabled: () => p2pOn,
      p2pRuntime: () => ({ fake: 'runtime' }),
      subscribeP2pPref: (fn: (enabled: boolean) => void) => {
        prefListener = fn
        return () => { prefListener = undefined }
      },
    },
    openLinkImpl: async (attempt) => {
      if (attempt === 1) await openGate.promise
      const c = makeClientMock('relay')
      clients.push(c)
      return c
    },
  })
  t.after(h.cleanup)
  h.render()
  await tick()
  assert.equal(h.openArgs.length, 1)
  assert.equal((h.openArgs[0][3] as { p2p?: unknown })?.p2p, undefined, 'cold-start dial began with P2P off (prefs cache still empty)')

  p2pOn = true
  prefListener?.(true)
  openGate.resolve()
  await tick(40)

  assert.equal(h.openArgs.length, 2, 'queued opt-in triggers exactly one clean reconnect')
  assert.ok((h.openArgs[1][3] as { p2p?: { enabled: boolean } })?.p2p?.enabled === true, 'second dial advertises P2P')
  assert.equal(clients[0].closeCount, 1, 'initial non-P2P Relay client is closed during reconnect')
  assert.equal(clients[1].closeCount, 0, 'second client stays open')
  assert.equal(h.render().online, true)
})

test('offCloudAuth resets stale transportPath from p2p to relay while reconnecting', async (t) => {
  let authListener: (() => void) | undefined
  const secondOpenGate = deferred()
  const clients = [makeClientMock('p2p'), makeClientMock('relay')]

  const h = mountHarness({
    linkHooks: {
      subscribeCloudAuth: (fn: () => void) => {
        authListener = fn
        return () => { authListener = undefined }
      },
    },
    openLinkImpl: async (attempt) => {
      if (attempt === 2) await secondOpenGate.promise
      return clients[attempt - 1]
    },
  })
  t.after(h.cleanup)
  h.render()
  await tick(30)
  assert.equal(h.render().online, true)
  assert.equal(h.render().transportPath, 'p2p')

  authListener?.()
  await tick(30)
  const during = h.render()
  assert.equal(h.openArgs.length, 2)
  assert.equal(during.online, false)
  assert.equal(during.linked, false)
  assert.equal(during.transportPath, 'relay', 'transportPath must reset to relay during cloud-auth reconnect')

  secondOpenGate.resolve()
  await tick(30)
  assert.equal(h.render().online, true)
})

test('reconnectAfterConnect finally cleanup resets stale transportPath from p2p to relay', async (t) => {
  let authListener: (() => void) | undefined
  const cursorGate = deferred()
  const secondOpenGate = deferred()
  let cursorCalls = 0
  const clients = [makeClientMock('p2p'), makeClientMock('relay')]

  const h = mountHarness({
    linkHooks: {
      subscribeCloudAuth: (fn: () => void) => {
        authListener = fn
        return () => { authListener = undefined }
      },
      loadCursor: () => {
        cursorCalls += 1
        if (cursorCalls === 1) return cursorGate.promise.then(() => null)
        return Promise.resolve(null)
      },
    },
    openLinkImpl: async (attempt) => {
      if (attempt === 2) await secondOpenGate.promise
      return clients[attempt - 1]
    },
  })
  t.after(h.cleanup)
  h.render()
  await tick(30)
  assert.equal(h.render().transportPath, 'p2p', 'attempt 1 already set p2p before loadCursor resolved')
  assert.equal(h.openArgs.length, 1)

  // Cloud auth changes while connect() is still awaiting loadCursor -> arms reconnectAfterConnect.
  authListener?.()
  await tick()
  assert.equal(h.render().transportPath, 'p2p', 'still on attempt 1 before finally cleanup runs')

  cursorGate.resolve()
  await tick(30)
  assert.equal(h.openArgs.length, 2, 'finally cleanup reconnects')
  const during = h.render()
  assert.equal(during.online, false)
  assert.equal(during.linked, false)
  assert.equal(during.transportPath, 'relay', 'reconnectAfterConnect cleanup resets transportPath to relay')

  secondOpenGate.resolve()
  await tick(30)
  assert.equal(h.render().online, true)
})

test('offP2pPref toggling while disconnected does not arm a spurious reconnect and toggling off mid-dial clears reconnectAfterConnect', async (t) => {
  let p2pOn = false
  let prefListener: ((enabled: boolean) => void) | undefined
  let authListener: (() => void) | undefined
  const clients: ReturnType<typeof makeClientMock>[] = []

  // 1. Disconnected (backoff after failed dial): enabling P2P must not trigger a double connect.
  const h = mountHarness({
    linkHooks: {
      p2pEnabled: () => p2pOn,
      p2pRuntime: () => ({ fake: 'runtime' }),
      subscribeP2pPref: (fn: (enabled: boolean) => void) => {
        prefListener = fn
        return () => { prefListener = undefined }
      },
      subscribeCloudAuth: (fn: () => void) => {
        authListener = fn
        return () => { authListener = undefined }
      },
    },
    openLinkImpl: async (attempt) => {
      if (attempt === 1) throw new Error('offline')
      const c = makeClientMock('relay')
      clients.push(c)
      return c
    },
  })
  t.after(h.cleanup)
  h.render()
  await tick(30)
  assert.equal(h.openArgs.length, 1, 'initial attempt failed and is now disconnected/backing off')

  // Toggle P2P ON while disconnected (`connecting === false`), then wake reconnect via cloud auth.
  p2pOn = true
  prefListener?.(true)
  authListener?.()
  await tick(40)
  assert.equal(h.openArgs.length, 2, 'only one fresh dial runs with P2P enabled (no spurious second reconnect)')
  assert.ok((h.openArgs[1][3] as { p2p?: { enabled: boolean } })?.p2p?.enabled === true)
  assert.equal(clients[0].closeCount, 0)

  // 2. Toggling ON then OFF while openLink() is in flight clears reconnectAfterConnect.
  let p2pOn2 = false
  let prefListener2: ((enabled: boolean) => void) | undefined
  const gate2 = deferred()
  const client2 = makeClientMock('relay')
  const h2 = mountHarness({
    linkHooks: {
      p2pEnabled: () => p2pOn2,
      p2pRuntime: () => ({ fake: 'runtime' }),
      subscribeP2pPref: (fn: (enabled: boolean) => void) => {
        prefListener2 = fn
        return () => { prefListener2 = undefined }
      },
    },
    openLinkImpl: async () => {
      await gate2.promise
      return client2
    },
  })
  t.after(h2.cleanup)
  h2.render()
  await tick()
  p2pOn2 = true
  prefListener2?.(true)
  p2pOn2 = false
  prefListener2?.(false)
  gate2.resolve()
  await tick(40)
  assert.equal(h2.openArgs.length, 1, 'cancelling opt-in mid-dial must not reconnect after connect')
  assert.equal(client2.closeCount, 0)
})

test('P2P fallback to Relay reconciles missed notices via notices catch-up without duplicates', async (t) => {
  const client = makeClientMock('p2p')
  const noticeCalls: unknown[] = []
  const receivedNotices: unknown[] = []
  const cursors: Array<{ boot: string; seq: number }> = []
  let callIndex = 0

  const h = mountHarness({
    linkHooks: {
      onCursor: (boot: string, seq: number) => cursors.push({ boot, seq }),
    },
    openLinkImpl: async () => client,
    callBotImpl: async (_c, endpoint, payload) => {
      if (endpoint === 'state') return { revision: 1, liveKey: 'ok', bots: [], rooms: [] } as unknown as TeamState
      if (endpoint === 'hello') return { api: 1, capabilities: [], boot: 'boot-1', seq: 5 }
      if (endpoint === 'notices') {
        noticeCalls.push(payload)
        callIndex += 1
        if (callIndex === 1) return { boot: 'boot-1', seq: 5, reset: false, notices: [] }
        return { boot: 'boot-1', seq: 7, reset: false, notices: [{ seq: 6, title: 'missed-on-p2p' }, { seq: 7, title: 'second-missed' }] }
      }
      return {}
    },
  })
  t.after(h.cleanup)
  const view = h.render()
  view.onFeed((event: string, data: unknown) => {
    if (event === 'notice') receivedNotices.push(data)
  })
  await tick(30)
  assert.equal(noticeCalls.length, 1)
  assert.equal(receivedNotices.length, 0)

  // P2P drops back to Relay -> triggers notices catch-up from seq 5.
  client.fallbackToRelay('p2p_drop')
  await tick(30)
  assert.equal(noticeCalls.length, 2)
  assert.deepEqual(noticeCalls[1], { boot: 'boot-1', since: 5 })
  assert.deepEqual(
    receivedNotices.map((n: any) => ({ seq: n.seq, title: n.title, boot: n.boot })),
    [
      { seq: 6, title: 'missed-on-p2p', boot: 'boot-1' },
      { seq: 7, title: 'second-missed', boot: 'boot-1' },
    ],
  )
  assert.deepEqual(cursors.at(-1), { boot: 'boot-1', seq: 7 })
})
