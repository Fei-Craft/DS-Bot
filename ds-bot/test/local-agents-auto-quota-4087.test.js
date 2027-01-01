import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { createRuntime } from '../index.js'
import { DICTIONARY, loadAllLocales } from '../src/client/i18n.js'
import { fakeContext } from './fake-ctx.js'
import { attachMenus, chooseMenu, loadClientBundle, makeStatefulReact, menuDocument, menuWindow } from './stateful-react.js'

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))

const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
const settle = async (turns = 3) => {
  for (let i = 0; i < turns; i += 1) await new Promise(resolve => setImmediate(resolve))
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node?.children ?? []).map(textOf).join('')
}

// A live probe is anything that asks the host to contact a local agent CLI (or another
// service) for fresh quota data. `cachedOnly` reads are cache-only and stay allowed.
function liveQuotaProbes(requests) {
  return requests.filter((request) => {
    if (request.endpoint !== 'local-agent-quota' && request.endpoint !== 'local-agent-quotas') return false
    return request.payload?.cachedOnly !== true
  })
}

function makeTimers() {
  let nextId = 1
  const intervals = new Map()
  const timeouts = new Map()
  const clearedIntervals = []
  return {
    intervals,
    timeouts,
    clearedIntervals,
    setInterval(fn, ms) {
      const id = nextId++
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) {
      clearedIntervals.push(id)
      intervals.delete(id)
    },
    setTimeout(fn, ms) {
      const id = nextId++
      timeouts.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      timeouts.delete(id)
    },
  }
}

function makeRealTimers() {
  const ids = new Set()
  return {
    setTimeout(fn, ms, ...args) {
      const id = setTimeout(fn, ms, ...args)
      ids.add(id)
      return id
    },
    clearTimeout(id) {
      clearTimeout(id)
      ids.delete(id)
    },
    clearAll() {
      for (const id of ids) clearTimeout(id)
      ids.clear()
    },
  }
}

const iconStub = () => null
const primitivesStub = {
  IconAgentPresetOutlineMedium: iconStub,
  IconArchiveOutlineMedium: iconStub,
  IconPersonalizationOutlineMedium: iconStub,
  IconSettingsOutlineMedium: iconStub,
  IconUserOutlineMedium: iconStub,
  MarkdownText: () => null,
  FishLogo: () => null,
  writeClipboard: async () => true,
  UserMessageContent: () => null,
}

const codexAgent = { route: 'local-codex-cli', name: 'Codex CLI', path: '/usr/local/bin/codex', signedIn: true, supportsQuota: true }
const antigravityAgent = { route: 'local-antigravity', name: 'Antigravity', path: '/usr/local/bin/agy', signedIn: true, supportsQuota: true }

function localAgentsView(detected = [codexAgent, antigravityAgent]) {
  return { detected, profiles: [], custom: [] }
}

const defaultQuotaResponse = (request) => {
  if (request.endpoint === 'local-agent-quotas' || request.endpoint === 'local-agent-quota') {
    return ok({ quotas: {}, status: 'ok', fetchedAt: Date.now(), groups: [] })
  }
  return ok(null)
}

