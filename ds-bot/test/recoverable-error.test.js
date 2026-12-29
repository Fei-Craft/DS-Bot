import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const plugin = fileURLToPath(new URL('..', import.meta.url))

function createRuntime() {
  const stateSlots = new Map()
  const refSlots = new Map()
  const effectSlots = new Map()
  const instances = new Map()
  let activeKey = null
  let hookIndex = 0
  let pendingEffects = []

  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState(patch) {
      const next = typeof patch === 'function' ? patch(this.state, this.props) : patch
      if (next !== null && next !== undefined) this.state = { ...this.state, ...next }
    }
  }

  const PROVIDER_TAG = Symbol('ContextProvider')
  const react = {
    Component,
    Fragment: Symbol('Fragment'),
    startTransition: fn => fn(),
    createElement: (type, props, ...children) => ({
      type,
      props: { ...props, ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) },
    }),
    createContext: value => {
      const ctx = {
        value,
        Provider: ({ value: next, children }) => ({ type: PROVIDER_TAG, props: { ctx, value: next, children } }),
      }
      return ctx
    },
    useContext: context => context.value,
    useEffect(fn, deps) {
      const key = `${activeKey}:e:${hookIndex++}`
      const prev = effectSlots.get(key)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          effectSlots.set(key, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
        })
      }
    },
    useLayoutEffect() {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    memo: component => component,
    useId: () => 'id',
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    useState(initial) {
      const key = `${activeKey}:s:${hookIndex++}`
      if (!stateSlots.has(key)) stateSlots.set(key, typeof initial === 'function' ? initial() : initial)
      return [stateSlots.get(key), (next) => {
        const prev = stateSlots.get(key)
        stateSlots.set(key, typeof next === 'function' ? next(prev) : next)
      }]
    },
    useRef(initial) {
      const key = `${activeKey}:r:${hookIndex++}`
      if (!refSlots.has(key)) refSlots.set(key, { current: initial })
      return refSlots.get(key)
    },
  }

  const renderNode = (node, path = '0') => {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
      return node
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => renderNode(child, `${path}.${idx}`))
    }
    if (node.type === PROVIDER_TAG) {
      const prev = node.props.ctx.value
      node.props.ctx.value = node.props.value
      try {
        return renderNode(node.props.children, `${path}.p`)
      } finally {
        node.props.ctx.value = prev
      }
    }
    if (node.type === react.Fragment) {
      const keySeg = node.props?.key !== undefined ? `:k=${String(node.props.key)}` : ''
      return renderNode(node.props?.children, `${path}.f${keySeg}`)
    }
    if (typeof node.type === 'function' && node.type.prototype instanceof Component) {
      const key = `${path}:${node.type.name}:${node.props?.key ?? ''}`
      let inst = instances.get(key)
      if (!inst) {
        inst = new node.type(node.props)
        instances.set(key, inst)
      } else {
        inst.props = node.props
      }
      if (typeof node.type.getDerivedStateFromProps === 'function') {
        const derived = node.type.getDerivedStateFromProps(inst.props, inst.state)
        if (derived !== null && derived !== undefined) inst.state = { ...inst.state, ...derived }
      }
      try {
        return renderNode(inst.render(), `${key}.c`)
      } catch (error) {
        if (typeof node.type.getDerivedStateFromError === 'function') {
          const derived = node.type.getDerivedStateFromError(error)
          if (derived !== null && derived !== undefined) inst.state = { ...inst.state, ...derived }
          inst.componentDidCatch?.(error, { componentStack: `\n    at ${node.type.name}` })
          return renderNode(inst.render(), `${key}.e`)
        }
        throw error
      }
    }
    if (typeof node.type === 'function') {
      const prevKey = activeKey
      const prevIndex = hookIndex
      activeKey = `${path}:${node.type.name}:${node.props?.key ?? ''}`
      hookIndex = 0
      try {
        return renderNode(node.type(node.props ?? {}), `${activeKey}.r`)
      } finally {
        activeKey = prevKey
        hookIndex = prevIndex
      }
    }
    return {
      type: node.type,
      props: {
        ...node.props,
        ...(node.props && 'children' in node.props ? { children: renderNode(node.props.children, `${path}.${node.type}`) } : {}),
      },
    }
  }

  const flushEffects = () => {
    const queue = pendingEffects
    pendingEffects = []
    for (const run of queue) run()
  }

  const render = (element) => {
    const tree = renderNode(element)
    flushEffects()
    return tree
  }

  const cleanup = () => {
    for (const entry of effectSlots.values()) entry.cleanup?.()
    effectSlots.clear()
  }

  return { react, render, cleanup }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  visit(node)
  if (node.props && 'children' in node.props) walk(node.props.children, visit)
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node === 'object' && node.props && 'children' in node.props) return collectText(node.props.children)
  return ''
}

function findButtons(tree, label) {
  const matches = []
  walk(tree, (node) => {
    if (node.type === 'button' && (label === undefined || collectText(node).includes(label))) matches.push(node)
  })
  return matches
}

function findAlerts(tree) {
  const matches = []
  walk(tree, (node) => {
    if (node.props?.role === 'alert') matches.push(node)
  })
  return matches
}

async function loadModules(react) {
  const result = await build({
    stdin: {
      contents: `
        export { RecoverableError } from './src/client/ui/controls.js'
        export { PageBoundary } from './src/client/settings-part.js'
        export { registerReloadGuard } from './src/client/reload-action.js'
        export { ProvidersPage, ProviderPage } from './src/client/providers-page.js'
        export { History, MemoryDialog } from './src/client/memory-panel.js'
        export { UsagePage } from './src/client/usage-page.js'
      `,
      resolveDir: plugin,
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const dshStub = {}
  const uiPrimitivesStub = new Proxy({}, {
    get: (_target, prop) => () => react.createElement('span', { 'data-dsh-icon': String(prop) }),
  })
  const docListeners = new Map()
  const consoleErrors = []
  const doc = {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
  }
  runInNewContext(result.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === 'react') return react
      if (id === 'react-dom') return { createPortal: children => children }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return uiPrimitivesStub
      throw new Error(`unexpected require: ${id}`)
    },
    console: { ...console, error(...args) { consoleErrors.push(args) } },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false }),
      innerHeight: 900,
      innerWidth: 1200,
    },
    document: doc,
    DSH: dshStub,
  })
  return {
    ...mod.exports,
    consoleErrors,
    setVisibilityState(state) {
      doc.visibilityState = state
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    },
    dispatchDocumentEvent(type) {
      for (const fn of docListeners.get(type) ?? []) fn()
    },
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 10))

