import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { PROTOCOL_VERSION, createControlFrame } from '../../../link/src/frames.ts'
import { deviceIdFor, fromBase64Url, generateKeyPair, toBase64Url } from '../../../link/src/keys.ts'
import { NoiseIkSession, createNoisePrologue } from '../../../link/src/noise.ts'
import { encodeHandshakeHello } from '../../../link/src/pairing.ts'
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
let linkUsesCloudAuthFn: typeof import('../connection.ts').linkUsesCloudAuth
const realWebSocket = globalThis.WebSocket
const relays: SilentRelay[] = []

interface AuthMockState {
  canSendCloudTokenToRelay: (url: string) => boolean
  loadCloudSession: () => Promise<{ issuer: string } | null>
  resolveRelayTokenIssuer: (url: string) => Promise<string | null>
}

const authMock: AuthMockState = {
  canSendCloudTokenToRelay: () => false,
  loadCloudSession: async () => null,
  resolveRelayTokenIssuer: async () => null,
}

before(async () => {
  ;(globalThis as Record<string, unknown>).__openLinkAuthMock = authMock
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-native' || specifier === './team/cloud-auth.ts' || specifier === './team/dsh-auth.ts') {
        return { url: `mock:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react-native') {
        return { format: 'module', shortCircuit: true, source: `export const Platform = { OS: 'android', constants: {} }` }
      }
      if (url === 'mock:./team/cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const canSendCloudTokenToRelay = (...args) => globalThis.__openLinkAuthMock.canSendCloudTokenToRelay(...args)
            export const loadCloudSession = (...args) => globalThis.__openLinkAuthMock.loadCloudSession(...args)
            export const resolveRelayTokenIssuer = (...args) => globalThis.__openLinkAuthMock.resolveRelayTokenIssuer(...args)
            export const getCloudAccessToken = async () => 'tok'
            export const isAccountAuthError = () => false
            export const invalidateRelayAuthInfo = () => {}
          `,
        }
      }
      if (url === 'mock:./team/dsh-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const isDshComputer = (c) => Boolean(c && (c.protocol === 'dsh-remote' || /^https?:\\/\\//i.test(c.server || '')))
            export const loadDshSession = async () => null
            export const getDshSessionEpoch = () => 0
            export const clearDshSession = async () => false
            export const getDshAccessToken = async () => null
            export const resolveDshClientIdentity = async (_s, id) => id
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  const mod = await import('../connection.ts')
  openLinkFn = mod.openLink
  linkUsesCloudAuthFn = mod.linkUsesCloudAuth
})

after(() => {
  for (const relay of relays) relay.close()
  hooks?.deregister()
  delete (globalThis as Record<string, unknown>).__openLinkAuthMock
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
    (error: { code?: string }) => error.code === 'SERVER_UNREACHABLE',
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1_500, `gave up after ${elapsed}ms`)
})

test('Android opens cleartext relay sockets for local addresses', async () => {
  withSilentRelay(relayFrame => assert.equal(relayFrame.type, 'hello'))
  for (const host of ['10.0.2.2', '172.16.1.2', '192.168.1.2', '100.64.1.2', '169.254.1.2', 'localhost', '[::1]', '[fd00::2]']) {
    const server = `ws://${host}:8787/v1/link`
    const count = relays.length
    await assert.rejects(openLinkFn({ ...computer, server }, identity, undefined, { handshakeTimeoutMs: 30 }), { code: 'SERVER_UNREACHABLE' })
    assert.equal(relays.length, count + 1)
    assert.equal(relays.at(-1)?.url, server)
  }
})

test('Android requires TLS for nonlocal relay addresses without opening a socket', async () => {
  withSilentRelay()
  const count = relays.length
  for (const address of ['192.168.1.2.example', '172.32.0.2', '100.128.0.2', '169.253.1.2', '[2001:db8::1]', '[fe80::2]', '[febf::2]', 'user@10.0.2.2']) {
    await assert.rejects(openLinkFn({ ...computer, server: `ws://${address}/v1/link` }, identity), { code: 'ANDROID_RELAY_TLS_REQUIRED' })
  }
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
    /secure handshake timed out/,
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1_500, `gave up after ${elapsed}ms`)
  // The encrypted handshake step 1 did leave the phone, so the wait was the host, not the Relay.
  assert.ok(relays.at(-1)?.sent.some(frame => JSON.parse(frame).type === 'secure.handshake'))
})

