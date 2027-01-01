import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, beforeEach, test } from 'node:test'
import { deviceIdFor, generateKeyPair, type PairingOffer } from '../../link/src/index.ts'

interface SecureStoreCall {
  op: 'get' | 'set' | 'delete'
  key: string
  value?: string
  options?: unknown
}

interface MockSecureStoreHarness {
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: string
  data: Map<string, string>
  calls: SecureStoreCall[]
  reset(): void
}

const HARNESS_KEY = '__dsbotMobileStoreTestHarness'

function getHarness(): MockSecureStoreHarness {
  const existing = (globalThis as Record<string, unknown>)[HARNESS_KEY] as MockSecureStoreHarness | undefined
  if (existing !== undefined) return existing
  const harness: MockSecureStoreHarness = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    data: new Map(),
    calls: [],
    reset() {
      this.data.clear()
      this.calls.length = 0
    },
  }
  ;(globalThis as Record<string, unknown>)[HARNESS_KEY] = harness
  return harness
}

let hooks: ReturnType<typeof registerHooks> | undefined
let store: typeof import('./store.ts')

before(async () => {
  getHarness()
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './storage' || specifier === './storage.ts') {
        return { url: 'mock:store-storage', shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:store-storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const harness = globalThis['${HARNESS_KEY}']
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = harness.WHEN_UNLOCKED_THIS_DEVICE_ONLY
            export async function getItemAsync(key, options) {
              harness.calls.push({ op: 'get', key, options })
              return harness.data.has(key) ? harness.data.get(key) : null
            }
            export async function setItemAsync(key, value, options) {
              harness.calls.push({ op: 'set', key, value, options })
              harness.data.set(key, value)
            }
            export async function deleteItemAsync(key, options) {
              harness.calls.push({ op: 'delete', key, options })
              harness.data.delete(key)
            }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  store = await import('./store.ts')
})

beforeEach(() => {
  getHarness().reset()
})

after(() => {
  hooks?.deregister()
  delete (globalThis as Record<string, unknown>)[HARNESS_KEY]
})

function makeOffer(overrides: Partial<PairingOffer> = {}): PairingOffer {
  return {
    server: 'wss://relay.example/v1/link',
    hostDeviceId: 'host-1',
    hostKey: 'a'.repeat(43),
    name: 'Studio Mac',
    code: '123456',
    ...overrides,
  }
}

test('loadIdentityWithMeta creates and persists a valid identity on first boot and reuses it afterwards', async () => {
  const harness = getHarness()
  const first = await store.loadIdentityWithMeta()
  assert.equal(first.existed, false)
  assert.equal(first.identity.deviceId, deviceIdFor(first.identity.publicKey))
  assert.ok(first.identity.privateKey.length > 0)
  assert.ok(first.identity.accessToken.length > 0)

  const writeCall = harness.calls.find(call => call.op === 'set' && call.key === 'dsbot.identity')
  assert.deepEqual(writeCall?.options, { keychainAccessible: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY' })

  const writesBeforeSecond = harness.calls.filter(call => call.op === 'set').length
  const second = await store.loadIdentityWithMeta()
  assert.equal(second.existed, true)
  assert.deepEqual(second.identity, first.identity)
  assert.equal(harness.calls.filter(call => call.op === 'set').length, writesBeforeSecond)

  const viaLoadIdentity = await store.loadIdentity()
  assert.deepEqual(viaLoadIdentity, first.identity)
})

test('loadIdentityWithMeta rejects malformed, incomplete, mismatched, and invalid-key identities', async () => {
  const harness = getHarness()
  const validKeys = generateKeyPair()
  const invalidPayloads = [
    '{not-json',
    JSON.stringify({ publicKey: validKeys.publicKey, privateKey: validKeys.privateKey }),
    JSON.stringify({ deviceId: 'wrong-id', publicKey: validKeys.publicKey, privateKey: validKeys.privateKey, accessToken: 'tok' }),
    JSON.stringify({ deviceId: 'anything', publicKey: '!!!invalid-base64!!!', privateKey: validKeys.privateKey, accessToken: 'tok' }),
  ]

  for (const raw of invalidPayloads) {
    harness.reset()
    harness.data.set('dsbot.identity', raw)
    const result = await store.loadIdentityWithMeta()
    assert.equal(result.existed, false)
    assert.equal(result.identity.deviceId, deviceIdFor(result.identity.publicKey))
  }
})

test('listComputers migrates legacy dsbot.computer entry into dsbot.computers and deletes legacy key', async () => {
  const harness = getHarness()
  harness.data.set('dsbot.computer', JSON.stringify({
    server: 'wss://legacy.example/v1/link',
    hostDeviceId: 'legacy-host',
    hostKey: 'k'.repeat(43),
  }))

  const list = await store.listComputers()
  assert.equal(list.activeId, 'legacy-host')
  assert.equal(list.computers.length, 1)
  assert.equal(list.computers[0].server, 'wss://legacy.example/v1/link')
  assert.equal(list.computers[0].hostDeviceId, 'legacy-host')
  assert.equal(list.computers[0].hostKey, 'k'.repeat(43))
  assert.equal(list.computers[0].name, '')
  assert.equal(typeof list.computers[0].addedAt, 'number')

  assert.equal(harness.data.has('dsbot.computer'), false)
  assert.ok(harness.data.has('dsbot.computers'))
  const deleteCall = harness.calls.find(call => call.op === 'delete' && call.key === 'dsbot.computer')
  assert.deepEqual(deleteCall?.options, { keychainAccessible: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY' })
})

test('listComputers ignores corrupted legacy dsbot.computer and still cleans it up', async () => {
  const harness = getHarness()
  harness.data.set('dsbot.computer', JSON.stringify({ server: 'wss://only-server' }))

  const list = await store.listComputers()
  assert.deepEqual(list, { activeId: null, computers: [] })
  assert.equal(harness.data.has('dsbot.computer'), false)
  assert.equal(await store.loadComputer(), undefined)
})

test('addComputer, setActiveComputer, loadComputer, and removeComputer manage the computer list', async () => {
  const first = await store.addComputer(makeOffer({ hostDeviceId: 'host-a', name: 'Workstation' }))
  assert.equal(first.hostDeviceId, 'host-a')
  assert.equal((await store.loadComputer())?.hostDeviceId, 'host-a')

  const initialList = await store.listComputers()
  const originalAddedAt = initialList.computers[0].addedAt

  const second = await store.addComputer(makeOffer({ hostDeviceId: 'host-b', name: 'Laptop', server: 'wss://b.example/v1/link' }))
  assert.equal(second.hostDeviceId, 'host-b')
  assert.equal((await store.loadComputer())?.hostDeviceId, 'host-b')

  // Re-pairing an existing host replaces its fields in place while preserving addedAt.
  await store.addComputer(makeOffer({ hostDeviceId: 'host-a', name: 'Workstation 2', server: 'wss://a2.example/v1/link', hostKey: 'z'.repeat(43) }))
  const updatedList = await store.listComputers()
  assert.equal(updatedList.activeId, 'host-a')
  assert.equal(updatedList.computers.length, 2)
  assert.equal(updatedList.computers[0].hostDeviceId, 'host-a')
  assert.equal(updatedList.computers[0].name, 'Workstation 2')
  assert.equal(updatedList.computers[0].server, 'wss://a2.example/v1/link')
  assert.equal(updatedList.computers[0].addedAt, originalAddedAt)

  await store.setActiveComputer('host-b')
  assert.equal((await store.loadComputer())?.hostDeviceId, 'host-b')

  // Removing the active computer promotes the first remaining entry.
  const remaining = await store.removeComputer('host-b')
  assert.deepEqual(remaining.map(item => item.hostDeviceId), ['host-a'])
  assert.equal((await store.listComputers()).activeId, 'host-a')

  // Removing the last computer sets activeId to null.
  const empty = await store.removeComputer('host-a')
  assert.deepEqual(empty, [])
  assert.equal((await store.listComputers()).activeId, null)
  assert.equal(await store.loadComputer(), undefined)
})

test('readPrefs, peekPrefs, writePrefs, and onPrefsChange cache, persist, and notify subscribers', async () => {
  const harness = getHarness()
  harness.data.set('dsbot.prefs', JSON.stringify({ theme: 'dark', lang: 'en' }))
  // Load a fresh module instance so module-level prefsCache starts unpopulated regardless of test order.
  const freshStore = await import(new URL('./store.ts?prefs-isolation', import.meta.url).href) as typeof import('./store.ts')

  assert.equal(freshStore.peekPrefs(), null)
  const initial = await freshStore.readPrefs()
  assert.deepEqual(initial, { theme: 'dark', lang: 'en' })
  assert.deepEqual(freshStore.peekPrefs(), { theme: 'dark', lang: 'en' })

  // Second read hits the in-memory cache without another SecureStore read.
  const readsBefore = harness.calls.filter(call => call.op === 'get' && call.key === 'dsbot.prefs').length
  assert.deepEqual(await freshStore.readPrefs(), { theme: 'dark', lang: 'en' })
  assert.equal(harness.calls.filter(call => call.op === 'get' && call.key === 'dsbot.prefs').length, readsBefore)

  let notifications = 0
  const unsub = freshStore.onPrefsChange(() => { notifications += 1 })

  await freshStore.writePrefs({ lang: 'zh', autoUpdate: 'off' })
  assert.equal(notifications, 1)
  assert.deepEqual(freshStore.peekPrefs(), { theme: 'dark', lang: 'zh', autoUpdate: 'off' })
  assert.deepEqual(JSON.parse(harness.data.get('dsbot.prefs') ?? '{}'), { theme: 'dark', lang: 'zh', autoUpdate: 'off' })

  unsub()
  await freshStore.writePrefs({ theme: 'light' })
  assert.equal(notifications, 1)
  assert.deepEqual(freshStore.peekPrefs(), { theme: 'light', lang: 'zh', autoUpdate: 'off' })
})