function browserGlobals(requests, respond = defaultQuotaResponse) {
  const window = {
    location: { origin: 'http://127.0.0.1:4321' },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 1280,
    innerHeight: 800,
    getSelection: () => null,
  }
  const document = {
    visibilityState: 'visible',
    body: { dataset: {}, hasAttribute: () => false },
    documentElement: { addEventListener() {}, removeEventListener() {} },
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  window.document = document
  const fetch = async (_url, init) => {
    const request = JSON.parse(init.body)
    requests.push(request)
    return respond(request)
  }
  window.fetch = fetch
  return { window, document, fetch }
}

const baseRoster = {
  bots: [{ id: 'chief', name: 'Chief' }],
  rooms: [],
  byId: { chief: { id: 'chief', name: 'Chief' } },
  roomsById: {},
  mainBotIds: ['chief'],
  models: [],
  prefs: {},
}

const settingsActions = (extra = {}) => ({
  openSettings() {},
  closeSettings() {},
  setMain: () => Promise.resolve(),
  providers: () => Promise.resolve({ available: true, providers: [], addable: [], protocols: [], revision: 1 }),
  presets: () => Promise.resolve({ presets: [] }),
  deepseekServices: () => Promise.resolve(null),
  folders: () => Promise.resolve({ team: '/work' }),
  schedules: () => Promise.resolve({ available: true, tasks: [] }),
  diagnostics: () => Promise.resolve({ entries: [], total: 0, markdown: '' }),
  repoStars: () => Promise.resolve(null),
  setPrefs: () => Promise.resolve(),
  setSurface() {},
  surfaceMode: () => 'bot',
  ...extra,
})

async function loadSettingsSandbox(requests, respond, timers) {
  const code = await loadClientBundle("export { SettingsPages as SettingsDialog } from './src/client/settings.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const { window, document, fetch } = browserGlobals(requests, respond)
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    btoa,
    window,
    document,
    fetch,
    navigator: { platform: '', userAgent: '' },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    require: name => (
      name === 'react' ? harness.React
        : name === 'react-dom' ? { createPortal: node => node }
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : {}
    ),
  })
  return { harness, SettingsDialog: mod.exports.SettingsDialog }
}

test('opening a non local-agent settings page does not probe local agent quotas', async () => {
  const requests = []
  const timers = makeRealTimers()
  const { harness, SettingsDialog } = await loadSettingsSandbox(requests, defaultQuotaResponse, timers)
  const actions = settingsActions()
  const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
    frameRef: { current: null }, page: 'general', id: null, roster: baseRoster, actions, useUpdate: sel => sel({ available: true }),
  }))
  try {
    draw()
    await settle()
    const tree = draw()
    assert.ok(findAll(tree, node => node.props?.className === 'bt-settings-nav').length > 0, 'SettingsDialog should render its navigation')
    assert.deepEqual(liveQuotaProbes(requests), [], 'opening General settings must not warm or probe local agent quotas')
  } finally {
    harness.unmount()
    timers.clearAll()
  }
})

test('Settings → Local agents shows the quota opt-in switch and saves it through setPrefs', async () => {
  const requests = []
  const timers = makeRealTimers()
  const patches = []
  const view = localAgentsView([codexAgent])
  const respond = (request) => {
    if (request.endpoint === 'local-agents') return ok(view)
    if (request.endpoint === 'local-agent-accounts') return ok({ accounts: [] })
    if (request.endpoint === 'local-agent-quota') return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
    return ok(null)
  }
  const { harness, SettingsDialog } = await loadSettingsSandbox(requests, respond, timers)
  const actions = settingsActions({
    setPrefs: (patch) => {
      patches.push(patch)
      return Promise.resolve()
    },
  })
  const roster = { ...baseRoster, prefs: {} }
  const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
    frameRef: { current: null }, page: 'local-agents', id: null, roster, actions, useUpdate: sel => sel({ available: true }),
  }))
  const switchOf = tree => findAll(tree, node => node.type === 'button' && node.props?.role === 'switch' && node.props?.['aria-label'] === 'Check quotas automatically')[0]
  try {
    draw()
    await settle()
    draw()
    await settle()
    let tree = draw()
    let toggle = switchOf(tree)
    assert.ok(toggle, 'Settings → Local agents should render the automatic quota switch')
    assert.equal(toggle.props['aria-checked'], false, 'automatic checks start off')
    assert.deepEqual(liveQuotaProbes(requests), [], 'the default off state must not probe on mount')

    toggle.props.onClick()
    assert.equal(patches.at(-1)?.localAgentAutoQuota, true, 'turning automatic checks on saves the preference')

    roster.prefs = { localAgentAutoQuota: true }
    draw()
    await settle()
    tree = draw()
    await settle()
    tree = draw()
    toggle = switchOf(tree)
    assert.equal(toggle.props['aria-checked'], true)
    assert.ok(liveQuotaProbes(requests).some(request => request.endpoint === 'local-agent-quota' && request.payload?.route === 'local-codex-cli'), 'turning automatic checks on loads quotas')

    toggle.props.onClick()
    assert.equal(patches.at(-1)?.localAgentAutoQuota, false, 'turning automatic checks off clears the preference')

    roster.prefs = {}
    roster.readOnly = true
    draw()
    await settle()
    tree = draw()
    await settle()
    tree = draw()
    toggle = switchOf(tree)
    assert.equal(toggle.props.disabled, true, 'a read-only profile disables the switch')
    const before = patches.length
    toggle.props.onClick()
    assert.equal(patches.length, before, 'a read-only profile cannot change the preference')
  } finally {
    harness.unmount()
    timers.clearAll()
  }
})

