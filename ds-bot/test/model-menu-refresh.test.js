import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// A small hook runtime: a component renders again whenever its state changes, so a test
// can press a button, resolve a refresh, or hand it new props, and read the tree.
let instance = null
const slot = () => instance.slots[instance.cursor++] ??= {}
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState(initial) {
    const own = instance
    const entry = slot()
    if (!('value' in entry)) entry.value = typeof initial === 'function' ? initial() : initial
    return [entry.value, (next) => {
      const value = typeof next === 'function' ? next(entry.value) : next
      if (Object.is(value, entry.value)) return
      entry.value = value
      own.update()
    }]
  },
  useRef(initial) {
    const entry = slot()
    entry.ref ??= { current: initial }
    return entry.ref
  },
  useEffect(run, deps) {
    const entry = slot()
    if (entry.deps && deps && deps.every((dep, index) => Object.is(dep, entry.deps[index]))) return
    entry.deps = deps
    instance.effects.push(() => { entry.cleanup?.(); entry.cleanup = run() })
  },
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => 'test-id',
  createContext: (value) => { const ctx = { value }; ctx.Provider = ({ children }) => children; return ctx },
  useContext: ctx => ctx.value,
  useSyncExternalStore: (_sub, get) => get(),
}
react.useLayoutEffect = react.useEffect

function mount(Component, firstProps) {
  const self = {
    props: firstProps, slots: [], cursor: 0, effects: [], tree: null, busy: false, again: false,
    update() {
      if (self.busy) { self.again = true; return }
      self.busy = true
      do {
        self.again = false
        instance = self
        self.cursor = 0
        self.effects = []
        try { self.tree = Component(self.props) } finally { instance = null }
        assert.equal(self.cursor, self.hookCount ??= self.cursor, 'hook count changed between renders')
        for (const effect of self.effects) effect()
      } while (self.again)
      self.busy = false
    },
  }
  self.update()
  return {
    get tree() { return self.tree },
    rerender(props) { self.props = props; self.update() },
    unmount() { for (const entry of self.slots) entry?.cleanup?.() },
  }
}

const listeners = []
let fetchResponses = {}
const sandbox = {
  Element: class Element {},
  window: {
    innerWidth: 1024, innerHeight: 768,
    addEventListener: (name, fn, capture) => listeners.push({ name, fn, capture }),
    removeEventListener: (name, fn) => { const at = listeners.findIndex(entry => entry.name === name && entry.fn === fn); if (at >= 0) listeners.splice(at, 1) },
    matchMedia: () => ({ matches: false }),
  },
  document: { activeElement: null, body: {} },
  navigator: { clipboard: { writeText: async () => {} } },
  fetch: async (url) => {
    const key = String(url).split('/').pop()
    const value = fetchResponses[key] ?? { detected: [], profiles: [], custom: [] }
    const body = { ok: true, value }
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body }
  },
  setTimeout, clearTimeout, btoa, unescape, encodeURIComponent,
}

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/client/agent-cards.js'
      export * from './src/client/model-menu.js'
      export { DetailsDrawer } from './src/client/details-drawer.js'
      export { teamActions } from './src/client/team-core/actions.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const mod = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  ...sandbox,
  module: mod, exports: mod.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
})
const {
  CliRefreshButton, LocalAgentMenuList, hasLocalModels, isStaticLocalAgent,
  DetailsDrawer, ModelMenu, useAgentModels, effortCache, teamActions,
} = mod.exports

const nodes = (tree, match) => {
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, match))
  if (!tree || typeof tree !== 'object') return []
  return [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))]
}
const textOf = node => (Array.isArray(node)
  ? node.map(textOf).join('')
  : typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : node && typeof node === 'object'
      ? (node.children ?? []).map(textOf).join('')
      : '')
