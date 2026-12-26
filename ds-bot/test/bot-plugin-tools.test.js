import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { reviewApproval } from '../src/host/approval-review.js'
import { installPluginManagerBridge } from '../src/host/plugins/bridge.js'
import { fakeContext } from './fake-ctx.js'

function fakeCatalogFetch(entries = [], killEntries = []) {
  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    plugins: entries,
    ...(killEntries.length > 0 ? {
      killList: {
        schemaVersion: 1,
        issuedAt: new Date().toISOString(),
        entries: killEntries,
      },
    } : {}),
  }
  return async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFakePluginManager(initialBundles = [], overrides = {}) {
  const bundles = initialBundles.map(b => ({
    official: false,
    availability: 'profile',
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
    ...b,
  }))
  const plugins = (overrides.plugins ?? []).map(p => ({ ...p }))
  const exemptions = { exemptions: {}, warnings: [], ...overrides.exemptions }
  const calls = []
  return {
    calls,
    bundles,
    plugins,
    async listBundles() {
      return bundles.map(b => ({ ...b }))
    },
    async listPlugins() {
      return plugins.map(p => ({ ...p }))
    },
    listVersionExemptions() {
      return {
        exemptions: { ...exemptions.exemptions },
        warnings: [...exemptions.warnings],
      }
    },
    async setPluginEnabled(entryId, enabled) {
      calls.push({ op: 'setPluginEnabled', entryId, enabled })
      if (overrides.setPluginEnabled) return overrides.setPluginEnabled(entryId, enabled, plugins)
      const p = plugins.find(item => item.entryId === entryId)
      if (!p) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      p.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: entryId }
    },
    async setVersionExemption(target, runtimeVersion, enabled, acceptRisk) {
      calls.push({ op: 'setVersionExemption', target, runtimeVersion, enabled, acceptRisk })
      if (overrides.setVersionExemption) return overrides.setVersionExemption(target, runtimeVersion, enabled, acceptRisk)
      return { changed: true, application: 'applied', stage: 'exemption', target }
    },
    async installBundle(spec, opts = {}) {
      calls.push({ op: 'installBundle', spec, opts })
      if (overrides.installBundle) return overrides.installBundle(spec, opts, bundles)
      const pkgName = spec.replace(/@[^/]+$/, '')
      const version = spec.includes('@') && !spec.startsWith('@')
        ? spec.split('@').pop()
        : spec.indexOf('@', 1) !== -1
          ? spec.slice(spec.indexOf('@', 1) + 1)
          : '1.0.0'
      const existing = bundles.find(b => b.name === pkgName)
      if (existing) {
        existing.version = version
        existing.enabled = opts.enabled !== false
      } else {
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version,
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
      }
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ op: 'setBundleEnabled', name, enabled })
      if (overrides.setBundleEnabled) return overrides.setBundleEnabled(name, enabled, bundles)
      const b = bundles.find(item => item.name === name)
      if (!b) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      b.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
    async removeBundle(name) {
      calls.push({ op: 'removeBundle', name })
      if (overrides.removeBundle) return overrides.removeBundle(name, bundles)
      const at = bundles.findIndex(item => item.name === name)
      if (at !== -1) bundles.splice(at, 1)
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
  }
}

function startEnv({
  state,
  bundles = [],
  catalog = [],
  killList = [],
  pmOverrides = {},
  withoutPm = false,
  approvalOutcome = 'allowed-once',
  withoutApproval = false,
  readOnly,
  runtimeVersion,
  ownWindow,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-bridge-'))
  const baseState = state ?? {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
      agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
    },
    rooms: {},
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseState))

  const pm = withoutPm ? null : makeFakePluginManager(bundles, pmOverrides)
  const approvalRequests = []
  const approvalService = withoutApproval ? undefined : {
    async request(req) {
      approvalRequests.push(req)
      if (typeof approvalOutcome === 'function') return approvalOutcome(req)
      return approvalOutcome
    },
  }
  const services = {
    ...(pm ? { pluginManager: pm } : {}),
    ...(approvalService ? { approval: approvalService } : {}),
    ...(runtimeVersion ? {
      loader: {
        import: async mod => (mod === '@deepseek-ai/dsh-app-boot' ? { getDshRuntimeVersion: () => runtimeVersion } : {}),
      },
    } : {}),
  }
  const ctx = fakeContext({ services })
  if (withoutApproval) {
    const origGet = ctx.get.bind(ctx)
    ctx.get = key => (key === 'approval' ? undefined : origGet(key))
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: fakeCatalogFetch(catalog, killList),
    // Provide a guaranteed-existing path so built-in Bot Browser passes the
    // local-executable check on headless CI/Colab hosts without Chromium installed.
    browserExecutablePath: process.execPath,
    ...(ownWindow !== undefined ? { ownWindow } : {}),
  })
  if (readOnly) rt.readOnly = () => readOnly

  const recordedEvidence = []
  if (!withoutApproval) {
    rt.requestActionApproval = async (req, evidence) => {
      recordedEvidence.push(evidence)
      return approvalService.request(req)
    }
  }

  let nextCalls = 0
  const invokePluginManager = async (args, { botId = 'agy1', sessionId, signal } = {}) => {
    const sid = sessionId ?? baseState.bots[botId]?.sessionId ?? `sess-${botId}`
    const exec = {
      name: 'plugin_manager',
      callId: 'pm-call-1',
      arguments: args,
      agent: { id: sid, session: { id: sid } },
      signal: signal ?? new AbortController().signal,
    }
    const listeners = ctx.listeners.get('tools/execute') ?? []
    const bridge = listeners.find(fn => fn.name === 'bridgeBotPluginManager')
    assert.ok(bridge, 'bridgeBotPluginManager listener must be registered on tools/execute')
    const res = await bridge(exec, async () => {
      nextCalls += 1
      return { isError: false, value: JSON.stringify({ passthrough: true, action: args.action }) }
    })
    return { raw: res, parsed: JSON.parse(res.value) }
  }

  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    ctx,
    rt,
    pm,
    invokePluginManager,
    getNextCalls: () => nextCalls,
    approvalRequests,
    recordedEvidence,
    stop,
    home,
  }
}

