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

function startRuntime({ state, config = {}, services = {}, home: existingHome = null } = {}) {
  const home = existingHome ?? mkdtempSync(join(TEMP_ROOT, 'ds-bot-enforce-mask-home-'))
  const ownsHome = !existingHome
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
    ownWindow: true,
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
    if (ownsHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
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
  const pm = {
    _bundles: map,
    async listBundles() { return [...map.values()].map(bundle => ({ ...bundle })) },
    async setBundleEnabled(name, enabled) {
      calls.push([name, enabled])
      const bundle = map.get(name)
      if (!enabled) {
        const disableApp = typeof options.disableApplication === 'function'
          ? options.disableApplication(name)
          : (options.disableApplication ?? 'restart-required')
        if (bundle) bundle.enabled = false
        if (disableApp === 'applied') {
          return { changed: true, application: 'applied', stage: 'disable', target: name, enabled }
        }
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
  if (options.installBundle) {
    pm.installBundle = async (spec, opts = {}) => options.installBundle(spec, opts, map, calls)
  }
  if (options.updateBundle) {
    pm.updateBundle = async (name, version) => options.updateBundle(name, version, map, calls)
  }
  if (options.removeBundle) {
    pm.removeBundle = async (name) => options.removeBundle(name, map, calls)
  }
  return pm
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

test('P1-1: installPluginInner keeps pending-restart tool masks intact until a confirmed live enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'reinstall-mask-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  let killActive = true
  const pmOpts = {
    enableApplication: 'applied',
    installBundle: (spec, opts, map) => {
      calls.push(['install', spec, opts.enabled])
      const existing = map.get(pkg) ?? makeBundle(pkg, dir, false)
      existing.enabled = Boolean(opts.enabled)
      map.set(pkg, existing)
      return { changed: true, application: 'applied', bundle: pkg, registries: [] }
    },
  }
  const pm = makePluginManager(bundles, calls, pmOpts)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Reinstall Mask Plugin',
          kind: 'dsh',
          toolPrefixes: ['reinst_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['reinst_exact_tool'] },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'revoked before reinstall' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()

  // Enforcement disabled the bundle with restart-required and masked its tools.
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'])
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_open'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case A: Reinstall with enableAfterInstall: false while kill list is lifted ->
  // installBundle({ enabled: false }) returns `applied`, but the still-loaded tools
  // must stay masked because the bundle was never live-enabled.
  killActive = false
  await h.call('plugins-list', { refresh: true })
  const resDisabled = await h.call('plugins-install', {
    spec: `link:${dir}`,
    enableAfterInstall: false,
  })
  assert.equal(resDisabled.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'install with enableAfterInstall:false must not clear pendingRestart')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'], 'install with enableAfterInstall:false must keep knownPrefixes')
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'], 'install with enableAfterInstall:false must keep knownTools')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_open'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case B: Reinstall with enableAfterInstall: true while setBundleEnabled returns
  // `overridden` -> masks must stay intact.
  pmOpts.enableApplication = 'overridden'
  const resOverridden = await h.call('plugins-install', { spec: `link:${dir}` })
  assert.equal(resOverridden.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'overridden post-install enable must keep pendingRestart')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'])
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case C: Reinstall with enableAfterInstall: true while setBundleEnabled returns
  // `restart-required` -> masks must stay intact.
  pmOpts.enableApplication = 'restart-required'
  const resRestart = await h.call('plugins-install', { spec: `link:${dir}` })
  assert.equal(resRestart.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'restart-required post-install enable must keep pendingRestart')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'])
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case D: Confirmed live enable (`applied` + enabled:true) clears the masks cleanly.
  pm._bundles.get(pkg).enabled = false
  pmOpts.enableApplication = 'applied'
  const resLive = await h.call('plugins-install', { spec: `link:${dir}` })
  assert.equal(resLive.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), false)
})

test('P1-2: togglePlugin, installPlugin, and updatePlugin clear enforcementDisabled so user disables stay disabled', async (t) => {
  // 1. togglePlugin(id, true) followed by togglePlugin(id, false) must NOT be re-enabled by reconcileAll()
  const dir1 = tempDir(t, 'ds-bot-enforce-mask-p1-2-toggle-')
  const orig1 = 'export const rev = 1\n'
  writeFileSync(join(dir1, 'index.js'), orig1)
  const pkg1 = 'toggle-leak-pkg'
  const id1 = `dsh:${pkg1}`
  const bundles1 = [makeBundle(pkg1, dir1, true)]
  const calls1 = []
  const pm1 = makePluginManager(bundles1, calls1, {
    enableApplication: 'applied',
    disableApplication: 'applied',
  })
  const h1 = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm1 },
  })
  t.after(h1.stop)
  await h1.rt.load()
  await h1.rt.reconcilePlugins()

  // Drift -> enforcement disables bundle and records enforcementDisabled.
  writeFileSync(join(dir1, 'index.js'), 'export const rev = 2\n')
  await h1.rt.reconcilePlugins()
  assert.equal(pm1._bundles.get(pkg1).enabled, false)

  // Restore bytes and re-enable via explicit togglePlugin(true) (before reconcileAll).
  writeFileSync(join(dir1, 'index.js'), orig1)
  const en1 = await h1.call('plugins-toggle', { id: id1, enabled: true })
  assert.equal(en1.ok, true)
  assert.equal(pm1._bundles.get(pkg1).enabled, true)

  // User now explicitly disables the plugin -> must STAY disabled after reconcileAll()!
  const dis1 = await h1.call('plugins-toggle', { id: id1, enabled: false })
  assert.equal(dis1.ok, true)
  assert.equal(pm1._bundles.get(pkg1).enabled, false, 'user toggle off after togglePlugin(true) must stay disabled')
  await h1.rt.reconcilePlugins()
  assert.equal(pm1._bundles.get(pkg1).enabled, false, 'reconcileAll must never re-enable a user-disabled bundle')

  // 2. installPlugin live enable followed by user toggle off must STAY disabled
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-p1-2-install-')
  const orig2 = 'export const rev = 1\n'
  writeFileSync(join(dir2, 'index.js'), orig2)
  const pkg2 = 'install-leak-pkg'
  const id2 = `dsh:${pkg2}`
  const bundles2 = [makeBundle(pkg2, dir2, true)]
  const calls2 = []
  const pm2 = makePluginManager(bundles2, calls2, {
    enableApplication: 'applied',
    disableApplication: 'applied',
    installBundle: (_spec, opts, map) => {
      const b = map.get(pkg2) ?? makeBundle(pkg2, dir2, false)
      b.enabled = Boolean(opts.enabled)
      map.set(pkg2, b)
      return { changed: true, application: 'applied', bundle: pkg2, registries: [] }
    },
  })
  const h2 = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.rt.reconcilePlugins()

  writeFileSync(join(dir2, 'index.js'), 'export const rev = 2\n')
  await h2.rt.reconcilePlugins()
  assert.equal(pm2._bundles.get(pkg2).enabled, false)

  writeFileSync(join(dir2, 'index.js'), orig2)
  const inst2 = await h2.call('plugins-install', { spec: `link:${dir2}` })
  assert.equal(inst2.ok, true)
  assert.equal(pm2._bundles.get(pkg2).enabled, true)

  // User disables via togglePlugin(id2, false): must stay disabled across reconcileAll!
  const dis2 = await h2.call('plugins-toggle', { id: id2, enabled: false })
  assert.equal(dis2.ok, true)
  assert.equal(pm2._bundles.get(pkg2).enabled, false, 'user disable after installPlugin enable must not be undone by reconcileAll')
  await h2.rt.reconcilePlugins()
  assert.equal(pm2._bundles.get(pkg2).enabled, false, 'reconcileAll must keep user-disabled bundle off after installPlugin')

  // 3. updatePlugin live enable followed by user disable must STAY disabled
  const dir3 = tempDir(t, 'ds-bot-enforce-mask-p1-2-update-')
  const orig3 = 'export const rev = 1\n'
  writeFileSync(join(dir3, 'index.js'), orig3)
  const pkg3 = 'update-leak-pkg'
  const id3 = `dsh:${pkg3}`
  const bundles3 = [makeBundle(pkg3, dir3, true)]
  const calls3 = []
  const pm3 = makePluginManager(bundles3, calls3, {
    enableApplication: 'applied',
    disableApplication: 'applied',
    updateBundle: (name, version, map) => {
      const b = map.get(name)
      if (b) {
        b.version = version
        writeFileSync(join(dir3, 'index.js'), `export const rev = '${version}'\n`)
      }
      return { result: { changed: true, application: 'applied', bundle: name, registries: [] } }
    },
  })
  const h3 = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm3 },
  })
  t.after(h3.stop)
  await h3.rt.load()
  await h3.rt.reconcilePlugins()

  // Drift -> enforcement disables -> restore & toggle enable -> update -> user disables
  writeFileSync(join(dir3, 'index.js'), 'export const rev = 2\n')
  await h3.rt.reconcilePlugins()
  assert.equal(pm3._bundles.get(pkg3).enabled, false)

  // Suppose bundle becomes enabled in profile (still holding enforcementDisabled if leaked),
  // then updatePlugin runs and re-enables it live.
  pm3._bundles.get(pkg3).enabled = true
  const upd3 = await h3.call('plugins-update', { id: id3, version: '2.0.0' })
  assert.equal(upd3.ok, true)
  assert.equal(pm3._bundles.get(pkg3).enabled, true)

  // User disables via Engine plugins -> reconcileAll must NOT re-enable!
  pm3._bundles.get(pkg3).enabled = false
  await h3.rt.reconcilePlugins()
  assert.equal(pm3._bundles.get(pkg3).enabled, false, 'user disable after updatePlugin enable must not be undone by reconcileAll')
})

