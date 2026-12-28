import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import {
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  loadNodeWebRtcRuntime,
  parsePairingUri,
  randomToken,
} from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { fakeContext } from './fake-ctx.js'
import { install as installPhone } from '../src/host/phone.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const server = await startRelayServer({ maxNewDevicesPerHour: 1000 })
after(() => server.close())

const realWebRtc = await loadNodeWebRtcRuntime()

function open(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  return { ctx, rt, call }
}

async function until(read, check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  } while (Date.now() < deadline)
  throw new Error('timed out')
}

function connectClient(offer, { hello = {}, keys = generateKeyPair(), token = randomToken(), p2p } = {}) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(offer.server, {
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: token,
    targetDeviceId: offer.hostDeviceId,
  })
  const secure = new SecureTransport(relay, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, {
    hello,
    handshakeTimeoutMs: 5_000,
    ...(p2p !== undefined ? { p2p } : {}),
  })
  const client = new RpcClient(secure, 10_000)
  return { client, secure, relay, keys, token }
}

test('desktop phone P2P defaults off, validates STUN-only servers, strips phone.p2p remotely, upgrades paired phones over real WebRTC, and refuses browsers', async (t) => {
  assert.ok(realWebRtc !== null, 'expected werift runtime to be available in ds-bot tests')
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-p2p-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => {
    await desk.ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Default: disabled.
  const initial = await desk.call('state', {})
  assert.equal(initial.value.phone.p2p.enabled, false)
  assert.ok(Array.isArray(initial.value.phone.p2p.stunServers))

  // Reject TURN, credentialed URIs, and >4 STUN servers.
  assert.equal((await desk.call('phone-set', { p2p: { stunServers: ['turn:turn.example.com:3478'] } })).error.code, 'bot/invalid')
  assert.equal((await desk.call('phone-set', { p2p: { stunServers: ['turns:turn.example.com:5349'] } })).error.code, 'bot/invalid')
  assert.equal((await desk.call('phone-set', { p2p: { stunServers: ['stun:user:pw@stun.example.com:3478'] } })).error.code, 'bot/invalid')
  assert.equal((await desk.call('phone-set', { p2p: { stunServers: 'stun:a.test,stun:b.test,stun:c.test,stun:d.test,stun:e.test' } })).error.code, 'bot/invalid')

  // Enable P2P with empty STUN list for deterministic local real WebRTC test.
  await desk.call('phone-set', { server: server.url, on: true, p2p: { enabled: true, stunServers: [] } })
  await until(() => desk.call('state', {}), s => s.value.phone.status === 'online')
  const savedJson = JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
  assert.equal(savedJson.p2p.enabled, true)
  assert.deepEqual(savedJson.p2p.stunServers, [])

  // 1. Pair a phone (initial pairing never advertises P2P).
  const pair1 = await desk.call('phone-pair', {})
  const phoneOffer = parsePairingUri(pair1.value.pairing.uri)
  const firstConn = connectClient(phoneOffer, {
    hello: { pairingCode: phoneOffer.code, name: 'Pixel 9' },
    p2p: { enabled: true, runtime: realWebRtc, stunServers: [] },
  })
  t.after(() => firstConn.client.close())
  await firstConn.client.connect()
  assert.equal(firstConn.secure.supportsP2p(), false, 'initial pairing must not negotiate P2P')
  await firstConn.client.close()

  // 2. Reconnect already-paired phone -> upgrades to real WebRTC P2P!
  const secondConn = connectClient(phoneOffer, {
    hello: { name: 'Pixel 9' },
    keys: firstConn.keys,
    token: firstConn.token,
    p2p: { enabled: true, runtime: realWebRtc, stunServers: [] },
  })
  t.after(() => secondConn.client.close())
  await secondConn.client.connect()
  await until(
    () => Promise.resolve(secondConn.client.transportPath()),
    path => path === 'p2p',
    10_000,
  )
  const desktopState = await until(
    () => desk.call('state', {}),
    s => s.value.phone.phones.some(p => p.name === 'Pixel 9' && p.transport === 'p2p'),
    5_000,
  )
  const pairedPhoneId = desktopState.value.phone.phones[0].id

  // Remote state RPC over P2P strips local host `phone.p2p` config.
  const remoteStateReply = await secondConn.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(remoteStateReply.ok, true)
  assert.equal(Object.hasOwn(remoteStateReply.value.phone, 'p2p'), false)

  // 3. Pair a browser and reconnect with forged P2P capability -> host refuses P2P for browsers!
  const pair2 = await desk.call('phone-pair', {})
  const browserOffer = parsePairingUri(pair2.value.pairing.browserUri)
  const browserPairConn = connectClient(browserOffer, { hello: { pairingCode: browserOffer.code, name: 'Chrome' } })
  t.after(() => browserPairConn.client.close())
  await browserPairConn.client.connect()
  await browserPairConn.client.close()

  const browserReconn = connectClient(browserOffer, {
    hello: { name: 'Chrome' },
    keys: browserPairConn.keys,
    token: browserPairConn.token,
    p2p: { enabled: true, runtime: realWebRtc, stunServers: [] },
  })
  t.after(() => browserReconn.client.close())
  await browserReconn.client.connect()
  assert.equal(browserReconn.secure.supportsP2p(), false)
  assert.equal(browserReconn.client.transportPath(), 'relay')
  assert.equal((await browserReconn.client.rpc('bot', { endpoint: 'state', payload: {} })).ok, true)
  await browserReconn.client.close()

  // 4. Revoking the phone immediately drops both P2P and Relay.
  const closed = new Promise(resolve => secondConn.client.onClose(resolve))
  await desk.call('phone-remove', { id: pairedPhoneId })
  await closed
})

test('host without optional WebRTC runtime reports p2p.available=false and degrades cleanly to Relay', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-no-webrtc-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const disposers = []
  const rt = {
    home,
    state: { revision: 1, bots: {}, rooms: {} },
    readOnly: () => undefined,
    load: async () => {},
    feedTap: () => () => {},
    notifyLive: () => {},
    ctx: { effect: (fn) => { disposers.push(fn()) } },
  }
  installPhone(rt, { loadWebRtcRuntimeFn: async () => null })
  rt.phoneServe(async () => ({ ok: true, value: { revision: 1, bots: [] } }))
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
  })

  await rt.phoneEndpoint('phone-set', { server: server.url, on: true, p2p: { enabled: true, stunServers: [] } })
  await until(() => Promise.resolve(rt.phoneView()), view => view.status === 'online' && view.p2p.available === false, 10_000)

  const pair = await rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(pair.pairing.uri)
  const c1 = connectClient(offer, { hello: { pairingCode: offer.code, name: 'Pixel' } })
  t.after(() => c1.client.close())
  await c1.client.connect()
  await c1.client.close()

  const c2 = connectClient(offer, {
    hello: { name: 'Pixel' },
    keys: c1.keys,
    token: c1.token,
    p2p: { enabled: true, runtime: realWebRtc, stunServers: [] },
  })
  t.after(() => c2.client.close())
  await c2.client.connect()
  assert.equal(c2.secure.supportsP2p(), false)
  assert.equal(c2.client.transportPath(), 'relay')
  assert.equal((await c2.client.rpc('bot', { endpoint: 'state', payload: {} })).ok, true)
})

