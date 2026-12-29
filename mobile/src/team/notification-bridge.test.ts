import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'

let hooks: ReturnType<typeof registerHooks> | undefined
let bridgeMod: typeof import('./notification-bridge.ts')
let cursorMod: typeof import('./notice-cursor-store.ts')

interface BridgeMocks {
  platform: 'android' | 'ios'
  appState: string
  prefs: Record<string, string>
  computers: { hostDeviceId: string; name: string }[]
  storage: Map<string, string>
  ops: { op: string; payload: any }[]
}

const mocks: BridgeMocks = {
  platform: 'android',
  appState: 'background',
  prefs: {},
  computers: [{ hostDeviceId: 'h1', name: 'Studio Mac' }],
  storage: new Map(),
  ops: [],
}

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react-native'
        || specifier === '../store.ts'
        || specifier === '../storage'
        || specifier === './notifications-native'
      ) {
        return { url: `mock:nb:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:nb:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = { get OS() { return globalThis.__nbMocks.platform } }
            export const AppState = { get currentState() { return globalThis.__nbMocks.appState } }
          `,
        }
      }
      if (url === 'mock:nb:../store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const readPrefs = async () => ({ ...globalThis.__nbMocks.prefs })
            export const listComputers = async () => ({ activeId: globalThis.__nbMocks.computers[0]?.hostDeviceId ?? null, computers: globalThis.__nbMocks.computers })
          `,
        }
      }
      if (url === 'mock:nb:../storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1
            export const getItemAsync = async (k) => globalThis.__nbMocks.storage.get(k) ?? null
            export const setItemAsync = async (k, v) => { globalThis.__nbMocks.storage.set(k, v) }
          `,
        }
      }
      if (url === 'mock:nb:./notifications-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const isAndroidNotificationsAvailable = () => globalThis.__nbMocks.platform === 'android'
            export const isIosNotificationsAvailable = () => globalThis.__nbMocks.platform === 'ios'
            export const postNativeNotification = async (payload) => {
              globalThis.__nbMocks.ops.push({ op: 'android:post', payload })
              return true
            }
            export const cancelNotificationTag = async (tag) => {
              globalThis.__nbMocks.ops.push({ op: 'android:cancel', payload: tag })
            }
            export const postIosLocalNotification = async (payload) => {
              globalThis.__nbMocks.ops.push({ op: 'ios:post', payload })
              return true
            }
            export const cancelIosLocalNotifications = async (prefix) => {
              globalThis.__nbMocks.ops.push({ op: 'ios:cancel', payload: prefix })
            }
            export const ensureNotificationChannels = async () => {}
            export const getBackgroundStatus = async () => null
            export const setBackgroundDeliveryConfig = async () => ({ serviceStarted: false, jobScheduled: false })
            export const updateBackgroundStatusText = async () => {}
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__nbMocks = mocks
  cursorMod = await import('./notice-cursor-store.ts')
  bridgeMod = await import('./notification-bridge.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__nbMocks
})

function reset(platform: 'android' | 'ios', prefs: Record<string, string>) {
  mocks.platform = platform
  mocks.appState = 'background'
  mocks.prefs = prefs
  mocks.storage.clear()
  mocks.ops = []
  cursorMod.resetNoticeCursorStoreForTest()
}

test('deliverSystemNotice fails closed to audible 1:1 alerts for pre-chat-done and unknown hosts on Android', async () => {
  reset('android', { notifyFinalResultOnly: 'on' })

  const postedFalse = await bridgeMod.deliverSystemNotice(
    { seq: 1, kind: 'message', botId: 'b1', name: 'Chief', text: 'From old host' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: false },
  )
  const postedUnknown = await bridgeMod.deliverSystemNotice(
    { seq: 2, kind: 'message', botId: 'b1', name: 'Chief', text: 'From unknown host' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true },
  )
  assert.equal(postedFalse, true)
  assert.equal(postedUnknown, true)
  assert.equal(mocks.ops.length, 2)
  assert.equal(mocks.ops[0].op, 'android:post')
  assert.equal(mocks.ops[0].payload.silent, false)
  assert.equal(mocks.ops[0].payload.tag, 'h1:bot:b1')
  assert.equal(mocks.ops[1].op, 'android:post')
  assert.equal(mocks.ops[1].payload.silent, false)
  assert.equal(mocks.ops[1].payload.tag, 'h1:bot:b1')
})

