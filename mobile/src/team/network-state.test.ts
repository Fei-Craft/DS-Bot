import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'

let hooks: ReturnType<typeof registerHooks> | undefined
let netMod: typeof import('./network-state.ts')

interface NetTestState {
  os: string
  hasNative: boolean
  snapshotResult: unknown
  snapshotThrows: boolean
  listeners: Map<string, Set<(payload: unknown) => void>>
}

const state: NetTestState = {
  os: 'android',
  hasNative: true,
  snapshotResult: { known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 3 },
  snapshotThrows: false,
  listeners: new Map(),
}

before(async () => {
  ;(globalThis as any).__netStateTest = state
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-native') return { url: 'mock:net:rn', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:net:rn') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = { get OS() { return globalThis.__netStateTest.os } }
            export const NativeModules = new Proxy({}, {
              get(_target, prop) {
                if (prop === 'DsBotNetwork' && globalThis.__netStateTest.hasNative) {
                  return {
                    async getNetworkSnapshot() {
                      if (globalThis.__netStateTest.snapshotThrows) throw new Error('boom')
                      return globalThis.__netStateTest.snapshotResult
                    },
                    addListener() {},
                    removeListeners() {},
                  }
                }
                return undefined
              },
            })
            export class NativeEventEmitter {
              addListener(name, fn) {
                let set = globalThis.__netStateTest.listeners.get(name)
                if (!set) { set = new Set(); globalThis.__netStateTest.listeners.set(name, set) }
                set.add(fn)
                return { remove() { set.delete(fn) } }
              }
            }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  netMod = await import('./network-state.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__netStateTest
})

test('network-state reads Android DsBotNetwork snapshot and emits DsBotNetworkChanged events', async () => {
  state.os = 'android'
  state.hasNative = true
  state.snapshotThrows = false
  state.snapshotResult = {
    known: true,
    online: true,
    hasWifi: false,
    hasEthernet: false,
    hasCellular: true,
    hasVpn: true,
    metered: true,
    generation: 7,
  }
  const snap = await netMod.getNetworkSnapshot()
  assert.deepEqual(snap, {
    known: true,
    online: true,
    hasWifi: false,
    hasEthernet: false,
    hasCellular: true,
    hasVpn: true,
    metered: true,
    generation: 7,
  })

  const received: unknown[] = []
  const off = netMod.onNetworkChange(next => received.push(next))
  const handlers = state.listeners.get('DsBotNetworkChanged')
  assert.ok(handlers && handlers.size === 1)
  for (const fn of handlers) {
    fn({ known: true, online: false, hasWifi: false, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 8 })
  }
  off()
  assert.equal(handlers.size, 0)
  assert.deepEqual(received, [{
    known: true,
    online: false,
    hasWifi: false,
    hasEthernet: false,
    hasCellular: false,
    hasVpn: false,
    generation: 8,
  }])
})

test('network-state fails open on iOS, missing native module, or native errors', async () => {
  state.os = 'ios'
  assert.deepEqual(await netMod.getNetworkSnapshot(), netMod.UNKNOWN_NETWORK_SNAPSHOT)
  const offIos = netMod.onNetworkChange(() => { throw new Error('must not fire on iOS') })
  offIos()

  state.os = 'android'
  state.hasNative = false
  assert.deepEqual(await netMod.getNetworkSnapshot(), netMod.UNKNOWN_NETWORK_SNAPSHOT)

  state.hasNative = true
  state.snapshotThrows = true
  assert.deepEqual(await netMod.getNetworkSnapshot(), netMod.UNKNOWN_NETWORK_SNAPSHOT)
})
