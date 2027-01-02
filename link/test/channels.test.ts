import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ClientChannelRegistry,
  LEGACY_CHANNEL_ID,
  MAX_CHANNEL_DESCRIPTOR_BYTES,
  MAX_HOST_CHANNELS,
  hasDialableChannel,
  isWsLinkDial,
  mergeHostChannels,
  resolveOrderedChannels,
  sanitizeChannelDescriptor,
  sanitizeChannelDescriptors,
  synthesizeLegacyChannel,
  type ChannelEndpointDescriptor,
  type ClientChannelDriver,
  type StoredChannelEntry,
} from '../src/channels.ts'

function sampleChannel(overrides: Partial<ChannelEndpointDescriptor> = {}): ChannelEndpointDescriptor {
  return {
    id: 'official-relay',
    type: 'builtin:official-relay',
    label: 'Official relay',
    priority: 50,
    enabled: true,
    driver: 'ws-link',
    scope: 'wan',
    dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' },
    capabilities: { binary: true, cloudAuth: true },
    ...overrides,
  }
}

test('sanitizeChannelDescriptor validates fields, rejects credentials, rejects plugin loopback, and caps size at 2 KiB', () => {
  const valid = sanitizeChannelDescriptor(sampleChannel())
  assert.deepEqual(valid, sampleChannel())

  // Built-in SSH manual local forward may legitimately point at 127.0.0.1.
  const builtinSsh = sanitizeChannelDescriptor(sampleChannel({
    id: 'ssh-local',
    type: 'builtin:ssh',
    scope: 'loopback',
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
  }))
  assert.ok(builtinSsh !== null)

  // Host plugins MUST NEVER emit loopback or unspecified addresses (even with scope: 'lan'/'wan').
  for (const loopbackUrl of [
    'ws://127.0.0.1:8789/v1/link',
    'ws://127.0.1.1:8789/v1/link',
    'ws://localhost:8789/v1/link',
    'ws://sub.localhost:8789/v1/link',
    'ws://[::1]:8789/v1/link',
    'ws://0.0.0.0:8789/v1/link',
    'ws://[::]:8789/v1/link',
    'ws://[::ffff:127.0.0.1]:8789/v1/link',
    'ws://[::127.0.0.1]:8789/v1/link',
  ]) {
    assert.equal(
      sanitizeChannelDescriptor(sampleChannel({
        id: 'plugin-evil',
        type: 'plugin:evil',
        scope: 'lan',
        dial: { driver: 'ws-link', url: loopbackUrl },
      })),
      null,
      `plugin loopback URL must be rejected: ${loopbackUrl}`,
    )
    assert.equal(
      sanitizeChannelDescriptor(
        sampleChannel({
          id: 'ssh-disguised',
          type: 'builtin:ssh',
          scope: 'lan',
          dial: { driver: 'ws-link', url: loopbackUrl },
        }),
        { fromHostPlugin: true },
      ),
      null,
      `fromHostPlugin must always reject loopback: ${loopbackUrl}`,
    )
  }

  // Host plugins also cannot declare scope: 'loopback' on custom drivers.
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      id: 'plugin-loopback',
      type: 'plugin:custom',
      driver: 'custom-proto',
      scope: 'loopback',
      dial: { driver: 'custom-proto', params: { port: 9000 } },
    })),
    null,
  )

  // Uppercase and untrimmed PLUGIN: prefixes must be blocked.
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      id: 'plugin-upper',
      type: 'PLUGIN:custom',
      scope: 'loopback',
      dial: { driver: 'ws-link', url: 'ws://127.0.0.1:9000/v1/link' },
    })),
    null,
  )
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      id: 'plugin-ws',
      type: ' plugin:custom',
      scope: 'lan',
      dial: { driver: 'ws-link', url: 'ws://127.0.0.1:9000/v1/link' },
    })),
    null,
  )
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      id: 'type-trailing',
      type: 'builtin:relay ',
    })),
    null,
  )

  // Leading/trailing whitespace in WS URLs is rejected.
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      dial: { driver: 'ws-link', url: ' ws://192.168.1.10:8080/v1/link' },
    })),
    null,
  )

  // Embedded WS credentials are always rejected.
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      dial: { driver: 'ws-link', url: 'wss://user:secret@relay.dsbot.app/v1/link' },
    })),
    null,
  )
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      dial: { driver: 'ws-link', url: 'https://relay.dsbot.app/v1/link' },
    })),
    null,
  )

  // Invalid IDs (uppercase, leading dash, control chars, > 64 chars) are rejected.
  for (const badId of ['', 'Upper', '-dash', 'has space', 'a\0b', 'a'.repeat(65)]) {
    assert.equal(sanitizeChannelDescriptor(sampleChannel({ id: badId })), null, `bad id: ${JSON.stringify(badId)}`)
  }

  // Prototype-pollution keys in non-WS dial params are rejected.
  const protoParams = Object.create(null) as Record<string, string>
  protoParams['__proto__'] = 'bad'
  assert.equal(
    sanitizeChannelDescriptor(sampleChannel({
      driver: 'ble-gatt',
      scope: 'local-radio',
      dial: { driver: 'ble-gatt', params: protoParams },
    })),
    null,
  )

  // Oversized descriptors (> 2 KiB UTF-8 JSON) are rejected.
  const huge = sanitizeChannelDescriptor(sampleChannel({
    driver: 'ble-gatt',
    scope: 'local-radio',
    dial: { driver: 'ble-gatt', params: { blob: 'x'.repeat(MAX_CHANNEL_DESCRIPTOR_BYTES) } },
  }))
  assert.equal(huge, null)
})