test('zero new tools added to rt.teamTools; list_* bypasses danger-full-access prompt while classic sessions pass through', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-ego-browser',
        version: '0.5.1',
        enabled: true,
        removable: true,
        meta: { title: 'Ego Browser' },
        rows: [{ rowId: 'ego-row', moduleName: 'dsh-ego-browser', entryId: 'entry-ego', meta: { title: 'Ego' } }],
      },
    ],
    pmOverrides: {
      plugins: [{ entryId: 'entry-ego', moduleName: 'dsh-ego-browser', patchId: 'ego-row', enabled: true, meta: { title: 'Ego' } }],
      exemptions: { exemptions: { 'pkg@1.0.0': ['0.9.0'] }, warnings: [] },
    },
    runtimeVersion: '0.10.2',
  })
  t.after(env.stop)
  await env.rt.load()

  assert.equal(env.rt.teamTools.some(tool => tool.name === 'list_plugins' || tool.name === 'manage_plugin'), false)

  // Read-only list_bundles runs directly without DSH next() (no danger-full-access prompt) or approval.
  const listRes = await env.invokePluginManager({ action: 'list_bundles' }, { botId: 'agy1' })
  assert.equal(env.getNextCalls(), 0)
  assert.equal(env.approvalRequests.length, 0)
  assert.equal(listRes.parsed.total, 1)
  assert.equal(listRes.parsed.entries[0].name, 'dsh-ego-browser')
  assert.equal(listRes.parsed.entries[0].meta, undefined)
  assert.equal(listRes.parsed.entries[0].dsBotId, 'dsh:dsh-ego-browser')
  assert.equal(listRes.parsed.entries[0].slot, 'browser')

  // list_plugins and list_version_exemptions also run directly without approval or next().
  const listPluginsRes = await env.invokePluginManager({ action: 'list_plugins' }, { botId: 'agy1' })
  assert.equal(listPluginsRes.parsed.total, 1)
  assert.equal(listPluginsRes.parsed.entries[0].entryId, 'entry-ego')
  assert.equal(listPluginsRes.parsed.entries[0].meta, undefined)

  const listExemptRes = await env.invokePluginManager({ action: 'list_version_exemptions' }, { botId: 'agy1' })
  assert.deepEqual(listExemptRes.parsed.exemptions, { 'pkg@1.0.0': ['0.9.0'] })
  assert.equal(listExemptRes.parsed.runtimeVersion, '0.10.2')
  assert.equal(env.getNextCalls(), 0)
  assert.equal(env.approvalRequests.length, 0)

  // Unknown actions fail fast on Bot sessions without falling through to next().
  const badRes = await env.invokePluginManager({ action: 'drop_everything' }, { botId: 'agy1' })
  assert.equal(badRes.parsed.application, 'failed')
  assert.equal(badRes.parsed.error.code, 'invalid-spec')
  assert.equal(env.getNextCalls(), 0)

  // Non-Bot classic session passes straight through.
  const classicRes = await env.invokePluginManager(
    { action: 'remove_bundle', target: 'dsh-ego-browser' },
    { sessionId: 'classic-session-1' },
  )
  assert.equal(classicRes.parsed.passthrough, true)
  assert.equal(env.getNextCalls(), 1)
})

test('plugin_manager remove_bundle removes dsh-ego-browser, resets browser slot to builtin:bot-browser, and requires human approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
    ],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const { parsed } = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' }, { botId: 'agy1' })
  assert.equal(parsed.changed, true)
  assert.equal(parsed.application, 'applied')
  assert.equal(parsed.slot, 'browser')
  assert.equal(parsed.slotActive, 'builtin:bot-browser')
  assert.equal(env.rt.state.plugins.slots.browser, 'builtin:bot-browser')
  assert.equal(env.pm.calls.some(c => c.op === 'removeBundle' && c.name === 'dsh-ego-browser'), true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.recordedEvidence[0].kind, 'plugin')
  assert.equal(env.recordedEvidence[0].persistent, true)
  assert.match(env.approvalRequests[0].displayReason.zh, /卸载插件/)
  assert.match(env.approvalRequests[0].displayReason.zh, /恢复默认（builtin:bot-browser）/)
})

test('plugin_manager remove_bundle reports restart-required cleanly and blocks system/non-removable bundles before approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
      { name: 'locked-bundle', version: '1.0.0', enabled: true, removable: false },
    ],
    pmOverrides: {
      removeBundle: (name, bundles) => {
        const at = bundles.findIndex(b => b.name === name)
        if (at !== -1) bundles.splice(at, 1)
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'remove', target: name }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const sysRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'ds-bot' })
  assert.equal(sysRes.parsed.application, 'failed')
  assert.equal(sysRes.parsed.error.code, 'not-removable')

  const lockedRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'locked-bundle' })
  assert.equal(lockedRes.parsed.application, 'failed')
  assert.equal(lockedRes.parsed.error.code, 'not-removable')
  assert.equal(env.approvalRequests.length, 0)

  const remRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(remRes.parsed.application, 'restart-required')
  assert.equal(remRes.parsed.restartReason, 'no-hmr')
  assert.match(remRes.parsed.nextStep, /restart DS Bot/)
})

test('plugin_manager install_bundle enforces kill-list before approval, handles pendingBuilds/approvedBuilds, registry, enabled:false, and catalog/retired slot disclosure', async (t) => {
  let requireBuildApproval = true
  const env = startEnv({
    catalog: [
      {
        id: 'dsh:bad-plugin',
        name: 'Bad Plugin',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'bad-plugin@1.0.0', packageName: 'bad-plugin' },
      },
      {
        id: 'dsh:acme-native',
        name: 'Acme Native',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'acme-native@1.0.0', packageName: 'acme-native' },
      },
      {
        id: 'dsh:catalog-browser',
        name: 'Catalog Browser',
        category: 'browser',
        slot: 'browser',
        kind: 'dsh',
        toolPrefixes: ['catb_'],
        install: { spec: '@org/catalog-browser@1.0.0', packageName: '@org/catalog-browser' },
      },
    ],
    killList: [{ id: 'dsh:bad-plugin', reason: 'Malicious release' }],
    pmOverrides: {
      installBundle: (spec, opts, bundles) => {
        if (spec.startsWith('acme-native') && requireBuildApproval && !(opts.approvedBuilds ?? []).includes('acme-native')) {
          return {
            changed: false,
            application: 'failed',
            error: { code: 'operation-error', diagnostic: 'build scripts blocked' },
            pendingBuilds: ['acme-native'],
          }
        }
        const pkgName = spec.replace(/@[^/]+$/, '')
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version: '1.0.0',
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
        return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Killed plugin rejected BEFORE opening approval card.
  const killed = await env.invokePluginManager({ action: 'install_bundle', target: 'bad-plugin@1.0.0' })
  assert.equal(killed.parsed.application, 'failed')
  assert.match(killed.parsed.error.diagnostic, /Malicious release|kill list/i)
  assert.equal(env.approvalRequests.length, 0)

  // pendingBuilds surfaced, then succeeds with approvedBuilds + custom registry.
  const first = await env.invokePluginManager({ action: 'install_bundle', target: 'acme-native@1.0.0', registry: 'https://registry.example.com' })
  assert.equal(first.parsed.application, 'failed')
  assert.deepEqual(first.parsed.pendingBuilds, ['acme-native'])
  assert.match(env.approvalRequests.at(-1).displayReason.en, /registry\.example\.com/)

  requireBuildApproval = false
  const second = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'acme-native@1.0.0',
    approvedBuilds: ['acme-native'],
    enabled: false,
  })
  assert.equal(second.parsed.application, 'applied')
  assert.equal(env.pm.bundles.find(b => b.name === 'acme-native')?.enabled, false)

  // Already-installed package refused before approval.
  const beforeCount = env.approvalRequests.length
  const dup = await env.invokePluginManager({ action: 'install_bundle', target: 'acme-native@2.0.0' })
  assert.equal(dup.parsed.error.code, 'already-installed')
  assert.equal(env.approvalRequests.length, beforeCount)

  // Scoped catalog slot plugin discloses AND applies browser slot switch.
  const slotRes = await env.invokePluginManager({ action: 'install_bundle', target: '@org/catalog-browser@1.0.0' })
  assert.equal(slotRes.parsed.application, 'applied')
  assert.equal(slotRes.parsed.slot, 'browser')
  assert.equal(env.rt.state.plugins.slots.browser, 'dsh:catalog-browser')
  assert.match(env.approvalRequests.at(-1).displayReason.en, /switch the team "browser" slot/)
  assert.match(env.approvalRequests.at(-1).displayReason.zh, /切换团队的「browser」槽位/)
})

