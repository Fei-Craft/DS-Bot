// Regression coverage for enforceBundleGateAlignment()'s restart-required path.
//
// A kill-list revocation / consent drift that DSH can only apply after a restart must
// still mask the bundle's tools for every Bot immediately: record the pending restart,
// persist the bundle's known tool prefixes / captured tool names, and reapply masks.
// When the approval is restored and the auto re-enable succeeds, that knowledge must be
// cleared and the masks reapplied again.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBrowserProvider } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEMP_ROOT = process.env.DSBOT_LAB_TMP || tmpdir()

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(TEMP_ROOT, prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function startRuntime({ state, config = {}, services = {} } = {}) {
  const home = mkdtempSync(join(TEMP_ROOT, 'ds-bot-enforce-mask-home-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, stop, home }
}

function pluginState(plugins = {}) {
  return {
    version: 1,
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
    rooms: {},
    plugins: {
      slots: { browser: 'builtin:bot-browser' },
      enabled: {},
      offFor: {},
      custom: {},
      snapshots: {},
      sources: [],
      knownPrefixes: {},
      knownTools: {},
      bundleTools: {},
      consent: {},
      ...plugins,
    },
  }
}

function makeBundle(name, dir, enabled = true) {
  return {
    name,
    official: false,
    availability: 'profile',
    version: '1.0.0',
    source: `link:${dir}`,
    installed: true,
    enabled,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
  }
}

function makePluginManager(bundles, calls, { enableApplication = 'applied' } = {}) {
  const map = new Map(bundles.map(bundle => [bundle.name, { ...bundle }]))
  return {
    async listBundles() { return [...map.values()].map(bundle => ({ ...bundle })) },
    async setBundleEnabled(name, enabled) {
      calls.push([name, enabled])
      const bundle = map.get(name)
      if (bundle) bundle.enabled = enabled
      if (!enabled) {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'disable', target: name, enabled }
      }
      if (enableApplication === 'restart-required') {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: name, enabled }
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
}

function spyReapply(rt) {
  const original = rt.reapplyToolMasks
  const spy = { calls: 0 }
  rt.reapplyToolMasks = (...args) => {
    spy.calls += 1
    return original?.(...args)
  }
  return spy
}

test('enforceBundleGateAlignment masks a kill-listed restart-required bundle immediately', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-kill-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')

  const bundles = [makeBundle('prefix-kill-pkg', dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        'dsh:prefix-kill-pkg': {
          id: 'dsh:prefix-kill-pkg',
          name: 'Prefix Kill Plugin',
          kind: 'dsh',
          toolPrefixes: ['killpfx_', 'killpfx-'],
          install: { packageName: 'prefix-kill-pkg', spec: `link:${dir}` },
        },
      },
      bundleTools: { 'prefix-kill-pkg': ['captured_kill_tool'] },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:prefix-kill-pkg', reason: 'kill-list regression test' }],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const reapply = spyReapply(h.rt)
  // Refresh the catalog so its embedded kill list is applied before enforcement.
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['prefix-kill-pkg', false]], 'kill-listed bundle must be disabled in the profile')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes['prefix-kill-pkg'], ['killpfx_', 'killpfx-'])
  assert.deepEqual(h.rt.state.plugins.knownTools['prefix-kill-pkg'], ['captured_kill_tool'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'restart-required disable must be visible in pendingRestart')
  assert.ok(reapply.calls >= 1, 'rt.reapplyToolMasks() must run so tool masks take effect immediately')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'killpfx_open'), true, 'prefixed tools must be blocked before restart')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'captured_kill_tool'), true, 'captured exact tools must be blocked before restart')

  const view = await h.rt.plugins.buildPluginsView()
  const item = view.plugins.find(entry => entry.id === 'dsh:prefix-kill-pkg')
  assert.ok(item)
  assert.equal(item.killed, true, 'killed security status must stay visible')
  assert.equal(item.status, 'killed', 'securityViewFields must keep precedence over restart-required')
  assert.equal(item.restartReason, 'no-hmr')
})

