import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { AggregateDialError, deviceIdFor, generateKeyPair, sealPushEnvelope } from '../../../link/src/index.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let bgMod: typeof import('./background-task.ts')
let registryMod: typeof import('../channels/registry.ts')

const phoneKeys = generateKeyPair()
const hostKeys = generateKeyPair()
const rogueKeys = generateKeyPair()
const hostDeviceId = deviceIdFor(hostKeys.publicKey)

interface BgMocks {
  appState: string
  foregroundOnline: boolean
  prefs: Record<string, string>
  savedCursor: { boot: string; seq: number } | null
  savedCursors: { hostId: string; boot: string; seq: number }[]
  delivered: { notice: any; options: any }[]
  statusTexts: string[]
  liveUpdates: any[]
  liveClears: number
  openCalls: { computer: any; options: any }[]
  lastGoodRecorded: { hostId: string; channelId: string }[]
  networkListeners: Set<(snapshot: any) => void>
  networkSubCount: number
  openImpl: (computer?: any, identity?: any, pairingCode?: any, options?: any) => Promise<any>
  callBotImpl: (client: any, endpoint: string, payload: any) => Promise<any>
  deliverImpl?: (notice: any, options: any) => Promise<boolean>
  statusTextImpl?: (text: string) => Promise<void>
  readPrefsImpl?: () => Promise<Record<string, string>>
  liveUpdateImpl?: (payload: any) => Promise<boolean>
}