test('LocalAgentsPage stays manual by default, offers an on-demand refresh, and page Refresh still probes', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const requests = []
  const view = localAgentsView()
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    window: menuWindow(), document: menuDocument(),
    btoa,
    setTimeout,
    clearTimeout,
    require: name => (
      name === 'react' ? harness.React
        : name === 'react-dom' ? { createPortal: node => node }
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : {}
    ),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      requests.push(request)
      if (request.endpoint === 'local-agents' || request.endpoint === 'local-agent-refresh') return ok(view)
      if (request.endpoint === 'local-agent-accounts') return ok({ accounts: [] })
      if (request.endpoint === 'local-agent-quota') return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
      return ok(null)
    },
  })
  const draw = () => harness.render(harness.React.createElement(mod.exports.LocalAgentsPage, { run: promise => promise }))
  try {
    draw()
    await settle()
    draw()
    await settle()
    let tree = draw()
    assert.deepEqual(liveQuotaProbes(requests), [], 'mounting Local agents must not auto-probe quotas')

    const quotaRows = findAll(tree, node => typeof node.props?.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
    assert.equal(quotaRows.length, 2)
    const codexRow = quotaRows.find(node => textOf(node).includes('Codex CLI'))
    assert.ok(codexRow, 'the Codex row should be present')
    codexRow.props.onMouseEnter({ target: { closest: () => null } })
    await wait(480)
    tree = draw()
    const pop = findAll(tree, node => typeof node.props?.className === 'string' && node.props.className.includes('bt-la-q-pop'))[0]
    assert.ok(pop, 'hovering a row opens its quota popover')
    assert.ok(textOf(pop).includes('Not checked yet'), 'an unchecked row should show the gentle placeholder')
    const rowRefresh = findAll(pop, node => node.type === 'button' && node.props?.['aria-label'] === 'Refresh quota')
    assert.equal(rowRefresh.length, 1, 'the placeholder offers one on-demand refresh control')
    assert.deepEqual(liveQuotaProbes(requests), [], 'hovering a row must not probe when automatic checks are off')

    rowRefresh[0].props.onClick()
    await settle()
    tree = draw()
    await settle()
    const hoverProbe = requests.filter(request => request.endpoint === 'local-agent-quota' && request.payload?.route === 'local-codex-cli' && request.payload?.refresh === true)
    assert.equal(hoverProbe.length, 1, 'the explicit row refresh should query on demand')

    const beforeRefresh = requests.length
    const refreshBtn = findAll(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Refresh')[0]
    assert.ok(refreshBtn, 'the Local agents page keeps its manual Refresh control')
    await refreshBtn.props.onClick()
    await settle()
    tree = draw()
    await settle()
    const forced = requests.slice(beforeRefresh)
      .filter(request => request.endpoint === 'local-agent-quota' && request.payload?.refresh === true)
      .map(request => request.payload.route)
      .sort()
    assert.deepEqual(forced, ['local-antigravity', 'local-codex-cli'], 'page Refresh probes every eligible route on demand')
  } finally {
    harness.unmount()
  }
})

