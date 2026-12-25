import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { startRelayServer } from '../../../link/server/server.ts'
import {
  DeviceRegistry,
  HostLink,
  RpcClientError,
  deviceIdFor,
  generateKeyPair,
  loadNodeWebRtcRuntime,
  randomToken,
  withBinary,
} from '../../../link/src/node.ts'
import { isAndroidWebRtcAvailable as isWebP2pAvailable, loadAndroidWebRtcRuntime as loadWebP2pRuntime } from '../p2p-webrtc.web.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let currentOs = 'android'
let openLinkFn: typeof import('../connection.ts').openLink
let callBotFn: typeof import('../connection.ts').callBot
let callBotBinaryFn: typeof import('../connection.ts').callBotBinary
const server = await startRelayServer({ maxNewDevicesPerHour: 1000 })
const realWebRtc = await loadNodeWebRtcRuntime()

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-native' || specifier === './team/cloud-auth.ts') {
        return { url: `mock-p2p:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock-p2p:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = {
              get OS() { return globalThis.__DSB_TEST_OS ?? 'android' },
              constants: {},
            }
          `,
        }
      }
      if (url === 'mock-p2p:./team/cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const canSendCloudTokenToRelay = () => false
            export const loadCloudSession = async () => null
            export const resolveRelayTokenIssuer = async () => null
            export const getCloudAccessToken = async () => ''
            export const isAccountAuthError = () => false
            export const invalidateRelayAuthInfo = () => {}
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as Record<string, unknown>).__DSB_TEST_OS = currentOs
  const mod = await import('../connection.ts')
  openLinkFn = mod.openLink
  callBotFn = mod.callBot
  callBotBinaryFn = mod.callBotBinary
})

after(async () => {
  hooks?.deregister()
  delete (globalThis as Record<string, unknown>).__DSB_TEST_OS
  await server.close()
})

test('web p2p-webrtc module always degrades cleanly to unavailable (Relay only)', () => {
  assert.equal(isWebP2pAvailable(), false)
  assert.equal(loadWebP2pRuntime(), null)
})

test('openLink upgrades paired Android connections over real WebRTC, degrades on web/pairing/missing runtime, and never replays writes on fallback', async (t) => {
  assert.ok(realWebRtc !== null, 'expected werift runtime for real transport test')
  const hostKeys = generateKeyPair()
  const hostIdentity = { deviceId: deviceIdFor(hostKeys.publicKey), ...hostKeys }
  const phoneKeys = generateKeyPair()
  const phoneIdentity: PhoneIdentity = {
    deviceId: deviceIdFor(phoneKeys.publicKey),
    ...phoneKeys,
    accessToken: randomToken(),
  }
  const registry = new DeviceRegistry([
    { deviceId: phoneIdentity.deviceId, identityKey: phoneIdentity.publicKey, name: 'Android', pairedAt: Date.now(), kind: 'phone' },
  ])
  let writeRuns = 0
  let releaseWrite: (() => void) | undefined
  const host = new HostLink({
    url: server.url,
    identity: hostIdentity,
    accessToken: randomToken(),
    name: 'Desktop',
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_method, params, req) => {
      const { endpoint, payload } = params as { endpoint: string; payload: Record<string, unknown> }
      if (endpoint === 'echo') return { ok: true, value: payload }
      if (endpoint === 'bin') {
        const bytes = req.binary ?? new Uint8Array(0)
        return withBinary({ ok: true, value: { length: bytes.byteLength } }, bytes)
      }
      if (endpoint === 'send-once') {
        writeRuns += 1
        await new Promise<void>(resolve => { releaseWrite = resolve })
        return { ok: true, value: { sent: true } }
      }
      return { ok: true, value: null }
    },
    p2p: {
      enabled: true,
      runtime: realWebRtc,
      stunServers: [],
      canUpgrade: (id, key) => registry.list().some(d => d.deviceId === id && d.identityKey === key && d.kind === 'phone'),
    },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const computer: SavedComputer = {
    server: server.url,
    hostDeviceId: hostIdentity.deviceId,
    hostKey: hostIdentity.publicKey,
    name: 'Desktop',
  }

  // 1. Web platform: even with p2p.enabled=true and a runtime passed, stays strictly on Relay.
  ;(globalThis as Record<string, unknown>).__DSB_TEST_OS = 'web'
  const webClient = await openLinkFn(computer, phoneIdentity, undefined, {
    p2p: { enabled: true, runtime: realWebRtc, stunServers: [] },
  })
  t.after(() => webClient.close())
  assert.equal(webClient.transportPath(), 'relay')
  assert.deepEqual(await callBotFn(webClient, 'echo', { surface: 'web' }), { surface: 'web' })
  await webClient.close()

  // 2. Android without native runtime (runtime: null): degrades cleanly to Relay.
  ;(globalThis as Record<string, unknown>).__DSB_TEST_OS = 'android'
  const noNativeClient = await openLinkFn(computer, phoneIdentity, undefined, {
    p2p: { enabled: true, runtime: null, stunServers: [] },
  })
  t.after(() => noNativeClient.close())
  assert.equal(noNativeClient.transportPath(), 'relay')
  assert.deepEqual(await callBotFn(noNativeClient, 'echo', { native: false }), { native: false })
  await noNativeClient.close()

  // 3. Android with real WebRTC runtime: upgrades to P2P, serves JSON + binary RPC, and never replays write on fallback.
  const p2pClient = await openLinkFn(computer, phoneIdentity, undefined, {
    p2p: { enabled: true, runtime: realWebRtc, stunServers: [] },
  })
  t.after(() => p2pClient.close())
  await waitFor(() => p2pClient.transportPath() === 'p2p', 10_000)
  assert.equal(p2pClient.getStats().mode, 'P2P')
  assert.deepEqual(await callBotFn(p2pClient, 'echo', { direct: true }), { direct: true })

  const sample = new Uint8Array(64 * 1024).fill(0x42)
  const binRes = await callBotBinaryFn<{ length: number }>(p2pClient, 'bin', {}, sample)
  assert.equal(binRes.value.length, sample.byteLength)
  assert.deepEqual(binRes.binary, sample)

  // Drop P2P mid-write: write rejects with TRANSPORT_FALLBACK and is never replayed.
  const inflight = callBotFn(p2pClient, 'send-once', { text: 'hello' })
  await waitFor(() => writeRuns === 1, 5_000)
  p2pClient.fallbackToRelay('network_change')
  await assert.rejects(inflight, (err: unknown) => err instanceof RpcClientError && err.code === 'TRANSPORT_FALLBACK')
  releaseWrite?.()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(writeRuns, 1)
  assert.equal(p2pClient.transportPath(), 'relay')
  assert.deepEqual(await callBotFn(p2pClient, 'echo', { backOnRelay: true }), { backOnRelay: true })
})