const classOf = node => String(node?.props?.className ?? '')
const plain = value => JSON.parse(JSON.stringify(value))
const refreshElements = tree => nodes(tree, node => node.type === CliRefreshButton)
const refreshButtonOf = (element) => {
  const tree = CliRefreshButton(element.props)
  return nodes(tree, node => node.type === 'button')[0]
}
const settle = () => new Promise(done => setTimeout(done, 20))
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const AGENTS = {
  detected: [
    { route: 'local-codex-cli', name: 'Codex CLI', signedIn: true },
    { route: 'local-claude-code', name: 'Claude Code', signedIn: true },
    { route: 'local-grok-cli', name: 'Grok CLI', signedIn: false, signIn: 'grok login' },
  ],
  profiles: [],
  custom: [],
}
const LOCAL_MODELS = [
  { ref: 'local-codex-cli/default', id: 'default', provider: 'local-codex-cli', providerName: 'Codex CLI', name: 'CLI default' },
  { ref: 'local-codex-cli/gpt-5', id: 'gpt-5', provider: 'local-codex-cli', providerName: 'Codex CLI', name: 'GPT-5' },
  { ref: 'local-claude-code/default', id: 'default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
  { ref: 'local-claude-code/claude-opus-4-6', id: 'claude-opus-4-6', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Claude Opus 4.6' },
  { ref: 'local-grok-cli/default', id: 'default', provider: 'local-grok-cli', providerName: 'Grok CLI', name: 'CLI default' },
  { ref: 'local-grok-cli/grok-4', id: 'grok-4', provider: 'local-grok-cli', providerName: 'Grok CLI', name: 'Grok 4' },
]

test('isStaticLocalAgent and hasLocalModels distinguish static lists, real cache and CLI default', () => {
  assert.equal(isStaticLocalAgent('local-claude-code'), true)
  assert.equal(isStaticLocalAgent('local-claude-code@work'), true)
  assert.equal(isStaticLocalAgent('local-codex-cli'), false)
  assert.equal(isStaticLocalAgent('local-claude-code-custom'), false)
  const roster = [{ ref: 'local-codex-cli/default', id: 'default' }]
  assert.equal(hasLocalModels(roster, 'local-codex-cli'), false)
  assert.equal(hasLocalModels([...roster, LOCAL_MODELS[1]], 'local-codex-cli'), true)
  assert.equal(hasLocalModels(roster, ''), false)
})

test('actions.agentModels sends refresh only when true, swallows normal failures and keeps forced ones', async () => {
  const calls = []
  let fail = false
  const actions = teamActions({
    call: async (endpoint, payload) => {
      calls.push([endpoint, payload])
      if (fail) throw new Error('probe failed')
      return [{ ref: 'local-codex-cli/gpt-5' }]
    },
    after: promise => promise,
    partFor: value => value,
    roster: { getSnapshot: () => ({}), set: () => {} },
    ui: { set: () => {} },
  })
  assert.deepEqual(await actions.agentModels('local-codex-cli'), [{ ref: 'local-codex-cli/gpt-5' }])
  assert.deepEqual(plain(calls.at(-1)), ['local-agent-models', { route: 'local-codex-cli' }])
  await actions.agentModels('local-codex-cli', { refresh: true })
  assert.deepEqual(plain(calls.at(-1)), ['local-agent-models', { route: 'local-codex-cli', refresh: true }])
  // Non-boolean refresh values do not turn into forced requests.
  await actions.agentModels('local-codex-cli', { refresh: 'yes' })
  assert.deepEqual(plain(calls.at(-1)), ['local-agent-models', { route: 'local-codex-cli' }])
  await actions.agentModels('local-opencode', { workDir: '', refresh: true })
  assert.deepEqual(plain(calls.at(-1)), ['local-agent-models', { route: 'local-opencode', refresh: true, workDir: '' }])
  await actions.efforts('local-opencode/model', '/other')
  assert.deepEqual(plain(calls.at(-1)), ['efforts', { ref: 'local-opencode/model', workDir: '/other' }])

  fail = true
  assert.equal(await actions.agentModels('local-codex-cli'), undefined, 'background read stays quiet')
  await assert.rejects(() => actions.agentModels('local-codex-cli', { refresh: true }), /probe failed/)
})

test('useAgentModels keeps per-route reading state and ignores a late older answer', async () => {
  const pending = []
  const actions = {
    agentModels: (route, options) => {
      const next = deferred()
      pending.push({ route, options, ...next })
      return next.promise
    },
  }
  let probe = null
  function Probe({ actions: hookActions }) {
    const [reading, read, readingRoutes, readErrors] = useAgentModels(hookActions)
    probe = { reading, read, readingRoutes, readErrors }
    return { type: 'div', props: {}, children: [] }
  }
  const view = mount(Probe, { actions })
  const p1 = probe.read('local-codex-cli')
  assert.deepEqual(Object.keys(probe.readingRoutes), ['local-codex-cli'])
  probe.read('local-grok-cli')
  assert.deepEqual(Object.keys(probe.readingRoutes).sort(), ['local-codex-cli', 'local-grok-cli'])

  pending.find(entry => entry.route === 'local-codex-cli').resolve([])
  await p1
  await settle()
  assert.deepEqual(Object.keys(probe.readingRoutes), ['local-grok-cli'])

  // A newer request for the same route survives an older answer that lands afterwards.
  probe.read('local-codex-cli')
  const stale = pending.filter(entry => entry.route === 'local-codex-cli').at(-1)
  probe.read('local-codex-cli', { refresh: true })
  const fresh = pending.filter(entry => entry.route === 'local-codex-cli').at(-1)
  assert.equal(fresh.options.refresh, true)
  const requestCount = pending.length
  await probe.read('local-codex-cli')
  assert.equal(pending.length, requestCount, 'a passive read must not supersede a forced refresh')
  stale.resolve([])
  await settle()
  assert.ok(probe.readingRoutes['local-codex-cli'] !== undefined, 'old answer must not clear the newer request')
  fresh.reject(new Error('CLI failed'))
  await settle()
  assert.equal(probe.readingRoutes['local-codex-cli'], undefined)
  assert.equal(probe.readErrors['local-codex-cli'], 'CLI failed')

  // A background failure (no refresh) stays silent.
  probe.read('local-codex-cli')
  pending.filter(entry => entry.route === 'local-codex-cli').at(-1).reject(new Error('quiet'))
  await settle()
  assert.equal(probe.readErrors['local-codex-cli'], undefined)
  pending.find(entry => entry.route === 'local-grok-cli').resolve([])
  await settle()
  view.unmount()
})

test('useAgentModels drops cached efforts for the refreshed route and ignores stale in-flight replies', async () => {
  effortCache.clear()
  const effortCalls = []
  const actions = {
    agentModels: async () => [],
    efforts: (ref) => {
      const next = deferred()
      effortCalls.push({ ref, ...next })
      return next.promise
    },
    refreshModels: () => {},
    openSettings: () => {},
  }
  const roster = { models: [LOCAL_MODELS[0], LOCAL_MODELS[1]], defaultModel: LOCAL_MODELS[1].ref }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: LOCAL_MODELS[1].ref },
    roster, actions, run: () => {}, wide: true, inline: true, withEfforts: true,
  })
  const view = mount(element.type, element.props)
  await settle()
  const before = effortCalls.length
  assert.ok(before >= 1, 'initial mount asks for efforts')
  // Both routes may hold cached efforts; opening this menu clears only its own route.
  effortCache.set('local-codex-cli/gpt-5', { efforts: [{ id: 'old', name: 'Old' }] })
  effortCache.set('local-grok-cli/grok-4', { efforts: [{ id: 'keep', name: 'Keep' }] })
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.equal(effortCache.has('local-codex-cli/gpt-5'), false)
  assert.equal(effortCache.has('local-grok-cli/grok-4'), true)
  assert.ok(effortCalls.length >= before + 1, 'reopening asks again after the route cache was dropped')
  // The first (stale) reply landed after the refresh started and must not repopulate the cache.
  const first = effortCalls[0]
  const latest = effortCalls.at(-1)
  assert.notEqual(first, latest)
  first.resolve({ efforts: [{ id: 'old', name: 'Old' }] })
  await settle()
  assert.equal(effortCache.has('local-codex-cli/gpt-5'), false)
  latest.resolve({ efforts: [{ id: 'fresh', name: 'Fresh' }] })
  await settle()
  assert.deepEqual(Array.from(effortCache.get('local-codex-cli/gpt-5')?.efforts ?? [], effort => effort.id), ['fresh'])
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-effort').length, 1)

  const refreshedRoster = { ...roster, models: [LOCAL_MODELS[0], { ...LOCAL_MODELS[1], reasoning: { efforts: [] } }] }
  view.rerender({ ...element.props, roster: refreshedRoster })
  await settle()
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-effort').length, 0)
  view.unmount()
})

test('non-refresh reads bump the route revision while failed refreshes keep cached efforts', async () => {
  effortCache.clear()
  const pending = []
  const actions = {
    agentModels: (route, options) => {
      const next = deferred()
      pending.push({ route, options, ...next })
      return next.promise
    },
  }
  let probe = null
  function Probe({ actions: hookActions }) {
    const [, read, , , revisions] = useAgentModels(hookActions)
    probe = { read, revisions }
    return { type: 'div', props: {}, children: [] }
  }
  const view = mount(Probe, { actions })
  effortCache.set('local-codex-cli/gpt-5', { efforts: [{ id: 'old', name: 'Old' }] })
  const passive = probe.read('local-codex-cli')
  assert.equal(effortCache.has('local-codex-cli/gpt-5'), false, 'a passive read still drops stale efforts')
  assert.equal(probe.revisions['local-codex-cli'] ?? 0, 1, 'the invalidation advances the revision so mounted menus refetch')
  pending.at(-1).resolve([])
  await passive
  await settle()

  effortCache.set('local-codex-cli/gpt-5', { efforts: [{ id: 'old', name: 'Old' }] })
  const failed = probe.read('local-codex-cli', { refresh: true })
  assert.equal(effortCache.has('local-codex-cli/gpt-5'), true, 'a refresh keeps cached efforts until it succeeds')
  const before = probe.revisions['local-codex-cli'] ?? 0
  pending.at(-1).reject(new Error('CLI failed'))
  await failed
  await settle()
  assert.equal(effortCache.has('local-codex-cli/gpt-5'), true, 'a failed refresh keeps the last good efforts')
  assert.equal(probe.revisions['local-codex-cli'] ?? 0, before, 'a failed refresh does not invalidate mounted effort reads')
  view.unmount()
})

