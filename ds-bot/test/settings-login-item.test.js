import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function loadBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: join(repoRoot, 'ds-bot') },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

function makeStatefulReact() {
  const states = new Map()
  const effects = new Map()
  const prevDeps = new Map()
  const cleanups = new Map()
  let activePath = ''
  let hookIdx = 0
  const nextSlot = () => `${activePath}#${hookIdx++}`
  const depsChanged = (a, b) => {
    if (!a || !b || a.length !== b.length) return true
    return a.some((v, i) => !Object.is(v, b[i]))
  }
  let unmounted = false
  let setStateAfterUnmount = 0
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(patch) { Object.assign(this.state, typeof patch === 'function' ? patch(this.state) : patch) }
    },
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
      }
    },
    useState(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      return [states.get(key), (next) => {
        if (unmounted) setStateAfterUnmount++
        states.set(key, typeof next === 'function' ? next(states.get(key)) : next)
      }]
    },
    useRef(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, { current: init })
      return states.get(key)
    },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useId() { return 'bt-id' },
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
    useEffect(fn, deps) { effects.set(nextSlot(), { fn, deps }) },
    useLayoutEffect(fn, deps) { effects.set(nextSlot(), { fn, deps }) },
  }
  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`))
    if (!node || typeof node !== 'object') return node
    if (node.type === React.Fragment) return expand(node.children, `${path}.F`)
    if (typeof node.type === 'function') {
      const name = node.type.name || 'Fn'
      const compPath = `${path}/${name}:${node.props?.key ?? ''}`
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const inst = new node.type({ ...node.props, children: node.children })
        return expand(inst.render(), compPath)
      }
      const prevPath = activePath
      const prevIdx = hookIdx
      activePath = compPath
      hookIdx = 0
      try {
        return expand(node.type({ ...node.props, children: node.children }), compPath)
      } finally {
        activePath = prevPath
        hookIdx = prevIdx
      }
    }
    return { ...node, children: expand(node.children ?? [], `${path}/${String(node.type)}`) }
  }
  const flushEffects = () => {
    for (const [key, { fn, deps }] of effects) {
      if (depsChanged(prevDeps.get(key), deps)) {
        cleanups.get(key)?.()
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.set(key, cleanup)
        prevDeps.set(key, deps)
      }
    }
    effects.clear()
  }
  const unmount = () => {
    unmounted = true
    for (const cleanup of cleanups.values()) cleanup()
    cleanups.clear()
  }
  return { React, expand, flushEffects, unmount, getSetStateAfterUnmount: () => setStateAfterUnmount }
}

function collectNodes(node, pred, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, pred, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) collectNodes(node.children, pred, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  return textOf(node.children ?? [])
}

function runInSandbox(code, React) {
  const primStub = new Proxy({}, { get: (_t, prop) => () => React.createElement('span', { 'data-icon': String(prop) }) })
  const mod = { exports: {} }
  const req = (id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: n => n }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primStub
    throw new Error(`unexpected require: ${id}`)
  }
  new Function('require', 'module', 'exports', code)(req, mod, mod.exports)
  return mod.exports
}

const bundleCode = await loadBundle(`
  export { GeneralPage } from './src/client/settings.js'
  export { readLoginItemState, refreshLoginItem, setLoginItemEnabled } from './src/client/settings-part.js'
  export { searchHits } from './src/client/settings-palette.js'
  export { settingControls, saveChanges } from './src/client/settings-intent-model.js'
