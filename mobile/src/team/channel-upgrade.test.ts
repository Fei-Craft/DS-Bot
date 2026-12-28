import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ClientChannelRegistry,
  type ChannelEndpointDescriptor,
  type ClientChannelDriver,
  type ClientPlatformHooks,
  type NetworkSnapshot,
  type ProbeReachableResult,
  type StoredChannelEntry,
} from '../../../link/src/index.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import {
  createChannelUpgradeCoordinator,
  findUpgradeCandidates,
  FOREGROUND_UPGRADE_HYSTERESIS_MS,
  isProbeApprovedForUpgrade,
  KEEPALIVE_UPGRADE_HYSTERESIS_MS,
  UPGRADE_DEBOUNCE_MS,
  UPGRADE_PROBE_FAILURE_COOLDOWN_MS,
  UPGRADE_PROBE_TIMEOUT_MS,
} from './channel-upgrade.ts'
import { acquireTransferHold, hasActiveTransferHolds } from './transfer-hold.ts'

const IDENTITY: PhoneIdentity = {
  deviceId: 'd-phone',
  publicKey: 'pub-phone',
  privateKey: 'priv-phone',
  accessToken: 'tok-phone',
}

const ANDROID_PLATFORM: ClientPlatformHooks = { os: 'android' }

const WIFI_ONLINE: NetworkSnapshot = {
  known: true,
  online: true,
  hasWifi: true,
  hasEthernet: false,
  hasCellular: false,
  hasVpn: false,
  generation: 1,
}

const WIFI_AND_VPN: NetworkSnapshot = {
  known: true,
  online: true,
  hasWifi: true,
  hasEthernet: false,
  hasCellular: false,
  hasVpn: true,
  generation: 2,
}

const CELLULAR_ONLY: NetworkSnapshot = {
  known: true,
  online: true,
  hasWifi: false,
  hasEthernet: false,
  hasCellular: true,
  hasVpn: false,
  generation: 3,
}

const OFFLINE: NetworkSnapshot = {
  known: true,
  online: false,
  hasWifi: false,
  hasEthernet: false,
  hasCellular: false,
  hasVpn: false,
  generation: 4,
}

function makeChannel(
  id: string,
  priority: number,
  scope: ChannelEndpointDescriptor['scope'],
  url: string,
  overrides: Partial<StoredChannelEntry> = {},
): StoredChannelEntry {
  return {
    id,
    type: `builtin:${id}`,
    label: id,
    priority,
    enabled: true,
    driver: 'ws-link',
    scope,
    dial: { driver: 'ws-link', url },
    source: 'host',
    ...overrides,
  }
}

function makeComputer(channels: StoredChannelEntry[], overrides: Partial<SavedComputer> = {}): SavedComputer {
  return {
    server: 'wss://relay.example.com/v1/link',
    hostDeviceId: 'd-host',
    hostKey: 'pub-host',
    name: 'Studio Mac',
    channels,
    ...overrides,
  }
}

function makeRegistry(
  probeImpl: (desc: ChannelEndpointDescriptor, signal: AbortSignal) => Promise<ProbeReachableResult>,
  extraDrivers: ClientChannelDriver[] = [],
): ClientChannelRegistry {
  const registry = new ClientChannelRegistry()
  registry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android', 'ios', 'web', 'node'],
    validateDescriptor: () => null,
    createTransport: () => { throw new Error('unused in probe tests') },
    probeReachable: (desc, ctx) => probeImpl(desc, ctx.signal),
  })
  for (const extra of extraDrivers) registry.register(extra)
  return registry
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