test('plugin_manager set_bundle toggles bundles with slot disclosure and blocks background tasks, read-only hosts, and rejected/missing approvals', async (t) => {
  const env = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true }],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Disabling active browser slot bundle fails closed to builtin:readonly and discloses it.
  const dis = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-ego-browser', enabled: false })
  assert.equal(dis.parsed.application, 'applied')
  assert.equal(dis.parsed.slotActive, 'builtin:readonly')
  assert.match(env.approvalRequests.at(-1).displayReason.en, /switch the team "browser" slot to read-only \(builtin:readonly\)/)

  // Disabling builtin:readonly or an already-inactive browser bundle never prompts with a misleading slot-switch approval.
  const approvalsBeforeReadonly = env.approvalRequests.length
  const roDis = await env.invokePluginManager({ action: 'set_bundle', target: 'builtin:readonly', enabled: false })
  assert.equal(roDis.parsed.application, 'failed')
  assert.equal(roDis.parsed.error.code, 'unknown-plugin')
  const secondDis = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-ego-browser', enabled: false })
  assert.equal(secondDis.parsed.application, 'applied')
  assert.equal(secondDis.parsed.changed, false)
  assert.equal(env.approvalRequests.length, approvalsBeforeReadonly)

  // Background task is refused before approval.
  env.rt.taskOwners.set('task-sess', { botId: 'chief', taskId: 't1' })
  env.rt.chatOwners.set('task-sess', 'chief')
  const beforeCount = env.approvalRequests.length
  const taskRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' }, { sessionId: 'task-sess' })
  assert.equal(taskRes.parsed.application, 'failed')
  assert.match(taskRes.parsed.error.diagnostic, /Background tasks cannot/)
  assert.equal(env.approvalRequests.length, beforeCount)

  // Read-only host is refused before approval.
  env.rt.readOnly = () => 'Another DS Bot window is open.'
  const roRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(roRes.parsed.application, 'failed')
  assert.match(roRes.parsed.error.diagnostic, /Cannot manage plugins right now/)
  assert.equal(env.approvalRequests.length, beforeCount)

  // Rejected approval fails closed.
  const rejEnv = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: false, removable: true }],
    approvalOutcome: 'rejected',
  })
  t.after(rejEnv.stop)
  await rejEnv.rt.load()
  const rejRes = await rejEnv.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(rejRes.parsed.application, 'failed')
  assert.match(rejRes.parsed.error.diagnostic, /Settings → Plugins/)
  assert.equal(rejEnv.pm.calls.length, 0)

  // Missing approval service fails closed.
  const noAppEnv = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: false, removable: true }],
    withoutApproval: true,
  })
  t.after(noAppEnv.stop)
  await noAppEnv.rt.load()
  const noAppRes = await noAppEnv.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(noAppRes.parsed.application, 'failed')
  assert.equal(noAppEnv.pm.calls.length, 0)
})

test('automatic approval review forces policy-manual for plugin_manager and kind=plugin', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  for (const [toolName, evidence] of [
    ['plugin_manager', { kind: 'plugin', persistent: true, action: 'remove_bundle', target: 'dsh-ego-browser' }],
    ['plugin_manager', { kind: 'tool', tool: 'plugin_manager', arguments: { action: 'set_plugin', target: 'p1', enabled: false } }],
  ]) {
    await assert.rejects(
      () => reviewApproval(env.rt, {
        request: { toolName, reason: 'Allow agy1 to change plugin?' },
        owner: { botId: 'agy1', sessionId: 'sess-agy1', ownerSessionId: 'sess-agy1' },
        evidence,
        signal: new AbortController().signal,
      }),
      err => err?.code === 'policy-manual',
    )
  }
})

test('local-agent bridge includes plugin_manager and background tasks guard plugin_manager', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  // Background task guard blocks plugin_manager directly.
  env.rt.taskOwners.set('task-sess', { botId: 'chief', taskId: 't1' })
  env.rt.chatOwners.set('task-sess', 'chief')
  const guardReason = env.ctx.guards
    .map(fn => fn({ name: 'plugin_manager', agent: { id: 'task-sess' }, arguments: { action: 'remove_bundle', target: 'dsh-ego-browser' } }))
    .find(Boolean)
  assert.match(String(guardReason ?? ''), /Background tasks cannot manage plugins/)

  // Ordinary Bot session is NOT blocked by ctx.tools.guard (plugin_manager stays available).
  const normalGuard = env.ctx.guards
    .map(fn => fn({ name: 'plugin_manager', agent: { id: 'sess-chief' }, arguments: { action: 'list_bundles' } }))
    .find(Boolean)
  assert.equal(normalGuard, undefined)
})