test('RecoverableError renders alert card, hint, secondary action, and deduplicates in-flight async retries', async () => {
  const rt = createRuntime()
  const { RecoverableError } = await loadModules(rt.react)
  let calls = 0
  let resolveRetry
  const onRetry = () => {
    calls += 1
    return new Promise(resolve => { resolveRetry = resolve })
  }
  let secondaryCalls = 0
  const el = () => rt.react.createElement(RecoverableError, {
    title: 'Could not load model providers',
    message: 'Host timeout',
    hint: 'Retrying automatically every 10 seconds.',
    onRetry,
    secondaryLabel: 'Reload window',
    onSecondary: () => { secondaryCalls += 1 },
  })

  let tree = rt.render(el())
  const alerts = findAlerts(tree)
  assert.equal(alerts.length, 1)
  assert.ok(collectText(tree).includes('Could not load model providers'))
  assert.ok(collectText(tree).includes('Host timeout'))
  assert.ok(collectText(tree).includes('Retrying automatically every 10 seconds.'))

  const retryBtn = findButtons(tree, 'Retry')[0]
  assert.ok(retryBtn)
  retryBtn.props.onClick()
  // Second rapid click while first promise is still pending must be ignored.
  retryBtn.props.onClick()
  assert.equal(calls, 1)

  tree = rt.render(el())
  const busyBtn = findButtons(tree, 'Retrying…')[0]
  assert.ok(busyBtn)
  assert.equal(busyBtn.props.disabled, true)

  resolveRetry()
  await tick()
  tree = rt.render(el())
  assert.equal(findButtons(tree, 'Retry')[0].props.disabled, false)

  findButtons(tree, 'Reload window')[0].props.onClick()
  assert.equal(secondaryCalls, 1)
  rt.cleanup()
})

test('PageBoundary catches render errors, remounts child on Retry, and resets on props.reset change', async () => {
  const rt = createRuntime()
  const { PageBoundary } = await loadModules(rt.react)
  let shouldThrow = true
  let mounts = 0
  function FlakyPage() {
    const [, setMounted] = rt.react.useState(() => { mounts += 1; return mounts })
    void setMounted
    if (shouldThrow) throw new Error('boom')
    return rt.react.createElement('div', { 'data-ok': '1' }, 'Loaded page')
  }

  let tree = rt.render(rt.react.createElement(PageBoundary, { reset: 'models' }, rt.react.createElement(FlakyPage)))
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(collectText(tree).includes('This page could not be shown.'))
  const retryBtn = findButtons(tree, 'Retry')[0]
  assert.ok(retryBtn)
  assert.ok(findButtons(tree, 'Reload window')[0])

  // Clicking Retry increments retryCount and remounts FlakyPage in place.
  shouldThrow = false
  const mountsBefore = mounts
  retryBtn.props.onClick()
  tree = rt.render(rt.react.createElement(PageBoundary, { reset: 'models' }, rt.react.createElement(FlakyPage)))
  assert.equal(findAlerts(tree).length, 0)
  assert.ok(collectText(tree).includes('Loaded page'))
  assert.equal(mounts, mountsBefore + 1)

  // Throwing again and switching props.reset still resets the boundary cleanly.
  shouldThrow = true
  tree = rt.render(rt.react.createElement(PageBoundary, { reset: 'models' }, rt.react.createElement(FlakyPage)))
  assert.equal(findAlerts(tree).length, 1)
  shouldThrow = false
  tree = rt.render(rt.react.createElement(PageBoundary, { reset: 'usage' }, rt.react.createElement(FlakyPage)))
  assert.equal(findAlerts(tree).length, 0)
  assert.ok(collectText(tree).includes('Loaded page'))
  rt.cleanup()
})