test('isProbeApprovedForUpgrade requires verified direct-host OR (!authRequired && hostOnline === true) — never loose scope !== wan', () => {
  const lanRelay = makeChannel('lan-relay', 10, 'lan', 'ws://192.168.1.10:8789/v1/link')
  const vpnRelay = makeChannel('vpn-relay', 15, 'vpn', 'ws://100.64.0.5:8789/v1/link', { hostOnline: false })
  const wanOnlineRelay = makeChannel('wan-relay', 20, 'wan', 'wss://relay.example.com/v1/link', { hostOnline: true })
  const wanDirect = makeChannel('cf-tunnel', 25, 'wan', 'wss://dsbot.example.com/v1/link')

  // Rule 1: Verified direct-host passes even without hostOnline metadata.
  assert.equal(
    isProbeApprovedForUpgrade(lanRelay, { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }),
    true,
  )
  assert.equal(
    isProbeApprovedForUpgrade(wanDirect, { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0' }),
    true,
  )

  // Regression for PR 0 #38 P2 #2: self-hosted relay on LAN or VPN IP MUST be rejected when hostOnline !== true.
  assert.equal(
    isProbeApprovedForUpgrade(lanRelay, { reachable: true, kind: 'relay-server', serverVersion: 'ds-bot-relay/1', authRequired: false }),
    false,
  )
  assert.equal(
    isProbeApprovedForUpgrade(vpnRelay, { reachable: true, kind: 'relay-server', serverVersion: 'ds-bot-relay/1', authRequired: false }),
    false,
  )

  // Rule 2: relay-server passes ONLY when hostOnline === true AND !authRequired.
  assert.equal(
    isProbeApprovedForUpgrade(wanOnlineRelay, { reachable: true, kind: 'relay-server', authRequired: false }),
    true,
  )
  assert.equal(
    isProbeApprovedForUpgrade(wanOnlineRelay, { reachable: true, kind: 'relay-server', authRequired: true }),
    false,
  )
  assert.equal(
    isProbeApprovedForUpgrade(lanRelay, { reachable: true, kind: 'direct-host', authRequired: true }),
    false,
  )
  assert.equal(
    isProbeApprovedForUpgrade(wanOnlineRelay, { reachable: false, kind: 'relay-server', authRequired: false }),
    false,
  )
})

test('verified direct-host upgrade fires after 3,000 ms stability debounce and resets debounce on flapping network events', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 })
  const lan = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link')
  const relay = makeChannel('official-relay', 50, 'wan', 'wss://relay.example.com/v1/link')
  const computer = makeComputer([lan, relay])
  const probed: string[] = []
  const upgraded: string[] = []

  const coordinator = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(async desc => {
      probed.push(desc.id)
      return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => relay,
    canUpgradeNow: () => true,
    onUpgrade: ch => { upgraded.push(ch.id) },
  })
  t.after(() => coordinator.dispose())

  // First Wi-Fi event at t=10_000, followed by a second event at t=12_000 (must reset 3s debounce).
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(2_000)
  await flushAsync()
  assert.deepEqual(probed, [])

  coordinator.onNetworkChange({ ...WIFI_ONLINE, generation: 2 })
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS - 1)
  await flushAsync()
  assert.deepEqual(probed, [], 'debounce timer must reset when another network event arrives mid-window')
  assert.deepEqual(upgraded, [])

  t.mock.timers.tick(1)
  await flushAsync()
  assert.deepEqual(probed, ['direct-lan'])
  assert.deepEqual(upgraded, ['direct-lan'])
})