test('LocalAgentMenuList gives every dynamic CLI a sibling refresh button and hides it for Claude Code', () => {
  const refreshed = []
  const props = {
    agents: AGENTS.detected,
    known: true,
    scanning: false,
    refresh: () => {},
    rosterModels: LOCAL_MODELS,
    current: 'ds/chat',
    currentEngine: 'local-codex-cli',
    query: '',
    opening: 1,
    readingRoutes: { 'local-codex-cli': 1 },
    readErrors: {},
    onExpand: () => {},
    onRefresh: route => refreshed.push(route),
    onPick: () => {},
    actions: {},
  }
  const view = mount(LocalAgentMenuList, props)
  const elements = refreshElements(view.tree)
  assert.deepEqual(Array.from(elements, element => element.props.route).sort(), ['local-codex-cli', 'local-grok-cli'])
  const buttons = elements.map(refreshButtonOf)
  assert.match(buttons.find(button => button.props['data-route'] === 'local-codex-cli').props['aria-label'], /Codex CLI/)
  assert.match(buttons.find(button => button.props['data-route'] === 'local-grok-cli').props['aria-label'], /Grok CLI/)

  // Each refresh button sits beside the group toggle, never inside it.
  for (const toggle of nodes(view.tree, node => classOf(node).includes('bt-cli-group-toggle'))) {
    assert.equal(nodes(toggle, node => node.type === CliRefreshButton).length, 0)
  }
  for (const row of nodes(view.tree, node => classOf(node) === 'bt-cli-group-row')) {
    assert.equal(nodes(row, node => node.type === CliRefreshButton).length <= 1, true)
  }
  // A signed-out group keeps its Sign in button beside the refresh icon.
  const grokRow = nodes(view.tree, node => classOf(node) === 'bt-cli-group-row' && nodes(node, child => typeof child.type === 'function' && child.type.name === 'CliGroupSignIn').length === 1)[0]
  assert.ok(grokRow, 'Grok keeps its Sign in button')
  assert.equal(nodes(grokRow, node => node.type === CliRefreshButton).length, 1)

  const busy = buttons.find(button => button.props['data-route'] === 'local-codex-cli')
  assert.equal(busy.props.disabled, true)
  assert.equal(busy.props['aria-busy'], true)
  assert.equal(busy.props['data-busy'], '')
  busy.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(refreshed, [], 'busy button ignores clicks')

  const idle = buttons.find(button => button.props['data-route'] === 'local-grok-cli')
  assert.equal(idle.props.disabled, false)
  let prevented = false
  let stopped = false
  idle.props.onClick({ preventDefault() { prevented = true }, stopPropagation() { stopped = true } })
  assert.deepEqual(refreshed, ['local-grok-cli'])
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  view.unmount()
})

test('LocalAgentMenuList shows Reading models only on a cold route and keeps CLI default selectable', () => {
  const base = {
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
    refresh: () => {},
    current: 'ds/chat',
    currentEngine: undefined,
    query: '',
    opening: 1,
    readErrors: {},
    onExpand: () => {},
    onRefresh: () => {},
    onPick: () => {},
    actions: {},
  }
  const cold = mount(LocalAgentMenuList, {
    ...base,
    rosterModels: [LOCAL_MODELS[0]],
    readingRoutes: { 'local-codex-cli': 1 },
  })
  assert.equal(nodes(cold.tree, node => textOf(node) === 'Reading models…').length > 0, true)
  assert.equal(nodes(cold.tree, node => node.props?.role === 'menuitemradio').length, 1, 'CLI default stays selectable')
  cold.rerender({
    ...base,
    rosterModels: [LOCAL_MODELS[0], LOCAL_MODELS[1]],
    readingRoutes: { 'local-codex-cli': 1 },
  })
  assert.equal(nodes(cold.tree, node => textOf(node) === 'Reading models…').length, 0, 'cached list skips the placeholder')
  cold.unmount()
})

test('LocalAgentMenuList shows a failed manual refresh inside the menu without clearing models', () => {
  const picked = []
  const view = mount(LocalAgentMenuList, {
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
    refresh: () => {},
    rosterModels: [LOCAL_MODELS[0], LOCAL_MODELS[1]],
    current: LOCAL_MODELS[1].ref,
    currentEngine: 'local-codex-cli',
    query: '',
    opening: 1,
    readingRoutes: {},
    readErrors: { 'local-codex-cli': 'CLI unavailable' },
    onExpand: () => {},
    onRefresh: () => {},
    onPick: ref => picked.push(ref),
    actions: {},
  })
  const alert = nodes(view.tree, node => node.props?.role === 'alert')[0]
  assert.ok(alert, 'shows inline error')
  assert.equal(textOf(alert), 'CLI unavailable')
  assert.equal(nodes(view.tree, node => node.props?.role === 'menuitemradio').length, 2)
  nodes(view.tree, node => node.props?.role === 'menuitemradio' && node.props['aria-description'] === LOCAL_MODELS[1].ref)[0].props.onClick()
  assert.deepEqual(picked, [LOCAL_MODELS[1].ref])
  view.unmount()
})

test('searching local agents expands matching groups without probing other CLIs', () => {
  const expanded = []
  const refreshed = []
  const view = mount(LocalAgentMenuList, {
    agents: AGENTS.detected,
    known: true,
    scanning: false,
    refresh: () => {},
    rosterModels: LOCAL_MODELS,
    current: 'ds/chat',
    currentEngine: undefined,
    query: 'local',
    opening: 1,
    readingRoutes: {},
    readErrors: {},
    onExpand: route => expanded.push(route),
    onRefresh: route => refreshed.push(route),
    onPick: () => {},
    actions: {},
  })
  assert.deepEqual(expanded, [])
  assert.deepEqual(refreshed, [])
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-cli-model-item').length, 6)
  view.unmount()
})