test('QuotaHoverRow probes on open only when autoFetch is on', async () => {
  const code = await loadClientBundle("export { QuotaHoverRow } from './src/client/quota-strip.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const requests = []
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    btoa,
    setTimeout,
    clearTimeout,
    require: name => (
      name === 'react' ? harness.React
        : name === 'react-dom' ? { createPortal: node => node }
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : {}
    ),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      requests.push(request)
      if (request.endpoint === 'local-agent-quota') return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
      return ok(null)
    },
  })
  try {
    let tree = harness.render(harness.React.createElement(mod.exports.QuotaHoverRow, {
      route: 'local-codex-cli', supportsQuota: true, autoFetch: true, paths: ['/usr/local/bin/codex'],
    }, harness.React.createElement('div', { className: 'bt-la-row' }, 'Codex CLI')))
    tree.props.onClick({ target: { closest: () => null } })
    await settle()
    assert.equal(requests.filter(request => request.endpoint === 'local-agent-quota' && request.payload?.route === 'local-codex-cli').length, 1, 'an opted-in row probes when its popover opens')
  } finally {
    harness.unmount()
  }
})

test('UsageQuotasCard stays manual by default, resumes automatic checks when enabled, and clears its timer when disabled', async () => {
  const code = await loadClientBundle("export { UsageQuotasCard } from './src/client/quota-strip.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const requests = []
  const timers = makeTimers()
  const view = localAgentsView([codexAgent])
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    btoa,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    require: name => (
      name === 'react' ? harness.React
        : name === 'react-dom' ? { createPortal: node => node }
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : {}
    ),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      requests.push(request)
      if (request.endpoint === 'local-agents') return ok(view)
      if (request.endpoint === 'local-agent-accounts') return ok({ accounts: [] })
      if (request.endpoint === 'local-agent-quota') return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
      return ok(null)
    },
  })
  const draw = (autoQuota = false) => harness.render(harness.React.createElement(mod.exports.UsageQuotasCard, { autoQuota }))
  try {
    let tree = draw(false)
    await settle()
    tree = draw(false)
    assert.ok(findAll(tree, node => typeof node.props?.className === 'string' && node.props.className.includes('bt-us-quotas')).length > 0, 'UsageQuotasCard should render for signed-in quota-capable agents')
    assert.ok(textOf(tree).includes('Not checked yet'), 'an unchecked card should show the not-checked placeholder')
    assert.deepEqual(liveQuotaProbes(requests), [], 'mounting the Usage card must not auto-probe by default')
    assert.equal(timers.intervals.size, 0, 'no refresh timer runs while automatic checks are off')

    tree = draw(true)
    await settle()
    tree = draw(true)
    await settle()
    const autoCalls = requests.filter(request => request.endpoint === 'local-agent-quota' && request.payload?.route === 'local-codex-cli')
    assert.equal(autoCalls.length, 1, 'enabling automatic checks loads quotas once')
    assert.notEqual(autoCalls[0].payload?.refresh, true, 'the automatic load is not a forced refresh')
    assert.equal(timers.intervals.size, 1, 'enabling automatic checks starts the refresh timer')
    const timerId = [...timers.intervals.keys()][0]
    assert.equal(timers.intervals.get(timerId).ms, 120_000)

    tree = draw(false)
    await settle()
    tree = draw(false)
    assert.equal(timers.intervals.size, 0, 'disabling automatic checks clears the refresh timer')
    assert.deepEqual(timers.clearedIntervals, [timerId])

    const before = requests.length
    const refreshBtn = findAll(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Refresh quota')[0]
    assert.ok(refreshBtn, 'the Usage card keeps its top refresh control')
    refreshBtn.props.onClick()
    await settle()
    await settle()
    const manual = requests.slice(before).filter(request => request.endpoint === 'local-agent-quota' && request.payload?.refresh === true).map(request => request.payload.route)
    assert.deepEqual(manual, ['local-codex-cli'], 'the manual refresh still probes on demand')
  } finally {
    harness.unmount()
  }
})