test('set_plugin and set_version_exemption enforce security guards and mandatory human approval without falling through', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-ego-browser',
        version: '0.5.1',
        enabled: true,
        removable: true,
        rows: [{ rowId: 'ego-row', moduleName: 'dsh-ego-browser', entryId: 'entry-ego' }],
      },
      {
        name: 'dsh-killed-plugin',
        version: '1.0.0',
        enabled: false,
        removable: true,
        rows: [{ rowId: 'killed-row', moduleName: 'dsh-killed-plugin', entryId: 'entry-killed' }],
      },
      {
        name: 'dsh-normal-plugin',
        version: '1.0.0',
        enabled: true,
        removable: true,
        rows: [{ rowId: 'norm-row', moduleName: 'dsh-normal-plugin', entryId: 'entry-norm' }],
      },
    ],
    killList: [{ id: 'dsh:dsh-killed-plugin', reason: 'Compromised' }],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-sys', moduleName: 'ds-bot/host', patchId: 'sys-row', enabled: true },
        { entryId: 'entry-ego', moduleName: 'dsh-ego-browser', patchId: 'ego-row', enabled: true },
        { entryId: 'entry-killed', moduleName: 'dsh-killed-plugin', patchId: 'killed-row', enabled: false },
        { entryId: 'entry-norm', moduleName: 'dsh-normal-plugin', patchId: 'norm-row', enabled: true },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // System bundle entry refused before approval.
  const sysRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-sys', enabled: false })
  assert.equal(sysRes.parsed.application, 'failed')
  assert.equal(sysRes.parsed.error.code, 'management-required')
  assert.equal(env.approvalRequests.length, 0)

  // Slot-managed bundle entry directs Bot to use set_bundle instead.
  const slotRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-ego', enabled: false })
  assert.equal(slotRes.parsed.application, 'failed')
  assert.match(slotRes.parsed.error.diagnostic, /set_bundle/)
  assert.equal(env.approvalRequests.length, 0)

  // Killed bundle entry cannot be enabled.
  const killedRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-killed', enabled: true })
  assert.equal(killedRes.parsed.application, 'failed')
  assert.match(killedRes.parsed.error.diagnostic, /kill list/)
  assert.equal(env.approvalRequests.length, 0)

  // Normal plugin entry requires human approval and executes directly (never calling next()).
  const normRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-norm', enabled: false })
  assert.equal(normRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.recordedEvidence[0].kind, 'plugin')
  assert.equal(env.recordedEvidence[0].action, 'set_plugin')
  assert.equal(env.pm.calls.some(c => c.op === 'setPluginEnabled' && c.entryId === 'entry-norm' && c.enabled === false), true)
  assert.equal(env.getNextCalls(), 0)

  // set_version_exemption requires acceptRisk: true when granting before approval.
  const noRiskRes = await env.invokePluginManager({
    action: 'set_version_exemption',
    target: 'dsh-normal-plugin@1.0.0',
    runtimeVersion: '0.9.0',
    enabled: true,
  })
  assert.equal(noRiskRes.parsed.application, 'failed')
  assert.match(noRiskRes.parsed.error.diagnostic, /acceptRisk/)
  assert.equal(env.approvalRequests.length, 1)

  // With acceptRisk: true, requests human approval with crash/data-loss copy and calls pluginManager directly.
  const exemptRes = await env.invokePluginManager({
    action: 'set_version_exemption',
    target: 'dsh-normal-plugin@1.0.0',
    runtimeVersion: '0.9.0',
    enabled: true,
    acceptRisk: true,
  })
  assert.equal(exemptRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 2)
  assert.match(env.approvalRequests[1].displayReason.zh, /崩溃或数据丢失/)
  assert.equal(env.pm.calls.some(c => c.op === 'setVersionExemption' && c.target === 'dsh-normal-plugin@1.0.0'), true)
  assert.equal(env.getNextCalls(), 0)
})

test('set_bundle/remove_bundle propagate overridden, skip no-op prompts, and set_plugin fails closed on unknown owner or heuristic system bundle', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-overridden-pkg',
        version: '1.0.0',
        enabled: false,
        removable: true,
        rows: [{ rowId: 'ov-row', moduleName: 'dsh-overridden-pkg', entryId: 'entry-ov' }],
      },
      {
        name: 'custom-host-engine',
        version: '1.0.0',
        enabled: true,
        removable: false,
        optional: false,
        readOnlyReason: 'management-required',
        rows: [{ rowId: 'eng-row', moduleName: 'custom-host-engine/ui', entryId: 'entry-eng' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-eng', moduleName: 'custom-host-engine/ui', patchId: 'eng-row', enabled: true },
        { entryId: 'entry-unknown', moduleName: '', patchId: 'orphan-row', enabled: false },
      ],
      setBundleEnabled: name => ({ changed: true, application: 'overridden', stage: 'enable', target: name }),
      removeBundle: name => ({ changed: true, application: 'overridden', stage: 'remove', target: name }),
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Non-slot set_bundle no-op returns changed:false without opening an approval card.
  const noopRes = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-overridden-pkg', enabled: false })
  assert.equal(noopRes.parsed.changed, false)
  assert.equal(noopRes.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 0)

  // set_bundle propagates `overridden` with nextStep instead of falsely claiming `applied`.
  const ovSet = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-overridden-pkg', enabled: true })
  assert.equal(ovSet.parsed.application, 'overridden')
  assert.match(ovSet.parsed.nextStep, /overrides it/)

  // remove_bundle propagates `overridden` too.
  const ovRem = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-overridden-pkg' })
  assert.equal(ovRem.parsed.application, 'overridden')
  assert.match(ovRem.parsed.nextStep, /overrides/)

  // Heuristic system bundle (`management-required` + non-removable + non-optional) is blocked on set_plugin.
  const engRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-eng', enabled: false })
  assert.equal(engRes.parsed.application, 'failed')
  assert.equal(engRes.parsed.error.code, 'management-required')

  // Unresolvable owning bundle fails closed on enable before approval.
  const unkRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-unknown', enabled: true })
  assert.equal(unkRes.parsed.application, 'failed')
  assert.match(unkRes.parsed.error.diagnostic, /owning bundle/)
})