const mocks: BgMocks = {
  appState: 'background',
  foregroundOnline: false,
  prefs: { notifyEnabled: 'on', notifyBgMode: 'periodic' },
  savedCursor: null,
  savedCursors: [],
  delivered: [],
  statusTexts: [],
  liveUpdates: [],
  liveClears: 0,
  openCalls: [],
  lastGoodRecorded: [],
  networkListeners: new Set(),
  networkSubCount: 0,
  openImpl: async () => ({
    onClose: () => () => {},
    onEvent: () => () => {},
    close: async () => {},
  }),
  callBotImpl: async () => ({}),
}

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react-native'
        || specifier === '../storage'
        || specifier === '../connection.ts'
        || specifier === '../store.ts'
        || specifier === '../ui/i18n.ts'
        || specifier === './network-state'
        || specifier === './notice-cursor-store.ts'
        || specifier === './notification-bridge.ts'
        || specifier === './notifications-native'
        || specifier === './live-activity-native'
      ) {
        return { url: `mock:bg:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:bg:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = { OS: 'android' }
            export const AppState = { get currentState() { return globalThis.__bgMocks.appState } }
          `,
        }
      }
      if (url === 'mock:bg:../storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1
            export const getItemAsync = async () => null
            export const setItemAsync = async () => {}
            export const deleteItemAsync = async () => {}
          `,
        }
      }
      if (url === 'mock:bg:../connection.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const openLink = (computer, identity, pairingCode, options) => {
              globalThis.__bgMocks.openCalls.push({ computer, options })
              return globalThis.__bgMocks.openImpl(computer, identity, pairingCode, options)
            }
            export const callBot = (...args) => globalThis.__bgMocks.callBotImpl(...args)
            export const buildClientPlatformHooks = () => ({ os: 'android' })
          `,
        }
      }
      if (url === 'mock:bg:../store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const readPrefs = async () => globalThis.__bgMocks.readPrefsImpl
              ? globalThis.__bgMocks.readPrefsImpl()
              : ({ ...globalThis.__bgMocks.prefs })
            export const loadIdentity = async () => globalThis.__bgIdentity
            export const loadComputer = async () => globalThis.__bgComputer
            export const listComputers = async () => ({ activeId: globalThis.__bgComputer.hostDeviceId, computers: [globalThis.__bgComputer] })
            export const mergeAndSaveHostChannels = async () => undefined
            export const recordChannelAttempt = async () => undefined
            export const recordLastGoodChannel = async (hostId, channelId) => {
              globalThis.__bgMocks.lastGoodRecorded.push({ hostId, channelId })
              return undefined
            }
          `,
        }
      }
      if (url === 'mock:bg:./network-state') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const getNetworkSnapshot = async () => ({ known: false, online: true, hasWifi: false, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 0 })
            export const onNetworkChange = (fn) => {
              globalThis.__bgMocks.networkSubCount += 1
              globalThis.__bgMocks.networkListeners.add(fn)
              return () => globalThis.__bgMocks.networkListeners.delete(fn)
            }
          `,
        }
      }
      if (url === 'mock:bg:../ui/i18n.ts') {
        return { format: 'module', shortCircuit: true, source: `export const setLang = () => {}; export const getLang = () => 'en'; export const resolvedLang = () => 'en'; export const t = (s) => s` }
      }
      if (url === 'mock:bg:./notice-cursor-store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const loadNoticeCursor = async () => globalThis.__bgMocks.savedCursor
            export const saveNoticeCursor = async (hostId, boot, seq) => {
              globalThis.__bgMocks.savedCursor = { boot, seq }
              globalThis.__bgMocks.savedCursors.push({ hostId, boot, seq })
            }
          `,
        }
      }
      if (url === 'mock:bg:./notification-bridge.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const isForegroundLinkOnline = () => globalThis.__bgMocks.foregroundOnline
            export const deliverSystemNotice = async (notice, options) => {
              if (globalThis.__bgMocks.deliverImpl) return globalThis.__bgMocks.deliverImpl(notice, options)
              globalThis.__bgMocks.delivered.push({ notice, options })
              return true
            }
          `,
        }
      }
      if (url === 'mock:bg:./notifications-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const onStopKeepalive = () => () => {}
            export const updateBackgroundStatusText = async (text) => {
              globalThis.__bgMocks.statusTexts.push(text)
              if (globalThis.__bgMocks.statusTextImpl) await globalThis.__bgMocks.statusTextImpl(text)
            }
          `,
        }
      }
      if (url === 'mock:bg:./live-activity-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const updateNativeLiveActivity = async (payload) => {
              globalThis.__bgMocks.liveUpdates.push(payload)
              if (globalThis.__bgMocks.liveUpdateImpl) return globalThis.__bgMocks.liveUpdateImpl(payload)
              return true
            }
            export const clearNativeLiveActivity = async () => {
              globalThis.__bgMocks.liveClears += 1
              return true
            }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__bgMocks = mocks
  ;(globalThis as any).__bgIdentity = {
    deviceId: deviceIdFor(phoneKeys.publicKey),
    publicKey: phoneKeys.publicKey,
    privateKey: phoneKeys.privateKey,
    accessToken: 'tok',
  }
  ;(globalThis as any).__bgComputer = {
    server: 'wss://relay.example.com',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
  }
  registryMod = await import('../channels/registry.ts')
  bgMod = await import('./background-task.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__bgMocks
  delete (globalThis as any).__bgIdentity
  delete (globalThis as any).__bgComputer
})

function resetMocks() {
  bgMod.stopHeadlessKeepalive()
  ;(globalThis as any).__bgComputer = {
    server: 'wss://relay.example.com',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
  }
  mocks.appState = 'background'
  mocks.foregroundOnline = false
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'periodic' }
  mocks.savedCursor = null
  mocks.savedCursors = []
  mocks.delivered = []
  mocks.statusTexts = []
  mocks.liveUpdates = []
  mocks.liveClears = 0
  mocks.openCalls = []
  mocks.lastGoodRecorded = []
  mocks.networkListeners.clear()
  mocks.networkSubCount = 0
  mocks.deliverImpl = undefined
  mocks.statusTextImpl = undefined
  mocks.readPrefsImpl = undefined
  mocks.liveUpdateImpl = undefined
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

test('push wakeup delivers host-authenticated E2E notices and drops forged envelopes', async () => {
  resetMocks()
  const valid = sealPushEnvelope(
    hostKeys.privateKey,
    hostKeys.publicKey,
    phoneKeys.publicKey,
    {
      boot: 'boot-9',
      hostName: 'Studio Mac',
      notice: { seq: 12, kind: 'approval', botId: 'b1', name: 'Chief', text: 'run test', time: Date.now() },
    },
  )
  await bgMod.runBackgroundTask({ kind: 'push', rawPayload: JSON.stringify(valid) })
  assert.equal(mocks.delivered.length, 1)
  assert.equal(mocks.delivered[0].notice.seq, 12)
  assert.equal(mocks.delivered[0].options.boot, 'boot-9')

  // Forged envelope signed with rogue host key claiming the paired hostDeviceId must be dropped.
  const rogue = sealPushEnvelope(
    rogueKeys.privateKey,
    rogueKeys.publicKey,
    phoneKeys.publicKey,
    {
      boot: 'boot-9',
      hostName: 'Fake',
      notice: { seq: 13, kind: 'approval', botId: 'b1', name: 'Evil', text: 'bad', time: Date.now() },
    },
  )
  const forged = { ...rogue, h: hostDeviceId }
  await bgMod.runBackgroundTask({ kind: 'push', rawPayload: JSON.stringify(forged) })
  assert.equal(mocks.delivered.length, 1)
})

test('periodic sync delivers retained notices after host restart and skips when foreground link is active', async () => {
  resetMocks()
  mocks.savedCursor = { boot: 'boot-old', seq: 5 }
  let opened = 0
  mocks.openImpl = async () => {
    opened += 1
    return { onClose: () => () => {}, onEvent: () => () => {}, close: async () => {} }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-new', seq: 2 }
    if (endpoint === 'notices') {
      return {
        boot: 'boot-new',
        seq: 2,
        reset: true,
        notices: [
          { seq: 1, kind: 'message', botId: 'b1', name: 'Chief', text: 'Back online' },
          { seq: 2, kind: 'approval', botId: 'b1', name: 'Chief', text: 'Approve deploy' },
        ],
      }
    }
    return {}
  }

  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(opened, 1)
  assert.equal(mocks.delivered.length, 2)
  assert.equal(mocks.delivered[1].options.boot, 'boot-new')
  assert.equal(mocks.savedCursor?.boot, 'boot-new')
  assert.equal(mocks.savedCursor?.seq, 2)

  // When UI is in foreground or foreground link is online, periodic sync must not open a second socket.
  mocks.foregroundOnline = true
  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(opened, 1)

  mocks.foregroundOnline = false
  mocks.appState = 'active'
  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(opened, 1)
})

test('keepalive handles early socket close and stopHeadlessKeepalive during handshake without hanging', async () => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }

  let closeHandler: (() => void) | undefined
  let closeCalls = 0
  mocks.openImpl = async () => ({
    onClose(fn: () => void) { closeHandler = fn; return () => { closeHandler = undefined } },
    onEvent() { return () => {} },
    async close() { closeCalls += 1 },
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') {
      // Socket closes BEFORE hello returns and BEFORE await closed is reached!
      closeHandler?.()
      bgMod.stopHeadlessKeepalive()
      return { api: 1, boot: 'boot-1', seq: 1 }
    }
    return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
  }

  await bgMod.runBackgroundTask({ kind: 'keepalive' })
  assert.ok(closeCalls >= 1)
})

test('keepalive delivers entire fetched catch-up batch and reconnects when socket closes mid-batch', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  let closeHandler: (() => void) | undefined
  mocks.openImpl = async () => {
    openCount += 1
    return {
      onClose(fn: () => void) { closeHandler = fn; return () => { closeHandler = undefined } },
      onEvent() { return () => {} },
      async close() {},
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 3 }
    if (endpoint === 'notices') {
      if (openCount === 1) {
        return {
          boot: 'boot-1',
          seq: 3,
          reset: false,
          notices: [
            { seq: 2, kind: 'approval', botId: 'b1', name: 'Chief', text: 'First missed' },
            { seq: 3, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second missed' },
          ],
        }
      }
      // Second attempt proves keepalive reconnected rather than exiting.
      bgMod.stopHeadlessKeepalive()
      return { boot: 'boot-1', seq: 3, reset: false, notices: [] }
    }
    return {}
  }
  mocks.deliverImpl = async (notice, options) => {
    // Drop the WebSocket mid-batch while notice 2 is being delivered (without aborting keepalive).
    if (notice.seq === 2) closeHandler?.()
    await Promise.resolve()
    mocks.delivered.push({ notice, options })
    return true
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  t.mock.timers.tick(5_000)
  await runPromise
  assert.deepEqual(mocks.delivered.map(d => d.notice.seq), [2, 3], 'both catch-up notices must be delivered before cursor advances')
  assert.equal(mocks.savedCursor?.seq, 3)
  assert.equal(openCount, 2, 'keepalive must reconnect after socket close mid-batch')
})

test('keepalive does not advance watermark when explicitly aborted mid-batch', async () => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }

  mocks.openImpl = async () => ({
    onClose() { return () => {} },
    onEvent() { return () => {} },
    async close() {},
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 3 }
    if (endpoint === 'notices') {
      return {
        boot: 'boot-1',
        seq: 3,
        reset: false,
        notices: [
          { seq: 2, kind: 'approval', botId: 'b1', name: 'Chief', text: 'First' },
          { seq: 3, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second' },
        ],
      }
    }
    return {}
  }
  mocks.deliverImpl = async (notice, options) => {
    mocks.delivered.push({ notice, options })
    if (notice.seq === 2) bgMod.stopHeadlessKeepalive()
    return true
  }

  await bgMod.runBackgroundTask({ kind: 'keepalive' })
  assert.deepEqual(mocks.delivered.map(d => d.notice.seq), [2])
  assert.equal(mocks.savedCursors.length, 0, 'aborted partial batch must never save final answer watermark')
  assert.equal(mocks.savedCursor?.seq, 1)
})

test('keepalive retries after transient socket closure during Connected status update instead of exiting', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  let closeHandler: (() => void) | undefined
  mocks.openImpl = async () => {
    openCount += 1
    return {
      onClose(fn: () => void) { closeHandler = fn; return () => { closeHandler = undefined } },
      onEvent() { return () => {} },
      async close() {},
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') {
      bgMod.stopHeadlessKeepalive()
      return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    }
    return {}
  }
  mocks.statusTextImpl = async (text) => {
    // Simulate transport drop while updating the Connected foreground-service subtitle on attempt 1.
    if (openCount === 1 && text.startsWith('Connected')) {
      closeHandler?.()
    }
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  t.mock.timers.tick(5_000)
  await runPromise
  assert.equal(openCount, 2, 'socket closure during subtitle update must retry instead of exiting keepalive')
  assert.ok(mocks.statusTexts.includes('Reconnecting…'))
})

test('keepalive does not drain buffered live notices past a failed notices catch-up RPC', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  mocks.openImpl = async () => {
    openCount += 1
    return {
      onClose() { return () => {} },
      onEvent(fn: (ev: { event: string; data: unknown }) => void) { eventHandler = fn; return () => { eventHandler = undefined } },
      async close() {},
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 3 }
    if (endpoint === 'notices') {
      if (openCount === 1) {
        eventHandler?.({ event: 'notice', data: { seq: 4, kind: 'message', botId: 'b1', name: 'Chief', text: 'Live 4' } })
        throw new Error('notices RPC timed out')
      }
      return {
        boot: 'boot-1',
        seq: 4,
        reset: false,
        notices: [
          { seq: 2, kind: 'message', botId: 'b1', name: 'Chief', text: 'Missed 2' },
          { seq: 3, kind: 'message', botId: 'b1', name: 'Chief', text: 'Missed 3' },
          { seq: 4, kind: 'message', botId: 'b1', name: 'Chief', text: 'Live 4' },
        ],
      }
    }
    return {}
  }
  mocks.deliverImpl = async (notice, options) => {
    mocks.delivered.push({ notice, options })
    if (notice.seq === 4) {
      // Stop right after catch-up finishes and saveNoticeCursor runs.
      setImmediate(() => bgMod.stopHeadlessKeepalive())
    }
    return true
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  t.mock.timers.tick(5_000)
  await runPromise
  assert.equal(openCount, 2)
  assert.deepEqual(mocks.delivered.map(d => d.notice.seq), [2, 3, 4])
  assert.equal(mocks.savedCursor?.seq, 4)
})

test('periodic sync yields and closes its socket when stopBackgroundSync runs or foreground resumes mid-flight', async () => {
  resetMocks()
  let opened = 0
  let closed = 0
  let resolveOpen!: () => void
  let openEntered!: () => void
  const openEnteredPromise = new Promise<void>(resolve => { openEntered = resolve })
  mocks.openImpl = async () => {
    opened += 1
    openEntered()
    await new Promise<void>(resolve => { resolveOpen = resolve })
    return {
      onClose: () => () => {},
      onEvent: () => () => {},
      close: async () => { closed += 1 },
    }
  }
  let helloCalls = 0
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') helloCalls += 1
    return { api: 1, boot: 'b1', seq: 1 }
  }

  const syncPromise = bgMod.runBackgroundTask({ kind: 'sync' })
  await openEnteredPromise
  assert.equal(opened, 1)

  // User brings app back to foreground while sync's openLink is still in flight.
  mocks.appState = 'active'
  bgMod.stopBackgroundSync()
  resolveOpen()
  await syncPromise

  assert.equal(closed, 1, 'aborted sync must immediately close its socket without running RPCs')
  assert.equal(helloCalls, 0)
})

test('periodic sync keeps socket open until catch-up batch finishes delivering and drains live notices emitted mid-batch', async () => {
  resetMocks()
  mocks.savedCursor = { boot: 'boot-1', seq: 40 }
  const order: string[] = []
  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  mocks.openImpl = async () => ({
    onClose: () => () => {},
    onEvent(fn: (ev: { event: string; data: unknown }) => void) {
      eventHandler = fn
      return () => { eventHandler = undefined }
    },
    close: async () => { order.push('close') },
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 42 }
    if (endpoint === 'notices') {
      // Duplicate live notice already covered by the snapshot must not be delivered twice.
      eventHandler?.({ event: 'notice', data: { seq: 42, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second' } })
      return {
        boot: 'boot-1',
        seq: 42,
        reset: false,
        notices: [
          { seq: 41, kind: 'message', botId: 'b1', name: 'Chief', text: 'First' },
          { seq: 42, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second' },
        ],
      }
    }
    return {}
  }
  mocks.deliverImpl = async (notice) => {
    order.push(`deliver:${notice.seq}`)
    if (notice.seq === 41) {
      // Host emits a new live notice while the sync tunnel is open and posting the fetched batch.
      eventHandler?.({ event: 'notice', data: { seq: 43, kind: 'approval', botId: 'b1', name: 'Chief', text: 'Approve live' } })
    }
    return true
  }

  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.deepEqual(order, ['deliver:41', 'deliver:42', 'deliver:43', 'close'])
  assert.equal(mocks.savedCursor?.seq, 42)
})

test('keepalive debounces live/revision events, polls state, updates Live Activity, and clears on background stop', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant', notifyLiveActivity: 'on' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  let stateCalls = 0
  mocks.openImpl = async () => ({
    onClose() { return () => {} },
    onEvent(fn: (ev: { event: string; data: unknown }) => void) {
      eventHandler = fn
      return () => { eventHandler = undefined }
    },
    async close() {},
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 2,
          liveKey: 'k1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          work: { bots: { b1: { tool: 'web_search', target: 'docs' } }, turns: { s1: 1_700_000_000_000 } },
        }
      }
      return {
        revision: 3,
        liveKey: 'k2',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
        inbox: {
          count: 1,
          counts: { decide: 1, fix: 0, suggest: 0 },
          items: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_005_000, botId: 'b1', tool: 'bash', text: 'npm test' }],
        },
        work: { bots: {}, approvals: [{ id: 'a1', sessionId: 's1', botId: 'b1', tool: 'bash', reason: 'npm test', answerable: true }] },
      }
    }
    return {}
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  // Wait for initial state hydration
  await flushAsync()
  assert.equal(stateCalls, 1)
  assert.equal(mocks.liveUpdates.length, 1)
  assert.equal(mocks.liveUpdates[0].kind, 'running')
  assert.equal(mocks.liveUpdates[0].title, 'Chief')

  // Burst of live + revision events coalesces into a single debounced state poll
  eventHandler?.({ event: 'live', data: {} })
  eventHandler?.({ event: 'revision', data: { revision: 3 } })
  t.mock.timers.tick(800)
  await flushAsync()
  assert.equal(stateCalls, 2)
  assert.equal(mocks.liveUpdates.length, 2)
  assert.equal(mocks.liveUpdates[1].kind, 'waiting')
  assert.equal(mocks.liveUpdates[1].deepLink, `dsbot://open?kind=bot&id=b1&host=${hostDeviceId}`)

  bgMod.stopHeadlessKeepalive()
  await runPromise
  assert.equal(mocks.liveClears, 1, 'keepalive stopping in background should clear Live Activity')
})