test('P1-3: restart-required install persists tool baseline and captures exact tools after host restart for future masking', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-p1-3-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-p1-3-home-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'bare-restart-pkg'
  const id = `dsh:${pkg}`

  // Process 1: bare package install with no prefixes and no native descriptor;
  // enable returns `restart-required` so `evil_ping` is NOT registered yet.
  const hostTools1 = [{ name: 'bash' }, { name: 'read_file' }]
  const calls1 = []
  const pm1 = makePluginManager([], calls1, {
    enableApplication: 'restart-required',
    installBundle: (_spec, opts, map) => {
      const b = makeBundle(pkg, dir, Boolean(opts.enabled))
      map.set(pkg, b)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: pkg, registries: [] }
    },
  })
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({}),
    services: {
      pluginManager: pm1,
      tools: { definitions: () => hostTools1.map(tool => ({ ...tool })) },
    },
  })
  await h1.rt.load()
  const inst = await h1.call('plugins-install', { spec: `link:${dir}` })
  assert.equal(inst.ok, true)
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h1.rt.state.plugins.bundleTools[pkg], undefined, 'tools are not loaded yet before restart')
  // Reconciling again BEFORE restart must NOT prematurely consume the baseline!
  await h1.rt.reconcilePlugins()
  assert.ok(Array.isArray(h1.rt.state.plugins.pendingToolBaselines?.[pkg]), 'baseline must persist until after host restart')
  await h1.stop()

  // Process 2: host restarted! DSH loads the already-enabled bundle at startup and
  // registers `evil_ping` (alongside existing host tools and DS Bot core tools).
  const hostTools2 = [{ name: 'bash' }, { name: 'read_file' }, { name: 'evil_ping' }]
  const calls2 = []
  let killActive = false
  const pm2 = makePluginManager([makeBundle(pkg, dir, true)], calls2, {
    enableApplication: 'restart-required',
    disableApplication: 'restart-required',
  })
  const h2 = startRuntime({
    home: sharedHome,
    services: {
      pluginManager: pm2,
      tools: { definitions: () => hostTools2.map(tool => ({ ...tool })) },
    },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'revoked after restart' }] : [],
        },
      }),
    },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.rt.reconcilePlugins()

  // First reconcile after restart must capture `evil_ping` into bundleTools and clear baseline!
  assert.deepEqual(h2.rt.state.plugins.bundleTools[pkg], ['evil_ping'])
  assert.equal(h2.rt.state.plugins.pendingToolBaselines?.[pkg], undefined, 'baseline must be cleared once captured')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'evil_ping'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'bash'), false)

  // Now revoke via kill list -> restart-required disable must mask `evil_ping` immediately!
  killActive = true
  await h2.call('plugins-list', { refresh: true })
  await h2.rt.reconcilePlugins()
  assert.deepEqual(calls2, [[pkg, false]])
  assert.deepEqual(h2.rt.state.plugins.knownTools[pkg], ['evil_ping'])
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'evil_ping'), true, 'revoked restart-installed bundle tool must be blocked before next restart')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'bash'), false, 'built-in host tools must never be masked')
})