test('ProvidersPage, AddChooser, and ProviderEditor recover from fetch failures via Retry', async () => {
  const rt = createRuntime()
  const { ProvidersPage, ProviderPage } = await loadModules(rt.react)
  const Section = ({ title, children }) => rt.react.createElement('section', null, title, children)

  // 1. ProvidersPage (keeps RecoverableError mounted with Retrying… while retry is in flight)
  let listCalls = 0
  let resolveSecondList
  const listActions = {
    providers: () => {
      listCalls += 1
      if (listCalls === 1) return Promise.reject(new Error('Provider list unavailable'))
      return new Promise(resolve => { resolveSecondList = resolve })
    },
    openSettings() {},
  }
  const elList = () => rt.react.createElement(ProvidersPage, { actions: listActions, roster: { bots: [] }, Section })
  rt.render(elList())
  await tick()
  let tree = rt.render(elList())
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(!String(findAlerts(tree)[0].props.className).includes('bt-set-card'))
  assert.ok(collectText(tree).includes('Provider list unavailable'))
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(elList())
  const retryingBtn = findButtons(tree, 'Retrying…')[0]
  assert.ok(retryingBtn, 'ProvidersPage should keep RecoverableError mounted showing Retrying…')
  assert.equal(retryingBtn.props.disabled, true)
  resolveSecondList({ available: true, providers: [], addable: [], protocols: [] })
  await tick()
  tree = rt.render(elList())
  assert.equal(findAlerts(tree).length, 0)
  assert.equal(listCalls, 2)

  // 2. AddChooser (route="add")
  let addCalls = 0
  const addActions = {
    providers: async () => {
      addCalls += 1
      if (addCalls === 1) throw new Error('Catalog offline')
      return { available: true, providers: [], addable: [], protocols: [] }
    },
    openSettings() {},
  }
  const elAdd = () => rt.react.createElement(ProviderPage, { route: 'add', actions: addActions, roster: { bots: [] } })
  rt.render(elAdd())
  await tick()
  tree = rt.render(elAdd())
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(collectText(tree).includes('Catalog offline'))
  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = rt.render(elAdd())
  assert.equal(findAlerts(tree).length, 0)
  assert.equal(addCalls, 2)

  // 3. ProviderEditor (route="provider:openai")
  let detailCalls = 0
  const detailActions = {
    providerDetail: async () => {
      detailCalls += 1
      if (detailCalls === 1) throw new Error('Detail timeout')
      return {
        id: 'openai',
        name: 'OpenAI',
        writable: true,
        fields: ['displayName', 'baseURL'],
        displayName: { value: 'OpenAI' },
        baseURL: { value: 'https://api.openai.com/v1' },
        models: { served: [], user: [] },
      }
    },
    openSettings() {},
  }
  const elEdit = () => rt.react.createElement(ProviderPage, { route: 'provider:openai', actions: detailActions, roster: { bots: [] } })
  rt.render(elEdit())
  await tick()
  tree = rt.render(elEdit())
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(collectText(tree).includes('Detail timeout'))
  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = rt.render(elEdit())
  assert.equal(findAlerts(tree).length, 0)
  assert.equal(detailCalls, 2)

  // 4. ProviderEditor keeps existing draft visible with a compact inline banner if a later reload fails,
  //    and clears that inline loadError when saving or discarding edits (using real openai-chatgpt fields).
  let chatgptReloadCalls = 0
  let savedDetail = {
    id: 'openai-chatgpt',
    name: 'ChatGPT Plan',
    auth: 'chatgpt',
    revision: 1,
    writable: true,
    fields: ['models', 'retryPolicy'],
    models: { served: [], user: [] },
    retry: {
      modes: ['normal', 'always'],
      codes: ['RATE_LIMIT', 'SERVER'],
      defaults: { mode: 'normal', maxRetries: 5, retryableCodes: ['RATE_LIMIT', 'SERVER'], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
      value: undefined,
    },
  }
  const draftActions = {
    providerDetail: async () => {
      chatgptReloadCalls += 1
      if (chatgptReloadCalls === 2 || chatgptReloadCalls === 3) throw new Error('Refresh failed')
      return savedDetail
    },
    providers: async () => ({ available: true, providers: [], addable: [], protocols: [] }),
    chatgpt: async () => ({ state: 'signed-out' }),
    chatgptSignIn: async () => ({ state: 'signed-out' }),
    saveProvider: async ({ patch }) => {
      savedDetail = {
        ...savedDetail,
        revision: savedDetail.revision + 1,
        retry: { ...savedDetail.retry, value: patch.retryPolicy ?? savedDetail.retry.value },
      }
      return savedDetail
    },
    openSettings() {},
  }
  const elDraft = () => rt.react.createElement(ProviderPage, { route: 'provider:openai-chatgpt', actions: draftActions, roster: { bots: [] } })
  rt.render(elDraft())
  await tick()
  rt.render(elDraft())
  await tick()
  tree = rt.render(elDraft())
  const retryModeBtn = (node, label) => findButtons(node, label)[0]
  const alwaysBtn = retryModeBtn(tree, 'Always') ?? retryModeBtn(tree, 'All errors') ?? findButtons(tree).find(b => b.props?.['aria-pressed'] === false)
  assert.ok(alwaysBtn, 'expected a retry policy mode button')
  alwaysBtn.props.onClick()
  tree = rt.render(elDraft())
  assert.ok(findButtons(tree, 'Save')[0], 'editing retryPolicy should make SaveBar visible')

  // Trigger a background reload failure via ChatGPTSettings sign-in -> apply -> load(true).
  const signInBtn = findButtons(tree, 'Sign in with ChatGPT')[0]
  assert.ok(signInBtn, 'expected Sign in with ChatGPT button')
  signInBtn.props.onClick()
  await tick()
  await tick()
  tree = rt.render(elDraft())
  const inlineAlert = findAlerts(tree)[0]
  assert.ok(inlineAlert, 'ProviderEditor should show compact inline alert when background reload fails')
  assert.ok(String(inlineAlert.props.className).includes('bt-rec-err-inline'))
  assert.ok(!String(inlineAlert.props.className).includes('bt-set-card'))
  assert.ok(findButtons(tree, 'Save')[0], 'unsaved retryPolicy draft must stay visible')

  // Saving the edited draft adopts the fresh detail and clears loadError.
  const saveBtn = findButtons(tree, 'Save')[0]
  assert.ok(saveBtn, 'expected Save button')
  saveBtn.props.onClick()
  await tick()
  tree = rt.render(elDraft())
  assert.equal(findAlerts(tree).length, 0, 'saving successfully must clear compact loadError')

  // Trigger another background reload failure, edit retryPolicy, then Discard -> clears loadError too.
  findButtons(tree, 'Sign in with ChatGPT')[0].props.onClick()
  await tick()
  await tick()
  tree = rt.render(elDraft())
  assert.equal(findAlerts(tree).length, 1)
  const resetModeBtn = findButtons(tree).find(b => b.props?.['aria-pressed'] === false)
  assert.ok(resetModeBtn, 'expected another retry policy mode button')
  resetModeBtn.props.onClick()
  tree = rt.render(elDraft())
  const discardBtn = findButtons(tree, 'Discard')[0]
  assert.ok(discardBtn, 'expected Discard button')
  discardBtn.props.onClick()
  tree = rt.render(elDraft())
  assert.equal(findAlerts(tree).length, 0, 'discarding edits must clear compact loadError')
  rt.cleanup()
})

test('ProviderEditor invalidates in-flight retries on save/discard and preserves drafts on subscription refresh', async () => {
  const rt = createRuntime()
  const { ProviderPage } = await loadModules(rt.react)
  const baseRetry = {
    modes: ['normal', 'always'],
    codes: ['RATE_LIMIT', 'SERVER'],
    defaults: { mode: 'normal', maxRetries: 5, retryableCodes: ['RATE_LIMIT', 'SERVER'], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
    value: undefined,
  }
  let detailCalls = 0
  let resolveSlowRetry
  let rejectDiscardRetry
  const savedRevisions = []
  let serverDetail = {
    id: 'openai-chatgpt',
    name: 'ChatGPT Plan',
    auth: 'chatgpt',
    revision: 5,
    writable: true,
    fields: ['models', 'retryPolicy'],
    models: { served: [], user: [] },
    retry: baseRetry,
  }
  const actions = {
    providerDetail: () => {
      detailCalls += 1
      if (detailCalls === 1) return Promise.resolve(serverDetail)
      if (detailCalls === 2) return Promise.reject(new Error('Background refresh failed'))
      if (detailCalls === 3) return new Promise(resolve => { resolveSlowRetry = resolve })
      if (detailCalls === 4) return Promise.resolve({ ...serverDetail, revision: 6 })
      if (detailCalls === 5) return Promise.reject(new Error('Second refresh failed'))
      return new Promise((_, reject) => { rejectDiscardRetry = reject })
    },
    providers: async () => ({ available: true, providers: [], addable: [], protocols: [] }),
    chatgpt: async () => ({ state: 'signed-out' }),
    chatgptSignIn: async () => ({ state: 'signed-out' }),
    saveProvider: async ({ revision, patch }) => {
      savedRevisions.push({ revision, patch })
      serverDetail = {
        ...serverDetail,
        revision: revision + 1,
        retry: { ...serverDetail.retry, value: patch.retryPolicy ?? serverDetail.retry.value },
      }
      return serverDetail
    },
    openSettings() {},
  }
  const el = () => rt.react.createElement(ProviderPage, { route: 'provider:openai-chatgpt', actions, roster: { bots: [] } })
  rt.render(el())
  await tick()
  rt.render(el())
  await tick()
  let tree = rt.render(el())

  // 1. Edit retryPolicy, trigger background failure, then start Retry (in-flight).
  const firstUnpressed = findButtons(tree).find(b => b.props?.['aria-pressed'] === false)
  assert.ok(firstUnpressed)
  firstUnpressed.props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Sign in with ChatGPT')[0].props.onClick()
  await tick()
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 1)
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(el())
  assert.equal(detailCalls, 3)

  // Save succeeds (revision 5 -> 6) while Retry #3 is still in flight.
  findButtons(tree, 'Save')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.equal(savedRevisions.length, 1)
  assert.equal(savedRevisions[0].revision, 5)
  assert.equal(findAlerts(tree).length, 0)

  // Late Retry #3 returns stale revision 5: must be ignored so saved revision 6 and retryPolicy stay intact.
  resolveSlowRetry({
    ...serverDetail,
    revision: 5,
    retry: baseRetry,
  })
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 0)

  // 2. Edit retryPolicy again; subscription refresh via apply -> load(true) returns unchanged baseline -> draft preserved!
  const nextUnpressed = findButtons(tree).find(b => b.props?.['aria-pressed'] === false)
  assert.ok(nextUnpressed)
  nextUnpressed.props.onClick()
  tree = rt.render(el())
  assert.ok(findButtons(tree, 'Save')[0], 'draft should be dirty before subscription refresh')
  findButtons(tree, 'Sign in with ChatGPT')[0].props.onClick()
  await tick()
  await tick()
  tree = rt.render(el())
  assert.equal(detailCalls, 4)
  assert.ok(findButtons(tree, 'Save')[0], 'subscription refresh with unchanged baseline must preserve unsaved draft')

  // 3. Trigger refresh failure (#5), start Retry (#6), then Discard before #6 rejects -> late rejection ignored.
  findButtons(tree, 'Sign in with ChatGPT')[0].props.onClick()
  await tick()
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 1)
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(el())
  assert.equal(detailCalls, 6)
  findButtons(tree, 'Discard')[0].props.onClick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 0)
  rejectDiscardRetry(new Error('Late retry failure after discard'))
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 0, 'late failure from invalidated retry after Discard must be ignored')
  rt.cleanup()
})