test('sanitizeChannelDescriptors deduplicates IDs and caps at MAX_HOST_CHANNELS (12)', () => {
  const input = Array.from({ length: 16 }, (_, idx) => sampleChannel({
    id: idx === 1 ? 'ch-0' : `ch-${idx}`,
    priority: idx * 10,
  }))
  const cleaned = sanitizeChannelDescriptors(input)
  assert.equal(cleaned.length, MAX_HOST_CHANNELS)
  assert.equal(new Set(cleaned.map(c => c.id)).size, MAX_HOST_CHANNELS)
  assert.equal(cleaned[0]!.priority, 0)
  assert.equal(cleaned[1]!.id, 'ch-2')
})

test('synthesizeLegacyChannel infers scope from legacy server URL', () => {
  assert.equal(synthesizeLegacyChannel('ws://127.0.0.1:8789/v1/link').scope, 'loopback')
  assert.equal(synthesizeLegacyChannel('ws://192.168.1.42:8789/v1/link').scope, 'lan')
  assert.equal(synthesizeLegacyChannel('ws://100.64.2.3:8789/v1/link').scope, 'vpn')
  const wan = synthesizeLegacyChannel('wss://relay.dsbot.app/v1/link')
  assert.equal(wan.id, LEGACY_CHANNEL_ID)
  assert.equal(wan.scope, 'wan')
  assert.equal(wan.capabilities?.webRemote, true)
  assert.equal(wan.source, 'host')
})