test('ModelMenu refreshes one route in place without losing search, selection or the open menu', async () => {
  fetchResponses = { 'local-agents': AGENTS }
  const calls = []
  const pending = []
  const updates = []
  const actions = {
    updateBot: (id, patch) => { updates.push([id, patch]); return Promise.resolve(true) },
    agentModels: (route, options) => {
      calls.push([route, options])
      const next = deferred()
      pending.push({ route, options, ...next })
      return next.promise
    },
    refreshModels: () => {},
    openSettings: () => {},
    efforts: async () => ({ efforts: [] }),
  }
  const roster = { ready: true, defaultModel: 'ds/chat', models: [{ ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' }, ...LOCAL_MODELS] }
  const props = {
    bot: { id: 'writer', name: 'Writer', model: 'ds/chat' },
    roster, actions, run: promise => promise,
    wide: true, inline: true, allowEngineSwitch: true,
  }
  const element = ModelMenu(props)
  const view = mount(element.type, element.props)
  const trigger = () => nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0]
  trigger().props.onClick()
  nodes(view.tree, node => node.type === 'button' && node.children.includes('Local agents'))[0].props.onClick()
  await settle()

  const localList = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  assert.ok(localList(), 'renders local CLI groups')
  localList().props.onExpand('local-codex-cli')
  assert.deepEqual(plain(calls), [['local-codex-cli', {}]])
  pending[0].resolve([])
  await settle()

  const search = () => nodes(view.tree, node => classOf(node).includes('bt-model-search-input'))[0]
  search().props.onChange({ target: { value: 'codex' } })
  assert.equal(search().props.value, 'codex')
  assert.equal(calls.length, 1, 'typing a search does not probe other routes')

  localList().props.onRefresh('local-codex-cli')
  assert.deepEqual(plain(calls.at(-1)), ['local-codex-cli', { refresh: true }])
  assert.equal(trigger().props['aria-expanded'], true, 'refresh keeps the menu open')
  assert.equal(search().props.value, 'codex', 'refresh keeps the search query')
  assert.deepEqual(updates, [], 'refresh never changes the Bot model')

  const refresh = pending.find(entry => entry.options.refresh === true)
  const refreshedModels = [LOCAL_MODELS[0], { ...LOCAL_MODELS[1], id: 'gpt-6', ref: 'local-codex-cli/gpt-6', name: 'GPT-6' }]
  refresh.resolve(refreshedModels)
  await settle()
  view.rerender({ ...props, roster: { ...roster, models: [{ ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' }, ...refreshedModels, ...LOCAL_MODELS.slice(2)] } })
  const after = localList()
  assert.equal(after.props.query, 'codex', 'rerender after the update keeps the query')
  assert.equal(after.props.readingRoutes['local-codex-cli'], undefined, 'success clears busy state')
  assert.equal(after.props.rosterModels.some(model => model.ref === 'local-codex-cli/gpt-6'), true, 'new models arrive in place')

  // A forced failure paints an inline error, still without touching the query or the Bot.
  after.props.onRefresh('local-codex-cli')
  pending.filter(entry => entry.options.refresh === true).at(-1).reject(new Error('CLI unavailable'))
  await settle()
  const failed = localList()
  assert.equal(failed.props.readErrors['local-codex-cli'], 'CLI unavailable')
  assert.equal(failed.props.query, 'codex')
  assert.equal(trigger().props['aria-expanded'], true)
  assert.deepEqual(updates, [])
  view.unmount()
})

test('single-CLI local picker refreshes its route, skips Claude Code, and only hints on a cold list', async () => {
  const makeActions = () => {
    const calls = []
    const pending = []
    return {
      calls, pending,
      actions: {
        agentModels: (route, options) => {
          calls.push([route, options])
          const next = deferred()
          pending.push({ route, options, ...next })
          return next.promise
        },
        efforts: async () => ({ efforts: [] }),
        refreshModels: () => {},
        openSettings: () => {},
        updateBot: () => Promise.resolve(true),
      },
    }
  }
  const model = { ref: 'local-codex-cli/gpt-5', id: 'gpt-5', provider: 'local-codex-cli', providerName: 'Codex CLI', name: 'GPT-5', reasoning: { efforts: [] } }
  const codex = makeActions()
  const codexElement = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: model.ref },
    roster: { models: [LOCAL_MODELS[0], model] },
    actions: codex.actions, run: p => p, wide: true, inline: true,
  })
  const codexView = mount(codexElement.type, codexElement.props)
  nodes(codexView.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  assert.deepEqual(plain(codex.calls), [['local-codex-cli', {}]])
  assert.equal(nodes(codexView.tree, node => textOf(node) === 'Reading models…').length, 0, 'cached list has no placeholder')
  codex.pending[0].resolve([])
  await settle()
  const refreshElement = refreshElements(codexView.tree)[0]
  assert.ok(refreshElement, 'single-CLI picker has a refresh button')
  const refreshButton = refreshButtonOf(refreshElement)
  assert.match(refreshButton.props['aria-label'], /Codex CLI/)
  assert.equal(refreshButton.props.disabled, false)
  refreshButton.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(plain(codex.calls.at(-1)), ['local-codex-cli', { refresh: true }])
  assert.equal(nodes(codexView.tree, node => classOf(node) === 'bt-model-trigger')[0].props['aria-expanded'], true)
  codex.pending[1].resolve([])
  await settle()
  codexView.unmount()

  const claude = makeActions()
  const claudeModel = { ref: 'local-claude-code/claude-opus-4-6', id: 'claude-opus-4-6', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Claude Opus 4.6', reasoning: { efforts: [] } }
  const claudeElement = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: claudeModel.ref },
    roster: { models: [LOCAL_MODELS[2], claudeModel] },
    actions: claude.actions, run: p => p, wide: true, inline: true,
  })
  const claudeView = mount(claudeElement.type, claudeElement.props)
  nodes(claudeView.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  claude.pending[0].resolve([])
  await settle()
  assert.equal(refreshElements(claudeView.tree).length, 0, 'Claude Code has no refresh button')
  claudeView.unmount()

  // Cold cache keeps the existing hint until the first real list arrives.
  const cold = makeActions()
  const coldElement = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: 'local-codex-cli/default' },
    roster: { models: [LOCAL_MODELS[0]] },
    actions: cold.actions, run: p => p, wide: true, inline: true,
  })
  const coldView = mount(coldElement.type, coldElement.props)
  nodes(coldView.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  assert.equal(nodes(coldView.tree, node => textOf(node) === 'Reading models…').length > 0, true)
  cold.pending[0].resolve([])
  await settle()
  coldView.unmount()
})

test('PopupModelMenu exposes the same single-route refresh in its search row', async () => {
  const calls = []
  const pending = []
  const model = { ref: 'local-codex-cli/gpt-5', id: 'gpt-5', provider: 'local-codex-cli', providerName: 'Codex CLI', name: 'GPT-5', reasoning: { efforts: [] } }
  const actions = {
    agentModels: (route, options) => {
      calls.push([route, options])
      const next = deferred()
      pending.push({ route, options, ...next })
      return next.promise
    },
    efforts: async () => ({ efforts: [] }),
    refreshModels: () => {},
    openSettings: () => {},
    updateBot: () => Promise.resolve(true),
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: model.ref },
    roster: { models: [LOCAL_MODELS[0], model] },
    actions, run: p => p, wide: true,
  })
  const view = mount(element.type, element.props)
  const trigger = nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0]
  trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 200, right: 420, width: 220, top: 200, bottom: 234 }) }
  trigger.props.onClick()
  pending[0].resolve([])
  await settle()
  const refreshElement = refreshElements(view.tree)[0]
  assert.ok(refreshElement, 'popup refresh icon is rendered')
  const button = refreshButtonOf(refreshElement)
  button.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(plain(calls.at(-1)), ['local-codex-cli', { refresh: true }])
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props['aria-expanded'], true)
  pending[1].resolve([])
  await settle()
  view.unmount()
})

test('the scoped popup displays saved refs but only offers the target folder’s choices', async () => {
  const route = 'local-opencode'
  const saved = { ref: `${route}/saved`, id: 'saved', name: 'Saved model', provider: route }
  const pending = []
  const actions = {
    agentModels: (route, options) => {
      const next = deferred()
      pending.push({ route, options, ...next })
      return next.promise
    },
  }
  const element = ModelMenu({
    bot: { id: 'new-bot', name: 'New Bot', model: saved.ref },
    roster: { models: [saved] }, actions, workDir: '', wide: true,
  })
  const view = mount(element.type, element.props)
  const trigger = nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0]
  assert.equal(trigger.props['aria-label'], 'Model: Saved model')
  trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 200, right: 420, width: 220, top: 200, bottom: 234 }) }
  trigger.props.onClick()
  assert.deepEqual(plain(pending[0].options), { workDir: '' })
  const choices = () => nodes(view.tree, node => typeof node.type === 'function' && node.type.name === 'ModelRows').flatMap(node => Array.from(node.props.roster.models, model => model.ref))
  assert.deepEqual(choices(), [`${route}/default`])
  pending[0].resolve([{ id: 'default' }, { id: 'team-only', name: 'Team' }])
  await settle()
  assert.deepEqual(choices(), [`${route}/default`, `${route}/team-only`])

  view.rerender({ ...element.props, workDir: '/other' })
  assert.deepEqual(choices(), [`${route}/default`])
  refreshButtonOf(refreshElements(view.tree)[0]).props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(plain(pending[1].options), { refresh: true, workDir: '/other' })
  pending[1].resolve([{ id: 'default' }, { id: 'saved', name: 'Saved model' }])
  await settle()
  assert.deepEqual(choices(), [`${route}/default`, saved.ref])
  view.unmount()
})

