import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceIdFor, generateKeyPair, toBase64Url } from '../src/keys.ts'
import { pairingUri, parsePairingUri, type PairingOffer } from '../src/pairing.ts'

function baseOffer(): PairingOffer {
  const keys = generateKeyPair()
  return {
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId: deviceIdFor(keys.publicKey),
    hostKey: keys.publicKey,
    code: 'code-1234567890abcdef',
    name: 'MacBook',
  }
}

test('v=1 pairingUri without alt remains 100% backward compatible', () => {
  const offer = baseOffer()
  const uri = pairingUri(offer)
  assert.equal(new URL(uri).searchParams.get('v'), '1')
  assert.deepEqual(new URL(uri).searchParams.getAll('alt'), [])
  assert.deepEqual(parsePairingUri(uri), offer)
})

test('v=1 pairingUri encodes up to 2 deduplicated compact alt URLs within 420 ASCII chars and skips alt for browser offers', () => {
  const offer = baseOffer()
  const withAlt: PairingOffer = {
    ...offer,
    alt: [
      offer.server, // duplicate of primary server -> skipped
      'ws://192.168.1.42:8789/v1/link',
      'ws://192.168.1.42:8789/v1/link', // duplicate alt -> skipped
      'wss://mac.tailnet.ts.net:8443/v1/link',
      'wss://third.example/v1/link', // 3rd alt -> capped at 2
    ],
  }
  const uri = pairingUri(withAlt)
  assert.ok(uri.length <= 420, `expected URI <= 420 ASCII chars, got ${uri.length}`)
  const parsed = parsePairingUri(uri)
  assert.deepEqual(parsed.alt, [
    'ws://192.168.1.42:8789/v1/link',
    'wss://mac.tailnet.ts.net:8443/v1/link',
  ])

  // Browser pairing offers NEVER emit alt even if caller passed them.
  const browserUri = pairingUri({ ...withAlt, device: 'browser' })
  assert.deepEqual(new URL(browserUri).searchParams.getAll('alt'), [])
  const parsedBrowser = parsePairingUri(browserUri)
  assert.equal(parsedBrowser.device, 'browser')
  assert.equal(parsedBrowser.alt, undefined)

  // Overly long alt URL that would push total URI > 420 ASCII chars is omitted while shorter alt still fits.
  const longAlt = `wss://${'a'.repeat(260)}.example.com/v1/link`
  const shortAlt = 'ws://10.0.0.5:8789/v1/link'
  const boundedUri = pairingUri({ ...offer, alt: [longAlt, shortAlt] })
  assert.ok(boundedUri.length <= 420, `bounded URI exceeded 420 chars: ${boundedUri.length}`)
  assert.deepEqual(parsePairingUri(boundedUri).alt, [shortAlt])
})

test('v=1 parsePairingUri rejects embedded credentials and non-ws alt schemes', () => {
  const offer = baseOffer()
  const uri = pairingUri(offer)
  assert.throws(() => parsePairingUri(`${uri}&alt=${encodeURIComponent('https://evil.example/v1/link')}`), /invalid Server/)
  assert.throws(() => parsePairingUri(`${uri}&alt=${encodeURIComponent('wss://user:pass@relay.example/v1/link')}`), /invalid Server/)
  assert.throws(
    () => parsePairingUri(pairingUri({ ...offer, server: 'wss://user:pass@relay.example/v1/link' })),
    /invalid Server/,
  )
})

test('v=2 pairingUri and parsePairingUri round-trip compact non-WS and hybrid channel descriptors safely', () => {
  const offer = baseOffer()
  const v2Offer: PairingOffer = {
    ...offer,
    server: '',
    channels: [
      {
        id: 'ble-local',
        type: 'plugin:ble',
        label: 'Bluetooth',
        driver: 'ble-gatt',
        scope: 'local-radio',
        dial: { driver: 'ble-gatt', params: { serviceUuid: '0000dsb0', mtu: 512, fast: true } },
        priority: 10,
      },
      {
        id: 'direct-lan',
        type: 'builtin:direct-lan',
        label: 'LAN',
        driver: 'ws-link',
        scope: 'lan',
        dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' },
        priority: 20,
      },
    ],
  }
  const uri = pairingUri(v2Offer)
  assert.equal(new URL(uri).searchParams.get('v'), '2')
  const parsed = parsePairingUri(uri)
  assert.equal(parsed.server, 'ws://192.168.1.42:8789/v1/link')
  assert.deepEqual(parsed.channels, v2Offer.channels)

  // Pure non-WS v=2 offer parses cleanly with empty server.
  const pureNonWs: PairingOffer = {
    ...offer,
    server: '',
    channels: [v2Offer.channels![0]!],
  }
  const parsedPure = parsePairingUri(pairingUri(pureNonWs))
  assert.equal(parsedPure.server, '')
  assert.deepEqual(parsedPure.channels, pureNonWs.channels)
})

test('v=2 parsePairingUri rejects browser marker, plugin loopback, oversized payloads, and prototype pollution', () => {
  const offer = baseOffer()
  const makeV2 = (payload: unknown, extra = '') => {
    const ch = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))
    const q = new URLSearchParams({
      v: '2',
      ch,
      host: offer.hostDeviceId,
      key: offer.hostKey,
      code: offer.code,
      name: offer.name,
    })
    return `dsbot://pair?${q}${extra}`
  }

  // Browser marker disallowed on v=2.
  assert.throws(
    () => parsePairingUri(makeV2([{ id: 'ble', driver: 'ble-gatt', scope: 'local-radio', dial: { driver: 'ble-gatt', params: {} } }], '&device=browser')),
    /device is invalid/,
  )
  // Plugin loopback disallowed on v=2 (case-insensitive plugin: prefix).
  assert.throws(
    () => parsePairingUri(makeV2([{ id: 'evil', type: 'plugin:evil', driver: 'ws-link', scope: 'lan', dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' } }])),
    /invalid channel descriptors/,
  )
  assert.throws(
    () => parsePairingUri(makeV2([{ id: 'evil-upper', type: 'PLUGIN:evil', driver: 'ws-link', scope: 'loopback', dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' } }])),
    /invalid channel descriptors/,
  )
  assert.throws(
    () => parsePairingUri(makeV2([{ id: 'evil-ws', type: ' plugin:evil', driver: 'ws-link', scope: 'lan', dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' } }])),
    /invalid channel descriptors/,
  )
  // Empty array disallowed.
  assert.throws(() => parsePairingUri(makeV2([])), /invalid channel descriptors/)
  // > 2 KiB ch payload disallowed.
  assert.throws(
    () => parsePairingUri(makeV2([{ id: 'big', driver: 'ble-gatt', scope: 'local-radio', dial: { driver: 'ble-gatt', params: { pad: 'x'.repeat(2100) } } }])),
    /invalid channel descriptors/,
  )
  // Prototype pollution disallowed.
  const rawPolluted = '[{"id":"bad","driver":"ble-gatt","scope":"local-radio","dial":{"driver":"ble-gatt","params":{"__proto__":"pwn"}}}]'
  const pollutedUri = `dsbot://pair?v=2&ch=${toBase64Url(new TextEncoder().encode(rawPolluted))}&host=${encodeURIComponent(offer.hostDeviceId)}&key=${encodeURIComponent(offer.hostKey)}&code=${encodeURIComponent(offer.code)}&name=PC`
  assert.throws(() => parsePairingUri(pollutedUri), /invalid channel descriptors/)
})
