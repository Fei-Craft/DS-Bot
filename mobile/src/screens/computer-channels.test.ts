import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import ts from 'typescript'
import {
  CHANNEL_ID_RE,
  ClientChannelRegistry,
  deviceIdFor,
  generateKeyPair,
  isWsLinkDial,
  resolveOrderedChannels,
  validateWsChannelUrl,
  type ChannelEndpointDescriptor,
  type ClientChannelDriver,
  type NetworkSnapshot,
  type ProbeReachableResult,
  type StoredChannelEntry,
} from '../../../link/src/index.ts'
import type { SavedComputer, StoredComputer } from '../store.ts'
import { setLang } from '../ui/i18n.ts'
import {
  addLocalChannel,
  classifyPrefilterSkip,
  classifyProbeResult,
  deleteLocalChannel,
  formatChannelBrief,
  formatChannelSubtitle,
  formatComputerSubtitle,
  isChannelEffectivelyEnabled,
  reorderChannel,
  resolveDisplayChannels,
  runSequentialChannelProbe,
  toggleChannelEnabled,
  validateAndBuildLocalChannel,
  type ChannelMutationContext,
  type ChannelProbeView,
} from './computer-channels-model.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let storeMod: typeof import('../store.ts')
const storageMap = new Map<string, string>()

const phoneKeys = generateKeyPair()
const hostKeys = generateKeyPair()
const identity = {
  deviceId: deviceIdFor(phoneKeys.publicKey),
  publicKey: phoneKeys.publicKey,
  privateKey: phoneKeys.privateKey,
  accessToken: 'tok-phone',
}
const hostDeviceId = deviceIdFor(hostKeys.publicKey)