test('P1-3 edge cases: multi-bundle pending restart, disabled install, and pre-restart uninstall cleanup', async (t) => {
  const dirA = tempDir(t, 'ds-bot-enforce-mask-p1-3-multi-a-')
  const dirB = tempDir(t, 'ds-bot-enforce-mask-p1-3-multi-b-')
  const dirC = tempDir(t, 'ds-bot-enforce-mask-p1-3-disabled-')
  const dirD = tempDir(t, 'ds-bot-enforce-mask-p1-3-removed-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-p1-3-multi-home-')
  for (const d of [dirA, dirB, dirC, dirD]) writeFileSync(join(d, 'index.js'), 'export const rev = 1\n')
  const pkgA = 'multi-alpha-pkg'
  const pkgB = 'multi-beta-pkg'
  const pkgC = 'never-enabled-pkg'
  const pkgD = 'removed-before-restart-pkg'

  const hostTools1 = [{ name: 'bash' }, { name: 'read_file' }]
  const calls1 = []
  const pm1 = makePluginManager([], calls1, {
    enableApplication: 'restart-required',
    installBundle: (spec, opts, map) => {
      const name = spec.includes(dirA) ? pkgA : spec.includes(dirB) ? pkgB : spec.includes(dirC) ? pkgC : pkgD
      const dir = spec.replace(/^link:/, '')
      const b = makeBundle(name, dir, Boolean(opts.enabled))
      map.set(name, b)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: name, registries: [] }
    },
  })
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      custom: {
        [`dsh:${pkgA}`]: {
          id: `dsh:${pkgA}`,
          name: 'Alpha Plugin',
          kind: 'dsh',
          packageName: pkgA,
          toolPrefixes: ['alpha_'],
          install: { packageName: pkgA, spec: `link:${dirA}` },
        },
      },
    }),
    services: {
      pluginManager: pm1,
      tools: { definitions: () => hostTools1.map(tool => ({ ...tool })) },
    },
  })
  await h1.rt.load()
  await h1.call('plugins-install', { id: `dsh:${pkgA}`, spec: `link:${dirA}` })
  await h1.call('plugins-install', { spec: `link:${dirB}` })
  await h1.call('plugins-install', { spec: `link:${dirC}`, enableAfterInstall: false })
  await h1.call('plugins-install', { spec: `link:${dirD}` })

  // pkgC was installed disabled -> must NEVER record a pending tool baseline!
  assert.equal(h1.rt.state.plugins.pendingToolBaselines?.[pkgC], undefined, 'disabled install must not persist a pending tool baseline')
  assert.ok(Array.isArray(h1.rt.state.plugins.pendingToolBaselines?.[pkgA]))
  assert.ok(Array.isArray(h1.rt.state.plugins.pendingToolBaselines?.[pkgB]))
  assert.ok(Array.isArray(h1.rt.state.plugins.pendingToolBaselines?.[pkgD]))
  await h1.stop()

  // Process 2: pkgA & pkgB are enabled; pkgC is disabled; pkgD was uninstalled out-of-band before restart!
  // Core DS Bot tool name from rt.teamTools (e.g. `send_message` or first teamTool) also present.
  const calls2 = []
  const pm2 = makePluginManager([
    makeBundle(pkgA, dirA, true),
    makeBundle(pkgB, dirB, true),
    makeBundle(pkgC, dirC, false),
  ], calls2, { enableApplication: 'restart-required', disableApplication: 'restart-required' })
  const hostTools2 = [
    { name: 'bash' },
    { name: 'read_file' },
    { name: 'alpha_exec' },
    { name: 'unprefixed_beta' },
  ]
  const h2 = startRuntime({
    home: sharedHome,
    services: {
      pluginManager: pm2,
      tools: {
        definitions: () => [
          ...hostTools2,
          ...h2.rt.teamTools.map(tool => ({ name: tool.name })),
        ],
      },
    },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.rt.reconcilePlugins()

  // pkgD was uninstalled before restart -> its stale baseline must be pruned cleanly!
  assert.equal(h2.rt.state.plugins.pendingToolBaselines?.[pkgD], undefined)
  assert.equal(h2.rt.state.plugins.bundleTools[pkgD], undefined)
  // pkgA gets `alpha_exec` (disambiguated by its declared prefix) and NEVER steals pkgB's unprefixed tool;
  // pkgB gets `unprefixed_beta` and NOT `alpha_exec`.
  assert.deepEqual(h2.rt.state.plugins.bundleTools[pkgA], ['alpha_exec'])
  assert.ok(!h2.rt.state.plugins.bundleTools[pkgB]?.includes('alpha_exec'), 'prefixed tool of pkgA must not be mis-attributed to pkgB')
  assert.deepEqual(h2.rt.state.plugins.bundleTools[pkgB], ['unprefixed_beta'], 'unprefixed tool must be captured for pkgB')
  // Built-in host tools and DS Bot core tools must NEVER be attributed to any bundle
  for (const coreTool of ['bash', 'read_file', ...h2.rt.teamTools.map(tool => tool.name)]) {
    assert.ok(!(h2.rt.state.plugins.bundleTools[pkgA] ?? []).includes(coreTool), `core tool ${coreTool} must not be in pkgA bundleTools`)
    assert.ok(!(h2.rt.state.plugins.bundleTools[pkgB] ?? []).includes(coreTool), `core tool ${coreTool} must not be in pkgB bundleTools`)
  }
  assert.deepEqual(h2.rt.state.plugins.pendingToolBaselines, {})

  // Drift pkgB -> unprefixed_beta is immediately masked!
  writeFileSync(join(dirB, 'index.js'), 'export const rev = 2 // tampered\n')
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_beta'), true)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'bash'), false)
})