test('keepalive serializes overlapping settle timer and state poll Live Activity pushes in strict order', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant', notifyLiveActivity: 'on' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })

  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  let stateCalls = 0
  let inFlight = 0
  let maxConcurrent = 0
  const events: string[] = []
  let releaseDonePush: (() => void) | undefined
  let doneEntered!: () => void
  const doneEnteredPromise = new Promise<void>(resolve => { doneEntered = resolve })

  mocks.openImpl = async () => ({
    onClose() { return () => {} },
    onEvent(fn: (ev: { event: string; data: unknown }) => void) {
      eventHandler = fn
      return () => { eventHandler = undefined }
    },
    async close() {},
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 2,
          liveKey: 'k1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          work: { bots: { b1: { tool: 'read_file' } }, turns: { s1: Date.now() } },
        }
      }
      if (stateCalls === 2) {
        return {
          revision: 3,
          liveKey: 'k2',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          work: { bots: {} },
        }
      }
      return {
        revision: 4,
        liveKey: 'k3',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
        work: { bots: { b1: { tool: 'web_search', target: 'next' } }, turns: { s1: Date.now() } },
      }
    }
    return {}
  }
  mocks.liveUpdateImpl = async (payload) => {
    inFlight += 1
    maxConcurrent = Math.max(maxConcurrent, inFlight)
    const tag = payload.active ? payload.kind : 'idle'
    events.push(`enter:${tag}`)
    if (tag === 'done') {
      doneEntered()
      await new Promise<void>(resolve => { releaseDonePush = resolve })
    }
    events.push(`exit:${tag}`)
    inFlight -= 1
    return true
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  // 1) Initial running state
  await flushAsync()
  assert.equal(stateCalls, 1)

  // 2) Transition to idle -> enters 'done' settle push and pauses inside updateNativeLiveActivity
  t.mock.timers.tick(2_000)
  eventHandler?.({ event: 'live', data: {} })
  t.mock.timers.tick(800)
  await doneEnteredPromise

  // 3) While 'done' push is still in flight, both the settle timer fires AND a new 'running' state arrives
  eventHandler?.({ event: 'revision', data: { revision: 4 } })
  t.mock.timers.tick(20_000)
  await flushAsync()
  assert.equal(maxConcurrent, 1, 'overlapping Live Activity pushes must stay strictly serialized')
  assert.equal(events.includes('enter:running'), true)
  // Second running push must NOT have entered updateNativeLiveActivity yet while done push is blocked
  assert.deepEqual(events, ['enter:running', 'exit:running', 'enter:done'])

  // 4) Release blocked 'done' push -> queued updates drain sequentially and settle on latest 'running' state
  releaseDonePush?.()
  await flushAsync()
  assert.equal(maxConcurrent, 1)
  assert.equal(events[events.length - 1], 'exit:running')
  assert.equal(mocks.liveUpdates[mocks.liveUpdates.length - 1].kind, 'running')

  bgMod.stopHeadlessKeepalive()
  await runPromise
  assert.equal(mocks.liveClears, 1)
})