test('phoneView passes phone topic to notifyLive on runtime probe and p2pConfig fails closed to [] on invalid stored stunServers', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-p2p-invalid-stun-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  // Persist corrupted/TURN stunServers directly in phone.json with phone access OFF.
  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    on: false,
    p2p: { enabled: true, stunServers: ['turn:turn.example.com:3478'] },
  }))

  const notifyTopics = []
  const disposers = []
  const rt = {
    home,
    state: { revision: 1, bots: {}, rooms: {} },
    readOnly: () => undefined,
    load: async () => {},
    feedTap: () => () => {},
    notifyLive: (topic) => { notifyTopics.push(topic) },
    ctx: { effect: (fn) => { disposers.push(fn()) } },
  }
  installPhone(rt, { loadWebRtcRuntimeFn: async () => null })
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
  })

  const initialView = rt.phoneView()
  assert.equal(initialView.p2p.enabled, true)
  assert.deepEqual(initialView.p2p.stunServers, [], 'invalid stored stunServers must fail closed to [] instead of contacting default public STUN')

  await until(() => Promise.resolve(rt.phoneView()), v => v.p2p.available === false, 5_000)
  assert.ok(notifyTopics.includes('phone'), `expected phoneView runtime probe to call notifyLive('phone'), got ${JSON.stringify(notifyTopics)}`)
})