for (const history of [false, true]) test(`UsagePage only polls quotas while active (history=${history})`, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const code = await loadClientBundle("export { UsagePage } from './src/client/usage-page.js'")
  const mount = async (prefs) => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    const requests = []
    const timers = makeTimers()
    const ReactShim = { ...harness.React, startTransition: fn => fn() }
    const usageView = {
      now: '2026-12-16 10', scanning: false, rows: [], owners: [], models: [], kinds: [],
      firstHour: history ? '2026-12-01 00' : null,
    }
    const document = new EventTarget()
    const view = localAgentsView([codexAgent])
    runInNewContext(code, {
      Date, document,
      module: mod,
      exports: mod.exports,
      btoa,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      require: name => (
        name === 'react' ? ReactShim
          : name === 'react-dom' ? { createPortal: node => node }
            : name === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : {}
      ),
      fetch: async (_url, init) => {
        const request = JSON.parse(init.body)
        requests.push(request)
        if (request.endpoint === 'local-agents') return ok(view)
        if (request.endpoint === 'local-agent-accounts') return ok({ accounts: [] })
        if (request.endpoint === 'local-agent-quota') return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
        return ok(null)
      },
    })
    const actions = { usage: async () => usageView, openSettings() {}, setPrefs: async () => {} }
    const roster = { byId: {}, roomsById: {}, prefs }
    const draw = (active = true) => harness.render(harness.React.createElement(mod.exports.UsagePage, { roster, actions, active }))
    for (let i = 0; i < 5; i += 1) {
      draw()
      await settle()
    }
    return { harness, requests, timers, draw, document, tree: draw() }
  }
  const off = await mount({})
  try {
    assert.ok(findAll(off.tree, node => typeof node.props?.className === 'string' && node.props.className.includes('bt-us-quotas')).length > 0, 'UsagePage should render its quotas card')
    assert.ok(textOf(off.tree).includes('Not checked yet'))
    assert.deepEqual(liveQuotaProbes(off.requests), [], 'UsagePage must not probe quotas with the preference off')
    assert.equal(off.timers.intervals.size, 0)
  } finally {
    off.harness.unmount()
  }
  const on = await mount({ localAgentAutoQuota: true })
  try {
    assert.ok(liveQuotaProbes(on.requests).some(request => request.endpoint === 'local-agent-quota' && request.payload?.route === 'local-codex-cli'), 'UsagePage should probe quotas when the preference is on')
    assert.equal(on.timers.intervals.size, 1)
    const before = liveQuotaProbes(on.requests).length
    on.draw(false)
    t.mock.timers.tick(120_000)
    on.document.dispatchEvent(new Event('visibilitychange'))
    for (const timer of on.timers.intervals.values()) timer.fn()
    await settle()
    assert.equal(liveQuotaProbes(on.requests).length, before, 'hidden Usage must not poll or refresh on visibility return')
    assert.equal(on.timers.intervals.size, 0)
    on.draw(true)
    await settle()
    assert.equal(liveQuotaProbes(on.requests).length, before + 1, 'returning to Usage refreshes the expired quota once')
    assert.equal(on.timers.intervals.size, 1)
  } finally {
    on.harness.unmount()
  }
})

function startRuntime(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4087-'))
  const ctx = fakeContext()
  const workspaces = new Map()
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup: () => {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, home }
}

test('set-prefs stores localAgentAutoQuota opt-in, clears it on false or null, and ignores unknown values', async (t) => {
  const { rt, home } = startRuntime(t)
  const prefs = async () => (await rt.channelCall('state', {})).value.prefs
  assert.equal(Object.hasOwn(await prefs(), 'localAgentAutoQuota'), false, 'a state without the key stays off')
  const enabled = await rt.channelCall('set-prefs', { localAgentAutoQuota: true })
  assert.equal(enabled.ok, true)
  assert.equal(enabled.value.localAgentAutoQuota, true)
  assert.equal((await prefs()).localAgentAutoQuota, true)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).prefs.localAgentAutoQuota, true, 'the opt-in is persisted')
  const unknown = await rt.channelCall('set-prefs', { localAgentAutoQuota: 'yes' })
  assert.equal(unknown.ok, true)
  assert.equal((await prefs()).localAgentAutoQuota, true, 'an unknown value leaves the saved preference unchanged')
  const disabled = await rt.channelCall('set-prefs', { localAgentAutoQuota: false })
  assert.equal(disabled.ok, true)
  assert.equal(Object.hasOwn(await prefs(), 'localAgentAutoQuota'), false)
  await rt.channelCall('set-prefs', { localAgentAutoQuota: true })
  const cleared = await rt.channelCall('set-prefs', { localAgentAutoQuota: null })
  assert.equal(cleared.ok, true)
  assert.equal(Object.hasOwn(await prefs(), 'localAgentAutoQuota'), false)
  const ignored = await rt.channelCall('set-prefs', { localAgentAutoQuota: 1 })
  assert.equal(ignored.ok, true)
  assert.equal(Object.hasOwn(await prefs(), 'localAgentAutoQuota'), false, 'an unknown value does not turn the preference on')
})