test('keepalive exits immediately on ANDROID_RELAY_TLS_REQUIRED without looping to Reconnecting', async () => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }

  let openCount = 0
  mocks.openImpl = async () => {
    openCount += 1
    throw Object.assign(new Error('TLS is required for nonlocal Android relay addresses'), { code: 'ANDROID_RELAY_TLS_REQUIRED' })
  }

  await bgMod.runBackgroundTask({ kind: 'keepalive' })
  assert.equal(openCount, 1, 'keepalive must not retry ANDROID_RELAY_TLS_REQUIRED')
  assert.ok(!mocks.statusTexts.includes('Reconnecting…'), 'keepalive must not cycle notification to Reconnecting…')
})

test('keepalive exits cleanly on NOT_PAIRED / TerminalAll and allConfigBlocked without infinite loop', async () => {
  for (const terminalFailure of [
    Object.assign(new Error('Device is not paired'), { code: 'NOT_PAIRED' }),
    Object.assign(new Error('Device revoked'), { code: 'DEVICE_REVOKED' }),
    Object.assign(new Error('Key mismatch'), { code: 'PEER_IDENTITY_MISMATCH' }),
    new AggregateDialError('ANDROID_RELAY_TLS_REQUIRED', 'All blocked', [], { allConfigBlocked: true }),
  ]) {
    resetMocks()
    mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
    mocks.savedCursor = { boot: 'boot-1', seq: 1 }
    let openCount = 0
    mocks.openImpl = async () => {
      openCount += 1
      throw terminalFailure
    }

    await bgMod.runBackgroundTask({ kind: 'keepalive' })
    assert.equal(openCount, 1, `keepalive must exit cleanly on ${(terminalFailure as { code?: string }).code}`)
    assert.ok(!mocks.statusTexts.includes('Reconnecting…'), 'must not cycle back to Reconnecting…')
    assert.notEqual(mocks.statusTexts.at(-1), 'Connecting…', 'notification must not stay stuck on Connecting…')
  }
})