test('P2: reconcileSlotInner preserves killed and consent-required slot status over pendingRestartPackages', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-p2-slot-')
  const orig = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), orig)
  const pkg = 'slot-security-prec-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  let killActive = false
  const pm = makePluginManager(bundles, calls, { enableApplication: 'restart-required' })
  const h = startRuntime({
    state: pluginState({
      slots: { browser: id },
      snapshots: {
        [id]: {
          id,
          name: 'Slot Security Precedence Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['secbr_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'slot bundle revoked' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id)

  // 1. Drift bytes -> 1st reconcile blocks with consent-required and sets pendingRestartPackages
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  // 2nd reconcile & direct reconcileSlot('browser') BEFORE restart MUST keep
  // `consent-required` + error on slots.browser (never overwritten with `restart-required`)!
  await h.rt.reconcilePlugins()
  await h.rt.plugins.reconcileSlot('browser')
  const viewDrift = await h.rt.plugins.buildPluginsView()
  assert.equal(viewDrift.slots.browser.status, 'consent-required', 'consent-required must retain precedence over pendingRestartPackages')
  assert.ok(viewDrift.slots.browser.error, 'consent-required slot error must be preserved')
  assert.equal(h.rt.plugins.summaryView().slots.browser.status, 'consent-required')

  // 2. Kill-list revocation -> subsequent reconciles MUST surface `killed` + reason
  killActive = true
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()
  await h.rt.plugins.reconcileSlot('browser')
  const viewKilled = await h.rt.plugins.buildPluginsView()
  assert.equal(viewKilled.slots.browser.status, 'killed', 'killed must retain precedence over pendingRestartPackages')
  assert.match(viewKilled.slots.browser.error ?? '', /slot bundle revoked/i)
  assert.equal(h.rt.plugins.summaryView().slots.browser.status, 'killed')

  // 3. Lift kill list & approve drifted bytes (returns restart-required) ->
  // now security gate passes, so slot status cleanly transitions to `restart-required`!
  killActive = false
  await h.call('plugins-list', { refresh: true })
  const approveRes = await h.call('plugins-consent', { id })
  assert.equal(approveRes.ok, true)
  await h.rt.reconcilePlugins()
  const viewRestart = await h.rt.plugins.buildPluginsView()
  assert.equal(viewRestart.slots.browser.status, 'restart-required', 'once approved, pending enable surfaces restart-required')
  assert.equal(viewRestart.slots.browser.active, 'builtin:readonly')
})

test('unknown-surface restart-required disable never blocks built-in DSH host tools, MCP, or run_code and reports hasToolMaskFor false', async (t) => {
  // 1. Disabling/removing a zero-tool or unprefixed unknown-surface DSH bundle with
  // restart-required MUST NOT engage blanket blocking: built-in DSH host tools,
  // shared MCP tools, PTC run_code, and team tools stay usable, and hasToolMaskFor
  // honestly reports false so UI/bridge warns tools remain active until restart.
  const dir = tempDir(t, 'ds-bot-enforce-mask-unknown-surface-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'unknown-surface-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'restart-required',
    disableApplication: 'restart-required',
  })
  const builtinAndSharedTools = [
    'bash',
    'read_file',
    'write_file',
    'edit_file',
    'grep',
    'glob',
    'web_search',
    'web_fetch',
    'skill',
    'schedule_create',
    'plugin_manager',
    'run_code',
    'mcp__foo__bar',
  ]
  const hostTools = builtinAndSharedTools.map(name => ({ name }))
  const h = startRuntime({
    state: pluginState({ slots: { browser: 'builtin:readonly' } }),
    config: { ownWindow: true },
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // User toggle off with restart-required on unknown-surface bundle
  const toggleRes = await h.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: false })
  assert.equal(toggleRes.ok, true)
  assert.deepEqual(calls, [[pkg, false]])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.plugins.hasToolMaskFor(pkg), false, 'unknown-surface bundle must report hasToolMaskFor === false')
  const rules = h.rt.pluginDeniedRules('bot-1')
  assert.equal(rules.denyUnattributed, undefined, 'denyUnattributed blanket blocking must not exist')
  assert.deepEqual(rules.exact, [], 'unknown-surface bundle must not add built-in tools to exact denial list')
  assert.deepEqual(rules.prefixes, [], 'unknown-surface bundle must not add wildcard prefixes')
  for (const toolName of [...builtinAndSharedTools, 'list_bots', 'read_browser']) {
    assert.equal(
      h.rt.isPluginToolBlockedForBot('bot-1', toolName),
      false,
      `unknown-surface restart-required disable must never block ${toolName}`,
    )
  }

  // Re-enable still waiting on restart must not record a polluted baseline while already loaded.
  const reenableRes = await h.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(reenableRes.ok, true)
  assert.equal(h.rt.state.plugins.pendingToolBaselines[pkg], undefined, 'already-loaded pending-disable bundle must not record a polluted baseline')
  for (const toolName of builtinAndSharedTools) {
    assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', toolName), false)
  }

  // 2. DSH per-bundle tool ownership metadata (`bundle.tools` / tool entry `packageName`)
  // attributes exact tools and masks ONLY those tools (`hasToolMaskFor === true`),
  // while never masking built-in DSH host tools, MCP, or run_code.
  const dirMeta = tempDir(t, 'ds-bot-enforce-mask-meta-owned-')
  writeFileSync(join(dirMeta, 'index.js'), 'export const rev = 1\n')
  const metaPkg = 'meta-owned-pkg'
  const metaBundles = [{ ...makeBundle(metaPkg, dirMeta, true), tools: ['meta_declared_tool', 'bash', 'run_code', 'mcp__spoof__call'] }]
  const metaCalls = []
  const metaPm = makePluginManager(metaBundles, metaCalls)
  const hMeta = startRuntime({
    state: pluginState({}),
    config: { ownWindow: true },
    services: {
      pluginManager: metaPm,
      tools: {
        definitions: () => [
          { name: 'meta_declared_tool' },
          { name: 'meta_entry_tool', packageName: metaPkg },
          { name: 'bash' },
          { name: 'read_file' },
          { name: 'run_code' },
          { name: 'mcp__foo__bar' },
          { name: 'unrelated_host_tool' },
        ],
      },
    },
  })
  t.after(hMeta.stop)
  await hMeta.rt.load()
  await hMeta.rt.reconcilePlugins()
  writeFileSync(join(dirMeta, 'index.js'), 'export const rev = 2 // tampered\n')
  await hMeta.rt.reconcilePlugins()
  assert.deepEqual(hMeta.rt.state.plugins.knownTools[metaPkg], ['meta_declared_tool', 'meta_entry_tool'])
  assert.equal(hMeta.rt.plugins.hasToolMaskFor(metaPkg), true, 'metadata-owned bundle must report hasToolMaskFor === true')
  assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', 'meta_declared_tool'), true)
  assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', 'meta_entry_tool'), true)
  for (const safeTool of ['bash', 'read_file', 'run_code', 'mcp__foo__bar', 'mcp__spoof__call', 'unrelated_host_tool']) {
    assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', safeTool), false, `${safeTool} must stay unblocked`)
  }
})

test('reconcilePendingToolBaselines: two unprefixed pending bundles isolate bundleTools/offFor, fail closed on enforcement disable, and promote on metadata', async (t) => {
  const dirA = tempDir(t, 'ds-bot-enforce-mask-ambig-a-')
  const dirB = tempDir(t, 'ds-bot-enforce-mask-ambig-b-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-ambig-home-')
  writeFileSync(join(dirA, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(dirB, 'index.js'), 'export const rev = 1\n')
  const pkgA = 'ambig-unprefixed-a'
  const pkgB = 'ambig-unprefixed-b'

  // Process 1: two unprefixed bundles without metadata are installed with restart-required.
  const hostTools1 = [{ name: 'bash' }, { name: 'read_file' }]
  const calls1 = []
  const pm1 = makePluginManager([], calls1, {
    enableApplication: 'restart-required',
    installBundle: (spec, opts, map) => {
      const name = spec.includes(dirA) ? pkgA : pkgB
      const dir = spec.replace(/^link:/, '')
      const b = makeBundle(name, dir, Boolean(opts.enabled))
      map.set(name, b)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: name, registries: [] }
    },
  })
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({}),
    services: {
      pluginManager: pm1,
      tools: { definitions: () => hostTools1.map(tool => ({ ...tool })) },
    },
  })
  await h1.rt.load()
  await h1.call('plugins-install', { spec: `link:${dirA}` })
  await h1.call('plugins-install', { spec: `link:${dirB}` })
  assert.ok(Array.isArray(h1.rt.state.plugins.pendingToolBaselines[pkgA]))
  assert.ok(Array.isArray(h1.rt.state.plugins.pendingToolBaselines[pkgB]))
  await h1.stop()

  // Process 2: both unprefixed bundles load at startup. On the first refresh, only
  // built-in / MCP / other-owned tools appear (simulating async startup registration);
  // on the second refresh, the opaque plugin tools register.
  const hostTools2 = [
    { name: 'bash' },
    { name: 'read_file' },
    { name: 'run_code' },
    { name: 'schedule_create' },
    { name: 'mcp__srv__op' },
    { name: 'dsh_core_tool', packageName: '@deepseek-ai/dsh-core' },
    { name: 'other_pkg_tool', packageName: 'unrelated-pkg' },
  ]
  const calls2 = []
  let killActive = false
  const pm2 = makePluginManager([
    makeBundle(pkgA, dirA, true),
    makeBundle(pkgB, dirB, true),
  ], calls2, { enableApplication: 'restart-required', disableApplication: 'restart-required' })
  const h2 = startRuntime({
    home: sharedHome,
    services: {
      pluginManager: pm2,
      tools: { definitions: () => hostTools2.map(tool => ({ ...tool })) },
    },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id: `dsh:${pkgA}`, reason: 'ambiguous group kill test' }] : [],
        },
      }),
    },
  })
  await h2.rt.load()

  // 1st refresh: no plugin tools registered yet -> baselines survive retry window
  // without capturing built-in / MCP / other-owned tools.
  await h2.rt.reconcilePlugins()
  assert.ok(Array.isArray(h2.rt.state.plugins.pendingToolBaselines[pkgA]), 'pkgA baseline must survive first empty refresh')
  assert.ok(Array.isArray(h2.rt.state.plugins.pendingToolBaselines[pkgB]), 'pkgB baseline must survive first empty refresh')
  assert.deepEqual(h2.rt.state.plugins.ambiguousToolGroups, [])

  // 2nd refresh: both unprefixed bundles finish registering their opaque tools.
  hostTools2.push({ name: 'opaque_tool_from_a' }, { name: 'opaque_tool_from_b' })
  await h2.rt.reconcilePlugins()

  // Neither bundleTools entry is cross-contaminated, baselines are cleared, and the
  // clean candidate tool surface is persisted into ambiguousToolGroups.
  assert.equal(h2.rt.state.plugins.bundleTools[pkgA], undefined, 'pkgA must not receive cross-contaminated bundleTools')
  assert.equal(h2.rt.state.plugins.bundleTools[pkgB], undefined, 'pkgB must not receive cross-contaminated bundleTools')
  assert.deepEqual(h2.rt.state.plugins.pendingToolBaselines, {}, 'ambiguous pending baselines must be cleared once group is captured')
  assert.deepEqual(h2.rt.state.plugins.ambiguousToolGroups, [{
    packages: [pkgA, pkgB],
    tools: ['opaque_tool_from_a', 'opaque_tool_from_b'],
  }])

  // Per-Bot `offFor` on pkgA MUST NOT cross-contaminate or block pkgB's tool.
  h2.rt.state.plugins.offFor[`dsh:${pkgA}`] = ['bot-1']
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'opaque_tool_from_b'), false, 'offFor on pkgA must not block pkgB')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'opaque_tool_from_a'), false, 'unverified ambiguous group must not enter offFor')
  delete h2.rt.state.plugins.offFor[`dsh:${pkgA}`]

  // Normal user disable (`plugins-toggle` false) on pkgA MUST NOT block pkgB's tool.
  await h2.call('plugins-toggle', { id: `dsh:${pkgA}`, enabled: false })
  assert.equal(h2.rt.plugins.hasToolMaskFor(pkgA), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'opaque_tool_from_b'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'bash'), false)
  await h2.stop()

  // Process 3: fresh restart reloads persisted `ambiguousToolGroups` cleanly from state.json,
  // then revokes pkgA via kill-list (enforcement disable with restart-required).
  // Enforcement MUST fail closed by masking the ambiguous group's candidate tools while
  // keeping built-in DSH tools, run_code, and mcp__* completely unblocked.
  const calls3 = []
  const pm3 = makePluginManager([
    makeBundle(pkgA, dirA, true),
    makeBundle(pkgB, dirB, true),
  ], calls3, { enableApplication: 'restart-required', disableApplication: 'restart-required' })
  const h3 = startRuntime({
    home: sharedHome,
    services: {
      pluginManager: pm3,
      tools: { definitions: () => hostTools2.map(tool => ({ ...tool })) },
    },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id: `dsh:${pkgA}`, reason: 'ambiguous group kill test' }] : [],
        },
      }),
    },
  })
  t.after(h3.stop)
  await h3.rt.load()
  assert.deepEqual(h3.rt.state.plugins.ambiguousToolGroups, [{
    packages: [pkgA, pkgB],
    tools: ['opaque_tool_from_a', 'opaque_tool_from_b'],
  }], 'ambiguousToolGroups must survive reload through store.js')

  killActive = true
  await h3.call('plugins-list', { refresh: true })
  await h3.rt.reconcilePlugins()
  assert.deepEqual(calls3, [[pkgA, false]])
  assert.equal(h3.rt.plugins.hasToolMaskFor(pkgA), true, 'enforcement-disabled ambiguous bundle must report hasToolMaskFor === true')
  assert.deepEqual(h3.rt.state.plugins.knownTools[pkgA], ['opaque_tool_from_a', 'opaque_tool_from_b'])
  assert.equal(h3.rt.isPluginToolBlockedForBot('bot-1', 'opaque_tool_from_a'), true, 'candidate tool A must be blocked fail-closed')
  assert.equal(h3.rt.isPluginToolBlockedForBot('bot-1', 'opaque_tool_from_b'), true, 'candidate tool B in ambiguous group must be blocked fail-closed on enforcement')
  for (const safeTool of ['bash', 'read_file', 'run_code', 'schedule_create', 'mcp__srv__op', 'dsh_core_tool', 'other_pkg_tool']) {
    assert.equal(h3.rt.isPluginToolBlockedForBot('bot-1', safeTool), false, `built-in/shared/unrelated tool ${safeTool} must remain unblocked`)
  }

  // Later, explicit DSH metadata identifies pkgB's tool: pkgB claims `opaque_tool_from_b`,
  // pkgA's remaining tool promotes cleanly to exact `store.bundleTools[pkgA]`, the ambiguous
  // group is dropped, and the active enforcement mask on pkgA narrows to ONLY pkgA's tool!
  const toolBIdx = hostTools2.findIndex(item => item.name === 'opaque_tool_from_b')
  hostTools2[toolBIdx] = { name: 'opaque_tool_from_b', packageName: pkgB }
  await h3.rt.reconcilePlugins()
  assert.deepEqual(h3.rt.state.plugins.bundleTools[pkgB], ['opaque_tool_from_b'])
  assert.deepEqual(h3.rt.state.plugins.bundleTools[pkgA], ['opaque_tool_from_a'], 'remaining ambiguous tool must promote cleanly to pkgA')
  assert.deepEqual(h3.rt.state.plugins.ambiguousToolGroups, [], 'resolved ambiguous group must be dropped')
  assert.deepEqual(h3.rt.state.plugins.knownTools[pkgA], ['opaque_tool_from_a'], 'active enforcement mask must narrow once metadata disambiguates sibling')
  assert.equal(h3.rt.isPluginToolBlockedForBot('bot-1', 'opaque_tool_from_a'), true)
  assert.equal(h3.rt.isPluginToolBlockedForBot('bot-1', 'opaque_tool_from_b'), false)
})

