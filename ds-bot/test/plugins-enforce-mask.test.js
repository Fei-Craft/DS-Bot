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
import { createRuntime, defineBotPlugin, defineBrowserProvider } from '../index.js'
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

function makePluginManager(bundles, calls, options = {}) {
  const map = new Map(bundles.map(bundle => [bundle.name, { ...bundle }]))
  return {
    async listBundles() { return [...map.values()].map(bundle => ({ ...bundle })) },
    async setBundleEnabled(name, enabled) {
      calls.push([name, enabled])
      const bundle = map.get(name)
      if (!enabled) {
        if (bundle) bundle.enabled = false
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'disable', target: name, enabled }
      }
      const enableApp = typeof options.enableApplication === 'function'
        ? options.enableApplication(name)
        : (options.enableApplication ?? 'applied')
      if (enableApp === 'overridden') {
        return { changed: false, application: 'overridden', stage: 'enable', target: name, enabled: bundle?.enabled ?? false }
      }
      if (bundle) bundle.enabled = true
      if (enableApp === 'restart-required') {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: name, enabled }
      }
      options.onEnable?.(name)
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

test('native browser restart-required recovery stays on builtin:readonly across grantPluginConsent and subsequent reconciles', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-native-restart-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'native-restart-pkg'
  const nativeId = 'ext:native-restart'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, { enableApplication: 'restart-required' })
  let mountCount = 0
  const h = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  h.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Native Restart Browser',
    packageName: pkg,
    controlsPane: false,
    toolPrefixes: ['nativehelper_'],
    mount() {
      mountCount += 1
      return { dispose() {} }
    },
  }))
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)
  assert.equal(mountCount, 1)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), true, 'external browser hides read_browser while mounted')

  // Drift bytes so enforcement disables the backing bundle with restart-required.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(calls, [[pkg, false]])
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true)

  // Approve consent: setBundleEnabled(true) flips bundle.enabled = true in profile
  // but returns restart-required. The slot must NOT prematurely mount the native
  // provider or hide builtin:readonly tools before the host restarts.
  const consentRes = await h.call('plugins-consent', { id: `provider:${nativeId}` })
  assert.equal(consentRes.ok, true)
  assert.deepEqual(calls, [[pkg, false], [pkg, true]])
  assert.equal(mountCount, 1, 'native provider must not remount before restart completes')
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false, 'read_browser must stay available on fallback')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false, 'open_browser must stay available on fallback')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true, 'native bundle tools stay masked until restart')
  assert.equal(consentRes.value.view.slots.browser.status, 'restart-required')
  assert.equal(consentRes.value.view.slots.browser.active, 'builtin:readonly')
  const nativeView = consentRes.value.view.plugins.find(p => p.id === nativeId)
  assert.equal(nativeView?.status, 'restart-required')
  assert.equal(nativeView?.restartReason, 'no-hmr')

  // A subsequent reconcilePlugins() before restart must keep the exact same barrier.
  await h.rt.reconcilePlugins()
  assert.equal(mountCount, 1)
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true)

  // Also verify direct consent restoration (without grantPluginConsent): first reconcile
  // re-enables with restart-required, second reconcile still keeps builtin:readonly active.
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-native-restore-')
  const original2 = 'export const rev = 1\n'
  writeFileSync(join(dir2, 'index.js'), original2)
  const pkg2 = 'native-restore-pkg'
  const nativeId2 = 'ext:native-restore'
  const bundles2 = [makeBundle(pkg2, dir2, true)]
  const calls2 = []
  const pm2 = makePluginManager(bundles2, calls2, { enableApplication: 'restart-required' })
  let mountCount2 = 0
  const h2 = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId2}` } }),
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  h2.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId2,
    name: 'Native Restore Browser',
    packageName: pkg2,
    controlsPane: false,
    toolPrefixes: ['natres_'],
    mount() {
      mountCount2 += 1
      return { dispose() {} }
    },
  }))
  await h2.rt.reconcilePlugins()
  assert.equal(mountCount2, 1)

  writeFileSync(join(dir2, 'index.js'), 'export const rev = 2 // tampered\n')
  await h2.rt.reconcilePlugins()
  assert.deepEqual(calls2, [[pkg2, false]])
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Restore original bytes so reconcileSlotInner triggers restart-required re-enable.
  writeFileSync(join(dir2, 'index.js'), original2)
  await h2.rt.reconcilePlugins()
  assert.deepEqual(calls2, [[pkg2, false], [pkg2, true]])
  assert.equal(mountCount2, 1)
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Second reconcile sees bundle.enabled === true in profile + pendingRestartPackages:
  // must stay on builtin:readonly and keep read_browser/open_browser available.
  await h2.rt.reconcilePlugins()
  assert.equal(mountCount2, 1)
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'natres_open'), true)
})

test('application overridden never clears masks or mounts during enforceBundleGateAlignment and native recovery', async (t) => {
  // 1. Non-slot auto-recovery in enforceBundleGateAlignment()
  const dir1 = tempDir(t, 'ds-bot-enforce-mask-ov-auto-')
  const original1 = 'export const rev = 1\n'
  writeFileSync(join(dir1, 'index.js'), original1)
  const pkg1 = 'overridden-auto-pkg'
  const bundles1 = [makeBundle(pkg1, dir1, true)]
  const calls1 = []
  const pmOpts1 = { enableApplication: 'overridden' }
  const pm1 = makePluginManager(bundles1, calls1, pmOpts1)
  const h1 = startRuntime({
    state: pluginState({ bundleTools: { [pkg1]: ['ov_auto_tool'] } }),
    services: { pluginManager: pm1 },
  })
  t.after(h1.stop)
  await h1.rt.load()
  await h1.rt.reconcilePlugins()

  writeFileSync(join(dir1, 'index.js'), 'export const rev = 2 // tampered\n')
  await h1.rt.reconcilePlugins()
  assert.deepEqual(calls1, [[pkg1, false]])
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg1], ['ov_auto_tool'])
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'ov_auto_tool'), true)

  // Restore original bytes while DSH reports `overridden`: masks, pendingRestart, and
  // enforcementDisabled must all remain intact.
  writeFileSync(join(dir1, 'index.js'), original1)
  await h1.rt.reconcilePlugins()
  assert.deepEqual(calls1, [[pkg1, false], [pkg1, true]])
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true, 'overridden enable must not clear pendingRestart')
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg1], ['ov_auto_tool'], 'overridden enable must not clear knownTools')
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'ov_auto_tool'), true, 'overridden enable must keep tool blocked')

  // Once the override is lifted and DSH applies live enable, enforcementDisabled is
  // still present so recovery succeeds and clears masks.
  pmOpts1.enableApplication = 'applied'
  await h1.rt.reconcilePlugins()
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h1.rt.state.plugins.knownTools[pkg1], undefined)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'ov_auto_tool'), false)

  // 2. Native browser slot recovery in reconcileSlotInner()
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-ov-native-')
  writeFileSync(join(dir2, 'index.js'), 'export const rev = 1\n')
  const pkg2 = 'overridden-native-pkg'
  const nativeId = 'ext:native-overridden'
  const bundles2 = [makeBundle(pkg2, dir2, true)]
  const calls2 = []
  const pm2 = makePluginManager(bundles2, calls2, { enableApplication: 'overridden' })
  let mountCount = 0
  const h2 = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  h2.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Native Overridden Browser',
    packageName: pkg2,
    controlsPane: false,
    toolPrefixes: ['ovnat_'],
    mount() {
      mountCount += 1
      return { dispose() {} }
    },
  }))
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)
  assert.equal(mountCount, 1)

  const consentBefore = structuredClone(h2.rt.state.plugins.consent)
  for (const record of Object.values(h2.rt.state.plugins.consent)) record.fingerprint = 'stale-fingerprint'
  await h2.rt.reconcilePlugins()
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg2], ['ovnat_'])
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'ovnat_go'), true)

  for (const [key, record] of Object.entries(consentBefore)) Object.assign(h2.rt.state.plugins.consent[key], record)
  await h2.rt.reconcilePlugins()
  assert.equal(mountCount, 1, 'overridden native enable must not remount the native provider')
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h2.rt.plugins.summaryView().pendingRestart, true)
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg2], ['ovnat_'])
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'ovnat_go'), true)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
})

test('setSlot automatically captures unprefixed bundleTools without hand-seeding and masks on drift', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-slot-capture-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'unprefixed-slot-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, false)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'unprefixed_slot_nav')) {
        hostTools.push({ name: 'unprefixed_slot_nav' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Unprefixed Slot Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: [],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  assert.equal(h.rt.state.plugins.bundleTools[pkg], undefined, 'bundleTools must start empty without hand-seeding')

  await h.rt.plugins.setSlot('browser', id)
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['unprefixed_slot_nav'])
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_slot_nav'), false)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['unprefixed_slot_nav'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_slot_nav'), true)
})

test('grantPluginConsent automatically captures unprefixed bundleTools without hand-seeding and masks on kill list', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-consent-capture-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'unprefixed-consent-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, false)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  let killActive = false
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'unprefixed_consent_exec')) {
        hostTools.push({ name: 'unprefixed_consent_exec' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'revoked after consent activation' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  assert.equal(h.rt.state.plugins.bundleTools[pkg], undefined, 'bundleTools must start empty without hand-seeding')

  const granted = await h.call('plugins-consent', { id })
  assert.equal(granted.ok, true)
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['unprefixed_consent_exec'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_consent_exec'), false)

  killActive = true
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['unprefixed_consent_exec'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_consent_exec'), true)
})

test('pluginDeniedRules still masks knownTools and knownPrefixes for a pending-restart slot bundle while slotsSuspended is active', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-suspended-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'suspended-slot-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, false)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'suspended_exact_tool')) {
        hostTools.push({ name: 'suspended_exact_tool' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Suspended Slot Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['suspbr_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.plugins.setSlot('browser', id)
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg)
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['suspended_exact_tool'])

  // Enter Agent plugin surface: suspends slot reconciliation while keeping the existing
  // slot:browser mount object inside activeMounts.
  const surfRes = await h.call('plugins-surface', { mode: 'agent' })
  assert.equal(surfRes.ok, true)
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg, 'slot mount remains in activeMounts while slotsSuspended')
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['suspended_exact_tool'])
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['suspbr_'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspended_exact_tool'), true, 'section 3 knownTools must still block pending-restart slot bundle')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspbr_open'), true, 'section 3 knownPrefixes must still block pending-restart slot bundle')
})

test('live auto re-enable in enforceBundleGateAlignment remounts non-slot native plugins in the same reconcile without clobbering unrelated consent blocks', async (t) => {
  const dirA = tempDir(t, 'ds-bot-enforce-mask-general-native-a-')
  const dirB = tempDir(t, 'ds-bot-enforce-mask-general-native-b-')
  const originalA = 'export const revA = 1\n'
  const originalB = 'export const revB = 1\n'
  writeFileSync(join(dirA, 'index.js'), originalA)
  writeFileSync(join(dirB, 'index.js'), originalB)
  const pkgA = 'general-native-blocked-pkg'
  const pkgB = 'general-native-pkg'
  const nativeIdA = 'ext:general-native-blocked'
  const nativeIdB = 'ext:general-native'
  // Order pkgA before pkgB so enforceBundleGateAlignment visits pkgA (blocked)
  // before pkgB (recovering live) in the same pass.
  const bundles = [makeBundle(pkgA, dirA, true), makeBundle(pkgB, dirB, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, { enableApplication: 'applied' })
  let mountCountA = 0
  let mountCountB = 0
  const h = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  h.rt.plugins.registerNative(defineBotPlugin({
    id: nativeIdA,
    name: 'Earlier Blocked Native Plugin',
    packageName: pkgA,
    toolPrefixes: ['genblk_'],
    mount() {
      mountCountA += 1
      return { dispose() {} }
    },
  }))
  h.rt.plugins.registerNative(defineBotPlugin({
    id: nativeIdB,
    name: 'General Native Plugin',
    packageName: pkgB,
    toolPrefixes: ['gennat_'],
    mount() {
      mountCountB += 1
      return { dispose() {} }
    },
  }))
  await h.rt.reconcilePlugins()
  assert.equal(mountCountA, 1)
  assert.equal(mountCountB, 1)
  assert.ok(h.rt.plugins.getActiveMount(`plugin:${nativeIdA}`))
  assert.ok(h.rt.plugins.getActiveMount(`plugin:${nativeIdB}`))

  // Both bundles drift and are enforcement-disabled with restart-required.
  writeFileSync(join(dirA, 'index.js'), 'export const revA = 2 // tampered\n')
  writeFileSync(join(dirB, 'index.js'), 'export const revB = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getActiveMount(`plugin:${nativeIdA}`), null)
  assert.equal(h.rt.plugins.getActiveMount(`plugin:${nativeIdB}`), null)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'genblk_run'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'gennat_run'), true)

  // Restore ONLY pkgB: live auto re-enable must remount nativeIdB inside the SAME
  // reconcilePlugins() pass while leaving nativeIdA's `consent-required` intact
  // (never overwritten with `unavailable`, which would hide Approve in Settings).
  writeFileSync(join(dirB, 'index.js'), originalB)
  await h.rt.reconcilePlugins()
  assert.equal(mountCountA, 1)
  assert.equal(mountCountB, 2, 'non-slot native plugin must remount in the same reconcile pass')
  assert.equal(h.rt.plugins.getActiveMount(`plugin:${nativeIdA}`), null)
  assert.ok(h.rt.plugins.getActiveMount(`plugin:${nativeIdB}`))
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'gennat_run'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'genblk_run'), true)
  const view = await h.rt.plugins.buildPluginsView()
  const itemA = view.plugins.find(p => p.id === nativeIdA)
  const itemB = view.plugins.find(p => p.id === nativeIdB)
  assert.equal(itemB?.status, 'ready')
  assert.equal(itemB?.active, true)
  assert.equal(itemA?.status, 'consent-required', 'unrelated blocked native plugin must keep consent-required instead of unavailable')
  assert.equal(itemA?.consentRequired, true, 'Settings must still offer Approve for the unrelated blocked native plugin')
})

test('legacy entries with only top-level packageName preserve declared toolPrefixes on restart-required disable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-legacy-pkg-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'legacy-top-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        'dsh:legacy-top-pkg': {
          id: 'dsh:legacy-top-pkg',
          name: 'Legacy Top Package',
          kind: 'dsh',
          packageName: pkg,
          toolPrefixes: ['legacytop_'],
          install: { spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['legacytop_'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'legacytop_lazy'), true)
})

test('enforceBundleGateAlignment reapplies in-memory tool masks even when rt.save() fails transiently', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-save-fail-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'savefail-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        'dsh:savefail-pkg': {
          id: 'dsh:savefail-pkg',
          name: 'Save Fail Plugin',
          kind: 'dsh',
          toolPrefixes: ['savefail_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  let sawBlockedDuringReapply = false
  const origReapply = h.rt.reapplyToolMasks
  h.rt.reapplyToolMasks = (...args) => {
    if (h.rt.isPluginToolBlockedForBot('bot-1', 'savefail_op')) sawBlockedDuringReapply = true
    return origReapply?.(...args)
  }
  const origSave = h.rt.save
  h.rt.save = async () => { throw new Error('transient disk lock') }
  try {
    writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
    await h.rt.reconcilePlugins()
  } finally {
    h.rt.save = origSave
    h.rt.reapplyToolMasks = origReapply
  }
  assert.equal(sawBlockedDuringReapply, true, 'reapplyToolMasks must run after setting in-memory denial state and before rt.save() so transient save errors cannot skip masking')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'savefail_op'), true)
})

test('enforceBundleGateAlignment auto re-enable captures newly registered unprefixed tools without hand-seeding', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-auto-capture-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'auto-capture-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'auto_recovered_tool')) {
        hostTools.push({ name: 'auto_recovered_tool' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.state.plugins.bundleTools[pkg], undefined, 'bundleTools starts empty without hand-seeding')

  // First drift disables the bundle; restoring bytes triggers live auto re-enable in
  // enforceBundleGateAlignment(), which must capture the newly exposed tool.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  writeFileSync(join(dir, 'index.js'), original)
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['auto_recovered_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'auto_recovered_tool'), false)

  // Subsequent drift immediately masks the auto-captured tool before restart.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 3 // tampered again\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['auto_recovered_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'auto_recovered_tool'), true)
})