test('paired devices cannot change automatic quota checks, even in a mixed preference update', async (t) => {
  const { rt } = startRuntime(t)
  const remote = patch => rt.channelCall('set-prefs', patch, undefined, true)
  const prefs = async () => (await rt.channelCall('state', {})).value.prefs
  assert.equal((await remote({ appearance: { radius: 40 } })).ok, true)
  for (const value of [true, false, null]) {
    if (value === false) await rt.channelCall('set-prefs', { localAgentAutoQuota: true })
    const before = await prefs()
    const answer = await remote({ localAgentAutoQuota: value, appearance: { radius: 60 } })
    assert.equal(answer.ok, false, 'the computer owns the quota preference')
    assert.equal(answer.error.code, 'bot/refused')
    assert.deepEqual(await prefs(), before, 'refusal leaves the entire update unapplied')
  }
})

for (const stop of ['preference', 'switch', 'unmount']) test(`account reload respects quota cancellation via ${stop}`, async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'; export { Switch } from './src/client/ui/controls.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const requests = []
  const timers = makeTimers()
  const workProfile = { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', name: 'Work', signedIn: true, supportsQuota: true }
  const view = { detected: [codexAgent, antigravityAgent], profiles: [workProfile], custom: [] }
  let localAgentsCalls = 0
  let releaseReload
  const reloadGate = new Promise(resolve => { releaseReload = resolve })
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    window: menuWindow(), document: menuDocument(),
    btoa,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    require: name => (
      name === 'react' ? harness.React
        : name === 'react-dom' ? { createPortal: node => node }
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : {}
    ),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      requests.push(request)
      if (request.endpoint === 'local-agents') {
        localAgentsCalls += 1
        if (localAgentsCalls > 1) await reloadGate
        return ok(view)
      }
      if (request.endpoint === 'local-agent-accounts') return ok({ accounts: [] })
      if (request.endpoint === 'local-agent-profile-update') return ok({ route: workProfile.route })
      if (request.endpoint === 'local-agent-quota' || request.endpoint === 'local-agent-quotas') {
        return ok({ quotas: {}, status: 'ok', fetchedAt: Date.now(), groups: [] })
      }
      return ok(null)
    },
  })
  const savePreference = Promise.withResolvers()
  const changes = []
  const draw = (autoQuota) => harness.render(harness.React.createElement(mod.exports.LocalAgentsPage, {
    run: promise => promise,
    autoQuota,
    Switch: mod.exports.Switch,
    onAutoQuotaChange: next => { changes.push(next); return savePreference.promise },
  }), attachMenus)
  try {
    let tree = draw(true)
    await settle(6)
    tree = draw(true)
    await settle(6)
    assert.equal(localAgentsCalls, 1, 'mount loads the local agents view once')
    const probesBefore = liveQuotaProbes(requests).length

    chooseMenu(() => draw(true), 'Work', 'Edit')
    tree = draw(true)
    const save = findAll(tree, node => node.type === 'button' && textOf(node) === 'Save')[0]
    assert.ok(save, 'the profile form offers a save action')
    save.props.onClick()
    await settle(6)
    assert.equal(localAgentsCalls, 2, 'saving the profile starts the account reload')
    assert.equal(liveQuotaProbes(requests).length, probesBefore, 'no quota probe starts before the reload returns')

    if (stop === 'unmount') {
      harness.unmount()
    } else if (stop === 'switch') {
      const toggle = findAll(tree, node => node.props?.role === 'switch' && node.props['aria-label'] === 'Check quotas automatically')[0]
      toggle.props.onClick()
      assert.deepEqual(changes, [false])
      draw(true) // The host still reports the old preference while the save is pending.
    } else {
      draw(false)
      await settle(3)
      draw(false)
    }
    assert.equal(liveQuotaProbes(requests).length, probesBefore, 'stopping does not probe quotas')

    releaseReload()
    await settle(10)
    if (stop !== 'unmount') {
      draw(stop === 'switch')
      await settle(6)
    }
    assert.deepEqual(liveQuotaProbes(requests).slice(probesBefore), [], 'a cancelled reload must not force a quota probe')
    if (stop === 'switch') {
      assert.equal(timers.intervals.size, 0, 'pause polling while saving the opt-out')
      savePreference.resolve(false) // run() reports a failed save. The saved opt-in still applies.
      await settle()
      draw(true)
      assert.equal(timers.intervals.size, 1, 'resume polling if the save failed')
    }
  } finally {
    releaseReload()
    harness.unmount()
  }
})