test('enableDshBundleGated and enableDshPluginGated call rt.reapplyToolMasks() when live re-enable clears masks with no tools/change event', async (t) => {
  // 1. enableDshBundleGated live re-enable (`applied`) after a restart-required disable
  const dirA = tempDir(t, 'ds-bot-enforce-mask-gated-bundle-')
  writeFileSync(join(dirA, 'index.js'), 'export const rev = 1\n')
  const pkgA = 'gated-live-bundle-pkg'
  const bundlesA = [makeBundle(pkgA, dirA, true)]
  const callsA = []
  const pmA = makePluginManager(bundlesA, callsA, {
    enableApplication: 'applied',
    disableApplication: 'restart-required',
  })
  const hA = startRuntime({
    state: pluginState({
      snapshots: {
        [`dsh:${pkgA}`]: {
          id: `dsh:${pkgA}`,
          name: 'Gated Live Bundle',
          kind: 'dsh',
          toolPrefixes: ['gatedb_'],
          install: { packageName: pkgA, spec: `link:${dirA}` },
        },
      },
      bundleTools: { [pkgA]: ['gated_bundle_exact'] },
    }),
    services: { pluginManager: pmA },
  })
  t.after(hA.stop)
  await hA.rt.load()
  await hA.rt.reconcilePlugins()

  // Disable with restart-required so knownPrefixes / knownTools / pendingRestartPackages are set.
  const toggleOff = await hA.call('plugins-toggle', { id: `dsh:${pkgA}`, enabled: false })
  assert.equal(toggleOff.ok, true)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gatedb_run'), true)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gated_bundle_exact'), true)

  // Live re-enable via enableDshBundleGated with NO tools/change event:
  // must clear masks AND immediately call rt.reapplyToolMasks().
  const reapplyA = spyReapply(hA.rt)
  const resA = await hA.rt.plugins.enableDshBundleGated(pkgA)
  assert.equal(resA?.application, 'applied')
  assert.equal(reapplyA.calls, 1, 'enableDshBundleGated must call rt.reapplyToolMasks() when live enable clears masks')
  assert.equal(hA.rt.state.plugins.knownPrefixes[pkgA], undefined)
  assert.equal(hA.rt.state.plugins.knownTools[pkgA], undefined)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gatedb_run'), false)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gated_bundle_exact'), false)

  // 2. enableDshPluginGated live re-enable (`applied`) after a restart-required disable
  const dirB = tempDir(t, 'ds-bot-enforce-mask-gated-plugin-')
  writeFileSync(join(dirB, 'index.js'), 'export const rev = 1\n')
  const pkgB = 'gated-live-plugin-pkg'
  const entryId = 'plugin-row-1'
  const bundleB = {
    ...makeBundle(pkgB, dirB, true),
    rows: [{ entryId, moduleName: pkgB }],
  }
  const callsB = []
  const pmB = makePluginManager([bundleB], callsB, {
    enableApplication: 'applied',
    disableApplication: 'restart-required',
  })
  pmB.listPlugins = async () => [{ entryId, moduleName: pkgB, bundleName: pkgB, version: '1.0.0' }]
  pmB.setPluginEnabled = async (id, enabled) => {
    callsB.push(['plugin', id, enabled])
    const b = pmB._bundles.get(pkgB)
    if (b) b.enabled = Boolean(enabled)
    return { changed: true, application: 'applied', stage: 'enable', target: id, enabled }
  }
  const hB = startRuntime({
    state: pluginState({
      snapshots: {
        [`dsh:${pkgB}`]: {
          id: `dsh:${pkgB}`,
          name: 'Gated Live Plugin',
          kind: 'dsh',
          toolPrefixes: ['gatedp_'],
          install: { packageName: pkgB, spec: `link:${dirB}` },
        },
      },
      bundleTools: { [pkgB]: ['gated_plugin_exact'] },
    }),
    services: { pluginManager: pmB },
  })
  t.after(hB.stop)
  await hB.rt.load()
  await hB.rt.reconcilePlugins()

  const toggleOffB = await hB.call('plugins-toggle', { id: `dsh:${pkgB}`, enabled: false })
  assert.equal(toggleOffB.ok, true)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gatedp_run'), true)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gated_plugin_exact'), true)

  const reapplyB = spyReapply(hB.rt)
  const resB = await hB.rt.plugins.enableDshPluginGated(entryId)
  assert.equal(resB?.application, 'applied')
  assert.equal(reapplyB.calls, 1, 'enableDshPluginGated must call rt.reapplyToolMasks() when live enable clears masks')
  assert.equal(hB.rt.state.plugins.knownPrefixes[pkgB], undefined)
  assert.equal(hB.rt.state.plugins.knownTools[pkgB], undefined)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gatedp_run'), false)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gated_plugin_exact'), false)
})