test('History, MemoryDialog, and UsagePage render RecoverableError with working Retry', async () => {
  const rt = createRuntime()
  const { History, MemoryDialog, UsagePage, dispatchDocumentEvent } = await loadModules(rt.react)

  // 1. History (keeps RecoverableError mounted with Retrying… while reload is in flight)
  let histCalls = 0
  let resolveSecondHist
  const histActions = {
    memoryHistory: () => {
      histCalls += 1
      if (histCalls === 1) return Promise.reject(new Error('History read failed'))
      return new Promise(resolve => { resolveSecondHist = resolve })
    },
  }
  const elHist = () => rt.react.createElement(History, { owner: { id: 'b1', name: 'Bot' }, actions: histActions, undo: async () => true, now: Date.now() })
  rt.render(elHist())
  await tick()
  let tree = rt.render(elHist())
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(collectText(tree).includes('History read failed'))
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(elHist())
  const histRetryingBtn = findButtons(tree, 'Retrying…')[0]
  assert.ok(histRetryingBtn, 'History should keep RecoverableError mounted showing Retrying…')
  assert.equal(histRetryingBtn.props.disabled, true)
  resolveSecondHist({ rows: [], more: null })
  await tick()
  tree = rt.render(elHist())
  assert.equal(findAlerts(tree).length, 0)
  assert.equal(histCalls, 2)

  // 2. MemoryDialog
  let memCalls = 0
  const memActions = {
    memoryView: async () => {
      memCalls += 1
      if (memCalls === 1) throw new Error('Memory store busy')
      return { entries: [], summary: null, summarizing: false, fresh: true }
    },
    closeMemory() {},
  }
  const elMem = () => rt.react.createElement(MemoryDialog, { owner: { id: 'b1', name: 'Bot' }, actions: memActions })
  rt.render(elMem())
  await tick()
  tree = rt.render(elMem())
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(collectText(tree).includes('Memory store busy'))
  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = rt.render(elMem())
  assert.equal(findAlerts(tree).length, 0)
  assert.equal(memCalls, 2)

  // 3. UsagePage (reflects automatic retry in Retrying… state and shares in-flight promise)
  let usageCalls = 0
  let resolveAutoRetry
  let rejectAutoRetry
  const usageActions = {
    usage: () => {
      usageCalls += 1
      if (usageCalls === 1) return Promise.reject(new Error('Ledger unavailable'))
      if (usageCalls === 2) {
        return new Promise((resolve, reject) => {
          resolveAutoRetry = resolve
          rejectAutoRetry = reject
        })
      }
      return Promise.resolve({ now: '2026-12-19T10:00:00Z', rows: [], owners: [], models: [], scanning: false })
    },
    openSettings() {},
  }
  const elUsage = () => rt.react.createElement(UsagePage, { actions: usageActions, roster: { bots: [], rooms: [], byId: {} } })
  rt.render(elUsage())
  await tick()
  tree = rt.render(elUsage())
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(collectText(tree).includes('Ledger unavailable'))
  assert.ok(collectText(tree).includes('Retrying automatically every 10 seconds.'))
  const usageRetryBefore = findButtons(tree, 'Retry')[0]
  assert.ok(usageRetryBefore)

  // Trigger a background automatic retry via visibilitychange while the error card is mounted.
  dispatchDocumentEvent('visibilitychange')
  assert.equal(usageCalls, 2)
  tree = rt.render(elUsage())
  const usageBusyBtn = findButtons(tree, 'Retrying…')[0]
  assert.ok(usageBusyBtn, 'UsagePage should show Retrying… while automatic retry is in flight')
  assert.equal(usageBusyBtn.props.disabled, true)
  // Clicking the stale Retry handler while automatic retry is in flight attaches to the in-flight promise without duplicating the request.
  usageRetryBefore.props.onClick()
  assert.equal(usageCalls, 2)
  tree = rt.render(elUsage())
  const usageStillBusyBtn = findButtons(tree, 'Retrying…')[0]
  assert.ok(usageStillBusyBtn)
  assert.equal(usageStillBusyBtn.props.disabled, true)

  // When the automatic retry fails, the button returns to enabled Retry.
  void resolveAutoRetry
  rejectAutoRetry(new Error('Ledger still unavailable'))
  await tick()
  tree = rt.render(elUsage())
  const usageRetryAfter = findButtons(tree, 'Retry')[0]
  assert.ok(usageRetryAfter)
  assert.equal(usageRetryAfter.props.disabled, false)

  // Manual Retry then succeeds and clears the alert.
  usageRetryAfter.props.onClick()
  await tick()
  tree = rt.render(elUsage())
  assert.equal(findAlerts(tree).length, 0)
  assert.equal(usageCalls, 3)
  rt.cleanup()
})

