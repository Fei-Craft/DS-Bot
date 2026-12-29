import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import {
  deviceIdFor,
  generateKeyPair,
  isWsLinkDial,
  LEGACY_CHANNEL_ID,
  resolveOrderedChannels,
  type ChannelEndpointDescriptor,
  type PairingOffer,
} from '../../link/src/index.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let storeMod: typeof import('./store.ts')
const storageMap = new Map<string, string>()

before(async () => {
  ;(globalThis as any).__storeTestMap = storageMap
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './storage') return { url: 'mock:store:storage', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:store:storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1
            export const getItemAsync = async k => globalThis.__storeTestMap.get(k) ?? null
            export const setItemAsync = async (k, v) => { globalThis.__storeTestMap.set(k, v) }
            export const deleteItemAsync = async k => { globalThis.__storeTestMap.delete(k) }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  storeMod = await import('./store.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__storeTestMap
})

function resetStorage(): void {
  storageMap.clear()
}

function makeHostChannel(
  id: string,
  url: string,
  priority: number,
  scope: ChannelEndpointDescriptor['scope'] = 'wan',
): ChannelEndpointDescriptor {
  return {
    id,
    type: `builtin:${id}`,
    label: id,
    priority,
    enabled: true,
    driver: 'ws-link',
    scope,
    dial: { driver: 'ws-link', url },
    capabilities: { binary: true },
  }
}

test('migrates legacy single-server dsbot.computer entry cleanly and resolves legacy channel', async () => {
  resetStorage()
  const hostKeys = generateKeyPair()
  const hostDeviceId = deviceIdFor(hostKeys.publicKey)
  storageMap.set('dsbot.computer', JSON.stringify({
    server: 'ws://192.168.1.42:8789/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Legacy Mac',
  }))

  const computer = await storeMod.loadComputer()
  assert.ok(computer)
  assert.equal(computer.hostDeviceId, hostDeviceId)
  assert.equal(computer.server, 'ws://192.168.1.42:8789/v1/link')
  assert.equal(storageMap.has('dsbot.computer'), false, 'legacy key should be deleted after migration')

  const ordered = resolveOrderedChannels(computer)
  assert.equal(ordered.length, 1)
  assert.equal(ordered[0]!.id, LEGACY_CHANNEL_ID)
  assert.equal(ordered[0]!.scope, 'lan')

  // Mutating a legacy single-server entry preserves the legacy server while adding a local channel.
  const updated = await storeMod.upsertLocalChannel(hostDeviceId, {
    id: 'adb-usb',
    type: 'local:loopback',
    label: 'ADB USB',
    priority: 5,
    enabled: true,
    driver: 'ws-link',
    scope: 'loopback',
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
  })
  assert.ok(updated)
  assert.deepEqual(updated.channels?.map(c => c.id), [LEGACY_CHANNEL_ID, 'adb-usb'])
  assert.equal(updated.server, 'ws://192.168.1.42:8789/v1/link', 'legacy priority 0 stays primary ws-link')
})

test('addComputer re-pair with same hostKey preserves local channels, localChannelOrder, and matching host overrides', async () => {
  resetStorage()
  const hostKeys = generateKeyPair()
  const hostDeviceId = deviceIdFor(hostKeys.publicKey)
  const offer1: PairingOffer = {
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    code: 'c1',
    name: 'Studio Mac',
  }
  const initialHostChannels = [
    makeHostChannel('direct-lan', 'ws://192.168.1.10:8789/v1/link', 10, 'lan'),
    makeHostChannel('official-relay', 'wss://relay.dsbot.app/v1/link', 50, 'wan'),
  ]
  await storeMod.addComputer(offer1, initialHostChannels, 3)

  // Add a local ADB channel, disable official-relay locally, record an attempt & lastGood, and customize order.
  await storeMod.upsertLocalChannel(hostDeviceId, {
    id: 'adb-usb',
    type: 'local:loopback',
    label: 'ADB USB',
    priority: 1,
    enabled: true,
    driver: 'ws-link',
    scope: 'loopback',
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
  })
  await storeMod.setChannelLocalEnabled(hostDeviceId, 'official-relay', false)
  await storeMod.setLocalChannelOrder(hostDeviceId, ['adb-usb', 'direct-lan', 'official-relay'])
  await storeMod.recordChannelAttempt(hostDeviceId, 'direct-lan', { at: 1000, ok: true, rttMs: 12 })
  await storeMod.recordLastGoodChannel(hostDeviceId, 'direct-lan', 1000)

  // Re-pair same computer (same hostKey) with updated host channels (IP changed + tailscale added).
  const offer2: PairingOffer = {
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    code: 'c2',
    name: 'Studio Mac Renamed',
  }
  const refreshedHostChannels = [
    makeHostChannel('direct-lan', 'ws://192.168.1.99:8789/v1/link', 10, 'lan'),
    makeHostChannel('tailscale', 'wss://mac.tailnet.ts.net:8443/v1/link', 20, 'wan'),
    makeHostChannel('official-relay', 'wss://relay.dsbot.app/v1/link', 50, 'wan'),
  ]
  const repaired = await storeMod.addComputer(offer2, refreshedHostChannels, 5)

  assert.equal(repaired.name, 'Studio Mac Renamed')
  assert.equal(repaired.channelSyncVersion, 5)
  assert.deepEqual(repaired.localChannelOrder, ['adb-usb', 'direct-lan', 'official-relay'])
  assert.deepEqual(repaired.lastGoodChannel, { id: 'direct-lan', at: 1000 })

  const localCh = repaired.channels?.find(c => c.id === 'adb-usb')
  assert.equal(localCh?.source, 'local')
  const lanCh = repaired.channels?.find(c => c.id === 'direct-lan')
  assert.equal(lanCh && isWsLinkDial(lanCh.dial) ? lanCh.dial.url : '', 'ws://192.168.1.99:8789/v1/link')
  assert.deepEqual(lanCh?.lastAttempt, { at: 1000, ok: true, rttMs: 12 })
  const relayCh = repaired.channels?.find(c => c.id === 'official-relay')
  assert.equal(relayCh?.localEnabled, false, 'localEnabled override on matching host channel must survive re-pair')
  assert.equal(repaired.server, 'ws://127.0.0.1:8789/v1/link', 'server mirrors highest-priority enabled ws-link')
})

test('addComputer re-pair after hostKey rotation preserves local channels but resets channelSyncVersion=0 and lastGoodChannel=undefined', async () => {
  resetStorage()
  const hostKeys1 = generateKeyPair()
  const hostKeys2 = generateKeyPair()
  const hostDeviceId = deviceIdFor(hostKeys1.publicKey)

  await storeMod.addComputer(
    {
      server: 'wss://relay.dsbot.app/v1/link',
      hostDeviceId,
      hostKey: hostKeys1.publicKey,
      code: 'c1',
      name: 'Studio Mac',
    },
    [
      makeHostChannel('direct-lan', 'ws://192.168.1.10:8789/v1/link', 10, 'lan'),
      makeHostChannel('official-relay', 'wss://relay.dsbot.app/v1/link', 50, 'wan'),
    ],
    9,
  )
  await storeMod.upsertLocalChannel(hostDeviceId, {
    id: 'companion-bridge',
    type: 'local:loopback',
    label: 'Companion',
    priority: 5,
    enabled: true,
    driver: 'ws-link',
    scope: 'loopback',
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:9999/v1/link' },
  })
  await storeMod.setChannelLocalEnabled(hostDeviceId, 'official-relay', false)
  await storeMod.recordLastGoodChannel(hostDeviceId, 'direct-lan', 5_000)

  // Re-pair same hostDeviceId with a rotated hostKey.
  const rotated = await storeMod.addComputer(
    {
      server: 'wss://relay.dsbot.app/v1/link',
      hostDeviceId,
      hostKey: hostKeys2.publicKey,
      code: 'c2',
      name: 'Studio Mac Reinstalled',
    },
    [makeHostChannel('official-relay', 'wss://relay.dsbot.app/v1/link', 50, 'wan')],
  )

  assert.equal(rotated.hostKey, hostKeys2.publicKey)
  assert.equal(rotated.channelSyncVersion, 0, 'key rotation must reset channelSyncVersion to 0')
  assert.equal(rotated.lastGoodChannel, undefined, 'key rotation must clear lastGoodChannel')
  const localCh = rotated.channels?.find(c => c.id === 'companion-bridge')
  assert.equal(localCh?.source, 'local', 'local channels must be preserved across host key rotation')
  const relayCh = rotated.channels?.find(c => c.id === 'official-relay')
  assert.equal(relayCh?.localEnabled, undefined, 'old host overrides must not leak across key rotation')
})

test('store helpers merge host channels, record attempts/lastGood, reorder, toggle, and manage local channels', async () => {
  resetStorage()
  const hostKeys = generateKeyPair()
  const hostDeviceId = deviceIdFor(hostKeys.publicKey)
  await storeMod.addComputer(
    {
      server: 'wss://relay.dsbot.app/v1/link',
      hostDeviceId,
      hostKey: hostKeys.publicKey,
      code: 'c1',
      name: 'Mac',
    },
    [makeHostChannel('official-relay', 'wss://relay.dsbot.app/v1/link', 50, 'wan')],
    2,
  )

  // Reject stale lower-version sync.
  const stale = await storeMod.mergeAndSaveHostChannels(
    hostDeviceId,
    [makeHostChannel('direct-lan', 'ws://192.168.1.5:8789/v1/link', 10, 'lan')],
    1,
  )
  assert.equal(stale?.channelSyncVersion, 2)
  assert.deepEqual(stale?.channels?.map(c => c.id), ['official-relay'])

  // Accept newer version sync.
  const synced = await storeMod.mergeAndSaveHostChannels(
    hostDeviceId,
    [
      makeHostChannel('direct-lan', 'ws://192.168.1.5:8789/v1/link', 10, 'lan'),
      makeHostChannel('official-relay', 'wss://relay.dsbot.app/v1/link', 50, 'wan'),
    ],
    4,
  )
  assert.equal(synced?.channelSyncVersion, 4)
  assert.equal(synced?.server, 'ws://192.168.1.5:8789/v1/link')

  // Local channel cannot collide with host channel ID or carry invalid descriptors.
  await assert.rejects(
    storeMod.upsertLocalChannel(hostDeviceId, {
      id: 'direct-lan',
      type: 'local:lan',
      label: 'Conflict',
      priority: 1,
      enabled: true,
      driver: 'ws-link',
      scope: 'lan',
      dial: { driver: 'ws-link', url: 'ws://192.168.1.6:8789/v1/link' },
    }),
    { code: 'CHANNEL_ID_CONFLICT' },
  )
  await assert.rejects(
    storeMod.upsertLocalChannel(hostDeviceId, {
      id: 'bad url!',
      type: 'local:lan',
      label: 'Bad',
      priority: 1,
      enabled: true,
      driver: 'ws-link',
      scope: 'lan',
      dial: { driver: 'ws-link', url: 'http://not-ws.example' },
    }),
    { code: 'INVALID_CHANNEL_CONFIG' },
  )

  // Upsert local channel, reorder, record attempt + lastGood, then remove local channel.
  await storeMod.upsertLocalChannel(hostDeviceId, {
    id: 'local-adb',
    type: 'local:loopback',
    label: 'ADB',
    priority: 1,
    enabled: true,
    driver: 'ws-link',
    scope: 'loopback',
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
  })
  const reordered = await storeMod.setLocalChannelOrder(hostDeviceId, ['official-relay', 'local-adb', 'nonexistent'])
  assert.deepEqual(reordered?.localChannelOrder, ['official-relay', 'local-adb'])
  assert.equal(reordered?.server, 'wss://relay.dsbot.app/v1/link')

  const disabled = await storeMod.setChannelLocalEnabled(hostDeviceId, 'official-relay', false)
  assert.equal(disabled?.server, 'ws://127.0.0.1:8789/v1/link', 'disabling top channel re-projects server to next enabled ws-link')

  await storeMod.recordLastGoodChannel(hostDeviceId, 'local-adb', 9999)
  // Removing a host channel via removeLocalChannel is a no-op.
  const noOp = await storeMod.removeLocalChannel(hostDeviceId, 'direct-lan')
  assert.equal(noOp?.channels?.some(c => c.id === 'direct-lan'), true)

  const removed = await storeMod.removeLocalChannel(hostDeviceId, 'local-adb')
  assert.equal(removed?.channels?.some(c => c.id === 'local-adb'), false)
  assert.equal(removed?.lastGoodChannel, undefined, 'removing lastGood local channel clears lastGoodChannel')
  assert.deepEqual(removed?.localChannelOrder, ['official-relay'])
  assert.equal(removed?.server, 'ws://192.168.1.5:8789/v1/link')
})

test('removeLocalChannel deleting the last local ws-link channel clears server and does not resurrect legacy-primary', async () => {
  resetStorage()
  const hostKeys = generateKeyPair()
  const hostDeviceId = deviceIdFor(hostKeys.publicKey)
  await storeMod.addComputer({
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    code: 'c1',
    name: 'No-WS Host',
  })
  // Host syncs an empty channel list (e.g. all host channels disabled/removed).
  const emptySynced = await storeMod.mergeAndSaveHostChannels(hostDeviceId, [], 2)
  assert.equal(emptySynced?.server, '')
  assert.deepEqual(emptySynced?.channels, [])

  // Add a local ws-link channel, then remove it: server must return to '' and not resurrect legacy-primary.
  const added = await storeMod.upsertLocalChannel(hostDeviceId, {
    id: 'local-adb',
    type: 'local:loopback',
    label: 'ADB',
    priority: 1,
    enabled: true,
    driver: 'ws-link',
    scope: 'loopback',
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
  })
  assert.equal(added?.server, 'ws://127.0.0.1:8789/v1/link')

  const removed = await storeMod.removeLocalChannel(hostDeviceId, 'local-adb')
  assert.deepEqual(removed?.channels, [])
  assert.equal(removed?.server, '', 'removing the last local ws-link channel must clear computer.server')
  assert.deepEqual(resolveOrderedChannels(removed!), [], 'deleted local channel must never resurrect as legacy-primary')
})

test('addComputer re-pair with same hostKey and timed-out link-channels preserves existing synced host channels and local preferences', async () => {
  resetStorage()
  const hostKeys = generateKeyPair()
  const hostDeviceId = deviceIdFor(hostKeys.publicKey)
  const offer: PairingOffer = {
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    code: 'c1',
    name: 'Studio Mac',
  }
  await storeMod.addComputer(
    offer,
    [
      makeHostChannel('direct-lan', 'ws://192.168.1.10:8789/v1/link', 10, 'lan'),
      makeHostChannel('official-relay', 'wss://relay.dsbot.app/v1/link', 50, 'wan'),
    ],
    3,
  )
  await storeMod.setChannelLocalEnabled(hostDeviceId, 'official-relay', false)
  await storeMod.setLocalChannelOrder(hostDeviceId, ['direct-lan', 'official-relay'])
  await storeMod.recordChannelAttempt(hostDeviceId, 'direct-lan', { at: 2000, ok: true, rttMs: 9 })
  await storeMod.recordLastGoodChannel(hostDeviceId, 'direct-lan', 2000)

  // Re-pair same hostKey via v=1 QR while post-pair link-channels RPC times out (syncedChannels = undefined).
  const repaired = await storeMod.addComputer({ ...offer, code: 'c2', name: 'Studio Mac Updated' }, undefined, undefined)
  assert.equal(repaired.name, 'Studio Mac Updated')
  assert.equal(repaired.channelSyncVersion, 3)
  assert.deepEqual(repaired.channels?.map(c => c.id), ['direct-lan', 'official-relay'])
  assert.deepEqual(repaired.localChannelOrder, ['direct-lan', 'official-relay'])
  assert.deepEqual(repaired.lastGoodChannel, { id: 'direct-lan', at: 2000 })
  assert.equal(repaired.channels?.find(c => c.id === 'official-relay')?.localEnabled, false)
  assert.deepEqual(repaired.channels?.find(c => c.id === 'direct-lan')?.lastAttempt, { at: 2000, ok: true, rttMs: 9 })
})
