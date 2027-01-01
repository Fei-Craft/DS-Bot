import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DeviceRegistry, type PairedDevice } from '../src/pairing.ts'
import { PairingCompatibilityError, pairingUri, parsePairingUri } from '../src/index.ts'
import { generateKeyPair, deviceIdFor } from '../src/keys.ts'

test('browser pairing markers round trip while legacy phone offers remain unmarked', () => {
  const keys = generateKeyPair()
  const offer = { server: 'wss://relay.test/v1/link', hostDeviceId: deviceIdFor(keys.publicKey), hostKey: keys.publicKey, code: 'code', name: 'Computer' }
  assert.deepEqual(parsePairingUri(pairingUri(offer)), offer)
  assert.deepEqual(parsePairingUri(pairingUri({ ...offer, device: 'browser' })), { ...offer, device: 'browser' })
  assert.throws(() => parsePairingUri(pairingUri(offer) + '&device=unknown'))
  const registry = new DeviceRegistry()
  const { code } = registry.openPairing()
  const markedPhone = parsePairingUri(pairingUri({ ...offer, code, device: 'browser' }))
  assert.equal(registry.authorize('device', 'key', { pairingCode: markedPhone.code }), true)
  assert.equal(registry.list()[0].kind, 'phone')
})

test('future pairing versions and protocols have distinct compatibility errors', () => {
  assert.throws(() => parsePairingUri('dsbot://pair?v=2'), { name: 'PairingCompatibilityError', code: 'unsupported-version' })
  assert.throws(() => parsePairingUri('dsbot://pair?v=1&proto=future'), { name: 'PairingCompatibilityError', code: 'unsupported-protocol' })
  for (const uri of ['dsbot://pair', 'dsbot://pair?v=0', 'dsbot://pair?v=2.5', 'https://pair?v=2', 'dsbot://other?v=2']) {
    assert.throws(() => parsePairingUri(uri), { name: 'Error', message: 'This is not a DS Bot pairing code.' })
  }
})

test('optional minimum app versions round trip and compare numeric version components', () => {
  const keys = generateKeyPair()
  const offer = { server: 'wss://relay.test/v1/link', hostDeviceId: deviceIdFor(keys.publicKey), hostKey: keys.publicKey, code: 'code', name: 'Computer' }
  const legacy = pairingUri(offer)
  assert.equal(new URL(legacy).searchParams.has('minv'), false)
  assert.deepEqual(parsePairingUri(legacy, { appVersion: '0.1.0' }), offer)
  assert.deepEqual(parsePairingUri(`${legacy}&minv=invalid`, { appVersion: '0.1.0' }), offer)

  const versioned = { ...offer, minVersion: '0.5.10' }
  const uri = pairingUri(versioned)
  assert.equal(new URL(uri).searchParams.get('minv'), versioned.minVersion)
  assert.deepEqual(parsePairingUri(uri), versioned)
  for (const appVersion of ['0.5.10', '0.5.10-alpha.3', '0.10.0']) {
    assert.deepEqual(parsePairingUri(uri, { appVersion }), versioned)
  }
  assert.throws(() => parsePairingUri(uri, { appVersion: '0.5.9' }),
    error => error instanceof PairingCompatibilityError && error.code === 'app-too-old' && error.minVersion === versioned.minVersion)
})

test('pairing codes assign device kind, not the self-reported device name', () => {
  for (const kind of ['phone', 'browser'] as const) {
    let saved: PairedDevice[] = []
    const registry = new DeviceRegistry([], devices => { saved = devices })
    const { code, browserCode } = registry.openPairing()
    assert.notEqual(code, browserCode)
    assert.equal(registry.authorize('device', 'key', { pairingCode: kind === 'phone' ? code : browserCode, name: kind === 'phone' ? 'Web browser' : 'iPhone' }), true)
    assert.equal(registry.list()[0].kind, kind)
    assert.equal(new DeviceRegistry(saved).list()[0].kind, kind)
    assert.equal(registry.authorize('other', 'other-key', { pairingCode: code }), false)
    assert.equal(registry.authorize('other', 'other-key', { pairingCode: browserCode }), false)
    assert.equal(registry.authorize('device', 'key', { name: 'changed' }), true)
    assert.equal(registry.list()[0].kind, kind)
  }
})

test('legacy devices are phones; invalid and expired codes cannot set a kind', () => {
  let now = 0
  const registry = new DeviceRegistry([{ deviceId: 'legacy', identityKey: 'key', name: '', pairedAt: 0 }], undefined, () => now)
  assert.equal(registry.list()[0].kind, 'phone')
  const { browserCode } = registry.openPairing(10)
  assert.equal(registry.authorize('new', 'key', { pairingCode: 'bad' }), false)
  now = 10
  assert.equal(registry.authorize('new', 'key', { pairingCode: browserCode }), false)
  assert.equal(registry.list().length, 1)
})