test('bridge returns truthful Computer use guidance for @deepseek-ai/dsh-cua-bundle and allows removing legacy custom records', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: '@deepseek-ai/dsh-cua-bundle',
        version: '0.2.2-rc.5',
        enabled: true,
        installed: true,
        removable: true,
        optional: true,
        rows: [{ rowId: 'cua-row', moduleName: '@deepseek-ai/dsh-cua-bundle', entryId: 'entry-cua' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-cua', moduleName: '@deepseek-ai/dsh-cua-bundle', patchId: 'cua-row', enabled: true },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // install_bundle, set_bundle, set_plugin, and non-custom remove_bundle all return
  // truthful Computer use guidance (not "host system bundle") without requesting approval.
  const installRes = await env.invokePluginManager({ action: 'install_bundle', target: '@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5' })
  assert.equal(installRes.parsed.application, 'failed')
  assert.equal(installRes.parsed.error.code, 'management-required')
  assert.match(installRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)
  assert.doesNotMatch(installRes.parsed.error.diagnostic, /host system bundle/)

  // pnpm/npm alias targeting @deepseek-ai/dsh-cua-bundle OR using it as the dependency key
  // are both blocked before approval.
  for (const target of [
    'cua-shadow@npm:@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5',
    '@deepseek-ai/dsh-cua-bundle@npm:some-other-pkg@1.0.0',
  ]) {
    const aliasInstallRes = await env.invokePluginManager({
      action: 'install_bundle',
      target,
    })
    assert.equal(aliasInstallRes.parsed.application, 'failed')
    assert.equal(aliasInstallRes.parsed.error.code, 'management-required')
    assert.match(aliasInstallRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)
  }

  const setBundleRes = await env.invokePluginManager({ action: 'set_bundle', target: '@deepseek-ai/dsh-cua-bundle', enabled: false })
  assert.equal(setBundleRes.parsed.application, 'failed')
  assert.equal(setBundleRes.parsed.error.code, 'management-required')
  assert.match(setBundleRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)

  const setPluginRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-cua', enabled: false })
  assert.equal(setPluginRes.parsed.application, 'failed')
  assert.equal(setPluginRes.parsed.error.code, 'management-required')
  assert.match(setPluginRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)

  const removePlainRes = await env.invokePluginManager({ action: 'remove_bundle', target: '@deepseek-ai/dsh-cua-bundle' })
  assert.equal(removePlainRes.parsed.application, 'failed')
  assert.equal(removePlainRes.parsed.error.code, 'management-required')
  assert.match(removePlainRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)
  assert.equal(env.approvalRequests.length, 0)

  // A legacy Bot-side custom record for @deepseek-ai/dsh-cua-bundle CAN be removed via remove_bundle
  // (deleting only the Bot record without uninstalling or disabling Engine's CUA bundle).
  env.rt.state.plugins.custom['dsh:@deepseek-ai/dsh-cua-bundle'] = {
    id: 'dsh:@deepseek-ai/dsh-cua-bundle',
    name: 'Legacy CUA',
    kind: 'dsh',
    packageName: '@deepseek-ai/dsh-cua-bundle',
    install: { spec: '@deepseek-ai/dsh-cua-bundle', packageName: '@deepseek-ai/dsh-cua-bundle' },
  }
  await env.rt.save()

  const removeLegacyRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh:@deepseek-ai/dsh-cua-bundle' })
  assert.equal(removeLegacyRes.parsed.application, 'applied')
  assert.equal(removeLegacyRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.rt.state.plugins.custom['dsh:@deepseek-ai/dsh-cua-bundle'], undefined, 'legacy Bot record removed')
  assert.equal(env.pm.calls.some(c => c.op === 'removeBundle' && c.name === '@deepseek-ai/dsh-cua-bundle'), false, 'Engine CUA bundle is not uninstalled')
  assert.equal(env.pm.calls.some(c => c.op === 'setBundleEnabled' && c.name === '@deepseek-ai/dsh-cua-bundle'), false, 'Engine CUA bundle is not disabled')
})

test('install_bundle checks alias dependency key rather than target package for already-installed', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'example-tools',
        version: '1.0.0',
        enabled: true,
        installed: true,
        removable: true,
        rows: [],
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  // Fresh unused alias pointing at an already-installed target is NOT falsely rejected as already-installed.
  const freshAlias = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'example-tools-test@npm:example-tools@1.0.0',
  })
  assert.equal(freshAlias.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 1)

  // Re-installing the now-installed alias IS rejected as already-installed without requesting approval.
  const dupAlias = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'example-tools-test@npm:example-tools@1.0.0',
  })
  assert.equal(dupAlias.parsed.application, 'failed')
  assert.equal(dupAlias.parsed.error.code, 'already-installed')
  assert.equal(env.approvalRequests.length, 1)
})

test('set_bundle and set_plugin reject enabling unsupported-platform bundles before prompting approval while still allowing disable', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: '@vendor/darwin-only-bundle',
        version: '1.0.0',
        enabled: false,
        installed: true,
        removable: true,
        error: { code: 'unsupported-platform' },
        rows: [{ rowId: 'darwin-row', moduleName: '@vendor/darwin-only-bundle/index', entryId: 'entry:darwin' }],
      },
      {
        name: '@vendor/darwin-synced-enabled',
        version: '1.0.0',
        enabled: true,
        installed: true,
        removable: true,
        error: { code: 'unsupported-platform' },
        rows: [{ rowId: 'darwin-enabled-row', moduleName: '@vendor/darwin-synced-enabled/index', entryId: 'entry:darwin-on' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry:darwin', patchId: 'darwin-row', moduleName: '@vendor/darwin-only-bundle/index', enabled: false },
        { entryId: 'entry:darwin-on', patchId: 'darwin-enabled-row', moduleName: '@vendor/darwin-synced-enabled/index', enabled: true },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const enableBundle = await env.invokePluginManager({
    action: 'set_bundle',
    target: '@vendor/darwin-only-bundle',
    enabled: true,
  })
  assert.equal(enableBundle.parsed.application, 'failed')
  assert.equal(enableBundle.parsed.error.code, 'unsupported-platform')
  assert.equal(env.approvalRequests.length, 0, 'must refuse before prompting user approval')

  const enableEntry = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:darwin',
    enabled: true,
  })
  assert.equal(enableEntry.parsed.application, 'failed')
  assert.equal(enableEntry.parsed.error.code, 'unsupported-platform')
  assert.equal(env.approvalRequests.length, 0, 'set_plugin must refuse before prompting user approval')

  // Disabling an already-enabled unsupported-platform bundle remains allowed (with approval).
  const disableBundle = await env.invokePluginManager({
    action: 'set_bundle',
    target: '@vendor/darwin-synced-enabled',
    enabled: false,
  })
  assert.equal(disableBundle.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 1)
})

test('set_version_exemption rejects @deepseek-ai/dsh-cua-bundle plus its component packages and install_bundle blocks opaque specs when Engine CUA is enabled before prompting approval', async (t) => {
  const env = startEnv({
    runtimeVersion: '0.2.2',
    bundles: [
      {
        name: '@deepseek-ai/dsh-cua-bundle',
        official: true,
        availability: 'installation',
        version: '0.2.2-rc.5',
        enabled: true,
        installed: false,
        removable: false,
        rows: [
          { rowId: 'cua-provider-registry', moduleName: '@deepseek-ai/dsh-computer-use' },
          { rowId: 'cua', moduleName: '@deepseek-ai/dsh-experimental-cua-macos' },
          { rowId: 'cua-extra', moduleName: '@deepseek-ai/dsh-cua-future-component/entry' },
        ],
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  for (const target of [
    '@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5',
    '@deepseek-ai/dsh-experimental-cua-macos@0.2.2-rc.5',
    '@deepseek-ai/dsh-computer-use@0.2.2-rc.5',
    '@deepseek-ai/dsh-cua-future-component@0.2.3',
  ]) {
    for (const enabled of [true, false]) {
      const res = await env.invokePluginManager({
        action: 'set_version_exemption',
        target,
        runtimeVersion: '0.2.2',
        enabled,
        ...(enabled ? { acceptRisk: true } : {}),
      })
      assert.equal(res.parsed.application, 'failed', `${target} (enabled=${enabled}) must be rejected`)
      assert.equal(res.parsed.error.code, 'management-required')
      assert.match(res.parsed.error.diagnostic, /Settings → Tools → Computer use/)
    }
  }

  const opaqueInstall = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'https://example.test/opaque-plugin.tgz',
  })
  assert.equal(opaqueInstall.parsed.application, 'failed')
  assert.match(opaqueInstall.parsed.error.diagnostic, /@deepseek-ai\/dsh-cua-bundle/)
  assert.equal(env.approvalRequests.length, 0, 'both set_version_exemption for CUA/components and opaque install while CUA is enabled fail before prompting approval')
})

test('set_plugin blocks unmatched CUA component entries and install_bundle reports unsupported-platform installs disabled with clear nextStep', async (t) => {
  const env = startEnv({
    pmOverrides: {
      plugins: [
        { entryId: 'entry:cua-orphan', moduleName: '@deepseek-ai/dsh-computer-use/index', enabled: false },
      ],
      installBundle(spec, opts, bundles) {
        const pkgName = spec.replace(/@[^/]+$/, '')
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version: '1.0.0',
          enabled: opts?.enabled === false ? false : true,
          removable: true,
          updatable: true,
          error: { code: 'unsupported-platform' },
          rows: [],
          overrides: [],
        })
        return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const setPluginRes = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:cua-orphan',
    enabled: true,
  })
  assert.equal(setPluginRes.parsed.application, 'failed')
  assert.equal(setPluginRes.parsed.error.code, 'management-required')
  assert.equal(env.approvalRequests.length, 0, 'unmatched CUA component entry is blocked before prompting approval')

  const installRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: '@vendor/mac-only-tool@1.0.0',
  })
  assert.equal(installRes.parsed.application, 'applied')
  assert.match(installRes.parsed.nextStep ?? '', /not supported on this platform/i)
  assert.equal(
    env.pm.calls.some(c => c.op === 'setBundleEnabled' && c.name === '@vendor/mac-only-tool' && c.enabled === true),
    false,
    'bridge install_bundle must not enable an unsupported-platform bundle',
  )
})