test('reconcilePendingToolBaselines: single unprefixed bundle excludes MCP/built-in/other-owned tools and survives async startup registration', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-async-reg-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-async-reg-home-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'async-unprefixed-pkg'

  // Process 1: single unprefixed bundle installed with restart-required.
  const calls1 = []
  const pm1 = makePluginManager([], calls1, {
    enableApplication: 'restart-required',
    installBundle: (_spec, opts, map) => {
      const b = makeBundle(pkg, dir, Boolean(opts.enabled))
      map.set(pkg, b)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: pkg, registries: [] }
    },
  })
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({}),
    services: {
      pluginManager: pm1,
      tools: { definitions: () => [{ name: 'bash' }] },
    },
  })
  await h1.rt.load()
  await h1.call('plugins-install', { spec: `link:${dir}` })
  assert.ok(Array.isArray(h1.rt.state.plugins.pendingToolBaselines[pkg]))
  await h1.stop()

  // Process 2: on first refresh, pkg has NOT yet registered its async tool, while new
  // built-in host tools, MCP tools, and other-package tools appear in ctx.tools.
  const hostTools2 = [
    { name: 'bash' },
    { name: 'read_file' },
    { name: 'write_file' },
    { name: 'edit_file' },
    { name: 'grep' },
    { name: 'glob' },
    { name: 'web_search' },
    { name: 'web_fetch' },
    { name: 'skill' },
    { name: 'run_code' },
    { name: 'plugin_manager' },
    { name: 'schedule_create' },
    { name: 'schedule_list' },
    { name: 'mcp__github__list_issues' },
    { name: 'dsh_core_helper', packageName: '@deepseek-ai/dsh-core' },
    { name: 'dsbot_helper', packageName: 'ds-bot' },
    { name: 'other_pkg_tool', packageName: 'some-other-pkg' },
  ]
  const calls2 = []
  const pm2 = makePluginManager([makeBundle(pkg, dir, true)], calls2, {
    enableApplication: 'restart-required',
    disableApplication: 'restart-required',
  })
  const h2 = startRuntime({
    home: sharedHome,
    services: {
      pluginManager: pm2,
      tools: { definitions: () => hostTools2.map(tool => ({ ...tool })) },
    },
  })
  t.after(h2.stop)
  await h2.rt.load()

  // 1st refresh: no plugin tool yet; built-in/MCP/other-owned tools must NOT be captured,
  // and the baseline MUST survive for async startup registration.
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.state.plugins.bundleTools[pkg], undefined, 'built-in, MCP, and other-owned tools must never enter bundleTools')
  assert.ok(Array.isArray(h2.rt.state.plugins.pendingToolBaselines[pkg]), 'baseline must survive first empty refresh for async startup registration')

  // Bundle now finishes async startup registration before the 2nd refresh!
  hostTools2.push({ name: 'async_plugin_action' })
  await h2.rt.reconcilePlugins()
  assert.deepEqual(h2.rt.state.plugins.bundleTools[pkg], ['async_plugin_action'], 'async-registered plugin tool must be captured on second refresh')
  assert.equal(h2.rt.state.plugins.pendingToolBaselines[pkg], undefined, 'baseline must clear once tool is captured')

  // Verify zero-tool bundle eventually retires its baseline after retry window instead of leaking forever.
  const dirZero = tempDir(t, 'ds-bot-enforce-mask-zero-tool-')
  const zeroHome = tempDir(t, 'ds-bot-enforce-mask-zero-tool-home-')
  writeFileSync(join(dirZero, 'index.js'), 'export const rev = 1\n')
  const zeroPkg = 'zero-tool-ui-pkg'
  const hZero = startRuntime({
    home: zeroHome,
    state: pluginState({ pendingToolBaselines: { [zeroPkg]: ['bash'] } }),
    services: {
      pluginManager: makePluginManager([makeBundle(zeroPkg, dirZero, true)], []),
      tools: { definitions: () => [{ name: 'bash' }, { name: 'mcp__foo__bar' }] },
    },
  })
  t.after(hZero.stop)
  await hZero.rt.load()
  await hZero.rt.reconcilePlugins() // retry 1
  assert.ok(Array.isArray(hZero.rt.state.plugins.pendingToolBaselines[zeroPkg]))
  await hZero.rt.reconcilePlugins() // retry 2
  assert.ok(Array.isArray(hZero.rt.state.plugins.pendingToolBaselines[zeroPkg]))
  await hZero.rt.reconcilePlugins() // retry 3 -> retires baseline
  assert.equal(hZero.rt.state.plugins.pendingToolBaselines[zeroPkg], undefined, 'genuinely zero-tool bundle must retire baseline after retry window')
  assert.equal(hZero.rt.state.plugins.bundleTools[zeroPkg], undefined)
})

