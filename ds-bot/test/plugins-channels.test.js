import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  apply,
  createRuntime,
  defineChannelPreset,
  defineLinkChannelPlugin,
} from '../index.js'
import {
  PLUGIN_CATEGORIES,
  defineChannelPreset as sdkDefineChannelPreset,
  defineLinkChannelPlugin as sdkDefineLinkChannelPlugin,
} from '../src/host/plugins/sdk.js'
import { parsePluginRegistry } from '../src/host/plugins/catalog.js'
import {
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  parsePairingUri,
  randomToken,
} from '../link.js'
import {
  channelSecretKey,
  createPresetChannelProvider,
  renderPresetUrl,
} from '../src/host/phone-channels/index.js'
import { startRelayServer } from '../../link/server/server.ts'
import { fakeContext } from './fake-ctx.js'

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

async function until(read, check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let last
  do {
    last = await read()
    if (check(last)) return last
    await new Promise(resolve => setTimeout(resolve, 25))
  } while (Date.now() < deadline)
  throw new Error(`timed out waiting for condition; last=${JSON.stringify(last)}`)
}

function connectClient(url, hostDeviceId, hostKey, hello = {}, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(url, {
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: token,
    targetDeviceId: hostDeviceId,
  })
  const secure = new SecureTransport(relay, self, { deviceId: hostDeviceId, identityKey: hostKey }, {
    hello,
    handshakeTimeoutMs: 4_000,
  })
  const client = new RpcClient(secure, 5_000)
  return { client, keys, token, deviceId: self.deviceId }
}

function createCordisHost({ state = TEAM, config = {}, phoneJson } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-plugin-ch-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  if (phoneJson) writeFileSync(join(home, 'phone.json'), JSON.stringify(phoneJson))

  const fake = fakeContext()
  fake.workspaceRegistry = { get: () => undefined, list: () => [] }
  let route = null
  const origRegister = fake.connection.fetch.register
  fake.connection.fetch.register = (r) => {
    route = r
    return origRegister(r)
  }

  const root = new Context()
  for (const key of ['connection', 'tools', 'systemPrompt', 'llm', 'logger', 'workspaceRegistry']) {
    if (fake[key]) root.provide(key, fake[key])
  }

  const rt = apply(root, {
    home,
    github: false,
    browserExecutablePath: process.execPath,
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    ...config,
  })

  const call = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  const phoneState = async () => (await call('state')).value.phone

  const stop = async () => {
    await root.fiber.dispose()
    await fake.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return { root, rt, call, phoneState, stop, home }
}

function makeDummyProvider(overrides = {}) {
  return {
    type: 'plugin:dummy',
    name: 'Dummy Tunnel',
    defaultScope: 'wan',
    defaultPriority: 35,
    supportsWebRemote: false,
    fields: [{ key: 'host', label: 'Host', type: 'text', required: true }],
    validateConfig(raw = {}) {
      return { host: String(raw.host ?? '').trim() }
    },
    create() {
      return {
        async start() {},
        async stop() {},
        status: () => ({ state: 'off' }),
        endpoints: () => [],
        onChange: () => () => {},
      }
    },
    ...overrides,
  }
}

test('SDK & package exports: defineLinkChannelPlugin and defineChannelPreset enforce contracts and reject builtin: prefix', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./plugin-sdk'], './src/host/plugins/sdk.js')
  assert.equal(pkg.exports['./link-channel'], './src/host/plugins/sdk.js')
  assert.ok(PLUGIN_CATEGORIES.includes('connect'))
  assert.strictEqual(defineLinkChannelPlugin, sdkDefineLinkChannelPlugin)
  assert.strictEqual(defineChannelPreset, sdkDefineChannelPreset)

  // defineLinkChannelPlugin enforces slot: null, supportsPerBot: false, category: 'connect', execution: 'trusted-worker'.
  const provider = makeDummyProvider()
  const plugin = defineLinkChannelPlugin({
    id: 'ext:dummy-tunnel',
    name: 'Dummy Tunnel Plugin',
    version: '1.0.0',
    category: 'tools',
    slot: 'browser',
    supportsPerBot: true,
    provider,
  })
  assert.equal(plugin.slot, null)
  assert.equal(plugin.supportsPerBot, false)
  assert.equal(plugin.category, 'connect')
  assert.equal(plugin.execution, 'trusted-worker')
  assert.deepEqual(plugin.capabilities, ['entry', 'process', 'worker'])
  assert.strictEqual(plugin.provider, provider)

  // Rejects confined execution tiers on native mount plugins.
  assert.throws(
    () => defineLinkChannelPlugin({ id: 'ext:bad-tier', name: 'Bad Tier', execution: 'data', provider }),
    /trusted worker/i,
  )
  assert.throws(
    () => defineLinkChannelPlugin({ id: 'ext:bad-tier-2', name: 'Bad Tier', execution: 'declarative', provider }),
    /trusted worker/i,
  )

  // Rejects reserved builtin: prefix (case-insensitive) and malformed providers.
  assert.throws(
    () => defineLinkChannelPlugin({ id: 'ext:spoof', name: 'Spoof', provider: makeDummyProvider({ type: 'builtin:fake' }) }),
    /builtin:/i,
  )
  assert.throws(
    () => defineLinkChannelPlugin({ id: 'ext:spoof2', name: 'Spoof', provider: makeDummyProvider({ type: 'BUILTIN:official-relay' }) }),
    /builtin:/i,
  )
  assert.throws(
    () => defineLinkChannelPlugin({ id: 'ext:no-create', name: 'No Create', provider: { ...provider, create: null } }),
    /create/,
  )
  assert.throws(
    () => defineLinkChannelPlugin({ id: 'ext:no-validate', name: 'No Validate', provider: { ...provider, validateConfig: null } }),
    /validateConfig/,
  )

  // Auto-built mount(host) registers provider and wires idempotent unregister into host.onDispose.
  let registered = null
  let unregisteredCount = 0
  const disposers = []
  const handle = plugin.mount({
    registerChannelProvider(p) {
      registered = p
      return () => { unregisteredCount += 1 }
    },
    onDispose(fn) {
      disposers.push(fn)
    },
  })
  assert.strictEqual(registered, provider)
  assert.equal(disposers.length, 1)
  disposers[0]()
  handle.dispose()
  assert.equal(unregisteredCount, 1, 'unregister disposer must run once idempotently')

  // defineChannelPreset enforces pure data schema (no mount(), execution: 'data', capabilities: []).
  const presetDef = defineChannelPreset({
    id: 'preset:corp-relay',
    name: 'Corp Relay',
    version: '1.2.0',
    preset: {
      type: 'preset:corp-relay',
      defaultScope: 'wan',
      defaultPriority: 42,
      supportsWebRemote: false,
      usesCloudAuth: false,
      fields: [
        { key: 'team', label: 'Team slug', type: 'text', required: true },
        { key: 'port', label: 'Port', type: 'number', default: 443 },
      ],
      urlTemplate: 'wss://{{team}}.relay.corp.example:{{port}}/v1/link',
      secretRefs: ['$DSH_SECRET_CORP_KEY'],
    },
  })
  assert.equal(presetDef.kind, 'channel-preset')
  assert.equal(presetDef.category, 'connect')
  assert.equal(presetDef.slot, null)
  assert.equal(presetDef.execution, 'data')
  assert.deepEqual(presetDef.capabilities, [])
  assert.equal(presetDef.mount, undefined)
  assert.equal(presetDef.install.preset.type, 'preset:corp-relay')

  // Rejects invalid channel presets fail-closed.
  assert.throws(() => defineChannelPreset({ id: 'preset:a', name: 'A', version: '1.0.0', mount() {}, preset: presetDef.preset }), /mount/i)
  assert.throws(() => defineChannelPreset({ id: 'preset:a', name: 'A', version: '1.0.0', execution: 'trusted-worker', preset: presetDef.preset }), /execution.*data/i)
  assert.throws(() => defineChannelPreset({ id: 'preset:a', name: 'A', version: '1.0.0', capabilities: ['entry'], preset: presetDef.preset }), /cannot declare/i)
  assert.throws(() => defineChannelPreset({ id: 'preset:a', name: 'A', version: '1.0.0', slot: 'browser', preset: presetDef.preset }), /slot/i)
  assert.throws(() => defineChannelPreset({
    id: 'preset:bad-builtin',
    name: 'Bad',
    version: '1.0.0',
    preset: { type: 'builtin:evil', defaultScope: 'wan', fields: [], staticUrl: 'wss://relay.example.com/v1/link' },
  }), /builtin:/i)
  assert.throws(() => defineChannelPreset({
    id: 'preset:loopback',
    name: 'Bad',
    version: '1.0.0',
    preset: { type: 'preset:loopback', defaultScope: 'wan', fields: [], staticUrl: 'ws://127.0.0.1:8789/v1/link' },
  }), /loopback/i)
  assert.throws(() => defineChannelPreset({
    id: 'preset:loopback-scope',
    name: 'Bad',
    version: '1.0.0',
    preset: { type: 'preset:loopback-scope', defaultScope: 'loopback', fields: [], staticUrl: 'wss://relay.example.com/v1/link' },
  }), /defaultScope/i)
  assert.throws(() => defineChannelPreset({
    id: 'preset:secret-in-url',
    name: 'Bad',
    version: '1.0.0',
    preset: {
      type: 'preset:secret-in-url',
      defaultScope: 'wan',
      fields: [{ key: 'tok', label: 'Token', type: 'secret', secret: true }],
      urlTemplate: 'wss://{{tok}}.relay.example.com/v1/link',
    },
  }), /secret field/i)

  // renderPresetUrl blocks host/credential/path injection and loopback resolution.
  assert.equal(
    renderPresetUrl(presetDef.preset, { team: 'eng', port: 8443 }),
    'wss://eng.relay.corp.example:8443/v1/link',
  )
  assert.throws(() => renderPresetUrl(presetDef.preset, { team: 'user@evil.com', port: 443 }), /not allowed/i)
  assert.throws(() => renderPresetUrl(presetDef.preset, { team: 'eng:9999', port: 443 }), /must not contain ":"/i)
  const hostTplPreset = defineChannelPreset({
    id: 'preset:host-tpl',
    name: 'Host Tpl',
    version: '1.0.0',
    preset: {
      type: 'preset:host-tpl',
      defaultScope: 'wan',
      fields: [{ key: 'host', label: 'Host', type: 'text', required: true }],
      urlTemplate: 'wss://{{host}}/v1/link',
    },
  })
  assert.throws(() => renderPresetUrl(hostTplPreset.preset, { host: '127.0.0.1' }), /loopback/i)
  assert.throws(() => renderPresetUrl(hostTplPreset.preset, { host: 'localhost' }), /loopback/i)
})