test('enforceBundleGateAlignment masks a consent-drifted restart-required bundle, then clears masks after auto re-enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-drift-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)

  // No toolPrefixes: a format:1 community bundle whose exact tool names were captured
  // at runtime into store.bundleTools.
  const bundles = [makeBundle('captured-tools-pkg', dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({ bundleTools: { 'captured-tools-pkg': ['community_workflow_run'] } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  await h.rt.reconcilePlugins()
  assert.equal(bundles[0].enabled, true, 'the first pass records a consent baseline instead of disabling')
  assert.ok(h.rt.state.plugins.consent['dsh:captured-tools-pkg']?.fingerprint, 'consent baseline must be recorded')
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)

  const reapply = spyReapply(h.rt)
  const reapplyBeforeDisable = reapply.calls
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['captured-tools-pkg', false]])
  assert.deepEqual(h.rt.state.plugins.knownTools['captured-tools-pkg'], ['community_workflow_run'])
  assert.equal(h.rt.state.plugins.knownPrefixes['captured-tools-pkg'], undefined)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.ok(reapply.calls > reapplyBeforeDisable, 'reapplyToolMasks must be called after recording the restart-required disable')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'community_workflow_run'), true)

  const view = await h.rt.plugins.buildPluginsView()
  const item = view.plugins.find(entry => entry.id === 'dsh:captured-tools-pkg')
  assert.ok(item)
  assert.equal(item.consentRequired, true, 'consent drift status must stay visible')
  assert.equal(item.status, 'consent-required')
  assert.equal(item.restartReason, 'no-hmr')

  // Restore the original bytes so the earlier consent fingerprint matches again. The
  // auto re-enable branch returns `applied` and must clear the mask state.
  writeFileSync(join(dir, 'index.js'), original)
  const reapplyBeforeEnable = reapply.calls
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['captured-tools-pkg', false], ['captured-tools-pkg', true]])
  assert.equal(bundles[0].enabled, true)
  assert.equal(h.rt.state.plugins.knownTools['captured-tools-pkg'], undefined)
  assert.equal(h.rt.state.plugins.knownPrefixes['captured-tools-pkg'], undefined)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'successful auto re-enable must clear pendingRestart')
  assert.ok(reapply.calls > reapplyBeforeEnable, 'reapplyToolMasks must be called after clearing the restart-required mask state')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'community_workflow_run'), false)
})

test('enforceBundleGateAlignment keeps masks when the auto re-enable still needs a restart', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-reenable-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)

  const bundles = [makeBundle('restart-enable-pkg', dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, { enableApplication: 'restart-required' })
  const h = startRuntime({
    state: pluginState({ bundleTools: { 'restart-enable-pkg': ['community_workflow_run'] } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  await h.rt.reconcilePlugins()
  assert.ok(h.rt.state.plugins.consent['dsh:restart-enable-pkg']?.fingerprint)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools['restart-enable-pkg'], ['community_workflow_run'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  writeFileSync(join(dir, 'index.js'), original)
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['restart-enable-pkg', false], ['restart-enable-pkg', true]])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'restart-required re-enable is still pending a restart')
  assert.equal(h.rt.state.plugins.knownTools['restart-enable-pkg']?.[0], 'community_workflow_run', 'masks must stay until the restart completes')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'community_workflow_run'), true)

  const view = await h.rt.plugins.buildPluginsView()
  const item = view.plugins.find(entry => entry.id === 'dsh:restart-enable-pkg')
  assert.ok(item)
  assert.equal(item.status, 'restart-required')
  assert.equal(item.restartReason, 'no-hmr')
})

test('native browser live recovery clears the pending disable marker and stale tool masks', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-native-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'native-recover-pkg'
  const nativeId = 'ext:native-recover'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  h.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Native Recover Browser',
    packageName: pkg,
    toolPrefixes: ['nativehelper_'],
    mount() { return { dispose() {} } },
  }))
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)

  const consentBefore = structuredClone(h.rt.state.plugins.consent)
  for (const record of Object.values(h.rt.state.plugins.consent)) record.fingerprint = 'stale-fingerprint'
  await h.rt.reconcilePlugins()
  assert.deepEqual(calls, [[pkg, false]])
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['nativehelper_'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true)

  // Restore consent: the native slot branch re-enables the bundle live. The pending
  // marker and masks recorded by the enforcement disable must be cleared.
  for (const [key, record] of Object.entries(consentBefore)) Object.assign(h.rt.state.plugins.consent[key], record)
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [[pkg, false], [pkg, true]])
  assert.equal(bundles[0].enabled, true)
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'live enable must clear the pending disable marker')
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined, 'live enable must clear the recorded tool prefixes')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), false)
})

test('a selected DSH browser bundle mounts again in the same reconcile after a live auto re-enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-slot-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'slotbrowser-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      slots: { browser: id },
      snapshots: {
        [id]: {
          id,
          name: 'Slot Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['slotbr_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id)
  assert.ok(h.rt.state.plugins.consent[id]?.fingerprint)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(calls, [[pkg, false]])
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['slotbr_'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  writeFileSync(join(dir, 'index.js'), original)
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [[pkg, false], [pkg, true]])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined)
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id, 'the selected browser must remount after a live auto re-enable')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'slotbr_open'), false)
})