test('install_bundle manual fallback quotes &path: specs and suppresses CLI hint for custom registries or unsafe shell metacharacters', async (t) => {
  const env = startEnv({
    withoutPm: true,
    catalog: [
      {
        id: 'dsh:ds-bot-plugin-pomodoro-timer',
        name: 'Pomodoro Timer',
        category: 'productivity',
        kind: 'dsh',
        featured: true,
        install: {
          spec: 'github:Fei-Craft/ds-bot-plugins#c4deb89268b8c04d33c09d6e4f2b82a596c4565a&path:plugins/pomodoro-timer',
          packageName: 'ds-bot-plugin-pomodoro-timer',
        },
      },
      {
        id: 'dsh:dsbot-starboard',
        name: 'DSBot Starboard',
        category: 'tools',
        kind: 'dsh',
        install: {
          spec: 'dsbot-starboard@0.2.4',
          packageName: 'dsbot-starboard',
        },
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  // 1. Pinned GitHub &path: plugin from catalog gets double-quoted CLI command.
  const pathRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'ds-bot-plugin-pomodoro-timer',
  })
  assert.equal(pathRes.parsed.application, 'failed')
  assert.match(
    pathRes.parsed.error.diagnostic,
    /dsh plugin --profile <profile> add "github:Fei-Craft\/ds-bot-plugins#[0-9a-f]{40}&path:plugins\/pomodoro-timer"/,
  )

  // 2. Plain safe npm spec emits unquoted CLI command.
  const bareRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'dsbot-starboard@0.2.4',
  })
  assert.equal(bareRes.parsed.application, 'failed')
  assert.match(bareRes.parsed.error.diagnostic, /dsh plugin --profile <profile> add dsbot-starboard@0\.2\.4$/)

  // 3. Explicit custom registry suppresses the manual CLI hint to prevent dependency confusion against public npm.
  const regRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'private-pkg@1.0.0',
    registry: 'https://npm.example.org/',
  })
  assert.equal(regRes.parsed.application, 'failed')
  assert.doesNotMatch(regRes.parsed.error.diagnostic, /dsh plugin/)

  // 4. Shell metacharacters, leading option flags, or path traversal in target suppress the manual CLI hint.
  for (const unsafeTarget of [
    'pkg;echo pwned',
    'github:o/r#' + 'a'.repeat(40) + '&path:../escape',
    'pkg&whoami',
    '--registry=https://evil.example.org',
  ]) {
    const unsafeRes = await env.invokePluginManager({
      action: 'install_bundle',
      target: unsafeTarget,
    })
    assert.equal(unsafeRes.parsed.application, 'failed')
    assert.doesNotMatch(unsafeRes.parsed.error.diagnostic, /dsh plugin/, `${unsafeTarget} must not emit a CLI command hint`)
  }
})

test('bridge set_bundle and set_plugin point at restarting/updating the desktop app for unverifiable non-removable bundles and keep remove-and-reinstall for removable ones (#4064)', async (t) => {
  const missingProfileDir = mkdtempSync(join(tmpdir(), 'ds-bot-bridge-profile-'))
  writeFileSync(join(missingProfileDir, 'index.js'), 'export {}\n')
  rmSync(missingProfileDir, { recursive: true, force: true })

  const env = startEnv({
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: {},
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
        managedBundles: { 'broken-third-party': true },
      },
    },
    killList: [
      { id: 'dsh:@deepseek-ai/dsh-client-ui-connectors', contentHashes: ['c'.repeat(64)], reason: 'hash check' },
    ],
    bundles: [
      {
        name: '@deepseek-ai/dsh-client-ui-connectors',
        official: true,
        availability: 'installation',
        version: '0.3.0-rc.2',
        enabled: true,
        installed: false,
        optional: true,
        removable: false,
        rows: [{ rowId: 'connectors', entryId: 'entry:connectors', moduleName: '@deepseek-ai/dsh-client-ui-connectors/index' }],
        overrides: [],
      },
      {
        name: 'broken-third-party',
        official: false,
        availability: 'profile',
        version: '1.0.0',
        enabled: true,
        installed: true,
        optional: false,
        removable: true,
        source: `link:${missingProfileDir}`,
        rows: [{ rowId: 'third', entryId: 'entry:broken-third', moduleName: 'broken-third-party/index' }],
        overrides: [],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry:connectors', moduleName: '@deepseek-ai/dsh-client-ui-connectors/index', enabled: false },
        { entryId: 'entry:broken-third', moduleName: 'broken-third-party/index', enabled: false },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()
  await env.rt.plugins.buildPluginsView({ refresh: true })
  await env.rt.plugins.reconcileAll()

  const shippedBundleRes = await env.invokePluginManager({
    action: 'set_bundle',
    target: '@deepseek-ai/dsh-client-ui-connectors',
    enabled: true,
  })
  assert.equal(shippedBundleRes.parsed.application, 'failed')
  assert.match(shippedBundleRes.parsed.error.diagnostic, /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/)
  assert.doesNotMatch(shippedBundleRes.parsed.error.diagnostic, /Remove and reinstall/)

  const shippedPluginRes = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:connectors',
    enabled: true,
  })
  assert.equal(shippedPluginRes.parsed.application, 'failed')
  assert.match(shippedPluginRes.parsed.error.diagnostic, /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/)
  assert.doesNotMatch(shippedPluginRes.parsed.error.diagnostic, /Remove and reinstall/)

  const profileBundleRes = await env.invokePluginManager({
    action: 'set_bundle',
    target: 'broken-third-party',
    enabled: true,
  })
  assert.equal(profileBundleRes.parsed.application, 'failed')
  assert.match(profileBundleRes.parsed.error.diagnostic, /Remove and reinstall it instead\.$/)

  const profilePluginRes = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:broken-third',
    enabled: true,
  })
  assert.equal(profilePluginRes.parsed.application, 'failed')
  assert.match(profilePluginRes.parsed.error.diagnostic, /Remove and reinstall it instead\.$/)
})

const VOICE_BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle'