test('keepalive holds one persistent network subscription across retries, respects backoff, and wakes on online transition', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  assert.equal(bgMod.keepaliveBackoffMs(0, () => 0), 2_000)
  assert.equal(bgMod.keepaliveBackoffMs(0, () => 1), 2_400)
  assert.equal(bgMod.keepaliveBackoffMs(1, () => 0), 4_000)
  assert.equal(bgMod.keepaliveBackoffMs(2, () => 0), 8_000)
  assert.equal(bgMod.keepaliveBackoffMs(3, () => 0), 15_000)
  assert.equal(bgMod.keepaliveBackoffMs(4, () => 0), 30_000)
  assert.equal(bgMod.keepaliveBackoffMs(9, () => 0), 30_000)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  let openCount = 0
  mocks.openImpl = async () => {
    openCount += 1
    if (openCount <= 2) {
      // Partial config block (one channel TLS-blocked, another offline) must NOT abort keepalive.
      throw new AggregateDialError('ALL_CHANNELS_FAILED', 'offline', [], { allConfigBlocked: false })
    }
    bgMod.stopHeadlessKeepalive()
    return {
      client: { onClose: () => () => {}, onEvent: () => () => {}, close: async () => {} },
      channel: { id: 'official-relay', type: 'builtin:official-relay', label: 'Relay', priority: 50, enabled: true, driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://relay.example.com/v1/link' } },
      attempts: [],
      elapsedMs: 10,
    }
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  assert.equal(mocks.openCalls[0]?.options?.profile, 'keepalive')
  assert.equal(mocks.networkSubCount, 1, 'keepalive must register exactly one persistent network subscription')

  // Without a network transition, backoff holds (< 2s does not fire attempt 2).
  t.mock.timers.tick(1_500)
  await flushAsync()
  assert.equal(openCount, 1, 'backoff must not hot-loop before delay expires')

  // Timer expires (<= 2.4s) -> attempt 2 fails and enters step-1 backoff (4s..4.8s) without re-subscribing.
  t.mock.timers.tick(1_000)
  await flushAsync()
  assert.equal(openCount, 2)
  assert.equal(mocks.networkSubCount, 1, 'retry loop must reuse the single persistent network subscription')

  // Network returns online during step-1 backoff sleep: wakes keepalive immediately without waiting 4s.
  for (const listener of [...mocks.networkListeners]) {
    listener({ known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 2 })
  }
  await runPromise
  assert.equal(openCount, 3, 'online network change must wake keepalive backoff immediately')
  assert.equal(mocks.networkListeners.size, 0, 'keepalive exit must unsubscribe network listener')
})

test('periodic sync gates on hasDialableChannel (including non-WS drivers), passes fresh fastPathHintChannelId, and skips link-channels', async () => {
  resetMocks()
  // 1. Non-WS Tier 3A channel with empty legacy `server` passes hasDialableChannel once driver is registered.
  const unregister = registryMod.registerClientChannelDriver({
    driverId: 'ble-gatt',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => { throw new Error('unused') },
  })
  try {
    ;(globalThis as any).__bgComputer = {
      server: '',
      hostDeviceId,
      hostKey: hostKeys.publicKey,
      name: 'BLE Mac',
      channels: [
        {
          id: 'ble-direct',
          type: 'plugin:ble',
          label: 'BLE',
          priority: 10,
          enabled: true,
          driver: 'ble-gatt',
          scope: 'local-radio',
          dial: { driver: 'ble-gatt', params: { svc: 'dsbot' } },
          source: 'host',
        },
      ],
      lastGoodChannel: { id: 'ble-direct', at: Date.now() - 60_000 },
    }
    const calledEndpoints: string[] = []
    mocks.openImpl = async () => ({
      client: { onClose: () => () => {}, onEvent: () => () => {}, close: async () => {} },
      channel: (globalThis as any).__bgComputer.channels[0],
      attempts: [],
      elapsedMs: 20,
    })
    mocks.callBotImpl = async (_client, endpoint) => {
      calledEndpoints.push(endpoint)
      if (endpoint === 'hello') return { api: 1, capabilities: ['link-channels'], boot: 'boot-1', seq: 1 }
      return {}
    }

    await bgMod.runBackgroundTask({ kind: 'sync' })
    assert.equal(mocks.openCalls.length, 1, 'non-WS channel must pass hasDialableChannel even when server is empty')
    assert.equal(mocks.openCalls[0]?.options?.profile, 'periodic-sync')
    assert.equal(mocks.openCalls[0]?.options?.fastPathHintChannelId, 'ble-direct')
    assert.equal(calledEndpoints.includes('link-channels'), false, 'periodic-sync must skip link-channels RPC')
  } finally {
    unregister()
  }

  // 2. Stale lastGoodChannel (> 6h) must not be passed as fastPathHintChannelId.
  resetMocks()
  ;(globalThis as any).__bgComputer = {
    server: 'wss://relay.example.com/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
    lastGoodChannel: { id: 'legacy-primary', at: Date.now() - bgMod.PERIODIC_SYNC_HINT_TTL_MS - 1_000 },
  }
  mocks.openImpl = async () => ({
    client: { onClose: () => () => {}, onEvent: () => () => {}, close: async () => {} },
    channel: { id: 'legacy-primary', type: 'builtin:legacy', label: 'Primary', priority: 0, enabled: true, driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://relay.example.com/v1/link' } },
    attempts: [],
    elapsedMs: 10,
  })
  mocks.callBotImpl = async (_client, endpoint) => (
    endpoint === 'hello' ? { api: 1, capabilities: ['link-channels'], boot: 'b1', seq: 1 } : {}
  )
  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(mocks.openCalls[0]?.options?.fastPathHintChannelId, undefined)

  // 3. Computer with no dialable channels is skipped without calling openLink.
  resetMocks()
  ;(globalThis as any).__bgComputer = {
    server: '',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Disabled Mac',
    channels: [
      {
        id: 'official',
        type: 'builtin:official-relay',
        label: 'Relay',
        priority: 10,
        enabled: false,
        driver: 'ws-link',
        scope: 'wan',
        dial: { driver: 'ws-link', url: 'wss://relay.example.com/v1/link' },
        source: 'host',
      },
    ],
  }
  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(mocks.openCalls.length, 0, 'computer with no dialable channels must be skipped')
})

test('keepalive opportunistically upgrades to a verified direct-host channel at 0ms without Reconnecting flash and enforces 180s hysteresis', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 500_000 })

  const directChannel = {
    id: 'direct-lan',
    type: 'plugin:lan-direct',
    label: 'LAN',
    priority: 10,
    enabled: true,
    driver: 'upgrade-test-driver',
    scope: 'lan' as const,
    dial: { driver: 'upgrade-test-driver', params: { host: '192.168.1.42' } },
    source: 'host' as const,
  }
  const relayChannel = {
    id: 'official-relay',
    type: 'builtin:official-relay',
    label: 'Relay',
    priority: 50,
    enabled: true,
    driver: 'ws-link' as const,
    scope: 'wan' as const,
    dial: { driver: 'ws-link' as const, url: 'wss://relay.example.com/v1/link' },
    source: 'host' as const,
  }
  ;(globalThis as any).__bgComputer = {
    server: 'wss://relay.example.com/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
    channels: [directChannel, relayChannel],
  }

  let probeCount = 0
  const unregister = registryMod.registerClientChannelDriver({
    driverId: 'upgrade-test-driver',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => { throw new Error('unused') },
    async probeReachable() {
      probeCount += 1
      return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }
    },
  })
  t.after(unregister)

  const order: string[] = []
  let openCount = 0
  mocks.openImpl = async () => {
    openCount += 1
    const attempt = openCount
    order.push(`open:${attempt}`)
    return {
      client: {
        onClose() { return () => {} },
        onEvent() { return () => {} },
        async close() { order.push(`close:${attempt}`) },
      },
      // Attempt 1 & 2 stay on relayChannel so we can verify 180s keepalive hysteresis after cutover 1.
      channel: attempt <= 2 ? relayChannel : directChannel,
      attempts: [],
      elapsedMs: 10,
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    return {}
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)

  // Emit Wi-Fi while on official-relay: after 3s debounce, keepalive probes direct-lan and cuts over at 0ms.
  for (const listener of [...mocks.networkListeners]) {
    listener({ known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 1 })
  }
  t.mock.timers.tick(2_999)
  await flushAsync()
  assert.equal(probeCount, 0)
  assert.equal(openCount, 1)

  t.mock.timers.tick(1)
  await flushAsync()
  assert.equal(probeCount, 1)
  assert.equal(openCount, 2, 'keepalive must immediately reconnect at 0ms on approved upgrade')
  assert.deepEqual(order, ['open:1', 'close:1', 'open:2'])
  assert.equal(mocks.statusTexts.includes('Reconnecting…'), false, 'upgrade cutover must not flash Reconnecting…')

  // Within 180s keepalive hysteresis (e.g. 90s later), another Wi-Fi event must NOT probe or cut over.
  t.mock.timers.tick(90_000)
  for (const listener of [...mocks.networkListeners]) {
    listener({ known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 2 })
  }
  t.mock.timers.tick(3_000)
  await flushAsync()
  assert.equal(probeCount, 1, 'keepalive 180s hysteresis must suppress upgrade probe at 90s')
  assert.equal(openCount, 2)

  // At 180s, direct-lan is STILL suppressed by its 300s post-cutover failure cooldown (attempt 2 fell back to relay).
  t.mock.timers.tick(90_000)
  for (const listener of [...mocks.networkListeners]) {
    listener({ known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 3 })
  }
  t.mock.timers.tick(3_000)
  await flushAsync()
  assert.equal(probeCount, 1, 'failed cutover candidate must stay in 300s failure cooldown at 180s')
  assert.equal(openCount, 2)

  // Once the 300s post-cutover failure cooldown expires, the next Wi-Fi event probes and upgrades cleanly.
  t.mock.timers.tick(120_000)
  for (const listener of [...mocks.networkListeners]) {
    listener({ known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 4 })
  }
  t.mock.timers.tick(3_000)
  await flushAsync()
  assert.equal(probeCount, 2)
  assert.equal(openCount, 3)

  bgMod.stopHeadlessKeepalive()
  await runPromise
})

