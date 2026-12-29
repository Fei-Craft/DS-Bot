import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { PROTOCOL_VERSION, createControlFrame } from '../../../link/src/frames.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'

// A Relay that accepts the socket and then stops answering stands in for the first dial after
// the phone wakes up, while Android is still bringing the app's network back. The transports
// would only give up at their 10 s handshake default, which is exactly the wait the app shows;
// `openLink`'s budget must bound each handshake instead.
class SilentRelay {
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  binaryType = 'blob'
  readyState = 0
  readonly sent: string[] = []
  readonly url: string
  // A real relay socket holds a native network handle while it is open. The mock needs the
  // same event-loop reference because RelayTransport deliberately unrefs its watchdog timers.
  private readonly keepAlive = setInterval(() => {}, 60_000)
  private readonly answers: (frame: { type: string }, relay: SilentRelay) => void

  constructor(url: string, answers: (frame: { type: string }, relay: SilentRelay) => void = () => {}) {
    this.url = url
    this.answers = answers
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }

  send(frame: string): void {
    this.sent.push(frame)
    const decoded = JSON.parse(frame) as { type: string }
    this.answers(decoded, this)
  }

  reply(type: string, payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(createControlFrame(type as never, payload)) })
  }

  close(): void {
    clearInterval(this.keepAlive)
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.()
  }
}

let hooks: ReturnType<typeof registerHooks> | undefined
let openLinkFn: typeof import('../connection.ts').openLink
const realWebSocket = globalThis.WebSocket
const relays: SilentRelay[] = []

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react-native'
        || specifier === './team/cloud-auth.ts'
        || specifier === '../team/cloud-auth.ts'
        || specifier === './team/network-state'
      ) {
        return { url: `mock:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react-native') {
        return { format: 'module', shortCircuit: true, source: `export const Platform = { OS: 'android', constants: {} }` }
      }
      if (url === 'mock:./team/cloud-auth.ts' || url === 'mock:../team/cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const canSendCloudTokenToRelay = () => false
            export const isRelayTrustedForIssuer = () => false
            export const loadCloudSession = async () => null
            export const resolveRelayTokenIssuer = async () => null
            export const getCloudAccessToken = async () => ''
            export const isAccountAuthError = () => false
            export const invalidateRelayAuthInfo = () => {}
          `,
        }
      }
      if (url === 'mock:./team/network-state') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const UNKNOWN_NETWORK_SNAPSHOT = { known: false, online: true, hasWifi: false, hasEthernet: false, hasCellular: false, hasVpn: false, generation: 0 }
            export const getNetworkSnapshot = async () => UNKNOWN_NETWORK_SNAPSHOT
            export const onNetworkChange = () => () => {}
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  openLinkFn = (await import('../connection.ts')).openLink
})

after(() => {
  for (const relay of relays) relay.close()
  hooks?.deregister()
  globalThis.WebSocket = realWebSocket
  relays.length = 0
})

const computer: SavedComputer = { server: 'wss://relay.example/v1/link', hostDeviceId: 'host-1', hostKey: 'a'.repeat(43), name: 'PC' }
const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'b'.repeat(43), privateKey: 'c'.repeat(43), accessToken: 'd'.repeat(43) }

function withSilentRelay(answers?: (frame: { type: string }, relay: SilentRelay) => void): void {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = class extends SilentRelay {
    constructor(url: string) {
      super(url, (frame, relay) => answers?.(frame, relay))
      relays.push(this)
    }
  } as unknown as typeof WebSocket
}

test('openLink gives up on a silent Server after the handshake budget, not the 10 s default', async () => {
  withSilentRelay()
  const started = Date.now()
  await assert.rejects(
    openLinkFn(computer, identity, undefined, { handshakeTimeoutMs: 120 }),
    (error: { code?: string; lastFailureCode?: string }) => (
      error.code === 'ALL_CHANNELS_FAILED'
      && (error.lastFailureCode === 'SERVER_UNREACHABLE' || error.lastFailureCode === 'CONNECT_TIMEOUT')
    ),
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1_500, `gave up after ${elapsed}ms`)
})

test('Android opens cleartext relay sockets for local addresses', async () => {
  withSilentRelay(relayFrame => assert.equal(relayFrame.type, 'hello'))
  for (const host of ['10.0.2.2', '172.16.1.2', '192.168.1.2', '100.64.1.2', '169.254.1.2', 'localhost', '[::1]', '[fd00::2]']) {
    const server = `ws://${host}:8787/v1/link`
    const count = relays.length
    await assert.rejects(
      openLinkFn({ ...computer, server }, identity, undefined, { handshakeTimeoutMs: 30 }),
      (error: { code?: string; lastFailureCode?: string }) => (
        error.code === 'ALL_CHANNELS_FAILED'
        && (error.lastFailureCode === 'SERVER_UNREACHABLE' || error.lastFailureCode === 'CONNECT_TIMEOUT')
      ),
    )
    assert.equal(relays.length, count + 1)
    assert.equal(relays.at(-1)?.url, server)
  }
})

test('Android requires TLS for nonlocal relay addresses without opening a socket', async () => {
  withSilentRelay()
  const count = relays.length
  for (const address of ['192.168.1.2.example', '172.32.0.2', '100.128.0.2', '169.253.1.2', '[2001:db8::1]', '[fe80::2]', '[febf::2]']) {
    await assert.rejects(
      openLinkFn({ ...computer, server: `ws://${address}/v1/link` }, identity),
      (error: { code?: string; allConfigBlocked?: boolean }) => error.code === 'ANDROID_RELAY_TLS_REQUIRED' && error.allConfigBlocked === true,
    )
  }
  // Embedded credentials are rejected as invalid channel config before opening any socket.
  await assert.rejects(
    openLinkFn({ ...computer, server: 'ws://user@10.0.2.2/v1/link' }, identity),
    (error: { code?: string; allConfigBlocked?: boolean }) => error.code === 'INVALID_CHANNEL_CONFIG' && error.allConfigBlocked === true,
  )
  assert.equal(relays.length, count)
})

test('openLink bounds the encrypted handshake too', async () => {
  withSilentRelay((frame, relay) => {
    if (frame.type === 'hello') {
      relay.reply('hello.ack', {
        protocol: PROTOCOL_VERSION,
        serverVersion: 'test-server',
        connectionSessionId: 'session-1',
        heartbeatIntervalMs: 25_000,
        maxControlFrameBytes: 512 * 1024,
        maxRelayFrameBytes: 1024 * 1024,
        capabilities: ['transport.relay'],
      })
    } else if (frame.type === 'connect.request') {
      relay.reply('connect.accepted', { connectionId: 'connection-1' })
    }
  })
  const started = Date.now()
  await assert.rejects(
    openLinkFn(computer, identity, undefined, { handshakeTimeoutMs: 120 }),
    (error: { code?: string; attempts?: { code?: string; message?: string }[] }) => (
      error.code === 'ALL_CHANNELS_FAILED'
      && Array.isArray(error.attempts)
      && error.attempts.length === 1
      && (error.attempts[0]!.code === 'CONNECT_TIMEOUT' || /secure handshake timed out/.test(error.attempts[0]!.message ?? ''))
    ),
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1_500, `gave up after ${elapsed}ms`)
  // The encrypted handshake step 1 did leave the phone, so the wait was the host, not the Relay.
  assert.ok(relays.at(-1)?.sent.some(frame => JSON.parse(frame).type === 'secure.handshake'))
})