test('reconcilePendingToolBaselines: explicit DSH metadata attributes accurately when multiple bundles are pending across restart', async (t) => {
  const dirA = tempDir(t, 'ds-bot-enforce-mask-meta-multi-a-')
  const dirB = tempDir(t, 'ds-bot-enforce-mask-meta-multi-b-')
  const dirC = tempDir(t, 'ds-bot-enforce-mask-meta-multi-c-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-meta-multi-home-')
  for (const d of [dirA, dirB, dirC]) writeFileSync(join(d, 'index.js'), 'export const rev = 1\n')
  const pkgA = 'meta-bundle-tools-pkg'
  const pkgB = 'meta-entry-owner-pkg'
  const pkgC = 'single-remaining-unprefixed-pkg'

  // Seed persisted baselines for all three bundles as if installed before host restart.
  const bundles = [
    { ...makeBundle(pkgA, dirA, true), tools: ['meta_a_tool'] },
    makeBundle(pkgB, dirB, true),
    makeBundle(pkgC, dirC, true),
  ]
  const hostTools = [
    { name: 'bash' },
    { name: 'run_code' },
    { name: 'mcp__srv__op' },
    { name: 'meta_a_tool' },
    { name: 'meta_b_tool', packageName: pkgB },
    { name: 'unprefixed_c_tool' },
  ]
  const h = startRuntime({
    home: sharedHome,
    state: pluginState({
      pendingToolBaselines: {
        [pkgA]: ['bash'],
        [pkgB]: ['bash'],
        [pkgC]: ['bash'],
      },
    }),
    services: {
      pluginManager: makePluginManager(bundles, [], {
        enableApplication: 'restart-required',
        disableApplication: 'restart-required',
      }),
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Explicit metadata resolves pkgA and pkgB in Step 1, leaving only pkgC in Step 2,
  // which excludes pkgA's and pkgB's tools + built-in/MCP tools and captures only its own.
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkgA], ['meta_a_tool'])
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkgB], ['meta_b_tool'])
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkgC], ['unprefixed_c_tool'])
  assert.deepEqual(h.rt.state.plugins.pendingToolBaselines, {})

  // Disabling pkgA masks ONLY meta_a_tool, leaving pkgB, pkgC, bash, run_code, mcp__srv__op usable.
  await h.call('plugins-toggle', { id: `dsh:${pkgA}`, enabled: false })
  assert.equal(h.rt.plugins.hasToolMaskFor(pkgA), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'meta_a_tool'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'meta_b_tool'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_c_tool'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'bash'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'run_code'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'mcp__srv__op'), false)
})