test('rejects kind: relay-server when hostOnline !== true even for scope === lan or vpn (#38 P2 #2 regression)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 20_000 })
  const lanRelay = makeChannel('self-lan-relay', 10, 'lan', 'ws://192.168.1.10:8789/v1/link')
  const vpnRelay = makeChannel('self-vpn-relay', 20, 'vpn', 'ws://100.64.1.5:8789/v1/link', { hostOnline: false })
  const official = makeChannel('official-relay', 50, 'wan', 'wss://relay.example.com/v1/link')
  const computer = makeComputer([lanRelay, vpnRelay, official])
  const probed: string[] = []
  const upgraded: string[] = []

  const coordinator = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(async desc => {
      probed.push(desc.id)
      return { reachable: true, kind: 'relay-server', serverVersion: 'ds-bot-relay/1', authRequired: false }
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => official,
    canUpgradeNow: () => true,
    onUpgrade: ch => { upgraded.push(ch.id) },
  })
  t.after(() => coordinator.dispose())

  coordinator.onNetworkChange(WIFI_AND_VPN)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.deepEqual(probed, ['self-lan-relay', 'self-vpn-relay'])
  assert.deepEqual(upgraded, [], 'LAN/VPN self-hosted relay without hostOnline=true must never trigger disconnect/upgrade')

  // Rejected candidates enter the 5-minute cooldown so immediate network flaps do not re-probe them.
  coordinator.onNetworkChange({ ...WIFI_AND_VPN, generation: 9 })
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(probed.length, 2)
})

test('accepts kind: relay-server when hostOnline === true && !authRequired, and rejects authRequired === true or mid-probe hostOnline flip', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 30_000 })
  let customRelay = makeChannel('custom-relay', 10, 'wan', 'wss://fast-relay.example.com/v1/link', { hostOnline: true })
  const official = makeChannel('official-relay', 50, 'wan', 'wss://relay.example.com/v1/link')
  let authRequired = true
  const upgraded: string[] = []

  const coordinator = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(async () => ({ reachable: true, kind: 'relay-server', authRequired })),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => makeComputer([customRelay, official]),
    getIdentity: () => IDENTITY,
    getActiveChannel: () => official,
    canUpgradeNow: () => true,
    onUpgrade: ch => { upgraded.push(ch.id) },
  })
  t.after(() => coordinator.dispose())

  // 1. authRequired === true must reject even when hostOnline === true.
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(upgraded.length, 0, 'authRequired=true must never trigger upgrade')

  // 2. After clearing cooldowns (or 5m) with authRequired=false, hostOnline flipping false mid-probe cancels cutover.
  coordinator.clearCooldowns()
  authRequired = false
  let pendingResolve!: (res: ProbeReachableResult) => void
  const delayedCoordinator = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(() => new Promise(resolve => { pendingResolve = resolve })),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => makeComputer([customRelay, official]),
    getIdentity: () => IDENTITY,
    getActiveChannel: () => official,
    canUpgradeNow: () => true,
    onUpgrade: ch => { upgraded.push(ch.id) },
  })
  t.after(() => delayedCoordinator.dispose())

  delayedCoordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  customRelay = { ...customRelay, hostOnline: false }
  pendingResolve({ reachable: true, kind: 'relay-server', authRequired: false })
  await flushAsync()
  assert.equal(upgraded.length, 0, 'mid-probe hostOnline -> false transition must prevent cutover')

  // 3. hostOnline === true && !authRequired passes Rule 2 and upgrades.
  customRelay = { ...customRelay, hostOnline: true }
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.deepEqual(upgraded, ['custom-relay'])
})