test('the inline engine picker lists and refreshes OpenCode in the existing Bot’s workspace', async () => {
  const route = 'local-opencode'
  const current = `${route}/current`
  const requests = []
  const efforts = []
  const actions = {
    agentModels: async (route, options) => {
      requests.push([route, options])
      return [{ id: 'default' }, { id: 'current' }, { id: options?.refresh ? 'new' : 'repo-only' }]
    },
    efforts: async (...args) => { efforts.push(args); return { efforts: [{ id: 'high', name: 'High' }] } },
  }
  const bot = { id: 'writer', name: 'Writer', model: current, workDir: '/repo-a', effort: 'high' }
  const roster = { models: [
    { ref: current, provider: route, id: 'current', name: 'Current' },
    { ref: `${route}/foreign`, provider: route, id: 'foreign', name: 'Other workspace' },
    { ref: 'ds/chat', provider: 'ds', id: 'chat', name: 'Chat' },
  ] }
  const drawer = mount(DetailsDrawer, {
    sessionId: bot.id, actions, roster: { ...roster, byId: { [bot.id]: bot }, roomsById: {} },
    useSessions: () => undefined, useSessionStatus: () => false, useActivity: () => undefined,
  })
  const menu = nodes(drawer.tree, node => node.type === ModelMenu)[0]
  const element = ModelMenu(menu.props)
  const view = mount(element.type, element.props)
  await settle()
  // The existing Bot's thinking controls are present on mount, before opening
  // the dropdown, and come from its own folder and model.
  assert.equal(requests.length, 0, 'mounting the menu does not open it or probe the listing')
  assert.deepEqual(plain(efforts.at(-1)), [current, '/repo-a'])
  const triggerBefore = nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0]
  assert.equal(triggerBefore.props['aria-label'], 'Model: Current')
  assert.ok(textOf(triggerBefore).includes('High'), 'the current effort label is visible before opening the menu')
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-effort').length, 1, 'the thinking slider is visible before opening the menu')
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0].props
  const choices = () => Array.from(local().rosterModels, model => model.ref).filter(ref => ref.startsWith(`${route}/`))
  assert.deepEqual(plain(requests[0]), [route, { workDir: '/repo-a' }])
  assert.deepEqual(plain(efforts.at(-1)), [current, '/repo-a'])
  assert.deepEqual(choices(), [`${route}/default`, current, `${route}/repo-only`])
  await local().onRefresh(route)
  assert.deepEqual(plain(requests.at(-1)), [route, { refresh: true, workDir: '/repo-a' }])
  assert.deepEqual(choices(), [`${route}/default`, current, `${route}/new`])
  nodes(view.tree, node => node.type === 'button' && node.children.includes('Models'))[0].props.onClick()
  const rows = nodes(view.tree, node => typeof node.type === 'function' && node.type.name === 'ModelRows')[0]
  assert.ok(rows.props.roster.models.some(model => model.ref === 'ds/chat'), 'the Models tab still offers DS Bot models')
  view.unmount()
  drawer.unmount()
})