test('Android finalResultOnly isolates progress tags so Turn 2 progress never overwrites Turn 1 unread done', async () => {
  reset('android', { notifyFinalResultOnly: 'on' })

  await bridgeMod.deliverSystemNotice(
    { seq: 10, kind: 'message', botId: 'b1', name: 'Chief', text: 'Checking logs…' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: true },
  )
  await bridgeMod.deliverSystemNotice(
    { seq: 11, kind: 'chat-done', botId: 'b1', name: 'Chief', text: 'Turn 1 answer.' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: true },
  )
  await bridgeMod.deliverSystemNotice(
    { seq: 12, kind: 'message', botId: 'b1', name: 'Chief', text: 'Turn 2 starting…' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: true },
  )

  assert.deepEqual(
    mocks.ops.map(({ op, payload }) => (op === 'android:cancel' ? [op, payload] : [op, payload.tag, payload.silent, payload.body])),
    [
      ['android:post', 'h1:bot:b1:progress', true, 'Checking logs…'],
      ['android:cancel', 'h1:bot:b1:progress'],
      ['android:post', 'h1:bot:b1', false, 'Turn 1 answer.'],
      ['android:post', 'h1:bot:b1:progress', true, 'Turn 2 starting…'],
    ],
  )

  mocks.ops = []
  await bridgeMod.clearChatNotifications('h1', { kind: 'bot', id: 'b1' })
  assert.deepEqual(mocks.ops, [
    { op: 'android:cancel', payload: 'h1:bot:b1' },
    { op: 'android:cancel', payload: 'h1:bot:b1:progress' },
  ])
})

test('iOS finalResultOnly clears progress before posting seq-scoped done and preserves Turn 1 unread done during Turn 2', async () => {
  reset('ios', { notifyFinalResultOnly: 'on' })

  await bridgeMod.deliverSystemNotice(
    { seq: 10, kind: 'message', botId: 'b1', name: 'Chief', text: 'Checking logs…' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: true },
  )
  await bridgeMod.deliverSystemNotice(
    { seq: 11, kind: 'chat-done', botId: 'b1', name: 'Chief', text: 'Turn 1 answer.' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: true },
  )
  await bridgeMod.deliverSystemNotice(
    { seq: 12, kind: 'message', botId: 'b1', name: 'Chief', text: 'Turn 2 starting…' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: true },
  )
  await bridgeMod.deliverSystemNotice(
    { seq: 13, kind: 'chat-done', botId: 'b1', name: 'Chief', text: 'Turn 2 answer.' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, supportsChatDone: true },
  )

  assert.deepEqual(
    mocks.ops.map(({ op, payload }) => (op === 'ios:cancel' ? [op, payload] : [op, payload.id, payload.silent, payload.body])),
    [
      ['ios:post', 'h1:bot:b1:progress', true, 'Checking logs…'],
      ['ios:cancel', 'h1:bot:b1:progress'],
      ['ios:post', 'h1:bot:b1:11', false, 'Turn 1 answer.'],
      ['ios:post', 'h1:bot:b1:progress', true, 'Turn 2 starting…'],
      ['ios:cancel', 'h1:bot:b1:progress'],
      ['ios:post', 'h1:bot:b1:13', false, 'Turn 2 answer.'],
    ],
  )

  mocks.ops = []
  await bridgeMod.clearChatNotifications('h1', { kind: 'bot', id: 'b1' })
  assert.deepEqual(mocks.ops, [{ op: 'ios:cancel', payload: 'h1:bot:b1' }])
})

test('out-of-order filtered done push with advanceCursorOnFilter=false does not drop the paired message alert in default mode', async () => {
  reset('android', {})

  const donePosted = await bridgeMod.deliverSystemNotice(
    { seq: 21, kind: 'chat-done', botId: 'b1', name: 'Chief', text: 'All done.' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, advanceCursorOnFilter: false, supportsChatDone: true },
  )
  const msgPosted = await bridgeMod.deliverSystemNotice(
    { seq: 20, kind: 'message', botId: 'b1', name: 'Chief', text: 'All done.' },
    { hostId: 'h1', boot: 'b-1', appActive: false, dedupe: true, advanceCursorOnFilter: false, supportsChatDone: true },
  )
  assert.equal(donePosted, false)
  assert.equal(msgPosted, true)
  assert.equal(mocks.ops.length, 1)
  assert.equal(mocks.ops[0].payload.body, 'All done.')
  assert.equal(mocks.ops[0].payload.silent, false)
})