before(async () => {
  ;(globalThis as any).__chScreenTestMap = storageMap
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './storage') return { url: 'mock:chscreen:storage', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:chscreen:storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1
            export const getItemAsync = async k => globalThis.__chScreenTestMap.get(k) ?? null
            export const setItemAsync = async (k, v) => { globalThis.__chScreenTestMap.set(k, v) }
            export const deleteItemAsync = async k => { globalThis.__chScreenTestMap.delete(k) }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  storeMod = await import('../store.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__chScreenTestMap
  setLang('system')
})

function makeStoredChannel(
  id: string,
  url: string,
  overrides: Partial<StoredChannelEntry> = {},
): StoredChannelEntry {
  return {
    id,
    type: overrides.source === 'local' ? 'local:loopback' : `builtin:${id}`,
    label: id,
    priority: 10,
    enabled: true,
    driver: 'ws-link',
    scope: 'lan',
    dial: { driver: 'ws-link', url },
    capabilities: { binary: true },
    source: 'host',
    ...overrides,
  }
}

const wsValidatorDriver: Pick<ClientChannelDriver, 'validateDescriptor'> = {
  validateDescriptor(desc: ChannelEndpointDescriptor): string | null {
    if (desc.driver !== 'ws-link' || !isWsLinkDial(desc.dial)) {
      return 'Channel descriptor must use the ws-link driver.'
    }
    return validateWsChannelUrl(desc.dial.url)
  },
}

test('formatComputerSubtitle and formatChannelBrief format active channel cleanly in EN and ZH without duplicate scope tags', () => {
  const lanCh = makeStoredChannel('direct-lan', 'ws://192.168.1.42:8789/v1/link', {
    label: 'Local network',
    scope: 'lan',
  })
  const directLanCh = makeStoredChannel('direct-lan-2', 'ws://192.168.1.42:8789/v1/link', {
    label: 'Direct LAN',
    scope: 'lan',
  })

  setLang('en')
  assert.equal(formatChannelBrief(lanCh), 'Local network (LAN)')
  assert.equal(formatChannelBrief(directLanCh), 'Direct LAN')
  assert.equal(
    formatComputerSubtitle({ active: true, online: true, activeChannel: lanCh, fingerprintText: 'F9A1 22BB' }),
    'Connected via Local network (LAN) · F9A1 22BB',
  )
  assert.equal(
    formatComputerSubtitle({ active: true, online: false, activeChannel: lanCh, fingerprintText: 'F9A1 22BB' }),
    'Connecting… · F9A1 22BB',
  )
  assert.equal(
    formatComputerSubtitle({ active: false, online: false, activeChannel: lanCh, fingerprintText: 'F9A1 22BB' }),
    'Not connected · F9A1 22BB',
  )

  setLang('zh')
  assert.equal(formatChannelBrief(lanCh), '本地网络 (局域网)')
  assert.equal(formatChannelBrief(directLanCh), '局域网直连')
  assert.match(
    formatComputerSubtitle({ active: true, online: true, activeChannel: lanCh, fingerprintText: 'F9A1 22BB' }),
    /已通过 本地网络 \(局域网\) 连接 · F9A1 22BB/,
  )
  setLang('system')
})

test('resolveDisplayChannels keeps disabled channels visible while preserving exact resolveOrderedChannels order for enabled channels', () => {
  const computer: SavedComputer = {
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
    channels: [
      makeStoredChannel('official-relay', 'wss://relay.dsbot.app/v1/link', { priority: 50, scope: 'wan', label: 'Official relay' }),
      makeStoredChannel('direct-lan', 'ws://192.168.1.10:8789/v1/link', { priority: 10, scope: 'lan', label: 'Local network', localEnabled: false }),
      makeStoredChannel('tailscale', 'wss://mac.tailnet.ts.net:8443/v1/link', { priority: 20, scope: 'vpn', label: 'Tailscale' }),
      makeStoredChannel('local-loopback', 'ws://127.0.0.1:8789/v1/link', { priority: 5, scope: 'loopback', source: 'local', label: 'ADB USB' }),
    ],
  }

  const displayed = resolveDisplayChannels(computer)
  assert.deepEqual(displayed.map(c => c.id), ['local-loopback', 'direct-lan', 'tailscale', 'official-relay'])
  assert.deepEqual(
    displayed.filter(isChannelEffectivelyEnabled).map(c => c.id),
    resolveOrderedChannels(computer).map(c => c.id),
  )

  const customOrdered: SavedComputer = {
    ...computer,
    localChannelOrder: ['tailscale', 'direct-lan', 'official-relay'],
  }
  const displayedCustom = resolveDisplayChannels(customOrdered)
  assert.deepEqual(displayedCustom.map(c => c.id), ['tailscale', 'direct-lan', 'official-relay', 'local-loopback'])
  assert.deepEqual(
    displayedCustom.filter(isChannelEffectivelyEnabled).map(c => c.id),
    resolveOrderedChannels(customOrdered).map(c => c.id),
  )

  // Unlisted channels with identical priority tie-break local before host (matching link/src/channels.ts).
  const unlistedTieBreak: SavedComputer = {
    ...computer,
    channels: [
      makeStoredChannel('pinned-relay', 'wss://relay.dsbot.app/v1/link', { priority: 50, scope: 'wan' }),
      makeStoredChannel('a-host-ch', 'ws://192.168.1.20:8789/v1/link', { priority: 10, scope: 'lan', source: 'host' }),
      makeStoredChannel('z-local-ch', 'ws://127.0.0.1:8789/v1/link', { priority: 10, scope: 'loopback', source: 'local' }),
    ],
    localChannelOrder: ['pinned-relay'],
  }
  assert.deepEqual(
    resolveDisplayChannels(unlistedTieBreak).map(c => c.id),
    resolveOrderedChannels(unlistedTieBreak).map(c => c.id),
  )
  assert.deepEqual(resolveDisplayChannels(unlistedTieBreak).map(c => c.id), ['pinned-relay', 'z-local-ch', 'a-host-ch'])

  setLang('en')
  assert.match(formatChannelSubtitle(displayed[1]!), /LAN · Host · 192\.168\.1\.10:8789 · Disabled/)
  assert.match(
    formatChannelSubtitle(makeStoredChannel('direct-lan', 'ws://192.168.1.10:8789/v1/link', {
      scope: 'lan',
      lastAttempt: { at: 1000, ok: true, rttMs: 14 },
    })),
    /LAN · Host · 192\.168\.1\.10:8789 · Last connected \(14 ms\)/,
  )
  assert.match(
    formatChannelSubtitle(makeStoredChannel('official-relay', 'wss://relay.dsbot.app/v1/link', {
      scope: 'wan',
      lastAttempt: { at: 1000, ok: false, code: 'HOST_OFFLINE' },
    })),
    /WAN · Host · relay\.dsbot\.app · Host offline/,
  )
  setLang('system')
})

test('classifyProbeResult and classifyPrefilterSkip distinguish Computer reachable vs Relay reachable vs Sign-in required vs Skipped vs Unreachable', () => {
  setLang('en')

  // Direct host probe -> Computer reachable (<rtt> ms)
  const direct = classifyProbeResult('direct-lan', {
    reachable: true,
    kind: 'direct-host',
    rttMs: 12.4,
    serverVersion: 'ds-bot-direct/1',
    authRequired: false,
  })
  assert.equal(direct.status, 'direct-reachable')
  assert.equal(direct.tone, 'ok')
  assert.equal(direct.text, 'Computer reachable (12 ms)')

  // Relay server probe without auth required -> Relay reachable (<rtt> ms)
  const relay = classifyProbeResult('official-relay', {
    reachable: true,
    kind: 'relay-server',
    rttMs: 48,
    serverVersion: 'relay/1',
    authRequired: false,
  })
  assert.equal(relay.status, 'relay-reachable')
  assert.equal(relay.tone, 'ok')
  assert.equal(relay.text, 'Relay reachable (48 ms)')

  // Relay server probe with authRequired=true (even when reachable=true) -> Sign-in required
  const authReq = classifyProbeResult('official-relay', {
    reachable: true,
    kind: 'relay-server',
    rttMs: 30,
    authRequired: true,
    code: 'ACCOUNT_AUTH_REQUIRED',
  })
  assert.equal(authReq.status, 'auth-required')
  assert.equal(authReq.tone, 'warn')
  assert.equal(authReq.text, 'Sign-in required')

  // Unreachable / timeout / TLS required / custom error code
  assert.equal(
    classifyProbeResult('c1', { reachable: false, kind: 'relay-server', code: 'SERVER_UNREACHABLE' }).text,
    'Unreachable',
  )
  assert.equal(
    classifyProbeResult('c2', { reachable: false, kind: 'relay-server', code: 'CONNECT_TIMEOUT' }).text,
    'Timed out',
  )
  assert.equal(
    classifyProbeResult('c3', { reachable: false, kind: 'relay-server', code: 'ANDROID_RELAY_TLS_REQUIRED' }).text,
    'TLS required',
  )
  assert.equal(
    classifyProbeResult('c4', { reachable: false, kind: 'relay-server', code: 'HOST_BUSY' }).text,
    'Unreachable (HOST_BUSY)',
  )

  // Prefilter skips: Cellular & Offline
  const cellularNet: NetworkSnapshot = {
    known: true,
    online: true,
    hasWifi: false,
    hasEthernet: false,
    hasCellular: true,
    hasVpn: false,
  }
  const offlineNet: NetworkSnapshot = {
    known: true,
    online: false,
    hasWifi: false,
    hasEthernet: false,
    hasCellular: false,
    hasVpn: false,
  }
  assert.equal(classifyPrefilterSkip('lan', 'SKIP_NETWORK_SCOPE', 'lan', cellularNet).text, 'Skipped (Cellular)')
  assert.equal(classifyPrefilterSkip('wan', 'NETWORK_OFFLINE', 'wan', offlineNet).text, 'Skipped (Offline)')
  assert.equal(classifyPrefilterSkip('lan', 'WEB_REMOTE_UNSUPPORTED', 'lan', cellularNet).text, 'Skipped (Web unsupported)')

  // Chinese localization check
  setLang('zh')
  assert.equal(classifyProbeResult('direct-lan', { reachable: true, kind: 'direct-host', rttMs: 12 }).text, '电脑可达（12 ms）')
  assert.equal(classifyProbeResult('official-relay', { reachable: true, kind: 'relay-server', rttMs: 48 }).text, '中继可达（48 ms）')
  assert.equal(classifyProbeResult('official-relay', { reachable: true, kind: 'relay-server', authRequired: true }).text, '需要登录')
  assert.equal(classifyPrefilterSkip('lan', 'SKIP_NETWORK_SCOPE', 'lan', cellularNet).text, '已跳过（蜂窝网络）')
  assert.equal(classifyPrefilterSkip('wan', 'NETWORK_OFFLINE', 'wan', offlineNet).text, '已跳过（离线）')
  setLang('system')
})

test('runSequentialChannelProbe uses prefilterChannel + probeReachable sequentially and NEVER calls createTransport', async () => {
  setLang('en')
  const probeCalls: string[] = []
  let createTransportCalls = 0
  const responses: Record<string, ProbeReachableResult> = {
    'local-adb': { reachable: true, kind: 'direct-host', rttMs: 4, authRequired: false },
    'official-relay': { reachable: true, kind: 'relay-server', rttMs: 52, authRequired: false },
    'auth-relay': { reachable: true, kind: 'relay-server', rttMs: 60, authRequired: true, code: 'ACCOUNT_AUTH_REQUIRED' },
  }

  const registry = new ClientChannelRegistry()
  registry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android', 'ios', 'web', 'node'],
    validateDescriptor: wsValidatorDriver.validateDescriptor,
    createTransport() {
      createTransportCalls += 1
      throw new Error('Test order must NEVER call createTransport or send connect.request')
    },
    async probeReachable(desc) {
      probeCalls.push(desc.id)
      return responses[desc.id] ?? { reachable: false, kind: 'relay-server', code: 'SERVER_UNREACHABLE' }
    },
  })

  const channels: StoredChannelEntry[] = [
    makeStoredChannel('local-adb', 'ws://127.0.0.1:8789/v1/link', { scope: 'loopback', source: 'local', priority: 5 }),
    makeStoredChannel('direct-lan', 'ws://192.168.1.42:8789/v1/link', { scope: 'lan', priority: 10 }),
    makeStoredChannel('disabled-ch', 'wss://disabled.example/v1/link', { scope: 'wan', priority: 20, localEnabled: false }),
    makeStoredChannel('official-relay', 'wss://relay.dsbot.app/v1/link', { scope: 'wan', priority: 30 }),
    makeStoredChannel('auth-relay', 'wss://auth.dsbot.app/v1/link', { scope: 'wan', priority: 40 }),
  ]

  const progressLog: ChannelProbeView[] = []
  const cellularNet: NetworkSnapshot = {
    known: true,
    online: true,
    hasWifi: false,
    hasEthernet: false,
    hasCellular: true,
    hasVpn: false,
  }

  const results = await runSequentialChannelProbe({
    channels,
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    registry,
    network: cellularNet,
    platform: { os: 'android' },
    onProgress: view => progressLog.push(view),
  })

  assert.equal(createTransportCalls, 0, 'probe must never call createTransport')
  // direct-lan skipped by Cellular prefilter; disabled-ch skipped as disabled
  assert.deepEqual(probeCalls, ['local-adb', 'official-relay', 'auth-relay'])

  const byId = new Map(results.map(r => [r.channelId, r]))
  assert.equal(byId.get('local-adb')?.text, 'Computer reachable (4 ms)')
  assert.equal(byId.get('direct-lan')?.text, 'Skipped (Cellular)')
  assert.equal(byId.get('disabled-ch')?.text, 'Skipped (Disabled)')
  assert.equal(byId.get('official-relay')?.text, 'Relay reachable (52 ms)')
  assert.equal(byId.get('auth-relay')?.text, 'Sign-in required')
  assert.ok(progressLog.some(p => p.channelId === 'local-adb' && p.status === 'testing'))
  setLang('system')
})