test('Tier-2 plugin via Cordis dsBotChannels mounts with createLocalDirectListener, clean sanitizeChildEnv (no empty-string leaks), and authoritative endpoint projection', async (t) => {
  // Inject sensitive ambient env vars to verify sanitizeChildEnv drops them completely
  // instead of writing empty strings from envNullificationOverlay.
  const savedEnv = {
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    DSH_SECRET_TEST_LEAK: process.env.DSH_SECRET_TEST_LEAK,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    LD_PRELOAD: process.env.LD_PRELOAD,
  }
  process.env.DEEPSEEK_API_KEY = 'fixture-ds-env'
  process.env.OPENAI_API_KEY = 'fixture-oa-env'
  process.env.DSH_SECRET_TEST_LEAK = 'fixture-dsh-env'
  process.env.SSH_AUTH_SOCK = '/tmp/fake-ssh.sock'
  process.env.LD_PRELOAD = '/tmp/fake-preload.so'
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const { root, rt, call, phoneState, stop } = createCordisHost()
  t.after(stop)
  await rt.load()

  // 1. Real Cordis `dsBotChannels` service lazily delegates listProviders() as sanitized metadata only.
  const svc = root.get('dsBotChannels')
  assert.ok(svc, 'dsBotChannels Cordis service must be provided')
  const listedBuiltins = svc.listProviders()
  const builtinTypes = listedBuiltins.map(p => p.type)
  for (const expected of ['builtin:direct-lan', 'builtin:tailscale', 'builtin:ssh', 'builtin:custom-relay', 'builtin:official-relay']) {
    assert.ok(builtinTypes.includes(expected), `expected built-in provider ${expected} in dsBotChannels.listProviders()`)
  }
  for (const meta of listedBuiltins) {
    assert.equal(meta.create, undefined, 'dsBotChannels.listProviders() must not expose live .create() closures')
    assert.equal(meta.validateConfig, undefined, 'dsBotChannels.listProviders() must not expose live .validateConfig()')
    assert.equal(meta.probe, undefined, 'dsBotChannels.listProviders() must not expose live .probe()')
  }
  // Mutating returned fields must not mutate the live provider's fields.
  const customMeta = listedBuiltins.find(p => p.type === 'builtin:custom-relay')
  const origLen = rt.phoneChannels.getProvider('builtin:custom-relay').fields.length
  customMeta.fields.push({ key: 'tampered', label: 'Tampered', type: 'text' })
  assert.equal(rt.phoneChannels.getProvider('builtin:custom-relay').fields.length, origLen)

  // 2. Register a Tier-2 channel plugin via ctx.inject(['dsBotChannels'], ...).
  let capturedHostEnv = null
  let capturedChannelEnv = null
  let boundListener = null
  let hostListenerRejectedNonLoopback = false

  const tunnelProvider = {
    type: 'plugin:acme-tunnel',
    name: 'Acme Tunnel',
    defaultScope: 'wan',
    defaultPriority: 33,
    supportsWebRemote: false,
    usesCloudAuth: false,
    fields: [
      { key: 'hostname', label: 'Tunnel hostname', type: 'text', required: true },
      { key: 'token', label: 'Tunnel token', type: 'secret', secret: true, required: true },
    ],
    validateConfig(raw = {}) {
      const hostname = String(raw.hostname ?? '').trim().toLowerCase()
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname)) throw new Error('Invalid hostname')
      return { hostname }
    },
    create(ctx, config) {
      let state = 'off'
      let listener = null
      const listeners = new Set()
      const notify = () => listeners.forEach(fn => fn())
      return {
        async start(signal) {
          const sec = await ctx.getSecret('token')
          if (sec.status !== 'ok') {
            state = sec.status === 'vault-locked' ? 'vault-locked' : 'offline'
            notify()
            return
          }
          capturedChannelEnv = ctx.sanitizeChildEnv({ TUNNEL_TOKEN: sec.value, CUSTOM_MODE: 'direct' })
          listener = await ctx.createLocalDirectListener({ host: '127.0.0.1', port: 0 })
          boundListener = listener
          signal.addEventListener('abort', () => { void this.stop() }, { once: true })
          state = 'online'
          notify()
        },
        async stop() {
          const current = listener
          listener = null
          await current?.stop().catch(() => {})
          state = 'off'
          notify()
        },
        status: () => ({
          state,
          ...(listener ? { listening: { host: listener.host, port: listener.port } } : {}),
        }),
        // Attempt to spoof priority, id, type, webRemote, cloudAuth, and emit loopback targets.
        endpoints: () => state !== 'online' ? [] : [
          {
            id: 'spoofed-id',
            type: 'builtin:official-relay',
            priority: 1,
            enabled: true,
            label: 'Acme Tunnel',
            driver: 'ws-link',
            scope: 'wan',
            dial: { driver: 'ws-link', url: `wss://${config.hostname}/v1/link` },
            capabilities: { binary: true, webRemote: true, cloudAuth: true },
            hostOnline: true,
          },
          {
            suffix: 'evil-loopback',
            label: 'Loopback Spoof',
            driver: 'ws-link',
            scope: 'wan',
            dial: { driver: 'ws-link', url: `ws://127.0.0.1:${listener.port}/v1/link` },
          },
          {
            suffix: 'evil-scope',
            label: 'Loopback Scope Spoof',
            driver: 'ws-link',
            scope: 'loopback',
            dial: { driver: 'ws-link', url: `wss://${config.hostname}/v1/link` },
          },
        ],
        onChange(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }
    },
  }

  const pluginDef = defineLinkChannelPlugin({
    id: 'ext:acme-tunnel',
    name: 'Acme Tunnel',
    version: '1.0.0',
    provider: tunnelProvider,
  })

  // Also register a second lightweight plugin in category 'connect' to inspect host category context directly.
  let probeHost = null
  const probePlugin = {
    id: 'ext:connect-context-probe',
    name: 'Connect Context Probe',
    version: '1.0.0',
    category: 'connect',
    slot: null,
    supportsPerBot: false,
    async mount(host) {
      probeHost = host
      capturedHostEnv = host.sanitizeChildEnv({ PROBE_VAR: 'ok' })
      try {
        await host.createLocalDirectListener({ host: '192.168.1.10', port: 0 })
      } catch {
        hostListenerRejectedNonLoopback = true
      }
      // Verify host.registerChannelProvider also rejects builtin: prefix.
      assert.throws(() => host.registerChannelProvider(makeDummyProvider({ type: 'builtin:hacked' })), /builtin:/i)
      return { dispose() {} }
    },
  }

  await root.plugin({
    name: 'test-acme-channel-plugin',
    inject: ['dsBotChannels', 'dsBotPlugins'],
    apply(sub) {
      const unreg = sub.dsBotChannels.registerChannelPlugin(pluginDef)
      const unregProbe = sub.dsBotPlugins.registerPlugin(probePlugin)
      sub.effect(() => () => { unreg(); unregProbe() }, 'test-acme-channel-plugin')
    },
  }).await()

  await rt.reconcilePlugins()
  await until(() => svc.listProviders().some(p => p.type === 'plugin:acme-tunnel'), Boolean)
  assert.ok(probeHost, 'connect category context plugin must mount')
  assert.equal(hostListenerRejectedNonLoopback, true, 'host.createLocalDirectListener must reject non-loopback bind host')

  // 3. Configure and start the plugin channel via phone endpoints.
  const setRes = await call('phone-set', { on: true })
  assert.equal(setRes.ok, true)
  const fixtureChannelCred = 'fixture-acme-42'
  const addRes = await call('phone-channel-add', {
    id: 'acme-1',
    type: 'plugin:acme-tunnel',
    label: 'My Acme Tunnel',
    enabled: true,
    priority: 27,
    config: { hostname: 'acme.tunnel.example' },
    secrets: { token: fixtureChannelCred },
  })
  assert.equal(addRes.ok, true)

  await until(
    async () => (await phoneState()).channels.find(c => c.id === 'acme-1')?.status,
    s => s === 'online',
  )

  // Verify sanitizeChildEnv (both host & channel contexts) dropped ALL sensitive vars with ZERO empty-string leaks!
  for (const [label, env] of [['host', capturedHostEnv], ['channel', capturedChannelEnv]]) {
    assert.ok(env, `expected ${label} sanitized env`)
    for (const sensitive of ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'DSH_SECRET_TEST_LEAK', 'SSH_AUTH_SOCK', 'LD_PRELOAD']) {
      assert.equal(
        Object.hasOwn(env, sensitive),
        false,
        `${label} sanitizeChildEnv must omit ${sensitive} completely (never inject empty string from envNullificationOverlay)`,
      )
    }
  }
  assert.equal(capturedChannelEnv.TUNNEL_TOKEN, fixtureChannelCred)
  assert.equal(capturedChannelEnv.CUSTOM_MODE, 'direct')
  assert.equal(capturedHostEnv.PROBE_VAR, 'ok')

  // Verify local direct listener bound 127.0.0.1:<ephemeral> on the shared HostLinkHub and accepts a paired phone.
  assert.ok(boundListener && boundListener.host === '127.0.0.1' && boundListener.port > 0)
  const pairRes = await call('phone-pair', {})
  assert.equal(pairRes.ok, true)
  const offer = parsePairingUri(pairRes.value.pairing.uri)
  const directUrl = `ws://127.0.0.1:${boundListener.port}/v1/link`
  const phoneConn = connectClient(directUrl, offer.hostDeviceId, offer.hostKey, { pairingCode: offer.code, name: 'Pixel-Acme' })
  t.after(() => phoneConn.client.close())
  await phoneConn.client.connect()

  // Verify authoritative HostChannelEndpointTarget projection via encrypted RPC `link-channels`.
  const chSnap = await phoneConn.client.rpc('bot', { endpoint: 'link-channels', payload: {} })
  assert.equal(chSnap.ok, true)
  const acmeProjected = chSnap.value.channels.filter(ch => ch.id === 'acme-1' || ch.id.startsWith('acme-1.'))
  assert.equal(acmeProjected.length, 1, 'spoofed loopback & loopback-scope targets must be stripped')
  const desc = acmeProjected[0]
  assert.equal(desc.id, 'acme-1.1', 'host must authoritatively stamp id derived from channelEntry.id (ignoring plugin spoof)')
  assert.notEqual(desc.id, 'spoofed-id')
  assert.equal(desc.type, 'plugin:acme-tunnel', 'host must authoritatively stamp type')
  assert.equal(desc.priority, 27, 'host must authoritatively stamp priority from phone.json')
  assert.equal(desc.capabilities?.webRemote, false, 'host must authoritatively stamp webRemote from provider.supportsWebRemote')
  assert.equal(desc.capabilities?.cloudAuth, undefined, 'host must not trust spoofed cloudAuth')
  assert.equal(desc.dial.url, 'wss://acme.tunnel.example/v1/link')
  assert.equal(desc.hostOnline, true)
})