test('transfer-hold.ts defers upgrade until idle, re-checks network eligibility, and cancels cutover if a new transfer starts during probe', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 40_000 })
  assert.equal(hasActiveTransferHolds(), false, 'transfer holds must start clean')

  const lan = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link')
  const relay = makeChannel('official-relay', 50, 'wan', 'wss://relay.example.com/v1/link')
  const computer = makeComputer([lan, relay])
  let probes = 0
  const upgraded: string[] = []
  let holdProbe = false
  let resolveProbe!: (res: ProbeReachableResult) => void

  const coordinator = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(async () => {
      probes += 1
      if (holdProbe) {
        return await new Promise<ProbeReachableResult>(resolve => { resolveProbe = resolve })
      }
      return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => relay,
    canUpgradeNow: () => true,
    onUpgrade: ch => { upgraded.push(ch.id) },
  })
  t.after(() => coordinator.dispose())

  // Case 1: Transfer active when debounce fires, then network drops Wi-Fi before transfer finishes.
  const release1 = acquireTransferHold()
  t.after(release1)
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(probes, 0, 'must not probe while active transfer hold exists')

  coordinator.onNetworkChange(CELLULAR_ONLY)
  release1()
  await flushAsync()
  assert.equal(probes, 0, 'network became ineligible before transfer finished: must not probe on idle')
  assert.deepEqual(upgraded, [])

  // Case 2: No transfer at debounce, so probe starts; a new transfer starts DURING probe.
  holdProbe = true
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(probes, 1)

  const releaseDuringProbe = acquireTransferHold()
  t.after(releaseDuringProbe)
  resolveProbe({ reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false })
  await flushAsync()
  assert.deepEqual(upgraded, [], 'cutover must be cancelled when a new transfer starts during probe')

  // Once that transfer finishes while STILL on Wi-Fi, coordinator re-verifies eligibility & re-probes fresh, then cuts over.
  holdProbe = false
  releaseDuringProbe()
  await flushAsync()
  assert.equal(probes, 2, 'must re-probe fresh once mid-probe transfer finishes instead of trusting stale probe')
  assert.deepEqual(upgraded, ['direct-lan'])

  // Case 3: Active transfer at debounce while staying on Wi-Fi defers until idle and then upgrades cleanly.
  t.mock.timers.tick(FOREGROUND_UPGRADE_HYSTERESIS_MS)
  const release3 = acquireTransferHold()
  t.after(release3)
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(probes, 2)
  assert.equal(upgraded.length, 1)

  release3()
  await flushAsync()
  assert.equal(probes, 3)
  assert.equal(upgraded.length, 2)
})

test('enforces 60 s foreground hysteresis, 180 s keepalive hysteresis, and 5-minute per-channel probe-failure cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 })
  const lan = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link')
  const vpn = makeChannel('tailscale-direct', 20, 'vpn', 'ws://100.64.0.9:8789/v1/link')
  const relay = makeChannel('official-relay', 50, 'wan', 'wss://relay.example.com/v1/link')
  const computer = makeComputer([lan, vpn, relay])

  // 1. Foreground 60 s hysteresis.
  let fgUpgrades = 0
  let fgProbes = 0
  const fg = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(async () => {
      fgProbes += 1
      return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => relay,
    canUpgradeNow: () => true,
    onUpgrade: () => { fgUpgrades += 1 },
  })
  t.after(() => fg.dispose())

  fg.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(fgUpgrades, 1)

  // 50 s later (< 60 s): blocked by foreground hysteresis.
  t.mock.timers.tick(50_000)
  fg.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(fgProbes, 1)
  assert.equal(fgUpgrades, 1)

  // Past 60 s total since first upgrade: allowed.
  t.mock.timers.tick(7_000)
  fg.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(fgProbes, 2)
  assert.equal(fgUpgrades, 2)

  // 2. Keepalive 180 s hysteresis.
  let bgUpgrades = 0
  let bgProbes = 0
  const bg = createChannelUpgradeCoordinator({
    mode: 'keepalive',
    registry: makeRegistry(async () => {
      bgProbes += 1
      return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => relay,
    canUpgradeNow: () => true,
    onUpgrade: () => { bgUpgrades += 1 },
  })
  t.after(() => bg.dispose())

  bg.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(bgUpgrades, 1)

  // 120 s later (< 180 s): blocked by keepalive hysteresis.
  t.mock.timers.tick(120_000)
  bg.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(bgProbes, 1)
  assert.equal(bgUpgrades, 1)

  // Once full 180 s elapses: allowed.
  t.mock.timers.tick(KEEPALIVE_UPGRADE_HYSTERESIS_MS - 120_000)
  bg.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(bgProbes, 2)
  assert.equal(bgUpgrades, 2)

  // 3. 5-minute (300,000 ms) per-channel failure cooldown with fallthrough to next candidate.
  const probeOrder: string[] = []
  let lanShouldSucceed = false
  let vpnShouldSucceed = false
  const upgradedIds: string[] = []
  const cooldownCoord = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(async desc => {
      probeOrder.push(desc.id)
      if (desc.id === 'direct-lan' && lanShouldSucceed) {
        return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }
      }
      if (desc.id === 'tailscale-direct' && vpnShouldSucceed) {
        return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', authRequired: false }
      }
      return { reachable: false, kind: 'relay-server', code: 'SERVER_UNREACHABLE' }
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => relay,
    canUpgradeNow: () => true,
    onUpgrade: ch => { upgradedIds.push(ch.id) },
  })
  t.after(() => cooldownCoord.dispose())

  // Both direct-lan and tailscale-direct fail -> both enter 5m cooldown.
  cooldownCoord.onNetworkChange(WIFI_AND_VPN)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.deepEqual(probeOrder, ['direct-lan', 'tailscale-direct'])
  assert.deepEqual(upgradedIds, [])

  // 2 minutes later: still within 5m cooldown -> zero probes even if channels recover.
  lanShouldSucceed = true
  t.mock.timers.tick(120_000)
  cooldownCoord.onNetworkChange(WIFI_AND_VPN)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(probeOrder.length, 2, 'candidates in 5m failure cooldown must be skipped')

  // After full 5m (300,000 ms) cooldown expires: direct-lan is probed again and upgrades.
  t.mock.timers.tick(UPGRADE_PROBE_FAILURE_COOLDOWN_MS - 120_000)
  cooldownCoord.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.deepEqual(probeOrder, ['direct-lan', 'tailscale-direct', 'direct-lan'])
  assert.deepEqual(upgradedIds, ['direct-lan'])

  // clearCooldowns() immediately lifts a failed channel's cooldown.
  lanShouldSucceed = false
  vpnShouldSucceed = false
  t.mock.timers.tick(FOREGROUND_UPGRADE_HYSTERESIS_MS)
  cooldownCoord.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  const countAfterFail = probeOrder.length

  lanShouldSucceed = true
  cooldownCoord.clearCooldowns()
  cooldownCoord.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(probeOrder.length, countAfterFail + 1)
  assert.equal(upgradedIds.length, 2)
})

