import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, test } from 'node:test'

const state = {
  os: 'android',
  subnets: [] as Array<{ ip?: unknown; prefixLength?: unknown }>,
}

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react-native') return { url: 'mock:lan-native:react-native', shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'mock:lan-native:react-native') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const Platform = { get OS() { return globalThis.__lanNativeOs ?? 'android' }, constants: {} }
          export const NativeModules = {
            DsBotLanDiscovery: {
              getLocalLanSubnets: async () => globalThis.__lanNativeSubnets ?? [],
              discoverLanServices: async () => [],
            },
          }
        `,
      }
    }
    return nextLoad(url, context)
  },
})

;(globalThis as { __lanNativeOs?: string }).__lanNativeOs = state.os
;(globalThis as { __lanNativeSubnets?: unknown }).__lanNativeSubnets = state.subnets

after(() => {
  hooks.deregister()
  delete (globalThis as { __lanNativeOs?: string }).__lanNativeOs
  delete (globalThis as { __lanNativeSubnets?: unknown }).__lanNativeSubnets
})

test('getLocalLanSubnets drops non-RFC1918 IPs and invalid prefix lengths at the TS bridge boundary', async () => {
  const { getLocalLanSubnets } = await import('./lan-native.ts')
  ;(globalThis as { __lanNativeSubnets?: unknown }).__lanNativeSubnets = [
    { ip: '192.168.1.20', prefixLength: 24 }, // valid Wi-Fi subnet
    { ip: '10.1.2.3', prefixLength: 8 }, // valid 10/8 boundary
    { ip: '172.16.5.1', prefixLength: 12 }, // valid 172.16/12 boundary
    { ip: '10.1.2.3', prefixLength: 7 }, // prefix wider than 10/8
    { ip: '192.168.1.20', prefixLength: 15 }, // prefix wider than 192.168/16
    { ip: '172.16.5.1', prefixLength: 11 }, // prefix wider than 172.16/12
    { ip: '192.168.1.20', prefixLength: 31 }, // point-to-point /31 excluded
    { ip: '10.1.2.3', prefixLength: 24.5 }, // non-integer prefix
    { ip: '100.64.1.5', prefixLength: 24 }, // CGNAT/Tailscale
    { ip: '8.8.8.8', prefixLength: 24 }, // public
  ]

  assert.deepEqual(await getLocalLanSubnets(), [
    { ip: '192.168.1.20', prefixLength: 24 },
    { ip: '10.1.2.3', prefixLength: 8 },
    { ip: '172.16.5.1', prefixLength: 12 },
  ])

  ;(globalThis as { __lanNativeOs?: string }).__lanNativeOs = 'ios'
  assert.deepEqual(await getLocalLanSubnets(), [])
  ;(globalThis as { __lanNativeOs?: string }).__lanNativeOs = 'android'
})