test('quota opt-in copy is complete in all seven locales', async () => {
  await loadAllLocales()
  const label = 'Check quotas automatically'
  const hint = 'Refresh quotas while Local agents or Usage is open. When off, quotas refresh only when you click Refresh.'
  const idle = 'Not checked yet'
  const expected = {
    zh: { [label]: '自动查询额度', [hint]: '打开本地 Agent 或用量页时自动刷新额度。关闭后，仅在点击刷新时查询。', [idle]: '尚未查询' },
    'zh-TW': { [label]: '自動查詢額度', [hint]: '開啟本地 Agent 或用量頁時自動重新整理額度。關閉後，僅在點擊重新整理時查詢。', [idle]: '尚未查詢' },
    ja: { [label]: '利用枠を自動確認', [hint]: 'ローカルエージェントや利用状況ページを開いている間、利用枠を自動更新します。オフ時は手動更新のみ行います。', [idle]: '未確認' },
    ko: { [label]: '할당량 자동 확인', [hint]: '로컬 Agent 또는 사용량 페이지를 연 동안 할당량을 자동으로 새로 고칩니다. 끄면 새로 고침을 누를 때만 확인합니다.', [idle]: '아직 확인 안 함' },
    de: { [label]: 'Kontingente automatisch prüfen', [hint]: 'Aktualisiert Kontingente, solange Lokale Agenten oder Nutzung geöffnet sind. Wenn deaktiviert, nur auf Klick.', [idle]: 'Noch nicht geprüft' },
    es: { [label]: 'Comprobar cuotas automáticamente', [hint]: 'Actualiza las cuotas mientras Agentes locales o Uso están abiertos. Si está desactivado, solo al pulsar Actualizar.', [idle]: 'Aún no comprobado' },
    fr: { [label]: 'Vérifier les quotas automatiquement', [hint]: 'Actualise les quotas lorsque Agents locaux ou Utilisation est ouvert. Désactivé, actualisation manuelle uniquement.', [idle]: 'Pas encore vérifié' },
  }
  for (const [locale, entries] of Object.entries(expected)) {
    for (const [key, value] of Object.entries(entries)) {
      assert.equal(DICTIONARY[locale]?.[key], value, `${locale}: ${key}`)
    }
  }
})

test('the committed client bundle carries the quota opt-in implementation', () => {
  const bundle = readFileSync(join(pluginRoot, 'client.js'), 'utf8')
  assert.match(bundle, /Check quotas automatically/)
  assert.match(bundle, /Not checked yet/)
  assert.match(bundle, /localAgentAutoQuota/)
  assert.match(bundle, /autoRefresh/)
  assert.doesNotMatch(bundle, /warmClientQuotas/)
})