test('probe timeout aborts hung probes via dedicated AbortSignal, and cancelPending/dispose cleanly release all timers, signals, and listeners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 200_000 })
  const lan = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link')
  const relay = makeChannel('official-relay', 50, 'wan', 'wss://relay.example.com/v1/link')
  const computer = makeComputer([lan, relay])
  const signals: AbortSignal[] = []
  let upgrades = 0

  const coordinator = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry((_desc, signal) => {
      signals.push(signal)
      return new Promise<ProbeReachableResult>(resolve => {
        signal.addEventListener('abort', () => {
          resolve({ reachable: false, kind: 'relay-server', code: 'LINK_ABORTED' })
        }, { once: true })
      })
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => relay,
    canUpgradeNow: () => true,
    onUpgrade: () => { upgrades += 1 },
  })

  // 1. Hung probe aborts at UPGRADE_PROBE_TIMEOUT_MS (2,500 ms) and puts candidate on 5m cooldown.
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(signals.length, 1)
  assert.equal(signals[0]!.aborted, false)

  t.mock.timers.tick(UPGRADE_PROBE_TIMEOUT_MS)
  await flushAsync()
  assert.equal(signals[0]!.aborted, true, 'dedicated probe AbortSignal must fire at 2,500 ms timeout')
  assert.equal(upgrades, 0)

  // Candidate entered 5m cooldown after timeout.
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(signals.length, 1)

  // 2. cancelPending() during in-flight probe aborts signal WITHOUT penalizing candidate with 5m cooldown.
  coordinator.clearCooldowns()
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(signals.length, 2)
  assert.equal(signals[1]!.aborted, false)

  coordinator.cancelPending()
  await flushAsync()
  assert.equal(signals[1]!.aborted, true, 'cancelPending() must abort in-flight probe signal immediately')

  // Immediately eligible again (not penalized by external cancellation).
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.equal(signals.length, 3)

  // 3. dispose() cancels active probe and prevents any future debounce/transfer callbacks from firing.
  coordinator.dispose()
  assert.equal(signals[2]!.aborted, true, 'dispose() must abort in-flight probe')
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS + UPGRADE_PROBE_TIMEOUT_MS)
  await flushAsync()
  assert.equal(signals.length, 3)
  assert.equal(upgrades, 0)
})