`)

const baseRoster = {
  bots: [],
  byId: {},
  mainBotIds: [],
  models: [],
  defaultModel: '',
  prefs: {},
}

const baseActions = {
  setPrefs: async () => {},
  agentPresets: async () => ({ presets: [], dsBotDefault: '' }),
  folders: async () => ({ dataDir: '', workspace: '' }),
}

function withDomGlobals(fn) {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  globalThis.document = {
    body: { dataset: {} },
    documentElement: { dataset: {} },
    addEventListener() {},
    removeEventListener() {},
  }
  const restore = () => {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
  const res = fn()
  if (res && typeof res.then === 'function') return res.finally(restore)
  restore()
  return res
}

test('Launch at login is hidden in General Basics and Settings search when dsBotApp.loginItem is absent', () => withDomGlobals(() => {
  const prevApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage, searchHits } = runInSandbox(bundleCode, React)
    const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
    flushEffects()

    const rows = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
    assert.equal(rows.length, 0)

    const hits = searchHits('launch at login', { roster: baseRoster })
    assert.equal(hits.some(hit => hit.id === 'launch-at-login'), false)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login renders in General Basics, toggles via bridge, reverts with inline error on failure, and appears in search', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let current = { enabled: false, supported: true, reason: null }
  let failNextSet = false
  const setCalls = []
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ ...current }),
      set: async (next) => {
        setCalls.push(next)
        if (failNextSet) throw new Error('OS rejected registration')
        current = { enabled: next, supported: true, reason: null }
        return { ...current }
      },
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage, searchHits } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    let tree = render()

    const launchRow = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    assert.ok(launchRow, 'Launch at login row rendered')
    assert.equal(collectNodes(launchRow, n => String(n.props?.className ?? '').includes('bt-set-hint')).length, 0, 'no permanent hint when supported')

    // Positioned before "Enter sends message" inside Basics.
    const settingIds = collectNodes(tree, n => typeof n.props?.['data-setting'] === 'string').map(n => n.props['data-setting'])
    assert.ok(settingIds.indexOf('launch-at-login') < settingIds.indexOf('enter-send'))

    const toggleSwitch = collectNodes(launchRow, n => n.props?.role === 'switch')[0]
    assert.equal(toggleSwitch.props['aria-checked'], false)
    assert.equal(toggleSwitch.props.disabled, false)

    // Toggle on succeeds.
    toggleSwitch.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = render()
    const onSwitch = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
      .flatMap(r => collectNodes(r, n => n.props?.role === 'switch'))[0]
    assert.equal(onSwitch.props['aria-checked'], true)
    assert.deepEqual(setCalls, [true])

    // Toggle off fails -> reverts back to true and shows inline role="alert" error using bt-set-hint bt-danger.
    failNextSet = true
    onSwitch.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = render()
    const revertedSwitch = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
      .flatMap(r => collectNodes(r, n => n.props?.role === 'switch'))[0]
    assert.equal(revertedSwitch.props['aria-checked'], true)
    const alert = collectNodes(tree, n => n.props?.role === 'alert')[0]
    assert.ok(alert, 'inline alert rendered on failure')
    assert.equal(String(alert.props?.className ?? '').includes('bt-set-note'), false)
    assert.ok(collectNodes(alert, n => String(n.props?.className ?? '').includes('bt-set-hint') && String(n.props?.className ?? '').includes('bt-danger')).length > 0)
    assert.match(textOf(alert), /Could not update launch at login/)

    // Search palette finds launch-at-login in English and Chinese.
    assert.equal(searchHits('launch at login', { roster: baseRoster }).some(h => h.id === 'launch-at-login'), true)
    assert.equal(searchHits('开机自启', { roster: baseRoster }).some(h => h.id === 'launch-at-login'), true)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login disables switch with unpackaged hint when supported is false', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ enabled: false, supported: false, reason: 'unpackaged' }),
      set: async () => ({ enabled: false, supported: false, reason: 'unpackaged' }),
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    const tree = render()

    const launchRow = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    assert.match(textOf(launchRow), /Available in the installed desktop app\./)
    const toggleSwitch = collectNodes(launchRow, n => n.props?.role === 'switch')[0]
    assert.equal(toggleSwitch.props.disabled, true)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login finishes loading when loginItem.get() resolves to a non-object value', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => null,
      set: async (next) => ({ enabled: next, supported: true, reason: null }),
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    const tree = render()

    const launchRow = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    const toggleSwitch = collectNodes(launchRow, n => n.props?.role === 'switch')[0]
    assert.equal(toggleSwitch.props.disabled, false)
    assert.equal(toggleSwitch.props['aria-checked'], false)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login skips state updates if unmounted before loginItem.set() resolves', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let resolveSet
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ enabled: false, supported: true, reason: null }),
      set: () => new Promise((resolve) => { resolveSet = resolve }),
    },
  }
  try {
    const { React, expand, flushEffects, unmount, getSetStateAfterUnmount } = makeStatefulReact()
    const { GeneralPage } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    const tree = render()
    const launchRow = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    const toggleSwitch = collectNodes(launchRow, n => n.props?.role === 'switch')[0]

    toggleSwitch.props.onClick()
    unmount()
    resolveSet({ enabled: true, supported: true, reason: null })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(getSetStateAfterUnmount(), 0)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login syncs across multiple mounted instances and registers in settingControls', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let current = { enabled: false, supported: true, reason: null }
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ ...current }),
      set: async (next) => {
        current = { enabled: next, supported: true, reason: null }
        return { ...current }
      },
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage, settingControls, saveChanges } = runInSandbox(bundleCode, React)

    // Render two GeneralPage instances simultaneously (simulating GeneralPage + LiveSettings overlay).
    const renderBoth = () => {
      const tree = expand(React.createElement(React.Fragment, null,
        React.createElement(GeneralPage, { key: 'page', roster: baseRoster, actions: baseActions, run: p => p, dsh: null }),
        React.createElement(GeneralPage, { key: 'overlay', roster: baseRoster, actions: baseActions, run: p => p, dsh: null })))
      flushEffects()
      return tree
    }

    renderBoth()
    await new Promise(resolve => setImmediate(resolve))
    let tree = renderBoth()

    const rowsBefore = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
    assert.equal(rowsBefore.length, 2)
    const switchesBefore = rowsBefore.map(r => collectNodes(r, n => n.props?.role === 'switch')[0])
    assert.equal(switchesBefore[0].props['aria-checked'], false)
    assert.equal(switchesBefore[1].props['aria-checked'], false)

    // Toggle the second (overlay) instance; the first (page) instance syncs immediately.
    switchesBefore[1].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = renderBoth()
    const switchesAfter = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
      .map(r => collectNodes(r, n => n.props?.role === 'switch')[0])
    assert.equal(switchesAfter[0].props['aria-checked'], true)
    assert.equal(switchesAfter[1].props['aria-checked'], true)
    assert.equal(switchesAfter[1].props.disabled, false, 'originating switch is no longer busy after set resolves')

    // settingControls exposes launch-at-login only when device.loginItem is available.
    assert.equal(settingControls({ roster: baseRoster, actions: baseActions, device: {} }).has('launch-at-login'), false)
    const saved = []
    const control = settingControls({
      roster: baseRoster,
      actions: baseActions,
      device: { loginItem: { value: false, busy: false, save: async (on) => { saved.push(on) } } },
    }).get('launch-at-login')
    assert.ok(control, 'launch-at-login registered in settingControls')
    assert.equal(control.kind, 'switch')
    assert.equal(control.busy, false)
    await saveChanges([{ control, value: true }])
    assert.deepEqual(saved, [true])

    const busyControl = settingControls({
      roster: baseRoster,
      actions: baseActions,
      device: { loginItem: { value: true, busy: true, save: async (on) => { saved.push(on) } } },
    }).get('launch-at-login')
    assert.equal(busyControl.busy, true, 'settingControls propagates shared loginItem busy state')
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login renders dedicated unsupported platform hint and keeps error alert inside data-setting row', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ enabled: false, supported: false, reason: 'unsupported' }),
      set: async () => ({ enabled: false, supported: false, reason: 'unsupported' }),
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    const tree = render()
    const launchRow = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    assert.match(textOf(launchRow), /Launch at login is not supported on this platform\./)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login shares busy state across mounted instances and does not flash off when deviceSaves increments', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let getCalls = 0
  let resolveFirstSet
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => {
        getCalls++
        return { enabled: true, supported: true, reason: null }
      },
      set: (next) => new Promise((resolve) => {
        resolveFirstSet = () => resolve({ enabled: next, supported: true, reason: null })
      }),
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage } = runInSandbox(bundleCode, React)

    const renderBoth = (deviceSaves = 0) => {
      const tree = expand(React.createElement(React.Fragment, null,
        React.createElement(GeneralPage, { key: 'page', roster: baseRoster, actions: baseActions, run: p => p, dsh: null, deviceSaves }),
        React.createElement(GeneralPage, { key: 'overlay', roster: baseRoster, actions: baseActions, run: p => p, dsh: null, deviceSaves })))
      flushEffects()
      return tree
    }

    renderBoth(0)
    await new Promise(resolve => setImmediate(resolve))
    let tree = renderBoth(0)
    const getCallsAfterMount = getCalls

    // Incrementing deviceSaves (e.g. saving proxy or telemetry in SettingsIntent) does not remount
    // or flash LaunchAtLoginRow back to unchecked/disabled and does not trigger an extra get().
    tree = renderBoth(1)
    let switches = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
      .map(r => collectNodes(r, n => n.props?.role === 'switch')[0])
    assert.equal(switches[0].props['aria-checked'], true)
    assert.equal(switches[0].props.disabled, false)
    assert.equal(getCalls, getCallsAfterMount)

    // Toggling instance 0 immediately marks both instances busy so concurrent clicks cannot race
    // or leave either instance permanently disabled.
    switches[0].props.onClick()
    tree = renderBoth(1)
    switches = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
      .map(r => collectNodes(r, n => n.props?.role === 'switch')[0])
    assert.equal(switches[0].props['aria-checked'], false)
    assert.equal(switches[1].props['aria-checked'], false)
    assert.equal(switches[0].props.disabled, true)
    assert.equal(switches[1].props.disabled, true)

    resolveFirstSet()
    await new Promise(resolve => setImmediate(resolve))
    tree = renderBoth(1)
    switches = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')
      .map(r => collectNodes(r, n => n.props?.role === 'switch')[0])
    assert.equal(switches[0].props['aria-checked'], false)
    assert.equal(switches[1].props['aria-checked'], false)
    assert.equal(switches[0].props.disabled, false)
    assert.equal(switches[1].props.disabled, false)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login refreshes live OS state on remount without flicker and clears stale error on refresh', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let liveEnabled = true
  let getCalls = 0
  let shouldFailSet = true
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => {
        getCalls++
        return { enabled: liveEnabled, supported: true, reason: null }
      },
      set: async (next) => {
        if (shouldFailSet) throw new Error('os write failed')
        liveEnabled = next
        return { enabled: liveEnabled, supported: true, reason: null }
      },
    },
  }
  try {
    const first = makeStatefulReact()
    const sandbox = runInSandbox(bundleCode, first.React)
    const { GeneralPage } = sandbox

    // Mount two instances simultaneously; in-flight refreshLoginItem() deduplicates to a single get().
    const renderTwo = () => {
      const tree = first.expand(first.React.createElement(first.React.Fragment, null,
        first.React.createElement(GeneralPage, { key: 'a', roster: baseRoster, actions: baseActions, run: p => p, dsh: null }),
        first.React.createElement(GeneralPage, { key: 'b', roster: baseRoster, actions: baseActions, run: p => p, dsh: null })))
      first.flushEffects()
      return tree
    }
    renderTwo()
    assert.equal(getCalls, 1, 'simultaneous mounts deduplicate in-flight get()')
    await new Promise(resolve => setImmediate(resolve))
    let tree = renderTwo()
    const firstSwitch = collectNodes(
      collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0],
      n => n.props?.role === 'switch',
    )[0]
    assert.equal(firstSwitch.props['aria-checked'], true)

    // Trigger a failed set() so a stale role="alert" error is stored.
    firstSwitch.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = renderTwo()
    const rowWithError = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    assert.equal(collectNodes(rowWithError, n => n.props?.role === 'alert').length, 1)

    // Unmount Settings, simulate external OS disable, then remount GeneralPage.
    first.unmount()
    liveEnabled = false
    shouldFailSet = false

    const renderAgain = () => {
      const nextTree = first.expand(first.React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      first.flushEffects()
      return nextTree
    }
    // Before the remount get() resolves, the switch retains its loaded state without flashing disabled.
    const beforeResolve = renderAgain()
    const switchBeforeResolve = collectNodes(
      collectNodes(beforeResolve, n => n.props?.['data-setting'] === 'launch-at-login')[0],
      n => n.props?.role === 'switch',
    )[0]
    assert.equal(switchBeforeResolve.props.disabled, false)
    assert.equal(getCalls, 2, 'remount triggers a fresh live OS get()')

    await new Promise(resolve => setImmediate(resolve))
    const afterResolve = renderAgain()
    const rowAfter = collectNodes(afterResolve, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    const switchAfter = collectNodes(rowAfter, n => n.props?.role === 'switch')[0]
    assert.equal(switchAfter.props['aria-checked'], false, 'remount reflects external OS disable')
    assert.equal(collectNodes(rowAfter, n => n.props?.role === 'alert').length, 0, 'successful refresh clears stale error alert')
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('setLoginItemEnabled() synchronously guards against overlapping calls without corrupting rollback state', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let setCalls = 0
  let rejectFirst
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ enabled: false, supported: true, reason: null }),
      set: () => new Promise((_, reject) => {
        setCalls++
        rejectFirst = reject
      }),
    },
  }
  try {
    const { React } = makeStatefulReact()
    const { readLoginItemState, refreshLoginItem, setLoginItemEnabled } = runInSandbox(bundleCode, React)
    await refreshLoginItem()
    assert.equal(readLoginItemState().enabled, false)

    // Call #1 starts: enabled becomes optimistic true, busy becomes true.
    const first = setLoginItemEnabled(true)
    assert.equal(setCalls, 1)
    assert.equal(readLoginItemState().busy, true)
    assert.equal(readLoginItemState().enabled, true)

    // Overlapping Call #2 while Call #1 is in flight is synchronously rejected without calling api.set() or mutating state.
    await assert.rejects(() => setLoginItemEnabled(false), /already in progress/)
    assert.equal(setCalls, 1)
    assert.equal(readLoginItemState().busy, true)
    assert.equal(readLoginItemState().enabled, true)

    // When Call #1 rejects, state rolls back cleanly to the real pre-call OS value (false).
    rejectFirst(new Error('OS rejected'))
    await assert.rejects(() => first, /OS rejected/)
    assert.equal(readLoginItemState().busy, false)
    assert.equal(readLoginItemState().enabled, false)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login renders macOS requires-approval as registered ON so user can cancel in-app', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let current = { enabled: false, supported: true, reason: null }
  let failNextSet = false
  const setCalls = []
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ ...current }),
      set: async (next) => {
        setCalls.push(next)
        if (failNextSet) throw new Error('OS rejected')
        current = next
          ? { enabled: false, supported: true, reason: 'requires-approval' }
          : { enabled: false, supported: true, reason: null }
        return { ...current }
      },
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage, settingControls } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    let tree = render()
    const toggleSwitch = collectNodes(
      collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0],
      n => n.props?.role === 'switch',
    )[0]

    // Toggling ON on macOS when SMAppService returns requires-approval displays guidance and
    // treats the registered item as ON so the user can toggle OFF in-app to unregister.
    toggleSwitch.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = render()
    let row = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    let sw = collectNodes(row, n => n.props?.role === 'switch')[0]
    assert.equal(sw.props['aria-checked'], true)
    assert.equal(sw.props.disabled, false)
    assert.match(textOf(row), /Approve DS Bot in System Settings → Login Items to finish enabling\./)

    // If cancelling fails, rollback preserves requires-approval and keeps the switch ON with an error alert.
    failNextSet = true
    sw.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = render()
    row = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    sw = collectNodes(row, n => n.props?.role === 'switch')[0]
    assert.deepEqual(setCalls, [true, false])
    assert.equal(sw.props['aria-checked'], true, 'failed cancel restores pending-approval registered state')
    assert.equal(collectNodes(row, n => n.props?.role === 'alert').length, 1)

    // Clicking the switch again calls set(false) and clears the pending registration.
    failNextSet = false
    sw.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = render()
    row = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    sw = collectNodes(row, n => n.props?.role === 'switch')[0]
    assert.deepEqual(setCalls, [true, false, false])
    assert.equal(sw.props['aria-checked'], false)
    assert.equal(collectNodes(row, n => String(n.props?.className ?? '').includes('bt-set-hint')).length, 0)

    const control = settingControls({
      roster: baseRoster,
      actions: baseActions,
      device: { loginItem: { value: true, busy: false, reason: 'requires-approval', save: async () => {} } },
    }).get('launch-at-login')
    assert.equal(control.value, true)
    assert.match(control.hint, /Approve DS Bot in System Settings → Login Items to finish enabling\./)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('Launch at login renders dedicated isolated data folder hint when reason is isolated', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => ({ enabled: false, supported: false, reason: 'isolated' }),
      set: async () => ({ enabled: false, supported: false, reason: 'isolated' }),
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    const tree = render()
    const row = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    const sw = collectNodes(row, n => n.props?.role === 'switch')[0]
    assert.equal(sw.props.disabled, true)
    assert.match(textOf(row), /Unavailable when running with an isolated data folder\./)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('refreshLoginItem() called while setLoginItemEnabled() is in flight does not overwrite committed state with stale get()', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let getCalls = 0
  let resolveSet
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => {
        getCalls++
        return { enabled: false, supported: true, reason: null }
      },
      set: (next) => new Promise((resolve) => {
        resolveSet = () => resolve({ enabled: next, supported: true, reason: null })
      }),
    },
  }
  try {
    const { React } = makeStatefulReact()
    const { readLoginItemState, refreshLoginItem, setLoginItemEnabled } = runInSandbox(bundleCode, React)
    await refreshLoginItem()
    assert.equal(getCalls, 1)
    assert.equal(readLoginItemState().enabled, false)

    // Start set(true); while in flight, refreshLoginItem() must skip issuing a stale get().
    const pendingSet = setLoginItemEnabled(true)
    const refreshDuringSet = refreshLoginItem()
    assert.equal(getCalls, 1, 'refreshLoginItem() skips api.get() while setLoginItemEnabled() is busy')
    await refreshDuringSet

    resolveSet()
    await pendingSet
    assert.equal(readLoginItemState().busy, false)
    assert.equal(readLoginItemState().enabled, true)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

test('initial refreshLoginItem() rejection keeps loaded false, disables switch, shows localized error, and recovers on retry', () => withDomGlobals(async () => {
  const prevApp = globalThis.dsBotApp
  let shouldFail = true
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data', movable: false }),
    loginItem: {
      get: async () => {
        if (shouldFail) throw new Error('IPC failed')
        return { enabled: true, supported: true, reason: null }
      },
      set: async (next) => ({ enabled: next, supported: true, reason: null }),
    },
  }
  try {
    const { React, expand, flushEffects } = makeStatefulReact()
    const { GeneralPage, readLoginItemState, refreshLoginItem } = runInSandbox(bundleCode, React)

    const render = () => {
      const tree = expand(React.createElement(GeneralPage, { roster: baseRoster, actions: baseActions, run: p => p, dsh: null }))
      flushEffects()
      return tree
    }

    render()
    await new Promise(resolve => setImmediate(resolve))
    let tree = render()

    assert.equal(readLoginItemState().loaded, false, 'initial api.get() rejection must not mark loaded=true')
    assert.match(readLoginItemState().error, /Could not check launch at login\./)
    const launchRow = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    const toggleSwitch = collectNodes(launchRow, n => n.props?.role === 'switch')[0]
    assert.equal(toggleSwitch.props.disabled, true, 'switch stays disabled when initial get() fails')
    const alert = collectNodes(launchRow, n => n.props?.role === 'alert')[0]
    assert.ok(alert, 'inline alert rendered on initial get() failure')
    assert.match(textOf(alert), /Could not check launch at login\./)

    // Subsequent successful refresh recovers state and clears error.
    shouldFail = false
    await refreshLoginItem()
    tree = render()
    assert.equal(readLoginItemState().loaded, true)
    assert.equal(readLoginItemState().enabled, true)
    assert.equal(readLoginItemState().error, '')
    const recoveredRow = collectNodes(tree, n => n.props?.['data-setting'] === 'launch-at-login')[0]
    const recoveredSwitch = collectNodes(recoveredRow, n => n.props?.role === 'switch')[0]
    assert.equal(recoveredSwitch.props.disabled, false)
    assert.equal(recoveredSwitch.props['aria-checked'], true)
    assert.equal(collectNodes(recoveredRow, n => n.props?.role === 'alert').length, 0)
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
  }
}))