test('History coalesces a second undo reload while the first reload is still in flight', async () => {
  const rt = createRuntime()
  const { History } = await loadModules(rt.react)
  const now = Date.parse('2026-12-26T00:00:00Z')
  const rowA = { id: 'a', time: '2026-12-25T23:59:00Z', by: 'user', kind: 'add', text: 'Fact A', restored: false }
  const rowB = { id: 'b', time: '2026-12-25T23:58:00Z', by: 'user', kind: 'add', text: 'Fact B', restored: false }

  let historyCalls = 0
  let resolveReload1
  let resolveReload2
  const undone = []
  const actions = {
    memoryHistory: () => {
      historyCalls += 1
      if (historyCalls === 1) return Promise.resolve({ rows: [rowA, rowB], more: null })
      if (historyCalls === 2) return new Promise(resolve => { resolveReload1 = resolve })
      return new Promise(resolve => { resolveReload2 = resolve })
    },
  }
  const el = () => rt.react.createElement(History, {
    owner: { id: 'b1', name: 'Bot' },
    actions,
    undo: async (row) => { undone.push(row.id); return true },
    now,
  })
  rt.render(el())
  await tick()
  let tree = rt.render(el())
  assert.equal(findButtons(tree, 'Undo').length, 2)

  // Confirm undo on row A (two clicks) -> starts reload #1 (slow).
  findButtons(tree, 'Undo')[0].props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Undo')[0].props.onClick()
  await tick()
  assert.deepEqual(undone, ['a'])
  assert.equal(historyCalls, 2)

  // While reload #1 is still in flight, row A is already marked Undone, so row B is now the only remaining Undo button.
  tree = rt.render(el())
  assert.equal(findButtons(tree, 'Undo').length, 1, 'row A should already be marked Undone while reload #1 is in flight')
  findButtons(tree, 'Undo')[0].props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Undo')[0].props.onClick()
  await tick()
  assert.deepEqual(undone, ['a', 'b'])
  assert.equal(historyCalls, 2, 'second reload waits for first reload to finish instead of running in parallel')

  // First reload returns a stale snapshot where row B is still undoable -> queued reload #2 runs immediately.
  resolveReload1({ rows: [{ ...rowA, restored: true }, rowB], more: null })
  await tick()
  assert.equal(historyCalls, 3, 'queued reload must run after in-flight reload finishes')

  // Second reload returns the fresh snapshot with both rows undone.
  resolveReload2({ rows: [{ ...rowA, restored: true }, { ...rowB, restored: true }], more: null })
  await tick()
  tree = rt.render(el())
  assert.equal(findButtons(tree, 'Undo').length, 0, 'both rows must now be marked Undone')
  assert.ok(collectText(tree).includes('Undone'))
  rt.cleanup()
})

test('History disables Load more while an undo reload is in flight so paging cannot discard the reload', async () => {
  const rt = createRuntime()
  const { History } = await loadModules(rt.react)
  const now = Date.parse('2026-12-26T00:00:00Z')
  const rowA = { id: 'a', time: '2026-12-25T23:59:00Z', by: 'user', kind: 'add', text: 'Fact A', restored: false }
  const calls = []
  let resolveReload
  const actions = {
    memoryHistory: (_id, before) => {
      calls.push(before)
      if (calls.length === 1) return Promise.resolve({ rows: [rowA], more: 'cursor-1' })
      return new Promise(resolve => { resolveReload = resolve })
    },
  }
  const el = () => rt.react.createElement(History, {
    owner: { id: 'b1', name: 'Bot' },
    actions,
    undo: async () => true,
    now,
  })
  rt.render(el())
  await tick()
  let tree = rt.render(el())
  assert.equal(findButtons(tree, 'Load more')[0]?.props.disabled, false)

  // Confirm undo on row A -> starts first-page reload.
  findButtons(tree, 'Undo')[0].props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Undo')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.equal(calls.length, 2)
  const loadMoreBtn = findButtons(tree, 'Load more')[0]
  assert.ok(loadMoreBtn)
  assert.equal(loadMoreBtn.props.disabled, true, 'Load more must be disabled while reload is in flight')

  // Even a direct click during reload must be ignored and must not issue a paging request.
  loadMoreBtn.props.onClick()
  await tick()
  assert.equal(calls.length, 2, 'moreClick must not fire while reloadInFlight is active')

  // Reload finishes with rowA marked restored; Load more re-enables.
  resolveReload({ rows: [{ ...rowA, restored: true }], more: 'cursor-2' })
  await tick()
  tree = rt.render(el())
  assert.equal(findButtons(tree, 'Undo').length, 0, 'undone row must stay restored')
  assert.equal(findButtons(tree, 'Load more')[0]?.props.disabled, false, 'Load more re-enables after reload')
  rt.cleanup()
})

test('MemoryDialog preserves regenerate flag on retry and prevents late retries from overwriting mutations', async () => {
  const rt = createRuntime()
  const { MemoryDialog } = await loadModules(rt.react)
  const entry1 = { id: 'e1', scope: 'own', topic: null, text: 'Prefers concise answers', pinned: false, always: false, source: 'chat', at: Date.now() - 60_000 }
  const initialView = {
    entries: [entry1],
    sizes: { own: 23, team: 0 },
    limits: { own: 4000, team: 4000 },
    summary: { text: 'Old summary', at: Date.now() - 60_000 },
    summarizing: false,
    fresh: true,
  }
  const pinnedView = { ...initialView, entries: [{ ...entry1, pinned: true }] }

  const viewCalls = []
  let resolveLateRetry
  const actions = {
    memoryView: (_id, flags) => {
      viewCalls.push({ ...flags })
      if (viewCalls.length === 1) return Promise.resolve(initialView)
      if (viewCalls.length === 2) return Promise.reject(new Error('Regenerate RPC failed'))
      if (viewCalls.length === 3) return new Promise(resolve => { resolveLateRetry = resolve })
      return Promise.resolve(pinnedView)
    },
    memoryPin: async () => pinnedView,
    closeMemory() {},
  }
  const el = () => rt.react.createElement(MemoryDialog, { owner: { id: 'b1', name: 'Bot' }, actions })
  rt.render(el())
  await tick()
  let tree = rt.render(el())
  assert.deepEqual(viewCalls[0], { summarize: true })

  // 1. Open menu -> click Regenerate summary -> fails (#2).
  const menuBtn = findButtons(tree).find(b => b.props?.['aria-label'] === 'Memory options')
  assert.ok(menuBtn)
  menuBtn.props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Regenerate summary')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.deepEqual(viewCalls[1], { regenerate: true })
  const alerts = findAlerts(tree)
  assert.equal(alerts.length, 1)
  assert.ok(String(alerts[0].props.className).includes('bt-rec-err-inline'), 'MemoryDialog should render compact RecoverableError banner when view is already loaded')

  // Switch to All entries tab, then click Retry -> must still replay { regenerate: true } (#3)!
  findButtons(tree).find(b => b.props?.['aria-label'] === 'Memory options').props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'All entries')[0].props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(el())
  assert.equal(viewCalls.length, 3)
  assert.deepEqual(viewCalls[2], { regenerate: true }, 'Retry must preserve regenerate: true even after switching tabs')

  // 2. While Retry #3 is in flight, pin entry1 -> commits pinnedView and invalidates Retry #3.
  const pinBtn = findButtons(tree).find(b => b.props?.['aria-label'] === 'Pin')
  assert.ok(pinBtn, 'expected Pin button in Entries view')
  pinBtn.props.onClick()
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 0, 'successful pin commits fresh view and clears error')
  assert.ok(findButtons(tree).find(b => b.props?.['aria-label'] === 'Unpin'), 'entry should now be pinned')

  // Late Retry #3 resolves with stale unpinned view: must be ignored!
  resolveLateRetry(initialView)
  await tick()
  tree = rt.render(el())
  assert.ok(findButtons(tree).find(b => b.props?.['aria-label'] === 'Unpin'), 'late retry response must not overwrite newer pinned mutation')
  rt.cleanup()
})