test('findUpgradeCandidates returns empty when already on index 0, offline, or driver lacks probeReachable', () => {
  const noProbeDriver: ClientChannelDriver = {
    driverId: 'ble-no-probe',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => { throw new Error('unused') },
  }
  const ble = makeChannel('ble-0', 5, 'local-radio', 'ws://unused', {
    driver: 'ble-no-probe',
    dial: { driver: 'ble-no-probe', params: { svc: 'dsbot' } },
  })
  const lan = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link')
  const relay = makeChannel('official-relay', 50, 'wan', 'wss://relay.example.com/v1/link')
  const computer = makeComputer([ble, lan, relay])
  const registry = makeRegistry(async () => ({ reachable: true, kind: 'direct-host' }), [noProbeDriver])

  // Already on index 0 -> empty.
  assert.deepEqual(
    findUpgradeCandidates({ computer, activeChannel: ble, network: WIFI_ONLINE, platform: ANDROID_PLATFORM, registry, nowMs: 1_000 }),
    [],
  )
  // Offline -> empty.
  assert.deepEqual(
    findUpgradeCandidates({ computer, activeChannel: relay, network: OFFLINE, platform: ANDROID_PLATFORM, registry, nowMs: 1_000 }),
    [],
  )
  // On relay with Wi-Fi: skips ble (no probeReachable), includes direct-lan.
  assert.deepEqual(
    findUpgradeCandidates({ computer, activeChannel: relay, network: WIFI_ONLINE, platform: ANDROID_PLATFORM, registry, nowMs: 1_000 }).map(c => c.id),
    ['direct-lan'],
  )
  // On relay with cellular only: direct-lan fails prefilterChannel -> empty.
  assert.deepEqual(
    findUpgradeCandidates({ computer, activeChannel: relay, network: CELLULAR_ONLY, platform: ANDROID_PLATFORM, registry, nowMs: 1_000 }),
    [],
  )
})