test('validateAndBuildLocalChannel validates loopback/LAN/VPN/WSS endpoints and rejects public cleartext ws:// on Android', () => {
  setLang('en')
  const existing = ['direct-lan', 'official-relay']

  // 1. Valid loopback ADB / Termux / Tier-3B Companion endpoint on Android
  const adb = validateAndBuildLocalChannel(
    { url: 'ws://127.0.0.1:8789/v1/link', label: 'ADB USB' },
    { platformOs: 'android', existingIds: existing, driver: wsValidatorDriver },
  )
  assert.equal(adb.ok, true)
  if (adb.ok) {
    assert.equal(adb.channel.scope, 'loopback')
    assert.equal(adb.channel.label, 'ADB USB')
    assert.equal(adb.channel.driver, 'ws-link')
    assert.match(adb.channel.id, CHANNEL_ID_RE)
    assert.equal(isWsLinkDial(adb.channel.dial) ? adb.channel.dial.url : '', 'ws://127.0.0.1:8789/v1/link')
  }

  // 2. Valid LAN private IPv4 and IPv6 ULA cleartext ws:// on Android
  const lan = validateAndBuildLocalChannel(
    { url: 'ws://192.168.1.42:8789/v1/link' },
    { platformOs: 'android', existingIds: existing, driver: wsValidatorDriver },
  )
  assert.equal(lan.ok, true)
  if (lan.ok) {
    assert.equal(lan.channel.scope, 'lan')
    assert.equal(lan.channel.label, 'Local network')
  }

  const ula = validateAndBuildLocalChannel(
    { url: 'ws://[fd00::1]:8789/v1/link' },
    { platformOs: 'android', existingIds: existing, driver: wsValidatorDriver },
  )
  assert.equal(ula.ok, true)

  const vpn = validateAndBuildLocalChannel(
    { url: 'ws://100.64.1.9:8789/v1/link' },
    { platformOs: 'android', existingIds: existing, driver: wsValidatorDriver },
  )
  assert.equal(vpn.ok, true)
  if (vpn.ok) assert.equal(vpn.channel.scope, 'vpn')

  // 3. Valid public wss:// on Android
  const wss = validateAndBuildLocalChannel(
    { url: 'wss://my-relay.example.com/v1/link', label: 'My Relay' },
    { platformOs: 'android', existingIds: existing, driver: wsValidatorDriver },
  )
  assert.equal(wss.ok, true)
  if (wss.ok) assert.equal(wss.channel.scope, 'wan')

  // 4. Public cleartext ws:// MUST be rejected on Android with ANDROID_RELAY_TLS_REQUIRED
  for (const badAndroidUrl of [
    'ws://relay.example.com/v1/link',
    'ws://8.8.8.8:8789/v1/link',
    'ws://172.32.0.1:8789/v1/link',
    'ws://[2001:db8::1]:8789/v1/link',
  ]) {
    const res = validateAndBuildLocalChannel(
      { url: badAndroidUrl },
      { platformOs: 'android', existingIds: existing, driver: wsValidatorDriver },
    )
    assert.equal(res.ok, false, `Android must reject public cleartext URL: ${badAndroidUrl}`)
    if (!res.ok) {
      assert.equal(res.code, 'ANDROID_RELAY_TLS_REQUIRED')
      assert.match(res.message, /wss:\/\//)
    }
  }

  // 5. Malformed / non-WS / embedded credentials / empty URL rejected on all platforms
  for (const badUrl of [
    '',
    '   ',
    'http://127.0.0.1:8789/v1/link',
    'https://relay.example.com/v1/link',
    'ws://user:pass@127.0.0.1:8789/v1/link',
    'not a url',
  ]) {
    const res = validateAndBuildLocalChannel(
      { url: badUrl },
      { platformOs: 'android', existingIds: existing, driver: wsValidatorDriver },
    )
    assert.equal(res.ok, false, `must reject invalid URL: ${badUrl}`)
    if (!res.ok) assert.equal(res.code, 'INVALID_CHANNEL_CONFIG')
  }

  // 6. Generates unique IDs when local-loopback already exists
  const secondLoopback = validateAndBuildLocalChannel(
    { url: 'ws://127.0.0.1:9999/v1/link' },
    { platformOs: 'android', existingIds: ['local-loopback'], driver: wsValidatorDriver },
  )
  assert.equal(secondLoopback.ok, true)
  if (secondLoopback.ok) {
    assert.equal(secondLoopback.channel.id, 'local-loopback-2')
  }
  setLang('system')
})

test('channel reorder, toggle, add, and remove persist via store.ts and invoke onChannelsMutated + reloadComputers', async () => {
  storageMap.clear()
  await storeMod.addComputer(
    {
      server: 'wss://relay.dsbot.app/v1/link',
      hostDeviceId,
      hostKey: hostKeys.publicKey,
      code: 'c1',
      name: 'Studio Mac',
    },
    [
      {
        id: 'direct-lan',
        type: 'builtin:direct-lan',
        label: 'Local network',
        priority: 10,
        enabled: true,
        driver: 'ws-link',
        scope: 'lan',
        dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' },
        capabilities: { binary: true },
      },
      {
        id: 'official-relay',
        type: 'builtin:official-relay',
        label: 'Official relay',
        priority: 50,
        enabled: true,
        driver: 'ws-link',
        scope: 'wan',
        dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' },
        capabilities: { binary: true },
      },
    ],
    1,
  )

  const mutations: { computer?: SavedComputer; options?: { reconnect?: boolean } }[] = []
  let reloads = 0
  const makeCtx = (activeChannelId: string | null = 'official-relay', activeHostId: string | null = hostDeviceId): ChannelMutationContext => ({
    hostDeviceId,
    activeHostDeviceId: activeHostId,
    activeChannelId,
    store: {
      setLocalChannelOrder: storeMod.setLocalChannelOrder,
      setChannelLocalEnabled: storeMod.setChannelLocalEnabled,
      upsertLocalChannel: storeMod.upsertLocalChannel,
      removeLocalChannel: storeMod.removeLocalChannel,
    },
    onChannelsMutated: (updatedComputer, options) => {
      mutations.push({ computer: updatedComputer, options })
    },
    reloadComputers: () => {
      reloads += 1
    },
  })

  // 1. Add local loopback channel -> persists & calls onChannelsMutated()
  const built = validateAndBuildLocalChannel(
    { url: 'ws://127.0.0.1:8789/v1/link', label: 'ADB USB' },
    { platformOs: 'android', existingIds: ['direct-lan', 'official-relay'], driver: wsValidatorDriver },
  )
  assert.equal(built.ok, true)
  const afterAdd = await addLocalChannel(built.ok ? built.channel : ({} as never), makeCtx())
  assert.ok(afterAdd)
  assert.equal(afterAdd.channels?.some(c => c.id === 'local-loopback' && c.source === 'local'), true)
  assert.equal(mutations.length, 1)
  assert.equal(mutations[0]!.options, undefined)
  assert.equal(reloads, 1)

  // 2. Reorder channels -> persists localChannelOrder & calls onChannelsMutated()
  const currentList = resolveDisplayChannels(afterAdd)
  assert.deepEqual(currentList.map(c => c.id), ['local-loopback', 'direct-lan', 'official-relay'])
  const afterReorder = await reorderChannel(currentList, 0, 1, makeCtx())
  assert.ok(afterReorder)
  assert.deepEqual(afterReorder.localChannelOrder, ['direct-lan', 'local-loopback', 'official-relay'])
  assert.equal(mutations.length, 2)
  assert.equal(reloads, 2)

  // 3. Toggle inactive channel off -> calls onChannelsMutated(updated) without forcing disconnect
  const afterToggleOther = await toggleChannelEnabled('direct-lan', false, makeCtx('official-relay'))
  assert.ok(afterToggleOther)
  assert.equal(afterToggleOther.channels?.find(c => c.id === 'direct-lan')?.localEnabled, false)
  assert.equal(mutations.length, 3)
  assert.equal(mutations[2]!.options, undefined)

  // 4. Toggle currently ACTIVE channel off -> calls onChannelsMutated(updated, { reconnect: true })
  const afterToggleActive = await toggleChannelEnabled('official-relay', false, makeCtx('official-relay'))
  assert.ok(afterToggleActive)
  assert.equal(mutations.length, 4)
  assert.deepEqual(mutations[3]!.options, { reconnect: true })

  // 5. Remove active local channel -> removes from store & calls onChannelsMutated(updated, { reconnect: true })
  const afterRemove = await deleteLocalChannel('local-loopback', makeCtx('local-loopback'))
  assert.ok(afterRemove)
  assert.equal(afterRemove.channels?.some(c => c.id === 'local-loopback'), false)
  assert.equal(mutations.length, 5)
  assert.deepEqual(mutations[4]!.options, { reconnect: true })
  assert.equal(reloads, 5)

  // 6. Mutating a NON-active computer persists to store without calling onChannelsMutated for the active host
  const mutationsBeforeInactive = mutations.length
  const reloadsBeforeInactive = reloads
  const afterInactiveToggle = await toggleChannelEnabled('direct-lan', true, makeCtx('official-relay', 'other-active-host'))
  assert.ok(afterInactiveToggle)
  assert.equal(afterInactiveToggle.channels?.find(c => c.id === 'direct-lan')?.localEnabled, true)
  assert.equal(mutations.length, mutationsBeforeInactive)
  assert.equal(reloads, reloadsBeforeInactive)
})

test('ComputerChannels.tsx adheres strictly to canonical settings primitives, >=44px touch targets, and zero private card shells or stray docks', () => {
  const filePath = new URL('./ComputerChannels.tsx', import.meta.url)
  const text = readFileSync(filePath, 'utf8')
  const source = ts.createSourceFile('ComputerChannels.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

  // Must compose from canonical ui/form.tsx and ui/top-bar.tsx
  assert.match(text, /<Page>/)
  assert.match(text, /<TopBar\b/)
  assert.match(text, /<PageScroll>/)
  assert.match(text, /<Section\b/)
  assert.match(text, /<Row\b/)
  assert.doesNotMatch(text, /(?:Dock|Strip|Banner)\b/)

  // Verify zero structural card shells (borderRadius + borderWidth + padding) and zero sub-44 touch heights
  const shellViolations: string[] = []
  const heightViolations: string[] = []
  const propName = (prop: ts.ObjectLiteralElementLike): string | null => {
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return null
    if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) return prop.name.text
    return null
  }
  const inspect = (node: ts.Node, styleKey = '') => {
    if (ts.isObjectLiteralExpression(node)) {
      const keys = new Set<string>()
      for (const prop of node.properties) {
        const key = propName(prop)
        if (key !== null) keys.add(key)
      }
      const hasPad = keys.has('padding')
        || ((keys.has('paddingHorizontal') || keys.has('paddingLeft') || keys.has('paddingRight'))
          && (keys.has('paddingVertical') || keys.has('paddingTop') || keys.has('paddingBottom')))
      if (keys.has('borderRadius') && keys.has('borderWidth') && hasPad) {
        shellViolations.push(styleKey || '<inline>')
      }
    }
    if (ts.isPropertyAssignment(node)) {
      const key = propName(node)
      if (key !== null && ts.isObjectLiteralExpression(node.initializer)) {
        node.initializer.forEachChild(child => inspect(child, key))
        return
      }
      if ((key === 'minHeight' || key === 'height') && ts.isNumericLiteral(node.initializer)) {
        const val = Number(node.initializer.text)
        if (key === 'minHeight' && val > 0 && val < 44) heightViolations.push(`${styleKey}.minHeight=${val}`)
        if (key === 'height' && val >= 24 && val < 44) heightViolations.push(`${styleKey}.height=${val}`)
      }
    }
    node.forEachChild(child => inspect(child, styleKey))
  }
  inspect(source)
  assert.deepEqual(shellViolations, [], `ComputerChannels.tsx must not define private card shells: ${shellViolations.join(', ')}`)
  assert.deepEqual(heightViolations, [], `ComputerChannels.tsx must not define sub-44 heights: ${heightViolations.join(', ')}`)
})

test('toggleChannelEnabled(false) and deleteLocalChannel force reconnect when activeChannelId is null (dial in flight) and ComputerChannels guards cancel-and-restart probes', async () => {
  storageMap.clear()
  await storeMod.addComputer(
    {
      server: 'wss://relay.dsbot.app/v1/link',
      hostDeviceId,
      hostKey: hostKeys.publicKey,
      code: 'c1',
      name: 'Studio Mac',
    },
    [
      {
        id: 'official-relay',
        type: 'builtin:official-relay',
        label: 'Official relay',
        priority: 50,
        enabled: true,
        driver: 'ws-link',
        scope: 'wan',
        dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' },
        capabilities: { binary: true },
      },
    ],
    1,
  )
  await storeMod.upsertLocalChannel(hostDeviceId, {
    id: 'local-adb',
    type: 'local:loopback',
    label: 'ADB',
    priority: 5,
    enabled: true,
    driver: 'ws-link',
    scope: 'loopback',
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
  })

  const mutations: { computer?: SavedComputer; options?: { reconnect?: boolean } }[] = []
  const offlineCtx: ChannelMutationContext = {
    hostDeviceId,
    activeHostDeviceId: hostDeviceId,
    activeChannelId: null,
    store: {
      setLocalChannelOrder: storeMod.setLocalChannelOrder,
      setChannelLocalEnabled: storeMod.setChannelLocalEnabled,
      upsertLocalChannel: storeMod.upsertLocalChannel,
      removeLocalChannel: storeMod.removeLocalChannel,
    },
    onChannelsMutated: (computer, options) => { mutations.push({ computer, options }) },
  }

  await toggleChannelEnabled('official-relay', false, offlineCtx)
  assert.deepEqual(mutations[0]?.options, { reconnect: true }, 'disabling a channel while dialing (activeChannelId=null) must force reconnect')

  await deleteLocalChannel('local-adb', offlineCtx)
  assert.deepEqual(mutations[1]?.options, { reconnect: true }, 'deleting a local channel while dialing (activeChannelId=null) must force reconnect')

  // Verify ComputerChannels.tsx uses canonical ui/form.tsx + TopBar and guards probe cancel-and-restart races.
  const screenSource = readFileSync(new URL('./ComputerChannels.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(screenSource, /settings-primitives/)
  assert.match(screenSource, /from '\.\.\/ui\/form\.tsx'/)
  assert.match(screenSource, /from '\.\.\/ui\/top-bar\.tsx'/)
  assert.match(screenSource, /probeAbortRef\.current !== controller \|\| controller\.signal\.aborted/)
  assert.match(screenSource, /if \(probeAbortRef\.current === controller\) \{\s*probeAbortRef\.current = null\s*if \(mountedRef\.current\) setTesting\(false\)\s*\}/)
})