test('RecoverableError swallows rejecting async onRetry without unhandledRejection and clears busy state', async (t) => {
  const rt = createRuntime()
  const { RecoverableError } = await loadModules(rt.react)
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => {
    process.off('unhandledRejection', onUnhandled)
    rt.cleanup()
  })

  let rejectRetry
  let calls = 0
  const el = () => rt.react.createElement(RecoverableError, {
    message: 'Request failed',
    onRetry: () => {
      calls += 1
      return new Promise((_, reject) => { rejectRetry = reject })
    },
  })

  let tree = rt.render(el())
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(el())
  assert.equal(calls, 1)
  assert.equal(findButtons(tree, 'Retrying…')[0].props.disabled, true)

  rejectRetry(new Error('retry boom'))
  await tick()
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = rt.render(el())
  assert.equal(unhandled.length, 0, 'rejecting async onRetry must not emit unhandledRejection')
  assert.equal(findButtons(tree, 'Retry')[0].props.disabled, false, 'busy state must clear after rejection')
})

test('History preserves existing rows with compact RecoverableError on Load more failure and replays failed cursor on Retry', async () => {
  const rt = createRuntime()
  const { History } = await loadModules(rt.react)
  const now = Date.parse('2026-12-26T00:00:00Z')
  const rowA = { id: 'a', time: '2026-12-25T23:59:00Z', by: 'user', kind: 'add', text: 'Fact A', restored: false }
  const rowB = { id: 'b', time: '2026-12-25T23:58:00Z', by: 'user', kind: 'add', text: 'Fact B', restored: false }
  const rowC = { id: 'c', time: '2026-12-25T23:57:00Z', by: 'user', kind: 'add', text: 'Fact C', restored: false }

  const calls = []
  let resolveRetryPage
  const actions = {
    memoryHistory: (_id, before) => {
      calls.push(before)
      if (calls.length === 1) return Promise.resolve({ rows: [rowA, rowB], more: 'c2' })
      if (calls.length === 2) return Promise.reject(new Error('Page read failed'))
      if (calls.length === 3) return new Promise(resolve => { resolveRetryPage = resolve })
      if (calls.length === 4) return Promise.reject(new Error('Undo reload failed'))
      return Promise.resolve({ rows: [{ ...rowA, restored: true }, rowB], more: 'c2' })
    },
  }
  const el = () => rt.react.createElement(History, {
    owner: { id: 'b1', name: 'Bot' },
    actions,
    undo: async () => true,
    now,
  })

  // 1. Initial load succeeds with first page.
  rt.render(el())
  await tick()
  let tree = rt.render(el())
  assert.deepEqual(calls, [undefined])
  assert.ok(collectText(tree).includes('Fact A'))
  assert.ok(collectText(tree).includes('Fact B'))
  assert.ok(findButtons(tree, 'Load more')[0])

  // 2. Load more fails: existing rows and Load more stay visible alongside compact RecoverableError banner.
  findButtons(tree, 'Load more')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.deepEqual(calls, [undefined, 'c2'])
  const alerts = findAlerts(tree)
  assert.equal(alerts.length, 1)
  assert.ok(String(alerts[0].props.className).includes('bt-rec-err-inline'), 'pagination failure should render compact RecoverableError banner')
  assert.ok(collectText(tree).includes('Page read failed'))
  assert.ok(collectText(tree).includes('Fact A'), 'existing rows must remain visible after Load more failure')
  assert.ok(collectText(tree).includes('Fact B'))
  assert.equal(findButtons(tree, 'Load more')[0]?.props.disabled, false)

  // 3. Clicking Retry replays the failed cursor ('c2'), disabling Load more and deduplicating while in flight.
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(el())
  assert.deepEqual(calls, [undefined, 'c2', 'c2'])
  assert.equal(findButtons(tree, 'Retrying…')[0]?.props.disabled, true)
  assert.equal(findButtons(tree, 'Load more')[0]?.props.disabled, true)
  findButtons(tree, 'Load more')[0].props.onClick()
  assert.equal(calls.length, 3, 'Load more click during Retry must not duplicate pagination request')

  // 4. Pagination retry succeeds: clears banner and appends rowC.
  resolveRetryPage({ rows: [rowC], more: 'c3' })
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 0)
  assert.ok(collectText(tree).includes('Fact A'))
  assert.ok(collectText(tree).includes('Fact B'))
  assert.ok(collectText(tree).includes('Fact C'))
  assert.equal(findButtons(tree, 'Load more')[0]?.props.disabled, false)

  // 5. Undo reload failure also preserves rows in compact banner, marks undone row restored, and Retry replays first-page reload (undefined).
  assert.equal(findButtons(tree, 'Undo').length, 3)
  findButtons(tree, 'Undo')[0].props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Undo')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.deepEqual(calls, [undefined, 'c2', 'c2', undefined])
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(String(findAlerts(tree)[0].props.className).includes('bt-rec-err-inline'))
  assert.ok(collectText(tree).includes('Undo reload failed'))
  assert.ok(collectText(tree).includes('Fact A'))
  assert.equal(findButtons(tree, 'Undo').length, 2, 'undone row must immediately show Undone instead of an enabled Undo button when reload fails')
  assert.ok(collectText(tree).includes('Undone'))

  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.deepEqual(calls, [undefined, 'c2', 'c2', undefined, undefined])
  assert.equal(findAlerts(tree).length, 0)
  rt.cleanup()
})

test('RecoverableError logs synchronous onRetry throw without getting stuck in Retrying…', async () => {
  const rt = createRuntime()
  const { RecoverableError, consoleErrors } = await loadModules(rt.react)
  const boom = new Error('sync boom')
  const el = () => rt.react.createElement(RecoverableError, {
    message: 'Load failed',
    onRetry: () => { throw boom },
  })
  let tree = rt.render(el())
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = rt.render(el())
  assert.equal(consoleErrors.length, 1, 'synchronous onRetry throw must be logged with console.error')
  assert.equal(consoleErrors[0][1], boom)
  assert.equal(findButtons(tree, 'Retry')[0]?.props.disabled, false, 'button must not stay stuck in Retrying…')
  rt.cleanup()
})