test('isProbeApprovedForUpgrade rejects colliding hostDeviceId, hostOnline=false direct-host, relay-typed direct-host banners, and custom kind without hostOnline=true', () => {
  const directLan = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link')
  const offlineDirect = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link', { hostOnline: false })
  const customRelay = makeChannel('custom-relay', 10, 'lan', 'ws://192.168.1.10:8789/v1/link', { type: 'builtin:custom-relay' })
  const nonDirectPlugin = makeChannel('tunnel-1', 10, 'wan', 'wss://tunnel.example/v1/link', { capabilities: { directHost: false } })

  // Colliding RFC1918 DS Bot host with different hostDeviceId must be rejected.
  assert.equal(
    isProbeApprovedForUpgrade(
      directLan,
      { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', hostDeviceId: 'other-host', authRequired: false },
      'd-host',
    ),
    false,
  )
  // Matching hostDeviceId passes.
  assert.equal(
    isProbeApprovedForUpgrade(
      directLan,
      { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', hostDeviceId: 'd-host', authRequired: false },
      'd-host',
    ),
    true,
  )
  // Explicit hostOnline === false rejects even direct-host probes.
  assert.equal(
    isProbeApprovedForUpgrade(offlineDirect, { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0' }, 'd-host'),
    false,
  )
  // Known relay types or capabilities.directHost === false cannot bypass hostOnline === true with a forged direct-host banner.
  assert.equal(
    isProbeApprovedForUpgrade(customRelay, { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0' }, 'd-host'),
    false,
  )
  assert.equal(
    isProbeApprovedForUpgrade(nonDirectPlugin, { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0' }, 'd-host'),
    false,
  )
  // Unrecognized kind: 'custom' requires hostOnline === true.
  assert.equal(
    isProbeApprovedForUpgrade(directLan, { reachable: true, kind: 'custom', authRequired: false }, 'd-host'),
    false,
  )
  assert.equal(
    isProbeApprovedForUpgrade({ ...directLan, hostOnline: true }, { reachable: true, kind: 'custom', authRequired: false }, 'd-host'),
    true,
  )
})

test('recordCutoverOutcome enforces 5-minute cooldown after failed direct-host cutover and onHostChannelOnline clears relay cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 50_000 })
  const lan = makeChannel('direct-lan', 10, 'lan', 'ws://192.168.1.42:8789/v1/link')
  const fastRelay = makeChannel('fast-relay', 20, 'wan', 'wss://fast.example/v1/link', { type: 'builtin:custom-relay', hostOnline: false })
  const official = makeChannel('official-relay', 50, 'wan', 'wss://relay.example/v1/link', { type: 'builtin:official-relay' })
  let computer = makeComputer([lan, fastRelay, official])
  const probed: string[] = []
  const upgraded: string[] = []

  const coordinator = createChannelUpgradeCoordinator({
    mode: 'foreground',
    registry: makeRegistry(async desc => {
      probed.push(desc.id)
      if (desc.id === 'direct-lan') {
        return { reachable: true, kind: 'direct-host', serverVersion: 'ds-bot-direct/0.1.0', hostDeviceId: 'd-host', authRequired: false }
      }
      return { reachable: true, kind: 'relay-server', serverVersion: 'relay/1', authRequired: false }
    }),
    getPlatform: () => ANDROID_PLATFORM,
    getComputer: () => computer,
    getIdentity: () => IDENTITY,
    getActiveChannel: () => official,
    canUpgradeNow: () => true,
    onUpgrade: ch => { upgraded.push(ch.id) },
  })
  t.after(() => coordinator.dispose())

  // 1. Spoofed/failed direct-lan cutover falls back to official-relay -> recordCutoverOutcome puts direct-lan in 5m cooldown.
  coordinator.onNetworkChange(WIFI_ONLINE)
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.deepEqual(upgraded, ['direct-lan'])

  coordinator.recordCutoverOutcome('official-relay', [
    { channelId: 'direct-lan', type: 'builtin:direct-lan', driver: 'ws-link', outcome: 'failed', code: 'PEER_IDENTITY_MISMATCH', durationMs: 25 },
    { channelId: 'official-relay', type: 'builtin:official-relay', driver: 'ws-link', outcome: 'connected', durationMs: 40 },
  ])

  // Even past 60s hysteresis, direct-lan stays in 300s failure cooldown (probing fast-relay instead, which is rejected for hostOnline=false).
  t.mock.timers.tick(FOREGROUND_UPGRADE_HYSTERESIS_MS + 1_000)
  coordinator.onNetworkChange({ ...WIFI_ONLINE, generation: 2 })
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.deepEqual(probed, ['direct-lan', 'fast-relay'], 'failed direct-lan must stay in 5-minute cooldown after hysteresis')
  assert.deepEqual(upgraded, ['direct-lan'])

  // 2. link-channels pushes hostOnline: true for fast-relay and calls onHostChannelOnline -> clears its 5m cooldown immediately!
  computer = makeComputer([lan, { ...fastRelay, hostOnline: true }, official])
  coordinator.onHostChannelOnline('fast-relay')
  coordinator.onNetworkChange({ ...WIFI_ONLINE, generation: 3 })
  t.mock.timers.tick(UPGRADE_DEBOUNCE_MS)
  await flushAsync()
  assert.deepEqual(upgraded, ['direct-lan', 'fast-relay'], 'onHostChannelOnline must clear cooldown so reachable relay upgrades immediately')
})