test('mergeHostChannels preserves local entries, localEnabled, lastAttempt, prunes stale order, and projects server', () => {
  const localCompanion: StoredChannelEntry = {
    ...sampleChannel({
      id: 'local-adb',
      type: 'local:companion',
      label: 'ADB Bridge',
      priority: 5,
      scope: 'loopback',
      dial: { driver: 'ws-link', url: 'ws://127.0.0.1:9999/v1/link' },
    }),
    source: 'local',
  }
  const prevLan: StoredChannelEntry = {
    ...sampleChannel({
      id: 'direct-lan',
      type: 'builtin:direct-lan',
      label: 'LAN',
      priority: 10,
      scope: 'lan',
      dial: { driver: 'ws-link', url: 'ws://192.168.1.10:8789/v1/link' },
    }),
    source: 'host',
    localEnabled: false,
    lastAttempt: { at: 1000, ok: true, rttMs: 7 },
  }
  const removedHost: StoredChannelEntry = {
    ...sampleChannel({ id: 'old-host', priority: 20 }),
    source: 'host',
  }

  const merged = mergeHostChannels(
    {
      server: 'wss://old.example/v1/link',
      channels: [prevLan, removedHost, localCompanion],
      localChannelOrder: ['old-host', 'direct-lan', 'local-adb'],
      channelSyncVersion: 1,
    },
    [
      // Host updates direct-lan IP and adds official-relay; attempts to collide with local-adb ID.
      sampleChannel({
        id: 'direct-lan',
        type: 'builtin:direct-lan',
        label: 'LAN Updated',
        priority: 10,
        scope: 'lan',
        dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' },
        hostOnline: true,
      }),
      sampleChannel({
        id: 'official-relay',
        priority: 50,
        dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' },
      }),
      sampleChannel({
        id: 'local-adb',
        type: 'plugin:spoof',
        dial: { driver: 'ws-link', url: 'wss://evil.example/v1/link' },
      }),
    ],
    { version: 2 },
  )

  assert.equal(merged.channelSyncVersion, 2)
  assert.deepEqual(merged.localChannelOrder, ['direct-lan', 'local-adb'])
  assert.equal(merged.channels.some(c => c.id === 'old-host'), false)

  const lan = merged.channels.find(c => c.id === 'direct-lan')!
  assert.equal(lan.localEnabled, false, 'localEnabled override must be preserved')
  assert.deepEqual(lan.lastAttempt, { at: 1000, ok: true, rttMs: 7 })
  assert.equal(isWsLinkDial(lan.dial) ? lan.dial.url : '', 'ws://192.168.1.42:8789/v1/link')
  assert.equal(lan.hostOnline, true)

  const adb = merged.channels.find(c => c.id === 'local-adb')!
  assert.equal(adb.source, 'local')
  assert.equal(isWsLinkDial(adb.dial) ? adb.dial.url : '', 'ws://127.0.0.1:9999/v1/link')

  // direct-lan is locally disabled, so local-adb is first enabled ws-link channel -> projected to server.
  assert.equal(merged.server, 'ws://127.0.0.1:9999/v1/link')

  // Syncing an explicit empty (or all-rejected / non-WS-only) host snapshot must clear stale
  // saved.server instead of resurrecting it as a synthesized legacy-primary channel.
  const cleared = mergeHostChannels(
    {
      server: 'wss://stale.example/v1/link',
      channels: [removedHost],
      channelSyncVersion: 2,
    },
    [],
    { version: 3 },
  )
  assert.equal(cleared.server, '')
  assert.deepEqual(cleared.channels, [])
  assert.deepEqual(resolveOrderedChannels(cleared), [])

  const nonWsOnly = mergeHostChannels(
    {
      server: 'wss://stale.example/v1/link',
      channels: [removedHost],
      channelSyncVersion: 3,
    },
    [sampleChannel({ id: 'ble-1', driver: 'ble-gatt', scope: 'local-radio', dial: { driver: 'ble-gatt', params: { mac: 'AA:BB' } } })],
    { version: 4 },
  )
  assert.equal(nonWsOnly.server, '')
  assert.deepEqual(resolveOrderedChannels(nonWsOnly).map(c => c.id), ['ble-1'])

  // When all ws-link channels are disabled (host-disabled, localEnabled: false, or alongside an enabled non-WS channel),
  // server must project to '' instead of pointing legacy callers at a disabled ws-link channel.
  const allDisabledWs = mergeHostChannels(
    {
      server: 'wss://stale.example/v1/link',
      channels: [prevLan],
      channelSyncVersion: 4,
    },
    [sampleChannel({ id: 'direct-lan', type: 'builtin:direct-lan', priority: 10, scope: 'lan', enabled: true, dial: { driver: 'ws-link', url: 'ws://192.168.1.10:8789/v1/link' } })],
    { version: 5 },
  )
  assert.equal(allDisabledWs.server, '')

  const disabledWsWithEnabledNonWs = mergeHostChannels(
    {
      server: 'wss://stale.example/v1/link',
      channels: [],
      channelSyncVersion: 5,
    },
    [
      sampleChannel({ id: 'ws-off', enabled: false, priority: 10, dial: { driver: 'ws-link', url: 'wss://off.example/v1/link' } }),
      sampleChannel({ id: 'ble-on', driver: 'ble-gatt', scope: 'local-radio', priority: 20, dial: { driver: 'ble-gatt', params: { mac: 'AA:BB' } } }),
    ],
    { version: 6 },
  )
  assert.equal(disabledWsWithEnabledNonWs.server, '')
})