test('openLink records linkUsesCloudAuth only after connect succeeds and never clobbers confirmed state on failed dials', async () => {
  const hostKeys = generateKeyPair()
  const phoneKeys = generateKeyPair()
  const phoneIdentity: PhoneIdentity = {
    deviceId: deviceIdFor(phoneKeys.publicKey),
    publicKey: phoneKeys.publicKey,
    privateKey: phoneKeys.privateKey,
    accessToken: 'd'.repeat(43),
  }
  const selfNoAuth: SavedComputer = {
    server: 'wss://selfhosted-off.example.com/v1/link',
    hostDeviceId: deviceIdFor(hostKeys.publicKey),
    hostKey: hostKeys.publicKey,
    name: 'Self Off',
  }
  const selfWithAuth: SavedComputer = {
    server: 'wss://selfhosted-auth.example.com/v1/link',
    hostDeviceId: selfNoAuth.hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Self Auth',
  }

  const withHandshakeRelay = (hostDeviceId: string) => {
    withSilentRelay((frame, relay) => {
      const parsed = frame as { type: string; payload?: Record<string, unknown> }
      if (parsed.type === 'hello') {
        relay.reply('hello.ack', {
          protocol: PROTOCOL_VERSION,
          serverVersion: 'test-server',
          connectionSessionId: 'session-1',
          heartbeatIntervalMs: 25_000,
          maxControlFrameBytes: 512 * 1024,
          maxRelayFrameBytes: 1024 * 1024,
          capabilities: ['transport.relay'],
        })
      } else if (parsed.type === 'connect.request') {
        relay.reply('connect.accepted', { connectionId: 'connection-1' })
      } else if (parsed.type === 'secure.handshake' && parsed.payload?.step === 1) {
        const connectionId = String(parsed.payload.connectionId ?? 'connection-1')
        const responder = new NoiseIkSession({
          role: 'responder',
          localPrivateKey: hostKeys.privateKey,
          localPublicKey: hostKeys.publicKey,
          remotePublicKey: phoneIdentity.publicKey,
          prologue: createNoisePrologue(connectionId, hostDeviceId, phoneIdentity.deviceId),
        })
        responder.readHandshake(fromBase64Url(String(parsed.payload.data)))
        const reply = responder.writeHandshake(encodeHandshakeHello({ name: 'Host' }))
        relay.reply('secure.handshake', { connectionId, targetDeviceId: phoneIdentity.deviceId, step: 2, data: toBase64Url(reply) })
        responder.destroy()
      }
    })
  }

  const prev = { ...authMock }
  try {
    authMock.canSendCloudTokenToRelay = (url) => url.startsWith('wss://')
    authMock.loadCloudSession = async () => ({ issuer: 'https://auth.example.com' })

    // 1. Failed dial before any successful connection must NOT write hostCloudAuth.
    withSilentRelay()
    authMock.resolveRelayTokenIssuer = async () => 'https://auth.example.com'
    await assert.rejects(openLinkFn(selfWithAuth, phoneIdentity, undefined, { handshakeTimeoutMs: 40 }), { code: 'SERVER_UNREACHABLE' })
    assert.equal(linkUsesCloudAuthFn(undefined, selfWithAuth.hostDeviceId, selfWithAuth.server), undefined)

    // 2. Successful connection on self-hosted wss:// where resolveRelayTokenIssuer returns null records false.
    withHandshakeRelay(selfNoAuth.hostDeviceId)
    authMock.resolveRelayTokenIssuer = async () => null
    const clientNoAuth = await openLinkFn(selfNoAuth, phoneIdentity, undefined, { handshakeTimeoutMs: 500 })
    try {
      assert.equal(linkUsesCloudAuthFn(clientNoAuth, selfNoAuth.hostDeviceId, selfNoAuth.server), false)
      assert.equal(linkUsesCloudAuthFn(undefined, selfNoAuth.hostDeviceId, selfNoAuth.server), false)
    } finally {
      await clientNoAuth.close().catch(() => {})
    }

    // 3. Successful connection on self-hosted wss:// with a trusted issuer records true without clobbering the other server URL.
    withHandshakeRelay(selfWithAuth.hostDeviceId)
    authMock.resolveRelayTokenIssuer = async () => 'https://auth.example.com'
    const clientWithAuth = await openLinkFn(selfWithAuth, phoneIdentity, undefined, { handshakeTimeoutMs: 500 })
    try {
      assert.equal(linkUsesCloudAuthFn(clientWithAuth, selfWithAuth.hostDeviceId, selfWithAuth.server), true)
      assert.equal(linkUsesCloudAuthFn(undefined, selfWithAuth.hostDeviceId, selfWithAuth.server), true)
      assert.equal(linkUsesCloudAuthFn(undefined, selfNoAuth.hostDeviceId, selfNoAuth.server), false)
    } finally {
      await clientWithAuth.close().catch(() => {})
    }

    // 4. Subsequent failed dial with session !== null and transient probe failure (resolveRelayTokenIssuer -> null)
    //    must NOT clobber the confirmed `true` for selfWithAuth.
    withSilentRelay()
    authMock.resolveRelayTokenIssuer = async () => null
    await assert.rejects(openLinkFn(selfWithAuth, phoneIdentity, undefined, { handshakeTimeoutMs: 40 }), { code: 'SERVER_UNREACHABLE' })
    assert.equal(linkUsesCloudAuthFn(undefined, selfWithAuth.hostDeviceId, selfWithAuth.server), true)

    // 5. Subsequent failed dial after session becomes null must NOT clobber the confirmed `true`.
    authMock.loadCloudSession = async () => null
    await assert.rejects(openLinkFn(selfWithAuth, phoneIdentity, undefined, { handshakeTimeoutMs: 40 }), { code: 'SERVER_UNREACHABLE' })
    assert.equal(linkUsesCloudAuthFn(undefined, selfWithAuth.hostDeviceId, selfWithAuth.server), true)

    // 6. Unknown server URL for the same hostDeviceId remains undefined.
    assert.equal(linkUsesCloudAuthFn(undefined, selfWithAuth.hostDeviceId, 'wss://other.example.com/v1/link'), undefined)
  } finally {
    Object.assign(authMock, prev)
  }
})

test('openLink requires DSH account sign-in before dialing a dsh-remote computer', async () => {
  await assert.rejects(
    openLinkFn({
      protocol: 'dsh-remote',
      server: 'https://dsh.r2049.cn',
      hostDeviceId: '00000000-0000-8000-8000-000000000001',
      hostKey: computer.hostKey,
      name: 'Studio Mac',
    }, identity),
    (error: { code?: string; dshServer?: string }) => error.code === 'ACCOUNT_AUTH_REQUIRED' && error.dshServer === 'https://dsh.r2049.cn',
  )
})