test('UsagePage resets RecoverableError across tab switches, hides retry hint when hidden, and shows compact Retry on loaded-view refresh failure', async () => {
  const rt = createRuntime()
  const { UsagePage, setVisibilityState } = await loadModules(rt.react)
  let calls = 0
  let resolveAbandoned
  let rejectSecond
  const loadedView = {
    now: '2026-12-19 10',
    firstHour: '2026-12-19 09',
    rows: [['2026-12-19 09', 0, 0, 0, 1000, 0, 0, 500, 2]],
    owners: [{ key: 'b1', kind: 'bot', name: 'Bot' }],
    models: [{ key: 'm1', model: 'gpt-5', provider: 'openai', name: 'GPT-5' }],
    kinds: ['chat'],
    scanning: false,
  }
  const actions = {
    usage: () => {
      calls += 1
      if (calls === 1) return Promise.reject(new Error('Initial usage failure'))
      if (calls === 2) return Promise.reject(new Error('Visible retry failed'))
      if (calls === 3) return new Promise(resolve => { resolveAbandoned = resolve })
      if (calls === 4) return new Promise((_, reject) => { rejectSecond = reject })
      if (calls === 5) return Promise.resolve(loadedView)
      if (calls === 6) return Promise.reject(new Error('Range refresh failed'))
      return Promise.resolve(loadedView)
    },
    openSettings() {},
  }
  const renderUsage = (active = true) => rt.render(rt.react.createElement(UsagePage, {
    actions,
    roster: { bots: [], rooms: [], byId: {} },
    active,
  }))

  // 1. Initial load fails -> RecoverableError mounted with visible hint.
  renderUsage(true)
  await tick()
  let tree = renderUsage(true)
  assert.equal(calls, 1)
  assert.ok(collectText(tree).includes('Retrying automatically every 10 seconds.'))

  // Hiding the tab omits the 10-second automatic retry hint while scheduling is paused.
  setVisibilityState('hidden')
  tree = renderUsage(true)
  assert.ok(!collectText(tree).includes('Retrying automatically every 10 seconds.'), 'hidden tab must not claim automatic 10s retries')
  setVisibilityState('visible')
  await tick()
  tree = renderUsage(true)
  assert.equal(calls, 2)
  assert.ok(collectText(tree).includes('Retrying automatically every 10 seconds.'))

  // 2. Click Retry manually (#3, pending) so RecoverableError sets internal busy=true/inFlight=true,
  // then switch to another Settings tab (active=false) and back (active=true) while #3 is still pending.
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = renderUsage(true)
  assert.equal(calls, 3)
  assert.equal(findButtons(tree, 'Retrying…')[0]?.props.disabled, true)

  renderUsage(false)
  tree = renderUsage(false)
  renderUsage(true)
  tree = renderUsage(true)
  assert.equal(calls, 4, 'returning to Usage tab starts fresh load in effect #2')
  assert.equal(findButtons(tree, 'Retrying…')[0]?.props.disabled, true, 'automatic reload on returning to failed Usage tab must show Retrying…')

  // Effect #2 (#4) fails quickly while #3 is still abandoned/pending -> Retry button must immediately re-enable.
  rejectSecond(new Error('Second attempt failed'))
  await tick()
  tree = renderUsage(true)
  assert.ok(collectText(tree).includes('Second attempt failed'))
  assert.equal(findButtons(tree, 'Retry')[0]?.props.disabled, false, 'Retry button must not stay stuck waiting on abandoned earlier request')

  // Settle abandoned request #3 late to confirm it is ignored.
  resolveAbandoned(loadedView)
  await tick()

  // 3. Manual Retry succeeds (#5 -> loadedView), then switching time range fails (#6) -> compact RecoverableError with Retry.
  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = renderUsage(true)
  assert.equal(calls, 5)
  assert.equal(findAlerts(tree).length, 0)

  const monthBtn = findButtons(tree, '30 days')[0]
  assert.ok(monthBtn, 'expected 30 days range tab button')
  monthBtn.props.onClick()
  renderUsage(true)
  await tick()
  tree = renderUsage(true)
  assert.equal(calls, 6)
  const alerts = findAlerts(tree)
  assert.equal(alerts.length, 1)
  assert.ok(String(alerts[0].props.className).includes('bt-rec-err-inline'), 'loaded-view refresh failure should render compact RecoverableError')
  assert.ok(collectText(tree).includes('Range refresh failed'))

  // Clicking Retry on the compact banner succeeds (#7) and clears the banner.
  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = renderUsage(true)
  assert.equal(calls, 7)
  assert.equal(findAlerts(tree).length, 0)
  rt.cleanup()
})

test('MemoryDialog passes retrying to RecoverableError while an external regenerate reload is in flight', async () => {
  const rt = createRuntime()
  const { MemoryDialog } = await loadModules(rt.react)
  let calls = 0
  let resolveRegen
  const baseView = {
    entries: [{ id: 'e1', text: 'Prefers concise answers', pinned: false, always: false, group: 'prefs' }],
    summary: { text: 'Initial summary', at: Date.now() },
    fresh: true,
    summarizing: false,
  }
  const actions = {
    memoryView: () => {
      calls += 1
      if (calls === 1) return Promise.resolve(baseView)
      if (calls === 2) return Promise.reject(new Error('Regenerate failed'))
      return new Promise(resolve => { resolveRegen = resolve })
    },
    closeMemory() {},
  }
  const el = () => rt.react.createElement(MemoryDialog, {
    owner: { id: 'bot-mem-retrying', name: 'Helper' },
    actions,
  })
  rt.render(el())
  await tick()
  let tree = rt.render(el())
  assert.equal(calls, 1)

  // Open menu and click Regenerate summary -> fails (#2) -> compact RecoverableError appears.
  const menuBtn = findButtons(tree).find(b => b.props['aria-label'] === 'Memory options')
  menuBtn.props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Regenerate summary')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.equal(calls, 2)
  assert.equal(findButtons(tree, 'Retry')[0]?.props.disabled, false)

  // Trigger external reload via Regenerate summary (#3 pending) -> Retry button immediately shows disabled Retrying….
  const menuBtn2 = findButtons(tree).find(b => b.props['aria-label'] === 'Memory options')
  menuBtn2.props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Regenerate summary')[0].props.onClick()
  tree = rt.render(el())
  assert.equal(calls, 3)
  assert.equal(findButtons(tree, 'Retrying…')[0]?.props.disabled, true, 'RecoverableError must reflect external load retrying state')

  resolveRegen(baseView)
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 0)
  rt.cleanup()
})