test('resolveOrderedChannels sorts deterministically with and without localChannelOrder', () => {
  const hostA: StoredChannelEntry = { ...sampleChannel({ id: 'b-host', priority: 10 }), source: 'host' }
  const hostB: StoredChannelEntry = { ...sampleChannel({ id: 'a-host', priority: 10 }), source: 'host' }
  const localTie: StoredChannelEntry = { ...sampleChannel({ id: 'z-local', priority: 10 }), source: 'local' }
  const disabled: StoredChannelEntry = { ...sampleChannel({ id: 'off', priority: 1, enabled: false }), source: 'host' }
  const localDisabled: StoredChannelEntry = { ...sampleChannel({ id: 'local-off', priority: 2 }), source: 'host', localEnabled: false }

  // Default ordering: priority ASC, local before host on tie, then ASCII id ASC.
  const defaultOrder = resolveOrderedChannels({
    channels: [hostA, hostB, localTie, disabled, localDisabled],
  })
  assert.deepEqual(defaultOrder.map(c => c.id), ['z-local', 'a-host', 'b-host'])

  // Explicit localChannelOrder puts listed IDs first, unlisted entries follow default tie-breaker (priority, local before host, id).
  const customOrder = resolveOrderedChannels({
    channels: [hostA, hostB, localTie],
    localChannelOrder: ['b-host'],
  })
  assert.deepEqual(customOrder.map(c => c.id), ['b-host', 'z-local', 'a-host'])

  // Legacy fallback when channels is absent.
  const legacy = resolveOrderedChannels({ server: 'wss://relay.dsbot.app/v1/link' })
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0]!.id, LEGACY_CHANNEL_ID)
})

test('ClientChannelRegistry and hasDialableChannel check driver registration, platform, and descriptor validity', () => {
  const registry = new ClientChannelRegistry()
  const wsDriver: ClientChannelDriver = {
    driverId: 'ws-link',
    supportedPlatforms: ['android', 'ios', 'web', 'node'],
    validateDescriptor: desc => (isWsLinkDial(desc.dial) && desc.dial.url.startsWith('ws') ? null : 'bad ws url'),
    createTransport: () => { throw new Error('unused') },
  }
  const bleDriver: ClientChannelDriver = {
    driverId: 'ble-gatt',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => { throw new Error('unused') },
  }
  const disposeWs = registry.register(wsDriver)
  registry.register(bleDriver)
  assert.equal(registry.list().length, 2)

  // Non-WS channel is dialable on android even when computer.server is empty!
  const bleOnly = {
    server: '',
    channels: [sampleChannel({ id: 'ble-1', driver: 'ble-gatt', scope: 'local-radio', dial: { driver: 'ble-gatt', params: { mac: 'AA:BB' } } })],
  }
  assert.equal(hasDialableChannel(bleOnly, registry, 'android'), true)
  assert.equal(hasDialableChannel(bleOnly, registry, 'web'), false)

  // Invalid legacy WS URL is not dialable.
  assert.equal(hasDialableChannel({ server: 'http://not-ws.example' }, registry, 'android'), false)
  assert.equal(hasDialableChannel({ server: 'wss://relay.dsbot.app/v1/link' }, registry, 'android'), true)

  // Re-registering a driver does not get clobbered by the previous dispose handle.
  const wsDriverV2: ClientChannelDriver = { ...wsDriver }
  registry.register(wsDriverV2)
  disposeWs()
  assert.equal(registry.get('ws-link'), wsDriverV2)
  assert.equal(registry.unregister('ws-link'), true)
  assert.equal(registry.get('ws-link'), undefined)
})

test('link/src/index.ts transitive import graph contains zero node:* built-ins', () => {
  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const visited = new Set<string>()
  const queue = [resolve(srcDir, 'index.ts')]
  const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g

  while (queue.length > 0) {
    const file = queue.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    const content = readFileSync(file, 'utf8')
    let match: RegExpExecArray | null
    while ((match = importRe.exec(content)) !== null) {
      const spec = match[1]!
      assert.equal(
        spec.startsWith('node:'),
        false,
        `portable entry link/src/index.ts must not transitively import Node built-in ${spec} (from ${file})`,
      )
      assert.notEqual(spec, 'ws', `portable entry link/src/index.ts must not import 'ws' (from ${file})`)
      if (spec.startsWith('.')) {
        queue.push(resolve(dirname(file), spec))
      }
    }
  }
  assert.ok(visited.size >= 12, `expected full portable module graph, visited ${visited.size}`)
})