test('a host workspace key change re-reads an open scoped picker', async () => {
  const route = 'local-opencode'
  const current = `${route}/current`
  let list = [{ id: 'default' }, { id: 'current' }]
  // The host bumps a route's workspace revision when it pushes a new models key.
  let revision = 1
  const calls = []
  const actions = {
    agentModels: async (route, options) => { calls.push([route, options]); return list },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => ({ [route]: revision }),
  }
  const roster = {
    models: [{ ref: current, provider: route, id: 'current', name: 'Current' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: current, workDir: '/repo-a' },
    roster, actions, run: p => p, workDir: '/repo-a', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.equal(plain(calls.at(-1))[0], route)
  assert.equal(plain(calls.at(-1))[1].workDir, '/repo-a')
  list = [{ id: 'default' }, { id: 'current' }, { id: 'new' }]
  revision = 2
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.ok(calls.length >= 2, 'the changed host workspace key asks the route again')
  const local = nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  assert.ok(local.props.rosterModels.some(model => model.ref === `${route}/new`))
  view.unmount()
})

test('a workspace key that lands before the first list still refreshes that list once', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  const firstList = deferred()
  let revision = 0
  let reads = 0
  const actions = {
    agentModels: (route) => {
      if (route !== opencode) return Promise.resolve([{ id: 'default' }])
      reads += 1
      return reads === 1 ? firstList.promise : Promise.resolve([{ id: 'default' }, { id: 'new' }])
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => (revision === 0 ? {} : { [opencode]: revision }),
  }
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  void local().props.onExpand(opencode)
  await settle()
  // The background notification arrives while that first list is still out: the
  // route has nothing loaded yet, so the notification alone starts nothing.
  revision = 1
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(reads, 1)
  firstList.resolve([{ id: 'default' }, { id: 'old' }])
  await settle()
  assert.equal(reads, 2, 'the list that lands late is read once more')
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/new`), 'the menu shows the newer choices')
  assert.equal(local().props.rosterModels.some(model => model.ref === `${opencode}/old`), false, 'the older list does not survive')
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(reads, 2, 'the same key does not read again')
  view.unmount()
})

test('a pre-existing workspace revision seeded on open does not trigger a redundant read or hijack manual refresh', async () => {
  const opencode = 'local-opencode'
  const keyCalls = []
  const manual = deferred()
  let passiveReads = 0
  const actions = {
    agentModels: async (route, options) => {
      if (route !== opencode) return [{ id: 'default' }]
      if (options?.refresh === true) return manual.promise
      passiveReads += 1
      return [{ id: 'default' }, { id: 'only' }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: () => {
      const next = deferred()
      keyCalls.push(next)
      return next.promise
    },
  }
  const roster = {
    models: [
      { ref: `${opencode}/only`, provider: opencode, providerName: 'OpenCode', id: 'only', name: 'Only' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${opencode}/only`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.equal(passiveReads, 1, 'initial open loads the workspace list once')
  // User starts a manual refresh before the open-time workspaceModelKeys call settles.
  void local().props.onRefresh(opencode)
  await settle()
  // Host already had revision 2 before this menu mounted: seeding must not hijack the manual refresh.
  keyCalls[0].resolve({ [opencode]: 2 })
  await settle()
  if (keyCalls.length > 1) {
    keyCalls.at(-1).resolve({ [opencode]: 2 })
    await settle()
  }
  assert.equal(passiveReads, 1, 'a pre-existing revision causes no redundant read')
  manual.reject(new Error('CLI unavailable'))
  await settle()
  assert.equal(local().props.readErrors[opencode], 'CLI unavailable', 'failing manual refresh surfaces its error')
  // An unrelated roster key change with the same revision still reads nothing.
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  keyCalls.at(-1).resolve({ [opencode]: 2 })
  await settle()
  assert.equal(passiveReads, 1, 'the same revision is not requested twice')
  view.unmount()
})

test('a rejected initial workspaceModelKeys seed still unlocks revision watching for the open menu', async () => {
  const opencode = 'local-opencode'
  let revision = 0
  let keyCalls = 0
  let reads = 0
  const actions = {
    agentModels: async (route) => {
      if (route !== opencode) return [{ id: 'default' }]
      reads += 1
      return reads === 1 ? [{ id: 'default' }, { id: 'old' }] : [{ id: 'default' }, { id: 'new' }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => {
      keyCalls += 1
      if (keyCalls === 1) throw new Error('temporary reconnect')
      return { [opencode]: revision }
    },
  }
  const roster = {
    models: [{ ref: `${opencode}/old`, provider: opencode, providerName: 'OpenCode', id: 'old', name: 'Old' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${opencode}/old`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.equal(reads, 1)
  assert.ok(keyCalls >= 1, 'the initial seed ran and rejected')

  revision = 1
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(reads, 2, 'a later workspace key bump is watched despite the failed seed')
  const local = nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  assert.ok(local.props.rosterModels.some(model => model.ref === `${opencode}/new`))
  view.unmount()
})

test('a workspace revision bump absorbed by a late seed while the list is in flight still re-reads once the list lands', async () => {
  const opencode = 'local-opencode'
  const firstList = deferred()
  const seedKeys = deferred()
  let keyCalls = 0
  let reads = 0
  const actions = {
    agentModels: async (route) => {
      if (route !== opencode) return [{ id: 'default' }]
      reads += 1
      return reads === 1 ? firstList.promise : [{ id: 'default' }, { id: 'new' }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => {
      keyCalls += 1
      return keyCalls === 1 ? seedKeys.promise : { [opencode]: 2 }
    },
  }
  const roster = {
    models: [{ ref: `${opencode}/old`, provider: opencode, providerName: 'OpenCode', id: 'old', name: 'Old' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${opencode}/old`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.equal(reads, 1)
  // Host revision rises 1 -> 2 while both the first list and seed RPC are in flight,
  // but the roster modelsKey has not re-rendered yet. Seed answers with revision 2 first.
  seedKeys.resolve({ [opencode]: 2 })
  await settle()
  assert.equal(reads, 1)
  // Only now the older list (read at revision 1) lands.
  firstList.resolve([{ id: 'default' }, { id: 'old' }])
  await settle()
  assert.equal(reads, 2, 'the seed revision is not treated as shown for a list still in flight')
  const local = nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  assert.ok(local.props.rosterModels.some(model => model.ref === `${opencode}/new`))
  assert.equal(local.props.rosterModels.some(model => model.ref === `${opencode}/old`), false)
  view.unmount()
})

test('a default-only passive OpenCode reply does not wipe an already-shown thinking slider', async () => {
  const route = 'local-opencode'
  const current = `${route}/current`
  const actions = {
    agentModels: async () => [{ id: 'default', name: 'CLI default' }],
    efforts: async () => ({ efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }),
    workspaceModelKeys: async () => ({}),
  }
  const roster = {
    models: [{ ref: current, provider: route, id: 'current', name: 'Current' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: current, effort: 'high', workDir: '/repo-a' },
    roster, actions, run: p => p, workDir: '/repo-a', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  await settle()
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-effort').length, 1, 'slider visible on mount')
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const trigger = nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0]
  assert.ok(textOf(trigger).includes('High'), 'effort label survives a default-only workspace list')
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-effort').length, 1, 'slider stays after opening the menu')
  view.unmount()
})

test('a full workspace OpenCode list without the current model marks it unavailable', async () => {
  const route = 'local-opencode'
  const current = `${route}/current`
  const actions = {
    agentModels: async () => [{ id: 'default', name: 'CLI default' }, { id: 'other', name: 'Other' }],
    efforts: async () => ({ efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }),
    workspaceModelKeys: async () => ({}),
  }
  const roster = {
    models: [{ ref: current, provider: route, id: 'current', name: 'Current' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: current, effort: 'high', workDir: '/repo-a' },
    roster, actions, run: p => p, workDir: '/repo-a', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  await settle()
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const trigger = nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0]
  assert.equal(trigger.props['data-missing'], '', 'trigger marks current model unavailable once real workspace choices omit it')
  assert.ok(textOf(trigger).includes('not available'), 'trigger label shows not available')
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-effort').length, 0, 'slider clears when model is unserved in loaded workspace list')
  view.unmount()
})

test('an invalidation re-read is not swallowed behind a manual refresh', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  const manual = deferred()
  let revision = 1
  let mode = 'old'
  const calls = []
  const actions = {
    agentModels: async (route, options) => {
      calls.push([route, options?.refresh === true ? 'refresh' : 'read'])
      if (route !== opencode) return [{ id: 'default' }]
      if (options?.refresh === true) return manual.promise
      return [{ id: 'default' }, { id: mode }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => ({ [opencode]: revision }),
  }
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  await local().props.onExpand(opencode)
  await settle()
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/old`))
  // A manual refresh is still out when the identity behind this route changes.
  void local().props.onRefresh(opencode)
  await settle()
  mode = 'new'
  revision = 2
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.deepEqual(calls.at(-1), [opencode, 'read'], 'the invalidation re-read is dispatched, not dropped')
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/new`), 'the menu takes the new identity list')
  manual.resolve([{ id: 'default' }, { id: 'stale' }])
  await settle()
  assert.equal(local().props.rosterModels.some(model => model.ref === `${opencode}/stale`), false, 'a late answer from the old identity stays out')
  view.unmount()
})

test('a first revision after an identity change drops the list a manual refresh is reading', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  const manual = deferred()
  let revision = 0
  let mode = 'old'
  let reads = 0
  const actions = {
    agentModels: async (route, options) => {
      if (route !== opencode) return [{ id: 'default' }]
      if (options?.refresh === true) return manual.promise
      reads += 1
      return [{ id: 'default' }, { id: mode }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => (revision === 0 ? {} : { [opencode]: revision }),
  }
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  await local().props.onExpand(opencode)
  await settle()
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/old`))
  assert.equal(reads, 1, 'a first listing records no revision')
  void local().props.onRefresh(opencode)
  await settle()
  // The CLI signs in again while that refresh is out: the host drops the identity
  // cache and its workspace revision moves for the first time.
  revision = 1
  mode = 'new'
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/new`), 'the new identity list arrives')
  assert.equal(local().props.rosterModels.some(model => model.ref === `${opencode}/old`), false, 'the old identity list goes')
  manual.resolve([{ id: 'default' }, { id: 'stale' }])
  await settle()
  assert.equal(local().props.rosterModels.some(model => model.ref === `${opencode}/stale`), false, 'the abandoned refresh stays out')
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(reads, 2, 'the same revision is not read twice')
  view.unmount()
})

test('a workspace revision that advances before the roster key still refreshes the open menu', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  let revision = 0
  let models = [{ id: 'default' }, { id: 'old' }]
  let reads = 0
  const keyCalls = []
  const actions = {
    agentModels: async (route) => {
      if (route !== opencode) return [{ id: 'default' }]
      reads += 1
      return models
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: () => {
      const next = deferred()
      keyCalls.push(next)
      return next.promise
    },
  }
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  // Open-time seed observes baseline revision 0.
  keyCalls.at(-1).resolve({})
  await settle()
  await local().props.onExpand(opencode)
  await settle()
  assert.equal(reads, 1)
  // The host's background refresh answers first: its revision mirror already says
  // 1 while the roster still carries the key the list was read under.
  revision = 1
  models = [{ id: 'default' }, { id: 'new' }]
  keyCalls.at(-1).resolve({ [opencode]: revision })
  await settle()
  assert.equal(reads, 2, 'a revision bump reads once even when the roster key lags')
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/new`), 'the open menu takes the refreshed choices')
  // The roster catches up afterwards and asks nothing more for that revision.
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  keyCalls.at(-1).resolve({ [opencode]: revision })
  await settle()
  assert.equal(reads, 2, 'the same revision is not read twice')
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/new`))
  view.unmount()
})

test('a manual refresh superseded by its own live workspace revision still refetches efforts', async () => {
  effortCache.clear()
  const opencode = 'local-opencode'
  const current = `${opencode}/current`
  const manual = deferred()
  let revision = 1
  let list = [{ id: 'default' }, { id: 'current' }]
  let effortCalls = 0
  const actions = {
    agentModels: async (route, options) => {
      if (route !== opencode) return [{ id: 'default' }]
      if (options?.refresh === true) return manual.promise
      return list
    },
    efforts: async () => {
      effortCalls += 1
      return { efforts: [{ id: 'high', name: 'High' }] }
    },
    workspaceModelKeys: async () => ({ [opencode]: revision }),
  }
  const roster = {
    models: [{ ref: current, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: current, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, withEfforts: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const effortsBefore = effortCalls
  void local().props.onRefresh(opencode)
  await settle()
  // Host publishes live with the bumped workspace revision before the manual refresh HTTP reply arrives.
  revision = 2
  list = [{ id: 'default' }, { id: 'current' }, { id: 'new' }]
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.ok(effortCalls > effortsBefore, 'superseding workspace sync still bumps revisions for useEfforts')
  manual.resolve(list)
  await settle()
  view.unmount()
})

test('a workspace refresh re-reads an expanded OpenCode group under another engine', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  let revision = 0
  let opencodeModels = [{ id: 'default' }, { id: 'old' }]
  const calls = []
  const actions = {
    agentModels: async (route, options) => {
      calls.push([route, options])
      return route === opencode ? opencodeModels : [{ id: 'default' }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => (revision === 0 ? {} : { [opencode]: revision }),
  }
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const local = nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  await local.props.onExpand(opencode)
  await settle()
  const before = calls.filter(([route]) => route === opencode).length
  assert.ok(before >= 1)
  revision = 1
  opencodeModels = [{ id: 'default' }, { id: 'new' }]
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(calls.filter(([route]) => route === opencode).length, before + 1, 'the loaded OpenCode route is refreshed once')
  assert.equal(calls.filter(([route]) => route === codex).length, 1, 'the current Codex route is not probed again')
  const refreshedLocal = nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  assert.ok(refreshedLocal.props.rosterModels.some(model => model.ref === `${opencode}/new`))
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(calls.filter(([route]) => route === opencode).length, before + 1, 'the same revision is not requested twice')
  view.unmount()
})

test('a delayed workspace key response is ignored after closing or changing the folder', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  const calls = []
  const keyCalls = []
  const actions = {
    agentModels: async (route) => {
      calls.push(route)
      return route === opencode ? [{ id: 'default' }, { id: 'old' }] : [{ id: 'default' }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: () => {
      const next = deferred()
      keyCalls.push(next)
      return next.promise
    },
  }
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo-a' },
    roster, actions, run: p => p, workDir: '/repo-a', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const trigger = () => nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0]
  trigger().props.onClick()
  await settle()
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  await local().props.onExpand(opencode)
  await settle()
  const beforeClose = calls.filter(route => route === opencode).length

  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  trigger().props.onClick()
  await settle()
  keyCalls.at(-1).resolve({ [opencode]: 1 })
  await settle()
  assert.equal(calls.filter(route => route === opencode).length, beforeClose, 'a response after close must not read the old menu')

  trigger().props.onClick()
  await settle()
  keyCalls.at(-1).resolve({ [opencode]: 1 })
  await settle()
  assert.equal(calls.filter(route => route === opencode).length, beforeClose + 1, 'reopening takes the delayed refresh')

  view.rerender({ ...element.props, workDir: '/repo-b', roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  keyCalls.at(-1).resolve({ [opencode]: 2 })
  await settle()
  const beforeNewFolder = calls.filter(route => route === opencode).length
  await local().props.onExpand(opencode)
  await settle()
  assert.equal(calls.filter(route => route === opencode).length, beforeNewFolder + 1, 'the new folder loads its own list')
  view.rerender({ ...element.props, workDir: '/repo-b', roster: { ...roster, modelsKey: 'm3' } })
  await settle()
  keyCalls.at(-1).resolve({ [opencode]: 3 })
  await settle()
  assert.equal(calls.filter(route => route === opencode).length, beforeNewFolder + 2, 'a refresh in the new folder is not swallowed')
  view.unmount()
})

test('a failed workspace re-read after invalidation removes the old choices', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  let fail = false
  let revision = 1
  const actions = {
    agentModels: async (route) => {
      if (route === opencode && fail) throw new Error('the new identity is not ready')
      return route === opencode ? [{ id: 'default' }, { id: 'old' }] : [{ id: 'default' }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => ({ [opencode]: revision }),
  }
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  await local().props.onExpand(opencode)
  await settle()
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/old`))
  fail = true
  revision = 2
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(local().props.rosterModels.some(model => model.ref === `${opencode}/old`), false, 'a failed re-read must not keep the old identity choices')
  view.unmount()
})

test('a fulfilled undefined invalidation re-read drops old workspace choices', async () => {
  const codex = 'local-codex-cli'
  const opencode = 'local-opencode'
  let fail = false
  let revision = 1
  const actions = teamActions({
    call: async (endpoint, payload) => {
      if (endpoint === 'local-agent-workspace-keys') return { [opencode]: revision }
      if (endpoint === 'local-agent-models') {
        if (payload.route === opencode && fail) throw new Error('the new identity is not ready')
        return payload.route === opencode ? [{ id: 'default' }, { id: 'old' }] : [{ id: 'default' }]
      }
      if (endpoint === 'efforts') return { efforts: [] }
      return undefined
    },
    after: promise => promise,
    partFor: value => value,
    roster: { getSnapshot: () => ({}), set: () => {} },
    ui: { set: () => {} },
  })
  const roster = {
    models: [
      { ref: `${codex}/default`, provider: codex, providerName: 'Codex CLI', id: 'default', name: 'CLI default' },
      { ref: `${opencode}/current`, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${codex}/default`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  await local().props.onExpand(opencode)
  await settle()
  assert.ok(local().props.rosterModels.some(model => model.ref === `${opencode}/old`))
  fail = true
  revision = 2
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(local().props.rosterModels.some(model => model.ref === `${opencode}/old`), false, 'a fulfilled undefined from the normal action must drop the old choices')
  view.unmount()
})

test('Classic compact single-CLI picker inherits the same refresh control', async () => {
  const calls = []
  const pending = []
  const model = { ref: 'local-codex-cli/gpt-5', id: 'gpt-5', provider: 'local-codex-cli', providerName: 'Codex CLI', name: 'GPT-5', reasoning: { efforts: [] } }
  const actions = {
    agentModels: (route, options) => {
      calls.push([route, options])
      const next = deferred()
      pending.push({ route, options, ...next })
      return next.promise
    },
    efforts: async () => ({ efforts: [] }),
    refreshModels: () => {},
    openSettings: () => {},
    selectSessionModel: async () => true,
  }
  const element = ModelMenu({
    bot: { id: 'session-1', name: 'DSH Agent', model: model.ref },
    roster: { models: [LOCAL_MODELS[0], model] },
    actions, compact: true, align: 'left', onPick: () => {}, onPickEffort: async () => true,
  })
  const view = mount(element.type, element.props)
  const trigger = nodes(view.tree, node => node.type === 'button' && classOf(node).includes('bt-model-trigger'))[0]
  trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 200, right: 320, width: 120, top: 200, bottom: 232 }) }
  trigger.props.onClick()
  pending[0].resolve([])
  await settle()
  const refreshElement = refreshElements(view.tree)[0]
  assert.ok(refreshElement, 'compact picker renders the refresh icon')
  refreshButtonOf(refreshElement).props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(plain(calls.at(-1)), ['local-codex-cli', { refresh: true }])
  pending[1].resolve([])
  await settle()
  view.unmount()
})

test('CliRefreshButton exposes a named accessible label and refuses double clicks while busy', () => {
  const clicked = []
  const idle = CliRefreshButton({ route: 'local-codex-cli', name: 'Codex CLI', busy: false, onRefresh: route => clicked.push(route) })
  const button = nodes(idle, node => node.type === 'button')[0]
  assert.equal(button.props.type, 'button')
  assert.equal(button.props['aria-label'], 'Refresh Codex CLI models')
  assert.equal(button.props.disabled, false)
  button.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(clicked, ['local-codex-cli'])

  const busy = CliRefreshButton({ route: 'local-codex-cli', name: 'Codex CLI', busy: true, onRefresh: route => clicked.push(route) })
  const busyButton = nodes(busy, node => node.type === 'button')[0]
  assert.equal(busyButton.props.disabled, true)
  assert.equal(busyButton.props['aria-busy'], true)
  busyButton.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(clicked, ['local-codex-cli'])
})

test('non-identity workspace revision does not preempt an in-flight manual OpenCode refresh or swallow its error', async () => {
  const opencode = 'local-opencode'
  const manual = deferred()
  let rev = 1
  let passiveReads = 0
  const actions = {
    agentModels: async (route, options) => {
      if (route !== opencode) return [{ id: 'default' }]
      if (options?.refresh === true) return manual.promise
      passiveReads += 1
      return [{ id: 'default' }, { id: 'cached' }]
    },
    efforts: async () => ({ efforts: [] }),
    workspaceModelKeys: async () => ({ [opencode]: { revision: rev, drop: 0 } }),
  }
  const roster = {
    models: [{ ref: `${opencode}/cached`, provider: opencode, providerName: 'OpenCode', id: 'cached', name: 'Cached' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${opencode}/cached`, workDir: '/repo-a' },
    roster, actions, run: p => p, workDir: '/repo-a', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.equal(passiveReads, 1)

  void local().props.onRefresh(opencode)
  await settle()
  // Non-identity SWR revision bumps (drop stays 0) while manual refresh is in flight.
  rev = 2
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  assert.equal(passiveReads, 1, 'non-identity revision must not preempt manual refresh with passive read')

  manual.reject(new Error('OpenCode refresh failed'))
  await settle()
  assert.equal(local().props.readErrors[opencode], 'OpenCode refresh failed', 'manual refresh error must surface')
  view.unmount()
})

test('switching to Models tab while /efforts is in flight refetches efforts instead of leaving slider hidden', async () => {
  effortCache.clear()
  const opencode = 'local-opencode'
  const current = `${opencode}/current`
  const firstEffort = deferred()
  let effortCalls = 0
  const actions = {
    agentModels: async () => [{ id: 'default' }, { id: 'current' }],
    efforts: () => {
      effortCalls += 1
      if (effortCalls === 1) return firstEffort.promise
      return Promise.resolve({ efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' })
    },
    refreshModels: async () => {},
    workspaceModelKeys: async () => ({}),
  }
  const roster = {
    models: [
      { ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', id: 'chat', name: 'Chat' },
      { ref: current, provider: opencode, providerName: 'OpenCode', id: 'current', name: 'Current' },
    ],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: current, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, withEfforts: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  await settle()
  assert.equal(effortCalls, 1)

  // Open menu and switch to Models tab before the first /efforts resolves.
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const modelTab = nodes(view.tree, node => node.type === 'button' && typeof node.props?.['aria-pressed'] === 'boolean' && textOf(node).includes('Models'))[0]
  assert.ok(modelTab, 'Models tab button exists')
  modelTab.props.onClick()
  await settle()
  firstEffort.resolve({ efforts: [{ id: 'low', name: 'Low' }] })
  await settle()

  assert.ok(effortCalls >= 2, 'clearEffortCache during tab switch triggers a fresh /efforts request')
  assert.equal(nodes(view.tree, node => classOf(node) === 'bt-model-effort').length, 1, 'thinking slider appears after refetch')
  view.unmount()
})

test('atomic workspaceKey metadata prevents a late seed from absorbing an SWR bump after old list landed', async () => {
  const opencode = 'local-opencode'
  const seedKeys = deferred()
  let rev = 1
  let reads = 0
  let keyCalls = 0
  const actions = teamActions({
    call: async (endpoint, payload) => {
      if (endpoint === 'local-agent-workspace-keys') {
        keyCalls += 1
        return keyCalls === 1 ? seedKeys.promise : { [opencode]: { revision: rev, drop: 0 } }
      }
      if (endpoint === 'local-agent-models') {
        reads += 1
        const models = reads === 1 ? [{ id: 'default' }, { id: 'old' }] : [{ id: 'default' }, { id: 'new' }]
        return payload.withWorkspaceMeta ? { models, workspaceKey: { revision: rev, drop: 0 } } : models
      }
      return []
    },
    reload: async () => {},
  })
  const roster = {
    models: [{ ref: `${opencode}/old`, provider: opencode, providerName: 'OpenCode', id: 'old', name: 'Old' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${opencode}/old`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.equal(reads, 1, 'stale list at revision 1 already landed')
  assert.ok(local().props.rosterModels.some(m => m.ref === `${opencode}/old`))

  // Background SWR advances host revision 1 -> 2 BEFORE seed resolves and BEFORE modelsKey changes.
  rev = 2
  seedKeys.resolve({ [opencode]: { revision: 2, drop: 0 } })
  await settle()
  assert.equal(reads, 2, 'authoritative snapshot key 1 is not overwritten by late seed 2, triggering re-read')
  assert.ok(local().props.rosterModels.some(m => m.ref === `${opencode}/new`))
  assert.equal(local().props.rosterModels.some(m => m.ref === `${opencode}/old`), false)
  view.unmount()
})

test('out-of-order stale workspaceModelKeys response does not preempt manual refresh or roll back cursor', async () => {
  const opencode = 'local-opencode'
  const staleKeys = deferred()
  const manualRefresh = deferred()
  let keyCalls = 0
  const calls = []
  const actions = teamActions({
    call: async (endpoint, payload) => {
      if (endpoint === 'local-agent-workspace-keys') {
        keyCalls += 1
        if (keyCalls === 1) return { [opencode]: { revision: 1, drop: 0 } }
        if (keyCalls === 2) return staleKeys.promise
        return { [opencode]: { revision: 2, drop: 1 } }
      }
      if (endpoint === 'local-agent-models') {
        calls.push(payload)
        if (payload.refresh) return manualRefresh.promise
        return payload.withWorkspaceMeta
          ? { models: [{ id: 'default' }, { id: 'v2' }], workspaceKey: { revision: 2, drop: 1 } }
          : [{ id: 'default' }, { id: 'v2' }]
      }
      return []
    },
    reload: async () => {},
  })
  const roster = {
    models: [{ ref: `${opencode}/v2`, provider: opencode, providerName: 'OpenCode', id: 'v2', name: 'V2' }],
    modelsKey: 'm1',
  }
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: `${opencode}/v2`, workDir: '/repo' },
    roster, actions, run: p => p, workDir: '/repo', wide: true, inline: true, allowEngineSwitch: true,
  })
  const view = mount(element.type, element.props)
  const local = () => nodes(view.tree, node => node.type === LocalAgentMenuList)[0]
  nodes(view.tree, node => classOf(node) === 'bt-model-trigger')[0].props.onClick()
  await settle()
  // Initial load landed with workspaceKey { revision: 2, drop: 1 }.
  assert.equal(calls.length, 1)

  // Trigger watch effect (keyCalls === 2 stays in flight) and start a manual refresh.
  view.rerender({ ...element.props, roster: { ...roster, modelsKey: 'm2' } })
  await settle()
  local().props.onRefresh(opencode)
  await settle()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].refresh, true)

  // Out-of-order stale workspaceModelKeys { revision: 1, drop: 0 } settles while manual refresh is active.
  staleKeys.resolve({ [opencode]: { revision: 1, drop: 0 } })
  await settle()
  assert.equal(calls.length, 2, 'stale workspaceModelKeys must not dispatch clearWorkspace or preempt manual refresh')
  assert.ok(local().props.readingRoutes[opencode] !== undefined, 'manual refresh keeps its busy spinner')

  manualRefresh.resolve({ models: [{ id: 'default' }, { id: 'v3' }], workspaceKey: { revision: 3, drop: 1 } })
  await settle()
  assert.ok(local().props.rosterModels.some(m => m.ref === `${opencode}/v3`))
  view.unmount()
})
