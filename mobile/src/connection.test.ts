import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, beforeEach, test } from 'node:test'
import { createControlFrame, type RpcClient } from '../../link/src/index.ts'
import type { PhoneIdentity, SavedComputer } from './store.ts'

interface CloudAuthHarness {
  platformOs: 'android' | 'ios'
  canSendCloudToken: boolean
  session: { issuer: string } | null
  loadSessionHook: (() => Promise<{ issuer: string } | null>) | null
  resolveIssuerCalls: { server: string; options?: { bypassCache?: boolean; sessionIssuer?: string; signal?: AbortSignal } }[]
  resolveIssuerHook: ((server: string, options?: { bypassCache?: boolean; sessionIssuer?: string; signal?: AbortSignal }) => Promise<string | null>) | null
  tokenCalls: { issuer: string; forceRefresh?: boolean }[]
  nextTokens: string[]
  invalidatedServers: string[]
  accountAuthErrorCodes: Set<string>
  dshSession: { deviceId: string; identityKey: string; accessToken: string } | null
  dshAccessTokenHook: ((server: string, options?: { forceRefresh?: boolean; signal?: AbortSignal }) => Promise<string | null>) | null
  clearedDshSessions: string[]
  reset(): void
}

const HARNESS_KEY = '__dsbotMobileConnectionTestHarness'

function getHarness(): CloudAuthHarness {
  const existing = (globalThis as Record<string, unknown>)[HARNESS_KEY] as CloudAuthHarness | undefined
  if (existing !== undefined) return existing
  const harness: CloudAuthHarness = {
    platformOs: 'android',
    canSendCloudToken: false,
    session: null,
    loadSessionHook: null,
    resolveIssuerCalls: [],
    resolveIssuerHook: null,
    tokenCalls: [],
    nextTokens: [],
    invalidatedServers: [],
    accountAuthErrorCodes: new Set(['ACCOUNT_AUTH_EXPIRED', 'ACCOUNT_AUTH_REQUIRED']),
    dshSession: null,
    dshAccessTokenHook: null,
    clearedDshSessions: [],
    reset() {
      this.platformOs = 'android'
      this.canSendCloudToken = false
      this.session = null
      this.loadSessionHook = null
      this.resolveIssuerCalls.length = 0
      this.resolveIssuerHook = null
      this.tokenCalls.length = 0
      this.nextTokens.length = 0
      this.invalidatedServers.length = 0
      this.accountAuthErrorCodes = new Set(['ACCOUNT_AUTH_EXPIRED', 'ACCOUNT_AUTH_REQUIRED'])
      this.dshSession = null
      this.dshAccessTokenHook = null
      this.clearedDshSessions.length = 0
    },
  }
  ;(globalThis as Record<string, unknown>)[HARNESS_KEY] = harness
  return harness
}

interface RecordedSocket {
  url: string
  protocols: unknown
  options: unknown
  sent: { type: string; payload?: Record<string, unknown> }[]
  closed: boolean
  reply(type: string, payload: unknown): void
}

class MockRelaySocket implements RecordedSocket {
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  binaryType = 'blob'
  readyState = 0
  closed = false
  readonly sent: { type: string; payload?: Record<string, unknown> }[] = []
  readonly url: string
  readonly protocols: unknown
  readonly options: unknown
  private readonly onFrame: (frame: { type: string; payload?: Record<string, unknown> }, socket: MockRelaySocket) => void

  constructor(
    url: string,
    protocols: unknown,
    options: unknown,
    onFrame: (frame: { type: string; payload?: Record<string, unknown> }, socket: MockRelaySocket) => void,
  ) {
    this.url = url
    this.protocols = protocols
    this.options = options
    this.onFrame = onFrame
    setTimeout(() => {
      if (this.closed) return
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }

  send(raw: string): void {
    const parsed = JSON.parse(raw) as { type: string; payload?: Record<string, unknown> }
    this.sent.push(parsed)
    this.onFrame(parsed, this)
  }

  reply(type: string, payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(createControlFrame(type as never, payload)) })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.onclose?.()
  }
}

let hooks: ReturnType<typeof registerHooks> | undefined
let connection: typeof import('./connection.ts')
const realWebSocket = globalThis.WebSocket
const sockets: MockRelaySocket[] = []