test('keepalive immediately fails over LAN and probes WAN on online=true Wi-Fi to Cellular handovers', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  const probes: number[] = []
  let closeLan: (() => void) | undefined
  mocks.openImpl = async () => {
    openCount += 1
    if (openCount === 1) {
      let onCloseFn: (() => void) | undefined
      return {
        client: {
          onClose(fn: () => void) { onCloseFn = fn; closeLan = fn; return () => { onCloseFn = undefined } },
          onEvent() { return () => {} },
          probe(ms?: number) { probes.push(ms ?? -1) },
          async close() { onCloseFn?.() },
        },
        channel: {
          id: 'direct-lan',
          type: 'builtin:direct-lan',
          label: 'LAN',
          priority: 10,
          enabled: true,
          driver: 'ws-link',
          scope: 'lan',
          dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' },
        },
        attempts: [],
        elapsedMs: 10,
      }
    }
    return {
      client: {
        onClose() { return () => {} },
        onEvent() { return () => {} },
        probe(ms?: number) {
          probes.push(ms ?? -1)
          bgMod.stopHeadlessKeepalive()
        },
        async close() {},
      },
      channel: {
        id: 'official-relay',
        type: 'builtin:official-relay',
        label: 'Relay',
        priority: 50,
        enabled: true,
        driver: 'ws-link',
        scope: 'wan',
        dial: { driver: 'ws-link', url: 'wss://relay.example.com/v1/link' },
      },
      attempts: [],
      elapsedMs: 10,
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    return {}
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  assert.ok(closeLan)

  // 1. Direct Wi-Fi -> Cellular handover (online: true) while connected on LAN:
  //    closes LAN socket and redials WAN immediately without waiting for backoff timer!
  for (const listener of [...mocks.networkListeners]) {
    listener({ known: true, online: true, hasWifi: false, hasEthernet: false, hasCellular: true, hasVpn: false, generation: 2 })
  }
  await flushAsync()
  assert.equal(openCount, 2, 'LAN handover to Cellular must immediately redial WAN with 0 backoff')

  // 2. Online handover while connected on WAN probes the active socket promptly (3_000ms).
  for (const listener of [...mocks.networkListeners]) {
    listener({ known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 3 })
  }
  await runPromise
  assert.deepEqual(probes, [3_000], 'online handover on active WAN socket must probe(3_000)')
})