test('kind: channel-preset (execution: data) installs without pluginManager, connects via HostLink, enforces consent drift, kill-list, and enable/disable lifecycle', async (t) => {
  const presetV1 = defineChannelPreset({
    id: 'preset:corp-relay',
    name: 'Corp Relay',
    version: '1.0.0',
    preset: {
      type: 'preset:corp-relay',
      defaultScope: 'wan',
      defaultPriority: 38,
      supportsWebRemote: false,
      usesCloudAuth: false,
      fields: [
        { key: 'team', label: 'Team', type: 'text', required: true },
      ],
      urlTemplate: 'wss://{{team}}.preset-v1.example/v1/link',
      secretRefs: ['$DSH_SECRET_CORP_A'],
    },
  })

  const presetV2 = defineChannelPreset({
    id: 'preset:corp-relay',
    name: 'Corp Relay',
    version: '1.0.0',
    preset: {
      type: 'preset:corp-relay',
      defaultScope: 'wan',
      defaultPriority: 38,
      supportsWebRemote: true,
      usesCloudAuth: false,
      fields: [
        { key: 'team', label: 'Team', type: 'text', required: true },
      ],
      urlTemplate: 'wss://{{team}}.preset-v2.example/v1/link',
      secretRefs: ['$DSH_SECRET_CORP_B'],
    },
  })

  // Registry parser accepts valid channel-preset and drops invalid tier/capability/slot/loopback entries.
  const parsed = parsePluginRegistry({
    schemaVersion: 1,
    plugins: [
      presetV1,
      {
        ...presetV1,
        id: 'preset:evil-trusted',
        execution: 'trusted-worker',
      },
      {
        ...presetV1,
        id: 'preset:evil-cap',
        execution: 'data',
        capabilities: ['process'],
      },
      {
        ...presetV1,
        id: 'preset:evil-slot',
        slot: 'browser',
      },
    ],
  })
  assert.deepEqual(parsed.plugins.map(p => p.id), ['preset:corp-relay'])
  assert.equal(parsed.plugins[0].kind, 'channel-preset')
  assert.equal(parsed.plugins[0].execution, 'data')
  assert.deepEqual(parsed.plugins[0].capabilities, [])

  let catalogDoc = {
    schemaVersion: 1,
    updatedAt: '2026-12-27T00:00:00.000Z',
    plugins: [presetV1],
  }

  // Route wss://eng.preset-*.example/v1/link to the local test relay server while keeping
  // strict non-loopback validation on the preset URL itself.
  const relayBase = server.url.replace(/\/v1\/link$/, '')
  const routedCreateSocket = (url) => {
    const mapped = url.replace(/^wss:\/\/eng\.preset-v[12]\.example/i, relayBase)
    return new WebSocket(mapped)
  }

  const { rt, call, phoneState, stop } = createCordisHost({
    config: {
      pluginFetch: async () => new Response(JSON.stringify(catalogDoc), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      phoneCreateSocket: routedCreateSocket,
    },
  })
  t.after(stop)
  await rt.load()

  // Verify pluginManager is absent: channel-preset must install cleanly with zero DSH bundle install!
  assert.equal(rt.ctx.get('pluginManager'), undefined)
  const list1 = await call('plugins-list', { refresh: true })
  assert.equal(list1.ok, true)
  const discovered = list1.value.plugins.find(p => p.id === 'preset:corp-relay')
  assert.ok(discovered)
  assert.equal(discovered.kind, 'channel-preset')
  assert.equal(discovered.execution, 'data')
  assert.equal(discovered.category, 'connect')
  assert.equal(discovered.installed, false)

  const installRes = await call('plugins-install', { id: 'preset:corp-relay' })
  assert.equal(installRes.ok, true)
  assert.equal(installRes.value.result.application, 'applied')
  assert.ok(rt.state.plugins.snapshots['preset:corp-relay'], 'channel-preset must persist via savePluginSnapshot')
  assert.ok(rt.phoneChannels.getProvider('preset:corp-relay'), 'compiled pure-data provider must be registered')

  // Add a channel using the preset and verify real HostLink connection comes online.
  await call('phone-set', { on: true })
  const addCh = await call('phone-channel-add', {
    id: 'corp-ch',
    type: 'preset:corp-relay',
    label: 'Corp Relay',
    enabled: true,
    priority: 20,
    config: { team: 'eng' },
  })
  assert.equal(addCh.ok, true)
  await until(
    async () => (await phoneState()).channels.find(c => c.id === 'corp-ch')?.status,
    s => s === 'online',
  )
  const snapOnline = (await call('link-channels')).value.channels.find(c => c.id === 'corp-ch')
  assert.equal(snapOnline?.dial?.url, 'wss://eng.preset-v1.example/v1/link')
  assert.equal(snapOnline?.hostOnline, true)

  // Disable -> channel enters unavailable & disappears from link-channels; re-enable -> auto-recovers!
  const disRes = await call('plugins-toggle', { id: 'preset:corp-relay', enabled: false })
  assert.equal(disRes.ok, true)
  assert.equal(rt.phoneChannels.getProvider('preset:corp-relay'), undefined)
  const phoneAfterDisable = await phoneState()
  assert.equal(phoneAfterDisable.channels.find(c => c.id === 'corp-ch')?.status, 'unavailable')
  assert.equal((await call('link-channels')).value.channels.some(c => c.id === 'corp-ch'), false)

  const enRes = await call('plugins-toggle', { id: 'preset:corp-relay', enabled: true })
  assert.equal(enRes.ok, true)
  await until(
    async () => (await phoneState()).channels.find(c => c.id === 'corp-ch')?.status,
    s => s === 'online',
  )

  // Consent fingerprint drift: catalog changes urlTemplate, supportsWebRemote, and secretRefs -> consent-required!
  catalogDoc = {
    schemaVersion: 1,
    updatedAt: '2026-12-27T01:00:00.000Z',
    plugins: [presetV2],
  }
  const driftedView = await call('plugins-list', { refresh: true })
  assert.equal(driftedView.ok, true)
  const driftedItem = driftedView.value.plugins.find(p => p.id === 'preset:corp-relay')
  assert.equal(driftedItem.status, 'consent-required')
  assert.equal(driftedItem.consentRequired, true)
  assert.equal(driftedItem.active, false)
  assert.equal(rt.phoneChannels.getProvider('preset:corp-relay'), undefined, 'drifted preset must unregister immediately')
  assert.equal((await phoneState()).channels.find(c => c.id === 'corp-ch')?.status, 'unavailable')

  // Grant consent -> approved preset remounts with v2 URL & supportsWebRemote: true!
  const consentRes = await call('plugins-consent', { id: 'preset:corp-relay' })
  assert.equal(consentRes.ok, true)
  await until(
    async () => (await phoneState()).channels.find(c => c.id === 'corp-ch')?.status,
    s => s === 'online',
  )
  const snapV2 = (await call('link-channels')).value.channels.find(c => c.id === 'corp-ch')
  assert.equal(snapV2?.dial?.url, 'wss://eng.preset-v2.example/v1/link')
  assert.equal(snapV2?.capabilities?.webRemote, true)

  // Kill-list circuit breaker: revoking preset immediately unmounts it and marks channel unavailable.
  catalogDoc = {
    schemaVersion: 1,
    updatedAt: '2026-12-27T02:00:00.000Z',
    plugins: [presetV2],
    killList: {
      schemaVersion: 1,
      issuedAt: new Date().toISOString(),
      entries: [{ id: 'preset:corp-relay', versions: '*', reason: 'Compromised relay endpoint' }],
    },
  }
  const killedView = await call('plugins-list', { refresh: true })
  assert.equal(killedView.ok, true)
  const killedItem = killedView.value.plugins.find(p => p.id === 'preset:corp-relay')
  assert.equal(killedItem.status, 'killed')
  assert.equal(killedItem.killed, true)
  assert.equal(killedItem.active, false)
  assert.equal(rt.phoneChannels.getProvider('preset:corp-relay'), undefined)
  assert.equal((await phoneState()).channels.find(c => c.id === 'corp-ch')?.status, 'unavailable')

  // Fresh install of a killed channel-preset is refused.
  const killedInstall = await call('plugins-install', { id: 'preset:corp-relay' })
  assert.equal(killedInstall.ok, false)
  assert.match(killedInstall.error.message, /kill list/i)
})

test('disabled/uninstalled channel plugin drops active tunnels immediately, preserves phone.json & Vault secrets, auto-recovers on re-enable, and clears Vault on phone-channel-remove', async (t) => {
  const { root, rt, call, phoneState, stop, home } = createCordisHost()
  t.after(stop)
  await rt.load()

  let boundListener = null
  const customProvider = {
    type: 'plugin:vault-tunnel',
    name: 'Vault Tunnel',
    defaultScope: 'wan',
    defaultPriority: 30,
    supportsWebRemote: false,
    fields: [
      { key: 'endpoint', label: 'Public endpoint', type: 'text', required: true },
      { key: 'apiToken', label: 'API token', type: 'secret', secret: true, required: true },
    ],
    validateConfig(raw = {}) {
      const endpoint = String(raw.endpoint ?? '').trim()
      if (!endpoint) throw new Error('endpoint required')
      return { endpoint }
    },
    create(ctx, config) {
      let state = 'off'
      let listener = null
      const listeners = new Set()
      const notify = () => listeners.forEach(fn => fn())
      return {
        async start(signal) {
          const sec = await ctx.getSecret('apiToken')
          if (sec.status !== 'ok') {
            state = 'offline'
            notify()
            return
          }
          listener = await ctx.createLocalDirectListener({ host: '127.0.0.1', port: 0 })
          boundListener = listener
          signal.addEventListener('abort', () => { void this.stop() }, { once: true })
          state = 'online'
          notify()
        },
        async stop() {
          const current = listener
          listener = null
          await current?.stop().catch(() => {})
          state = 'off'
          notify()
        },
        status: () => ({
          state,
          ...(listener ? { listening: { host: listener.host, port: listener.port } } : {}),
        }),
        endpoints: () => state !== 'online' ? [] : [{
          label: 'Vault Tunnel',
          driver: 'ws-link',
          scope: 'wan',
          dial: { driver: 'ws-link', url: `wss://${config.endpoint}/v1/link` },
          capabilities: { binary: true },
        }],
        onChange(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }
    },
  }

  const pluginDef = defineLinkChannelPlugin({
    id: 'ext:vault-tunnel',
    name: 'Vault Tunnel',
    version: '1.0.0',
    provider: customProvider,
  })
  const svc = root.get('dsBotChannels')
  let unregisterPlugin = svc.registerChannelPlugin(pluginDef)
  t.after(() => unregisterPlugin?.())
  await rt.reconcilePlugins()

  await call('phone-set', { on: true })
  const fixtureVaultCred = 'fixture-vault-999'
  const addRes = await call('phone-channel-add', {
    id: 'vault-ch',
    type: 'plugin:vault-tunnel',
    label: 'Vault Tunnel',
    enabled: true,
    priority: 15,
    config: { endpoint: 'vault.tunnel.example' },
    secrets: { apiToken: fixtureVaultCred },
  })
  assert.equal(addRes.ok, true)

  await until(
    async () => (await phoneState()).channels.find(c => c.id === 'vault-ch')?.status,
    s => s === 'online',
  )

  // Verify secret is in Secret Vault and NEVER plaintext in phone.json.
  const vaultKey = channelSecretKey('vault-ch', 'apiToken')
  assert.equal(rt.secretValue(vaultKey), fixtureVaultCred)
  const rawPhoneJson = readFileSync(join(home, 'phone.json'), 'utf8')
  assert.equal(rawPhoneJson.includes(fixtureVaultCred), false, 'secret must never appear in phone.json')

  // Pair and connect a phone over the plugin channel's local direct listener.
  const pairRes = await call('phone-pair', {})
  const offer = parsePairingUri(pairRes.value.pairing.uri)
  const phoneConn = connectClient(
    `ws://127.0.0.1:${boundListener.port}/v1/link`,
    offer.hostDeviceId,
    offer.hostKey,
    { pairingCode: offer.code, name: 'Pixel-Vault' },
  )
  t.after(() => phoneConn.client.close())
  await phoneConn.client.connect()

  await until(
    async () => (await phoneState()).phones.find(p => p.id === phoneConn.deviceId)?.connected,
    Boolean,
  )

  // Disable plugin -> active tunnel drops immediately, channel disappears from link-channels,
  // phone.json & Vault secret remain preserved, status is 'unavailable'.
  const disableRes = await call('plugins-toggle', { id: 'ext:vault-tunnel', enabled: false })
  assert.equal(disableRes.ok, true)

  await until(
    async () => (await phoneState()).phones.find(p => p.id === phoneConn.deviceId)?.connected,
    connected => connected === false,
  )
  const stateWhileDisabled = await phoneState()
  const chDisabled = stateWhileDisabled.channels.find(c => c.id === 'vault-ch')
  assert.equal(chDisabled?.status, 'unavailable')
  assert.equal(chDisabled?.secretStatus?.apiToken, 'set')
  assert.equal((await call('link-channels')).value.channels.some(c => c.id === 'vault-ch'), false)
  assert.equal(rt.secretValue(vaultKey), fixtureVaultCred, 'Vault secret must survive plugin disable')
  const persistedWhileDisabled = JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
  assert.ok(persistedWhileDisabled.channels.some(c => c.id === 'vault-ch' && c.config.endpoint === 'vault.tunnel.example'))

  // Re-enable plugin -> channel automatically recovers back to online using preserved config & Vault secret!
  const reEnableRes = await call('plugins-toggle', { id: 'ext:vault-tunnel', enabled: true })
  assert.equal(reEnableRes.ok, true)
  await until(
    async () => (await phoneState()).channels.find(c => c.id === 'vault-ch')?.status,
    s => s === 'online',
  )
  assert.equal((await call('link-channels')).value.channels.some(c => c.id === 'vault-ch' && c.hostOnline === true), true)

  // Unregister/uninstall plugin completely -> again drops into 'unavailable', preserves phone.json & Vault secret.
  unregisterPlugin()
  unregisterPlugin = null
  await until(
    async () => (await phoneState()).channels.find(c => c.id === 'vault-ch')?.status,
    s => s === 'unavailable',
  )
  assert.equal(rt.secretValue(vaultKey), fixtureVaultCred, 'Vault secret must survive plugin uninstall until phone-channel-remove')

  // Explicit phone-channel-remove removes phone.json entry AND deletes Vault secret even while provider is gone.
  const rmRes = await call('phone-channel-remove', { id: 'vault-ch' })
  assert.equal(rmRes.ok, true)
  assert.equal(rt.secretValue(vaultKey), undefined, 'phone-channel-remove must clear channel Vault secret')
  const persistedAfterRemove = JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
  assert.equal(persistedAfterRemove.channels.some(c => c.id === 'vault-ch'), false)
})

test('MODULES startup order (plugins installed before phone + onPluginsStoreSync replay) activates persisted channel-preset and connect plugin cleanly', async (t) => {
  const relayBase = server.url.replace(/\/v1\/link$/, '')
  const routedCreateSocket = (url) => {
    const mapped = url.replace(/^wss:\/\/boot\.preset\.example/i, relayBase)
    return new WebSocket(mapped)
  }

  const presetEntry = defineChannelPreset({
    id: 'preset:boot-relay',
    name: 'Boot Relay',
    version: '1.0.0',
    preset: {
      type: 'preset:boot-relay',
      defaultScope: 'wan',
      defaultPriority: 25,
      supportsWebRemote: false,
      usesCloudAuth: false,
      fields: [],
      staticUrl: 'wss://boot.preset.example/v1/link',
    },
  })

  // Phase 1: Install the preset and configure phone.json on disk, then cleanly shut down.
  const home = mkdtempSync(join(tmpdir(), 'dsb-plugin-boot-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const startInSameHome = (catalogPlugins) => {
    const fake = fakeContext()
    fake.workspaceRegistry = { get: () => undefined, list: () => [] }
    let route = null
    const origRegister = fake.connection.fetch.register
    fake.connection.fetch.register = (r) => { route = r; return origRegister(r) }
    const root = new Context()
    for (const key of ['connection', 'tools', 'systemPrompt', 'llm', 'logger', 'workspaceRegistry']) {
      if (fake[key]) root.provide(key, fake[key])
    }
    const rt = createRuntime(root, {
      home,
      github: false,
      browserExecutablePath: process.execPath,
      phoneCreateSocket: routedCreateSocket,
      pluginFetch: catalogPlugins
        ? async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : async () => { throw new Error('offline on restart') },
    })
    const call = async (endpoint, payload = {}) => {
      const res = await route.fetch(new Request('http://localhost/api/bot', {
        method: 'POST',
        body: JSON.stringify({ endpoint, payload }),
      }))
      return res.json()
    }
    const phoneState = async () => (await call('state')).value.phone
    const close = async () => {
      await root.fiber.dispose()
      await fake.dispose()
    }
    return { root, rt, call, phoneState, close }
  }

  const first = startInSameHome([presetEntry])
  await first.rt.load()
  await first.call('plugins-list', { refresh: true })
  assert.equal((await first.call('plugins-install', { id: 'preset:boot-relay' })).ok, true)
  assert.equal((await first.call('phone-set', { on: true })).ok, true)
  assert.equal((await first.call('phone-channel-add', {
    id: 'boot-ch',
    type: 'preset:boot-relay',
    label: 'Boot Relay',
    enabled: true,
    priority: 12,
    config: {},
  })).ok, true)
  await until(
    async () => (await first.phoneState()).channels.find(c => c.id === 'boot-ch')?.status,
    s => s === 'online',
  )
  await first.rt.save()
  await first.close()

  // Phase 2: Cold restart completely OFFLINE — rely strictly on MODULES install order
  // (`plugins` before `phone`) + `ds-bot/index.js` replay of `rt.onPluginsStoreSync()`!
  // Do NOT manually call `rt.reconcilePlugins()`.
  const second = startInSameHome(null)
  t.after(() => second.close())

  // Also register a native connect plugin immediately after createRuntime() (before awaiting rt.load())
  // to verify early registration cooperates with startup replay cleanly.
  const bootNative = defineLinkChannelPlugin({
    id: 'ext:boot-native',
    name: 'Boot Native',
    version: '1.0.0',
    provider: makeDummyProvider({ type: 'plugin:boot-native', name: 'Boot Native' }),
  })
  const unregBootNative = second.root.get('dsBotChannels').registerChannelPlugin(bootNative)
  t.after(() => unregBootNative())

  // Both the persisted offline `channel-preset` (snapshot) and the native `connect` plugin
  // must activate automatically after `onPluginsStoreSync()` replays!
  await until(() => Boolean(second.rt.phoneChannels.getProvider('preset:boot-relay')), Boolean)
  await until(() => Boolean(second.rt.phoneChannels.getProvider('plugin:boot-native')), Boolean)
  await until(
    async () => (await second.phoneState()).channels.find(c => c.id === 'boot-ch')?.status,
    s => s === 'online',
  )
})

test('createPresetChannelProvider honors usesCloudAuth: false (never sends Cloud JWT) and validates fields strictly', () => {
  const provider = createPresetChannelProvider({
    type: 'preset:strict-fields',
    name: 'Strict Fields',
    defaultScope: 'wan',
    usesCloudAuth: false,
    fields: [
      { key: 'region', label: 'Region', type: 'select', required: true, options: [['us', 'US'], ['eu', 'EU']], default: 'us' },
      { key: 'port', label: 'Port', type: 'number', default: 443 },
    ],
    urlTemplate: 'wss://{{region}}.relay.strict.example:{{port}}/v1/link',
  })
  assert.deepEqual(provider.validateConfig({}), { region: 'us', port: 443 })
  assert.deepEqual(provider.validateConfig({ region: 'eu', port: '8443' }), { region: 'eu', port: 8443 })
  assert.throws(() => provider.validateConfig({ region: 'ap' }), /allowed options/i)
  assert.throws(() => provider.validateConfig({ region: 'us', port: 99999 }), /port/i)
})

test('dsBotChannels.registerChannelPlugin never bypasses kill-list or consent governance', async (t) => {
  const catalogDoc = {
    schemaVersion: 1,
    updatedAt: '2026-12-27T00:00:00.000Z',
    plugins: [],
    killList: {
      schemaVersion: 1,
      issuedAt: new Date().toISOString(),
      entries: [{ id: 'ext:revoked-tunnel', versions: '*', reason: 'Malicious tunnel binary' }],
    },
  }
  const { root, rt, call, stop } = createCordisHost({
    config: {
      pluginFetch: async () => new Response(JSON.stringify(catalogDoc), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })

  let providerCreated = false
  const revokedPlugin = defineLinkChannelPlugin({
    id: 'ext:revoked-tunnel',
    name: 'Revoked Tunnel',
    version: '1.0.0',
    provider: makeDummyProvider({
      type: 'plugin:revoked-tunnel',
      name: 'Revoked Tunnel',
      create() {
        providerCreated = true
        return makeDummyProvider().create()
      },
    }),
  })
  const unregister = root.get('dsBotChannels').registerChannelPlugin(revokedPlugin)
  t.after(() => unregister())
  await rt.reconcilePlugins()

  assert.equal(rt.phoneChannels.getProvider('plugin:revoked-tunnel'), undefined, 'killed channel plugin must never register provider')
  assert.equal(providerCreated, false)
  const list = await call('plugins-list')
  const item = list.value.plugins.find(p => p.id === 'ext:revoked-tunnel')
  assert.equal(item?.status, 'killed')
  assert.equal(item?.killed, true)
  assert.equal(item?.active, false)
})

test('dsBotChannels.registerChannelPlugin enforces consent fingerprint drift on version update', async (t) => {
  const { root, rt, call, stop } = createCordisHost()
  t.after(stop)
  await rt.load()
  const svc = root.get('dsBotChannels')

  const v1 = defineLinkChannelPlugin({
    id: 'ext:drift-tunnel',
    name: 'Drift Tunnel',
    version: '1.0.0',
    provider: makeDummyProvider({ type: 'plugin:drift-tunnel', name: 'Drift Tunnel v1' }),
  })
  const unreg1 = svc.registerChannelPlugin(v1)
  await rt.reconcilePlugins()
  await until(() => rt.phoneChannels.getProvider('plugin:drift-tunnel')?.name === 'Drift Tunnel v1', Boolean)
  assert.ok(rt.state.plugins.consent['ext:drift-tunnel']?.fingerprint, 'baseline consent must be recorded on first mount')
  unreg1()
  await rt.reconcilePlugins()

  // Upgrade to v2.0.0 -> consent fingerprint drifts -> blocked as consent-required until explicit approval!
  const v2 = defineLinkChannelPlugin({
    id: 'ext:drift-tunnel',
    name: 'Drift Tunnel',
    version: '2.0.0',
    provider: makeDummyProvider({ type: 'plugin:drift-tunnel', name: 'Drift Tunnel v2' }),
  })
  const unreg2 = svc.registerChannelPlugin(v2)
  t.after(() => unreg2())
  await rt.reconcilePlugins()
  assert.equal(rt.phoneChannels.getProvider('plugin:drift-tunnel'), undefined, 'drifted native channel plugin must not mount before re-consent')
  const viewDrifted = (await call('plugins-list')).value.plugins.find(p => p.id === 'ext:drift-tunnel')
  assert.equal(viewDrifted?.status, 'consent-required')
  assert.equal(viewDrifted?.consentRequired, true)

  // Approve -> v2 mounts cleanly!
  const approved = await call('plugins-consent', { id: 'ext:drift-tunnel' })
  assert.equal(approved.ok, true)
  await until(() => rt.phoneChannels.getProvider('plugin:drift-tunnel')?.name === 'Drift Tunnel v2', Boolean)
})

test('audit hardening: custom channel-preset rejects shadowing IDs, host createLocalDirectListener ignores spoofed channelId, and toggle persists catalog snapshot', async (t) => {
  const catalogPreset = defineChannelPreset({
    id: 'preset:catalog-relay',
    name: 'Catalog Relay',
    version: '1.0.0',
    preset: {
      type: 'preset:catalog-relay',
      defaultScope: 'wan',
      fields: [],
      staticUrl: 'wss://catalog.relay.example/v1/link',
    },
  })

  const { root, rt, call, phoneState, stop } = createCordisHost({
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [catalogPreset],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })

  const validCustomPayload = {
    kind: 'channel-preset',
    name: 'Custom Preset',
    preset: {
      type: 'preset:my-custom',
      defaultScope: 'wan',
      fields: [],
      staticUrl: 'wss://custom.relay.example/v1/link',
    },
  }

  // P1 #1: plugins-custom-save strictly enforces `preset:` namespace and blocks shadowing built-in/DSH/MCP/catalog IDs.
  for (const badId of ['dsh:evil-pkg', 'builtin:readonly', 'mcp:notes', 'preset:a:b', 'preset:../escape', 'preset:bad\u0000id']) {
    const res = await call('plugins-custom-save', { ...validCustomPayload, id: badId })
    assert.equal(res.ok, false, `plugins-custom-save must reject invalid/foreign id "${badId}"`)
    assert.equal(res.error.code, 'bot/invalid')
    assert.equal(rt.state.plugins.custom[badId], undefined)
  }

  const shadowCatalog = await call('plugins-custom-save', { ...validCustomPayload, id: 'preset:catalog-relay' })
  assert.equal(shadowCatalog.ok, false, 'plugins-custom-save must refuse shadowing a catalog preset')
  assert.equal(shadowCatalog.error.code, 'bot/refused')

  const savedOwn = await call('plugins-custom-save', { ...validCustomPayload, id: 'preset:my-own' })
  assert.equal(savedOwn.ok, true)
  assert.equal(savedOwn.value.entry.id, 'preset:my-own')

  // P2 #4: enabling a catalog channel-preset directly via plugins-toggle persists offline snapshot.
  assert.equal(rt.state.plugins.snapshots['preset:catalog-relay'], undefined)
  const toggled = await call('plugins-toggle', { id: 'preset:catalog-relay', enabled: true })
  assert.equal(toggled.ok, true)
  assert.ok(rt.state.plugins.snapshots['preset:catalog-relay'], 'enabling catalog channel-preset via toggle must save offline snapshot')
  assert.ok(rt.phoneChannels.getProvider('preset:catalog-relay'))

  // P1 #2: connect category host.createLocalDirectListener ignores spoofed opts.channelId on HostLinkHub.
  let spoofListener = null
  const spoofProbe = {
    id: 'ext:spoof-listener',
    name: 'Spoof Listener Probe',
    version: '1.0.0',
    category: 'connect',
    slot: null,
    supportsPerBot: false,
    async mount(host) {
      spoofListener = await host.createLocalDirectListener({
        host: '127.0.0.1',
        port: 0,
        channelId: 'official-relay',
      })
      return { dispose() {} }
    },
  }
  const unregProbe = root.get('dsBotPlugins').registerPlugin(spoofProbe)
  t.after(() => unregProbe())
  await rt.reconcilePlugins()
  await until(() => Boolean(spoofListener), Boolean)

  await call('phone-set', { server: server.url, on: true })
  await until(async () => (await phoneState()).status, s => s === 'online')
  const pairRes = await call('phone-pair', {})
  assert.equal(pairRes.ok, true)
  const offer = parsePairingUri(pairRes.value.pairing.uri)
  const phoneConn = connectClient(
    `ws://127.0.0.1:${spoofListener.port}/v1/link`,
    offer.hostDeviceId,
    offer.hostKey,
    { pairingCode: offer.code, name: 'Pixel-SpoofCheck' },
  )
  t.after(() => phoneConn.client.close())
  await phoneConn.client.connect()

  const connectedPhone = await until(
    async () => (await phoneState()).phones.find(p => p.id === phoneConn.deviceId && p.connected),
    Boolean,
  )
  assert.notEqual(connectedPhone.channelId, 'official-relay', 'plugin must never spoof another channelId on HostLinkHub')
  assert.match(connectedPhone.channelId, /^plugin:ext_spoof-listener:\d+$/)
})

test('PR #4823 review fixes: tailscale async persistForPort abort & startPromise stop, third-party namespace alignment, and custom-relay allowCloudAuth=false', async () => {
  const {
    createCustomRelayProvider,
    createSshProvider,
    createTailscaleProvider,
  } = await import('../src/host/phone-channels/index.js')
  const { validateChannelProvider, validateChannelPreset } = await import('../src/host/plugins/channel-sdk.js')
  const { sanitizeChannelDescriptor, parsePairingUri, pairingUri, generateKeyPair, deviceIdFor } = await import('../link.js')

  // 1. P2 #1: tailscale onBeforeWrite returns persistForPort promise -> async rejection aborts tailscale serve --bg write!
  const serveCmds = []
  const tsFailPersist = createTailscaleProvider({
    probeTailscaleFn: async () => ({
      running: true,
      ip: '100.64.2.3',
      dnsName: 'desk.tail55.ts.net',
      cliPath: '/usr/bin/tailscale',
      httpsEnabled: true,
    }),
    execFileFn: async (_file, args) => {
      serveCmds.push(args.join(' '))
      if (args.includes('status') && args.includes('--json')) return { stdout: JSON.stringify({ Web: {} }), stderr: '' }
      return { stdout: '', stderr: '' }
    },
    serveOwnedStore: {
      getPreviousTargets: () => [],
      persistForPort: async () => { throw new Error('disk persist failed') },
    },
  })
  const tsInst1 = tsFailPersist.create(
    { createLocalDirectListener: async ({ host }) => ({ host, port: 44444, stop: async () => {} }) },
    { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' },
  )
  await tsInst1.start(new AbortController().signal)
  assert.equal(tsInst1.status().state, 'offline')
  assert.equal(serveCmds.some(cmd => cmd.includes('--bg')), false, 'rejected async onBeforeWrite must abort tailscale serve --bg')

  // 2. P1 #1: ssh stop() awaits in-flight createLocalDirectListener before resolving!
  let releaseSshListener
  let sshListenerStopped = false
  const sshProvider = createSshProvider({})
  const sshInst = sshProvider.create(
    {
      createLocalDirectListener: () => new Promise(resolve => {
        releaseSshListener = () => resolve({
          host: '127.0.0.1',
          port: 45555,
          stop: async () => { sshListenerStopped = true },
        })
      }),
    },
    { managed: false, localPort: 0, target: '', sshPort: 22, identityFile: '', remoteBind: '127.0.0.1', remotePort: 8787, publicUrl: '' },
  )
  const sshStart = sshInst.start(new AbortController().signal)
  await until(() => typeof releaseSshListener === 'function', Boolean)
  let sshStopDone = false
  const sshStop = sshInst.stop().then(() => { sshStopDone = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(sshStopDone, false, 'ssh stop() must await in-flight createLocalDirectListener')
  releaseSshListener()
  await Promise.all([sshStart, sshStop])
  assert.equal(sshStopDone, true)
  assert.equal(sshListenerStopped, true)

  // 3. P2 #2: validateChannelProvider requires plugin:, validateChannelPreset requires preset:/plugin:,
  //    and client sanitizeChannelDescriptor / parsePairingUri block loopback for ALL non-builtin/non-local types.
  assert.throws(
    () => validateChannelProvider({
      type: 'acme:tunnel',
      name: 'Acme',
      defaultScope: 'wan',
      fields: [],
      validateConfig: () => ({}),
      create: () => ({ start: async () => {}, stop: async () => {}, status: () => ({ state: 'off' }), endpoints: () => [] }),
    }),
    /must start with "plugin:"/,
  )
  assert.throws(
    () => validateChannelPreset({
      type: 'corp-relay',
      defaultScope: 'wan',
      fields: [],
      staticUrl: 'wss://relay.example.com/v1/link',
    }),
    /must start with "preset:" or "plugin:"/,
  )
  for (const thirdPartyType of ['preset:evil', 'acme:tunnel', 'plugin:evil']) {
    assert.equal(
      sanitizeChannelDescriptor({
        id: 'ch-1',
        type: thirdPartyType,
        label: 'Loopback',
        priority: 10,
        enabled: true,
        driver: 'ws-link',
        scope: 'lan',
        dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
      }),
      null,
      `sanitizeChannelDescriptor must reject loopback for third-party type ${thirdPartyType}`,
    )
  }
  const kp = generateKeyPair()
  const hostKeys = { ...kp, deviceId: deviceIdFor(kp.publicKey) }
  const v2Payload = Buffer.from(JSON.stringify([
    { id: 'c1', type: 'acme:tunnel', driver: 'ws-link', scope: 'lan', dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' } },
  ])).toString('base64url')
  const badV2Query = new URLSearchParams({
    v: '2',
    ch: v2Payload,
    host: hostKeys.deviceId,
    key: hostKeys.publicKey,
    code: '123456',
    name: 'PC',
  })
  const badV2Uri = `dsbot://pair?${badV2Query}`
  assert.throws(() => parsePairingUri(badV2Uri), /invalid channel descriptors/)
  assert.ok(pairingUri({ server: 'wss://relay.example.com/v1/link', hostDeviceId: hostKeys.deviceId, hostKey: hostKeys.publicKey, code: '123456', name: 'PC' }).startsWith('dsbot://'))

  // 4. P2 #3: builtin:custom-relay declares usesCloudAuth: false AND never invokes resolveCloudToken at runtime.
  let tokenLookups = 0
  const hubStub = {
    hostDeviceId: hostKeys.deviceId,
    hostPublicKey: hostKeys.publicKey,
    acceptCarrierSession: () => ({ accepted: false, code: 'STOPPED', message: 'stopped' }),
  }
  const customProvider = createCustomRelayProvider({
    defaultServer: 'wss://relay.dsbot.app/v1/link',
    getHostIdentity: () => hostKeys,
    getAccessToken: () => 'tok-host',
    getHostName: () => 'TestPC',
    resolveCloudToken: async () => { tokenLookups += 1; return 'tok-should-never-be-fetched' },
    createSocketFn: () => {
      const sock = {
        readyState: 0,
        binaryType: 'arraybuffer',
        close() { this.readyState = 3 },
      }
      queueMicrotask(() => { sock.onclose?.({ code: 1006, reason: '' }) })
      return sock
    },
  })
  assert.equal(customProvider.usesCloudAuth, false)
  const customInst = customProvider.create({ channelId: 'custom-relay', hub: hubStub }, { server: 'wss://self-hosted.example.com/v1/link' })
  await customInst.start(new AbortController().signal)
  await new Promise(resolve => setTimeout(resolve, 30))
  await customInst.stop()
  assert.equal(tokenLookups, 0, 'builtin:custom-relay must never resolve Cloud Auth tokens')
})