function installMockWebSocket(
  onFrame: (frame: { type: string; payload?: Record<string, unknown> }, socket: MockRelaySocket, index: number) => void = () => {},
): void {
  sockets.length = 0
  ;(globalThis as { WebSocket?: unknown }).WebSocket = class extends MockRelaySocket {
    constructor(url: string, protocols?: unknown, options?: unknown) {
      const idx = sockets.length
      super(url, protocols, options, (frame, sock) => onFrame(frame, sock, idx))
      sockets.push(this)
    }
  } as unknown as typeof WebSocket
}

before(async () => {
  getHarness()
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-native' || specifier === './team/cloud-auth.ts' || specifier === './team/dsh-auth.ts') {
        return { url: `mock:conn:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:conn:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const harness = globalThis['${HARNESS_KEY}']
            export const Platform = {
              get OS() { return harness.platformOs },
              constants: {},
            }
          `,
        }
      }
      if (url === 'mock:conn:./team/dsh-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const harness = globalThis['${HARNESS_KEY}']
            export function isDshComputer(computer) { return computer?.protocol === 'dsh-remote' }
            export async function loadDshSession() { return harness.dshSession }
            export async function resolveDshClientIdentity(_server, identity) { return identity }
            export async function clearDshSession(server) { harness.clearedDshSessions.push(server) }
            export async function getDshAccessToken(server, options) {
              if (harness.dshAccessTokenHook) return harness.dshAccessTokenHook(server, options)
              return harness.dshSession?.accessToken ?? null
            }
            export function getDshSessionEpoch() { return 0 }
          `,
        }
      }
      if (url === 'mock:conn:./team/cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const harness = globalThis['${HARNESS_KEY}']
            export function canSendCloudTokenToRelay() { return harness.canSendCloudToken }
            export async function loadCloudSession() {
              if (harness.loadSessionHook) return harness.loadSessionHook()
              return harness.session
            }
            export async function resolveRelayTokenIssuer(server, options) {
              harness.resolveIssuerCalls.push({ server, options })
              if (harness.resolveIssuerHook) return harness.resolveIssuerHook(server, options)
              return options?.sessionIssuer ?? null
            }
            export async function getCloudAccessToken(options) {
              harness.tokenCalls.push(options)
              return harness.nextTokens.shift() ?? 'token-default'
            }
            export function isAccountAuthError(error) {
              return harness.accountAuthErrorCodes.has(String(error?.code ?? ''))
            }
            export function invalidateRelayAuthInfo(server) {
              harness.invalidatedServers.push(server)
            }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  connection = await import('./connection.ts')
})

beforeEach(() => {
  getHarness().reset()
  sockets.length = 0
  globalThis.WebSocket = realWebSocket
})

after(() => {
  hooks?.deregister()
  globalThis.WebSocket = realWebSocket
  delete (globalThis as Record<string, unknown>)[HARNESS_KEY]
})

const computer: SavedComputer = {
  server: 'wss://relay.example/v1/link',
  hostDeviceId: 'host-1',
  hostKey: 'a'.repeat(43),
  name: 'Desktop',
}

const identity: PhoneIdentity = {
  deviceId: 'phone-1',
  publicKey: 'b'.repeat(43),
  privateKey: 'c'.repeat(43),
  accessToken: 'd'.repeat(43),
}

test('openAndroidRelaySocket strips Origin header to empty string on Android and omits it on iOS', async () => {
  const harness = getHarness()
  installMockWebSocket((frame, sock) => {
    if (frame.type === 'hello') {
      sock.reply('error', { code: 'TEST_STOP', message: 'stop handshake' })
    }
  })

  harness.platformOs = 'android'
  await assert.rejects(connection.openLink(computer, identity), { code: 'TEST_STOP' })
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].protocols, undefined)
  assert.deepEqual(sockets[0].options, { headers: { Origin: '' } })

  harness.platformOs = 'ios'
  installMockWebSocket((frame, sock) => {
    if (frame.type === 'hello') {
      sock.reply('error', { code: 'TEST_STOP', message: 'stop handshake' })
    }
  })
  await assert.rejects(connection.openLink(computer, identity), { code: 'TEST_STOP' })
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].options, undefined)
})

test('openLink rejects malformed or non-WebSocket relay URLs with SERVER_UNREACHABLE', async () => {
  installMockWebSocket()
  for (const badServer of ['not-a-url', 'https://relay.example/v1/link', 'wss://']) {
    await assert.rejects(
      connection.openLink({ ...computer, server: badServer }, identity),
      { code: 'SERVER_UNREACHABLE' },
    )
  }
  assert.equal(sockets.length, 0)
})

test('openLink invalidates relay auth info and retries once with forced token refresh on ACCOUNT_AUTH_EXPIRED', async () => {
  const harness = getHarness()
  harness.canSendCloudToken = true
  harness.session = { issuer: 'https://auth.example' }
  harness.nextTokens = ['expired-token', 'fresh-token']

  installMockWebSocket((frame, sock, index) => {
    if (frame.type === 'hello') {
      if (index === 0) {
        sock.reply('error', { code: 'ACCOUNT_AUTH_EXPIRED', message: 'Token expired' })
      } else {
        sock.reply('error', { code: 'SECOND_ATTEMPT_REACHED', message: 'Reached retry' })
      }
    }
  })

  await assert.rejects(connection.openLink(computer, identity), { code: 'SECOND_ATTEMPT_REACHED' })

  assert.equal(sockets.length, 2)
  assert.deepEqual(harness.invalidatedServers, [computer.server])
  assert.equal(harness.resolveIssuerCalls.length, 2)
  assert.equal(harness.resolveIssuerCalls[0].options?.bypassCache, false)
  assert.equal(harness.resolveIssuerCalls[1].options?.bypassCache, true)
  assert.deepEqual(harness.tokenCalls, [
    { issuer: 'https://auth.example', forceRefresh: false },
    { issuer: 'https://auth.example', forceRefresh: true },
  ])
  assert.equal(sockets[0].sent[0].payload?.accountToken, 'expired-token')
  assert.equal(sockets[1].sent[0].payload?.accountToken, 'fresh-token')
})

test('openLink invalidates relay auth info without retrying on non-expired account auth errors', async () => {
  const harness = getHarness()
  harness.canSendCloudToken = true
  harness.session = { issuer: 'https://auth.example' }
  harness.nextTokens = ['tok-1']

  installMockWebSocket((frame, sock) => {
    if (frame.type === 'hello') {
      sock.reply('error', { code: 'ACCOUNT_AUTH_REQUIRED', message: 'Sign in required' })
    }
  })

  await assert.rejects(connection.openLink(computer, identity), { code: 'ACCOUNT_AUTH_REQUIRED' })
  assert.equal(sockets.length, 1)
  assert.deepEqual(harness.invalidatedServers, [computer.server])
})

test('openLink aborts cleanly before connecting, during auth resolution, and during client.connect()', async () => {
  const harness = getHarness()
  installMockWebSocket()

  // 1. Pre-aborted signal never touches auth or WebSocket.
  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(
    connection.openLink(computer, identity, undefined, { signal: preAborted.signal }),
    { code: 'LINK_ABORTED' },
  )
  assert.equal(sockets.length, 0)

  // 2. Aborted while resolving relay token issuer.
  const duringAuth = new AbortController()
  harness.canSendCloudToken = true
  harness.session = { issuer: 'https://auth.example' }
  harness.resolveIssuerHook = async () => {
    duringAuth.abort()
    return 'https://auth.example'
  }
  await assert.rejects(
    connection.openLink(computer, identity, undefined, { signal: duringAuth.signal }),
    { code: 'LINK_ABORTED' },
  )
  assert.equal(sockets.length, 0)

  // 3. Aborted during client.connect() closes the in-flight socket and does not retry.
  harness.reset()
  const duringConnect = new AbortController()
  installMockWebSocket((frame) => {
    if (frame.type === 'hello') {
      duringConnect.abort()
    }
  })
  await assert.rejects(
    connection.openLink(computer, identity, undefined, { signal: duringConnect.signal }),
    { code: 'LINK_ABORTED' },
  )
  assert.equal(duringConnect.signal.aborted, true)
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].closed, true)
  assert.deepEqual(harness.invalidatedServers, [])

  // 4. Aborted during ACCOUNT_AUTH_EXPIRED retry normalizes to LINK_ABORTED and closes the retry socket.
  harness.reset()
  harness.canSendCloudToken = true
  harness.session = { issuer: 'https://auth.example' }
  harness.nextTokens = ['expired-token', 'fresh-token']
  const duringRetryConnect = new AbortController()
  installMockWebSocket((frame, sock, index) => {
    if (frame.type === 'hello') {
      if (index === 0) {
        sock.reply('error', { code: 'ACCOUNT_AUTH_EXPIRED', message: 'Token expired' })
      } else {
        duringRetryConnect.abort()
      }
    }
  })
  await assert.rejects(
    connection.openLink(computer, identity, undefined, { signal: duringRetryConnect.signal }),
    { code: 'LINK_ABORTED' },
  )
  assert.equal(duringRetryConnect.signal.aborted, true)
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].closed, true)
  assert.deepEqual(harness.invalidatedServers, [computer.server])

  // 5. Aborted during DshRemoteTransport client.connect() normalizes to LINK_ABORTED without clearing the DSH session.
  harness.reset()
  const duringDshConnect = new AbortController()
  const dshComputer: SavedComputer = {
    ...computer,
    protocol: 'dsh-remote',
    server: 'https://dsh.example',
  }
  harness.dshSession = {
    deviceId: identity.deviceId,
    identityKey: identity.publicKey,
    accessToken: 'dsh-token',
  }
  harness.dshAccessTokenHook = async () => {
    duringDshConnect.abort()
    return 'dsh-token'
  }
  await assert.rejects(
    connection.openLink(dshComputer, identity, undefined, { signal: duringDshConnect.signal }),
    { code: 'LINK_ABORTED' },
  )
  assert.equal(duringDshConnect.signal.aborted, true)
  assert.deepEqual(harness.clearedDshSessions, [])
})

test('callBot, callBotBinary, and callBotState unwrap payloads, forward signals, and throw structured errors', async () => {
  const signal = new AbortController().signal
  const rpcCalls: unknown[][] = []
  const rpcBinaryCalls: unknown[][] = []

  const fakeClient = {
    async rpc(...args: unknown[]) {
      rpcCalls.push(args)
      const params = args[1] as { endpoint: string }
      if (params.endpoint === 'ok-bot') return { ok: true, value: { greeting: 'hi' } }
      if (params.endpoint === 'ok-state') return { ok: true, value: { sent: true }, state: { revision: 7, bots: [] } }
      return { ok: false, error: { code: 'bot/not-found', message: 'Bot missing', details: { id: 'b-1' } } }
    },
    async rpcBinary(...args: unknown[]) {
      rpcBinaryCalls.push(args)
      const params = args[1] as { endpoint: string }
      if (params.endpoint === 'ok-bin') {
        return { result: { ok: true, value: { size: 3 } }, binary: new Uint8Array([1, 2, 3]) }
      }
      return { result: { ok: false, error: { code: 'file/too-large', message: 'Too large', details: { max: 10 } } } }
    },
  } as unknown as RpcClient

  const botValue = await connection.callBot<{ greeting: string }>(fakeClient, 'ok-bot', { a: 1 }, signal)
  assert.deepEqual(botValue, { greeting: 'hi' })
  assert.deepEqual(rpcCalls[0], ['bot', { endpoint: 'ok-bot', payload: { a: 1 } }, { signal }])

  await assert.rejects(
    connection.callBot(fakeClient, 'fail-bot'),
    (error: Error & { code?: string; details?: Record<string, unknown> }) => {
      assert.equal(error.message, 'Bot missing')
      assert.equal(error.code, 'bot/not-found')
      assert.deepEqual(error.details, { id: 'b-1' })
      return true
    },
  )

  const upload = new Uint8Array([9, 8])
  const binReply = await connection.callBotBinary<{ size: number }>(fakeClient, 'ok-bin', { name: 'a.bin' }, upload, signal)
  assert.deepEqual(binReply.value, { size: 3 })
  assert.deepEqual(binReply.binary, new Uint8Array([1, 2, 3]))
  assert.deepEqual(rpcBinaryCalls[0], ['bot', { endpoint: 'ok-bin', payload: { name: 'a.bin' } }, upload, { signal }])

  await assert.rejects(
    connection.callBotBinary(fakeClient, 'fail-bin'),
    (error: Error & { code?: string; details?: Record<string, unknown> }) => {
      assert.equal(error.message, 'Too large')
      assert.equal(error.code, 'file/too-large')
      assert.deepEqual(error.details, { max: 10 })
      return true
    },
  )

  const stateReply = await connection.callBotState<{ sent: boolean }>(fakeClient, 'ok-state', { text: 'yo' }, { revision: 6 }, signal)
  assert.deepEqual(stateReply.value, { sent: true })
  assert.equal(stateReply.state?.revision, 7)

  await assert.rejects(
    connection.callBotState(fakeClient, 'fail-state', {}, { revision: 1 }),
    (error: Error & { code?: string; details?: Record<string, unknown> }) => {
      assert.equal(error.message, 'Bot missing')
      assert.equal(error.code, 'bot/not-found')
      return true
    },
  )
})
