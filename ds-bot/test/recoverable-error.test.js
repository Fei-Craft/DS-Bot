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
  runInNewContext(result.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === 'react') return react
      if (id === 'react-dom') return { createPortal: children => children }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return uiPrimitivesStub
      throw new Error(`unexpected require: ${id}`)
    },
    console: { ...console, error() {} },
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
    document: {
      visibilityState: 'visible',
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    },
    DSH: dshStub,
  })
  return {
    ...mod.exports,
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
  //    and clears that inline loadError when saving or discarding edits.
  let chatgptReloadCalls = 0
  let savedDetail = {
    id: 'openai-chatgpt',
    name: 'ChatGPT Plan',
    auth: 'chatgpt',
    revision: 1,
    writable: true,
    fields: ['displayName', 'baseURL'],
    displayName: { value: 'ChatGPT Plan' },
    baseURL: { value: 'https://chatgpt.com/backend-api' },
    models: { served: [], user: [] },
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
        displayName: { value: patch.displayName ?? savedDetail.displayName.value },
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
  const findInput = (node, label) => {
    let found = null
    walk(node, (n) => {
      if (!found && n.type === 'input' && n.props?.['aria-label'] === label) found = n
    })
    return found
  }
  const nameInput = findInput(tree, 'Name')
  assert.ok(nameInput)
  nameInput.props.onChange({ target: { value: 'My Unsaved Draft' } })
  tree = rt.render(elDraft())
  assert.equal(findInput(tree, 'Name')?.props.value, 'My Unsaved Draft')

  // Trigger a background reload failure via ChatGPTSettings sign-in -> apply -> load(false).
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
  assert.equal(findInput(tree, 'Name')?.props.value, 'My Unsaved Draft', 'unsaved draft must stay visible')

  // Saving the edited draft adopts the fresh detail and clears loadError.
  const saveBtn = findButtons(tree, 'Save')[0]
  assert.ok(saveBtn, 'expected Save button')
  saveBtn.props.onClick()
  await tick()
  tree = rt.render(elDraft())
  assert.equal(findAlerts(tree).length, 0, 'saving successfully must clear compact loadError')

  // Trigger another background reload failure, edit Name, then Discard -> clears loadError too.
  findButtons(tree, 'Sign in with ChatGPT')[0].props.onClick()
  await tick()
  await tick()
  tree = rt.render(elDraft())
  assert.equal(findAlerts(tree).length, 1)
  findInput(tree, 'Name').props.onChange({ target: { value: 'Temporary Edit' } })
  tree = rt.render(elDraft())
  const discardBtn = findButtons(tree, 'Discard')[0]
  assert.ok(discardBtn, 'expected Discard button')
  discardBtn.props.onClick()
  tree = rt.render(elDraft())
  assert.equal(findAlerts(tree).length, 0, 'discarding edits must clear compact loadError')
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
  // Clicking the stale Retry handler before re-render attaches to the in-flight promise without duplicating the request.
  usageRetryBefore.props.onClick()
  assert.equal(usageCalls, 2)
  tree = rt.render(elUsage())
  const usageBusyBtn = findButtons(tree, 'Retrying…')[0]
  assert.ok(usageBusyBtn, 'UsagePage should show Retrying… while automatic retry is in flight')
  assert.equal(usageBusyBtn.props.disabled, true)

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

  // While reload #1 is still in flight, confirm undo on row B (two clicks).
  tree = rt.render(el())
  findButtons(tree, 'Undo')[1].props.onClick()
  tree = rt.render(el())
  findButtons(tree, 'Undo')[1].props.onClick()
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