test('voice-input-bundle is approval-toggleable in shared DSH host while staying non-removable and keeping core bundles blocked (#4588)', async (t) => {
  const env = startEnv({
    ownWindow: false,
    bundles: [
      {
        name: VOICE_BUNDLE,
        official: true,
        availability: 'installation',
        version: '0.3.0-rc.4',
        installed: true,
        enabled: false,
        optional: true,
        removable: false,
        readOnlyReason: null,
        error: null,
        rows: [{ rowId: 'voice-row', moduleName: VOICE_BUNDLE, entryId: 'entry-voice' }],
      },
      {
        name: '@deepseek-ai/dsh-base',
        official: true,
        availability: 'installation',
        version: '0.3.0-rc.4',
        installed: true,
        enabled: true,
        optional: false,
        removable: false,
        readOnlyReason: 'management-required',
        rows: [{ rowId: 'base-row', moduleName: '@deepseek-ai/dsh-base', entryId: 'entry-base' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-voice', moduleName: VOICE_BUNDLE, patchId: 'voice-row', enabled: false },
        { entryId: 'entry-base', moduleName: '@deepseek-ai/dsh-base', patchId: 'base-row', enabled: true },
      ],
    },
    approvalOutcome: req => (req.reason?.includes('reject') ? 'rejected' : 'allowed-once'),
  })
  t.after(env.stop)
  await env.rt.load()

  // list_bundles exposes the DS Bot view id on a shared DSH host.
  const listed = await env.invokePluginManager({ action: 'list_bundles' })
  const voiceRow = listed.parsed.entries.find(e => e.name === VOICE_BUNDLE)
  assert.ok(voiceRow, 'voice bundle must appear in list_bundles')
  assert.equal(voiceRow.dsBotId, `dsh:${VOICE_BUNDLE}`)
  assert.equal(voiceRow.dsBotStatus, 'inactive')

  // install_bundle reports already-installed with non-removable guidance (never tells caller to remove_bundle).
  const installRes = await env.invokePluginManager({ action: 'install_bundle', target: `${VOICE_BUNDLE}@0.3.0-rc.4` })
  assert.equal(installRes.parsed.application, 'failed')
  assert.equal(installRes.parsed.error.code, 'already-installed')
  assert.doesNotMatch(installRes.parsed.error.diagnostic, /remove_bundle/)
  assert.match(installRes.parsed.error.diagnostic, /set_bundle|Engine Settings/)
  assert.match(installRes.parsed.error.diagnostic, /npx ds-bot doctor/)
  assert.equal(env.approvalRequests.length, 0)

  // remove_bundle remains blocked as not-removable (upstream ownership preserved).
  const removeRes = await env.invokePluginManager({ action: 'remove_bundle', target: VOICE_BUNDLE })
  assert.equal(removeRes.parsed.application, 'failed')
  assert.equal(removeRes.parsed.error.code, 'not-removable')
  assert.equal(env.approvalRequests.length, 0)
  assert.equal(env.pm.calls.some(c => c.op === 'removeBundle'), false)

  // Core host bundles stay blocked with management-required on a shared DSH host.
  const coreSet = await env.invokePluginManager({ action: 'set_bundle', target: '@deepseek-ai/dsh-base', enabled: false })
  assert.equal(coreSet.parsed.application, 'failed')
  assert.equal(coreSet.parsed.error.code, 'management-required')
  assert.equal(env.pm.calls.some(c => c.op === 'setBundleEnabled' && c.name === '@deepseek-ai/dsh-base'), false)
  assert.equal(env.approvalRequests.length, 0)

  // Approval must run before setBundleEnabled is called.
  const origSetBundleEnabled = env.pm.setBundleEnabled.bind(env.pm)
  let approvalCountAtMutation = -1
  env.pm.setBundleEnabled = async (name, enabled) => {
    approvalCountAtMutation = env.approvalRequests.length
    return origSetBundleEnabled(name, enabled)
  }

  const enableRes = await env.invokePluginManager({ action: 'set_bundle', target: VOICE_BUNDLE, enabled: true })
  assert.equal(enableRes.parsed.application, 'applied')
  assert.equal(enableRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(approvalCountAtMutation, 1)
  assert.equal(env.pm.calls.some(c => c.op === 'setBundleEnabled' && c.name === VOICE_BUNDLE && c.enabled === true), true)
  assert.equal(env.rt.state.plugins.consent?.[`dsh:${VOICE_BUNDLE}`], undefined, 'host-trusted voice bundle must not be consent-baselined')
  assert.equal(env.rt.state.plugins.managedBundles?.[VOICE_BUNDLE], undefined, 'host-trusted voice bundle must not be marked DS Bot managed')

  const disableRes = await env.invokePluginManager({ action: 'set_bundle', target: VOICE_BUNDLE, enabled: false })
  assert.equal(disableRes.parsed.application, 'applied')
  assert.equal(disableRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 2)
  assert.equal(env.pm.calls.some(c => c.op === 'setBundleEnabled' && c.name === VOICE_BUNDLE && c.enabled === false), true)
})

test('voice-input-bundle enforces approval rejection and kill-list before enabling on shared DSH host (#4588)', async (t) => {
  const rejectedEnv = startEnv({
    ownWindow: false,
    approvalOutcome: 'rejected',
    bundles: [
      {
        name: VOICE_BUNDLE,
        official: true,
        availability: 'installation',
        version: '0.3.0-rc.4',
        installed: true,
        enabled: false,
        optional: true,
        removable: false,
        readOnlyReason: null,
        error: null,
      },
    ],
  })
  t.after(rejectedEnv.stop)
  await rejectedEnv.rt.load()

  const rejRes = await rejectedEnv.invokePluginManager({ action: 'set_bundle', target: VOICE_BUNDLE, enabled: true })
  assert.equal(rejRes.parsed.application, 'failed')
  assert.equal(rejectedEnv.approvalRequests.length, 1)
  assert.equal(rejectedEnv.pm.calls.some(c => c.op === 'setBundleEnabled'), false)

  const killedEnv = startEnv({
    ownWindow: false,
    killList: [{ id: `dsh:${VOICE_BUNDLE}`, version: '0.3.0-rc.4', reason: 'Revoked voice build' }],
    bundles: [
      {
        name: VOICE_BUNDLE,
        official: true,
        availability: 'installation',
        version: '0.3.0-rc.4',
        installed: true,
        enabled: false,
        optional: true,
        removable: false,
        readOnlyReason: null,
        error: null,
      },
    ],
  })
  t.after(killedEnv.stop)
  await killedEnv.rt.load()

  const killedRes = await killedEnv.invokePluginManager({ action: 'set_bundle', target: VOICE_BUNDLE, enabled: true })
  assert.equal(killedRes.parsed.application, 'failed')
  assert.match(killedRes.parsed.error.diagnostic, /kill list/i)
  assert.equal(killedEnv.approvalRequests.length, 0)
  assert.equal(killedEnv.pm.calls.some(c => c.op === 'setBundleEnabled'), false)
})

test('voice-input-bundle stays protected as a system bundle in standalone desktop app profile (#4588)', async (t) => {
  const env = startEnv({
    ownWindow: true,
    bundles: [
      {
        name: VOICE_BUNDLE,
        official: true,
        availability: 'installation',
        version: '0.3.0-rc.4',
        installed: true,
        enabled: false,
        optional: true,
        removable: false,
        readOnlyReason: null,
        error: null,
        rows: [{ rowId: 'voice-row', moduleName: VOICE_BUNDLE, entryId: 'entry-voice' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-voice', moduleName: VOICE_BUNDLE, patchId: 'voice-row', enabled: false },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const listed = await env.invokePluginManager({ action: 'list_bundles' })
  const voiceRow = listed.parsed.entries.find(e => e.name === VOICE_BUNDLE)
  assert.ok(voiceRow)
  assert.equal(voiceRow.dsBotId, undefined, 'voice stays hidden from Bot plugins view in own-app profile')

  const setBundleRes = await env.invokePluginManager({ action: 'set_bundle', target: VOICE_BUNDLE, enabled: true })
  assert.equal(setBundleRes.parsed.application, 'failed')
  assert.equal(setBundleRes.parsed.error.code, 'management-required')
  assert.equal(env.approvalRequests.length, 0)
  assert.equal(env.pm.calls.some(c => c.op === 'setBundleEnabled'), false)

  const setPluginRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-voice', enabled: true })
  assert.equal(setPluginRes.parsed.application, 'failed')
  assert.equal(setPluginRes.parsed.error.code, 'management-required')
  assert.equal(env.approvalRequests.length, 0)
  assert.equal(env.pm.calls.some(c => c.op === 'setPluginEnabled'), false)

  const removeRes = await env.invokePluginManager({ action: 'remove_bundle', target: VOICE_BUNDLE })
  assert.equal(removeRes.parsed.application, 'failed')
  assert.equal(removeRes.parsed.error.code, 'not-removable')
  assert.equal(env.approvalRequests.length, 0)

  const installRes = await env.invokePluginManager({ action: 'install_bundle', target: `${VOICE_BUNDLE}@0.3.0-rc.4` })
  assert.equal(installRes.parsed.application, 'failed')
  assert.equal(installRes.parsed.error.code, 'already-installed')
  assert.match(installRes.parsed.error.diagnostic, /host-managed|Engine Settings/)
  assert.match(installRes.parsed.error.diagnostic, /npx ds-bot doctor/)
  assert.equal(env.approvalRequests.length, 0)
})

test('install_bundle preserves upstream already-installed error code instead of downgrading to operation-error (#4588)', async (t) => {
  for (const ownWindow of [false, true]) {
    const env = startEnv({
      ownWindow,
      bundles: [
        {
          name: VOICE_BUNDLE,
          official: true,
          availability: 'profile',
          version: '0.2.2-rc.1',
          installed: false,
          enabled: false,
          optional: true,
          removable: false,
          readOnlyReason: null,
          error: null,
        },
      ],
      pmOverrides: {
        installBundle: () => ({
          changed: false,
          application: 'failed',
          stage: 'install',
          error: { code: 'already-installed', diagnostic: 'already-installed' },
        }),
      },
    })
    t.after(env.stop)
    await env.rt.load()

    const res = await env.invokePluginManager({ action: 'install_bundle', target: `${VOICE_BUNDLE}@0.3.0-rc.4` })
    assert.equal(res.parsed.application, 'failed')
    assert.equal(res.parsed.error.code, 'already-installed', `ownWindow=${ownWindow} must propagate already-installed`)
    assert.doesNotMatch(res.parsed.error.diagnostic, /set_bundle/, `ownWindow=${ownWindow} must not suggest set_bundle when item.installed is false`)
    assert.match(res.parsed.error.diagnostic, /Engine Settings/)
    assert.match(res.parsed.error.diagnostic, /npx ds-bot doctor/)

    if (!ownWindow) {
      const toggleRes = await env.invokePluginManager({ action: 'set_bundle', target: VOICE_BUNDLE, enabled: true })
      assert.equal(toggleRes.parsed.application, 'failed')
      assert.equal(toggleRes.parsed.error.code, 'unknown-plugin')
    }
  }

  // When the view entry is actually installed (switchable) despite isBundleInstalled returning false,
  // already-installed guidance still points callers to set_bundle.
  let toolsExecute
  const bridgeRt = {
    ctx: {
      get: name => (name === 'approval' ? {} : undefined),
      on(event, fn) {
        if (event === 'tools/execute') toolsExecute = fn
      },
    },
    isBotSession: id => id === 'bot-1',
    taskOwners: new Set(),
    load: async () => {},
    selfOf: () => 'bot-1',
    botOf: () => ({ id: 'bot-1', name: 'Helper' }),
    readOnly: () => undefined,
    requestActionApproval: async () => 'allowed-once',
  }
  installPluginManagerBridge(bridgeRt, {
    buildPluginsView: async () => ({
      plugins: [{
        id: `dsh:${VOICE_BUNDLE}`,
        kind: 'dsh',
        name: 'Voice Input',
        packageName: VOICE_BUNDLE,
        installed: true,
        removable: false,
        active: false,
      }],
      slots: {},
    }),
    isBundleInstalled: () => false,
    packageNameForSpec: spec => spec.replace(/@[^/]+$/, ''),
    isSystemPackage: () => false,
    canInstallBundles: () => true,
    assertInstallAllowed: async () => {},
    installPlugin: async () => {
      throw Object.assign(new Error('already-installed'), { upstreamCode: 'already-installed' })
    },
  })
  const switchableRes = await toolsExecute({
    name: 'plugin_manager',
    agent: { id: 'bot-1', session: {} },
    arguments: { action: 'install_bundle', target: `${VOICE_BUNDLE}@0.3.0-rc.4` },
  }, () => { throw new Error('should not fall through') })
  const switchableParsed = JSON.parse(switchableRes.value)
  assert.equal(switchableParsed.application, 'failed')
  assert.equal(switchableParsed.error.code, 'already-installed')
  assert.match(switchableParsed.error.diagnostic, /Call set_bundle to enable\/disable it/)
  assert.match(switchableParsed.error.diagnostic, /Engine Settings/)
  assert.match(switchableParsed.error.diagnostic, /npx ds-bot doctor/)

  // Unrelated upstream install errors stay operation-error.
  const otherEnv = startEnv({
    ownWindow: false,
    pmOverrides: {
      installBundle: () => ({
        changed: false,
        application: 'failed',
        stage: 'install',
        error: { code: 'network-error', diagnostic: 'registry unreachable' },
      }),
    },
  })
  t.after(otherEnv.stop)
  await otherEnv.rt.load()

  const otherRes = await otherEnv.invokePluginManager({ action: 'install_bundle', target: 'missing-pkg@1.0.0' })
  assert.equal(otherRes.parsed.application, 'failed')
  assert.equal(otherRes.parsed.error.code, 'operation-error')
  assert.match(otherRes.parsed.error.diagnostic, /registry unreachable/)
})