test('History preserves unresolved first-page reload error when Load more succeeds', async () => {
  const rt = createRuntime()
  const { History } = await loadModules(rt.react)
  const calls = []
  let firstPageFail = true
  const actions = {
    memoryHistory: (_id, before) => {
      calls.push(before)
      if (calls.length === 1) {
        return Promise.resolve({
          rows: [{ id: 'r1', time: '2026-12-25T23:59:00Z', by: 'user', kind: 'add', text: 'Fact 1', restored: false }],
          more: 'c2',
        })
      }
      if (before === undefined && firstPageFail) {
        firstPageFail = false
        return Promise.reject(new Error('First-page refresh failed'))
      }
      if (before === 'c2') {
        return Promise.resolve({
          rows: [{ id: 'r2', time: '2026-12-25T23:58:00Z', by: 'user', kind: 'add', text: 'Fact 2', restored: false }],
          more: null,
        })
      }
      return Promise.resolve({
        rows: [
          { id: 'r3', time: '2026-12-25T23:59:30Z', by: 'user', kind: 'undo', text: 'Undo record', restored: false },
          { id: 'r1', time: '2026-12-25T23:59:00Z', by: 'user', kind: 'add', text: 'Fact 1', restored: true },
        ],
        more: 'c2',
      })
    },
  }
  const el = () => rt.react.createElement(History, {
    owner: { id: 'bot-hist-keep-err' },
    actions,
    undo: () => Promise.resolve(true),
    now: Date.now(),
  })
  rt.render(el())
  await tick()
  let tree = rt.render(el())

  // Undo row -> reload fails (failedBefore = undefined).
  findButtons(tree, 'Undo')[0].props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Undo')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.equal(findAlerts(tree).length, 1)
  assert.ok(collectText(tree).includes('First-page refresh failed'))

  // Click Load more -> succeeds and appends Fact 2, but MUST NOT clear the unresolved first-page refresh error.
  findButtons(tree, 'Load more')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.ok(collectText(tree).includes('Fact 2'))
  assert.equal(findAlerts(tree).length, 1, 'successful Load more must not clear unresolved first-page reload error')
  assert.ok(collectText(tree).includes('First-page refresh failed'))

  // Clicking Retry still replays first-page reload (before === undefined) and clears the error.
  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = rt.render(el())
  assert.deepEqual(calls, [undefined, undefined, 'c2', undefined])
  assert.equal(findAlerts(tree).length, 0)
  assert.ok(collectText(tree).includes('Undo record'))
  rt.cleanup()
})

test('ProvidersPage and ProviderEditor release in-flight lock after synchronous action throw', async () => {
  const rt = createRuntime()
  const { ProvidersPage } = await loadModules(rt.react)
  let listCalls = 0
  const listActions = {
    providers: () => {
      listCalls += 1
      if (listCalls === 1) throw new Error('Sync providers bridge failure')
      return Promise.resolve({ available: true, providers: [], addable: [], protocols: [] })
    },
    openSettings() {},
  }
  const listEl = () => rt.react.createElement(ProvidersPage, {
    actions: listActions,
    roster: { bots: [], rooms: [], byId: {} },
    Section: ({ children }) => rt.react.createElement('section', null, children),
  })
  rt.render(listEl())
  await tick()
  let tree = rt.render(listEl())
  assert.equal(listCalls, 1)
  assert.ok(collectText(tree).includes('Sync providers bridge failure'))

  // Retry must not be blocked by a leaked inFlight lock.
  findButtons(tree, 'Retry')[0].props.onClick()
  await tick()
  tree = rt.render(listEl())
  assert.equal(listCalls, 2)
  assert.equal(findAlerts(tree).length, 0)
  rt.cleanup()

  // Same check for ProviderEditor when actions.providerDetail throws synchronously.
  const rt2 = createRuntime()
  const mod2 = await loadModules(rt2.react)
  let detailCalls = 0
  const detailActions = {
    providerDetail: () => {
      detailCalls += 1
      if (detailCalls === 1) throw new Error('Sync detail bridge failure')
      return Promise.resolve({
        id: 'openai',
        name: 'OpenAI',
        isNew: false,
        writable: true,
        fields: ['displayName'],
        displayName: { value: 'OpenAI' },
        key: { configured: true, writable: true, masked: 'sk-***' },
        models: { served: [] },
      })
    },
    openSettings() {},
  }
  const editorEl = () => rt2.react.createElement(mod2.ProviderPage, {
    route: 'provider:openai',
    actions: detailActions,
    roster: { bots: [], rooms: [], byId: {} },
  })
  rt2.render(editorEl())
  await tick()
  let editorTree = rt2.render(editorEl())
  assert.equal(detailCalls, 1)
  assert.ok(collectText(editorTree).includes('Sync detail bridge failure'))
  findButtons(editorTree, 'Retry')[0].props.onClick()
  await tick()
  editorTree = rt2.render(editorEl())
  assert.equal(detailCalls, 2)
  assert.equal(findAlerts(editorTree).length, 0)
  rt2.cleanup()
})

test('PageBoundary surfaces unsent-content warning when Reload window is blocked without a confirm host', async () => {
  const rt = createRuntime()
  const { PageBoundary, registerReloadGuard } = await loadModules(rt.react)
  const unregister = registerReloadGuard(() => 'attachments')
  try {
    function Broken() { throw new Error('boom') }
    const el = () => rt.react.createElement(PageBoundary, { reset: 'models' }, rt.react.createElement(Broken))
    let tree = rt.render(el())
    assert.ok(collectText(tree).includes('This page could not be shown.'))
    findButtons(tree, 'Reload window')[0].props.onClick()
    tree = rt.render(el())
    assert.ok(
      collectText(tree).includes('Unsent attachments will be removed.'),
      'blocked reload without confirm host must surface warning message in RecoverableError',
    )
  } finally {
    unregister()
    rt.cleanup()
  }
})

test('UsagePage resets retrying state when switching queryKey mid-retry while tab becomes hidden', async () => {
  const rt = createRuntime()
  const { UsagePage, setVisibilityState } = await loadModules(rt.react)
  let calls = 0
  let resolveRetry
  const actions = {
    usage: () => {
      calls += 1
      if (calls === 1) return Promise.reject(new Error('7d failed'))
      if (calls === 2) return new Promise(resolve => { resolveRetry = resolve })
      return Promise.reject(new Error('30d failed'))
    },
    openSettings() {},
  }
  const renderUsage = (focusId = '') => rt.render(rt.react.createElement(UsagePage, {
    actions,
    roster: { bots: [], rooms: [], byId: {} },
    focusId,
    active: true,
  }))
  renderUsage('')
  await tick()
  let tree = renderUsage('')
  assert.equal(calls, 1)

  // Start retry (#2 pending) -> retrying=true.
  findButtons(tree, 'Retry')[0].props.onClick()
  tree = renderUsage('')
  assert.equal(calls, 2)
  assert.equal(findButtons(tree, 'Retrying…')[0]?.props.disabled, true)

  // Hide tab and switch focusId (queryKey) before #2 settles -> new effect does not fetch while hidden,
  // and retrying must be reset to false rather than lingering true.
  setVisibilityState('hidden')
  renderUsage('bot-b')
  tree = renderUsage('bot-b')
  assert.equal(calls, 2, 'hidden tab must not start load immediately')
  // When tab becomes visible again and new query fails (#3), Retry button must be enabled.
  setVisibilityState('visible')
  await tick()
  tree = renderUsage('bot-b')
  assert.equal(calls, 3)
  assert.equal(findButtons(tree, 'Retry')[0]?.props.disabled, false)
  resolveRetry({
    now: '2026-12-19 10',
    firstHour: '2026-12-19 09',
    rows: [],
    owners: [],
    models: [],
    kinds: [],
    scanning: false,
  })
  await tick()
  rt.cleanup()
})


