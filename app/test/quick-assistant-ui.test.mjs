// Real contract tests for the Quick Assistant renderer (`app/ui/src/quick-assistant.js`):
// - Real `useAnchoredMenu` + `PopoverMenu` + `useEscape` contract (no mocked hook returns)
// - Real DSH `SessionLog` frames (`applyFrame` -> `extractQuickTurns`)
// - Real `api/bot/feed` SSE event names (`revision`, `live`, `hello`)
// - Privacy Bot non-persistence + content protection + badge
// - Live theme sync (`paintMode` + `setTheme`)
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { QuickAssistantApp, extractQuickTurns } from './ui/src/quick-assistant.js'
      export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{
    name: 'qa-ui-test-resolve',
    setup(b) {
      b.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }))
    },
  }],
})

function createHarness() {
  const winListeners = new Map()
  const docCaptureListeners = new Map()
  const docBubbleListeners = new Map()
  const storage = new Map()
  let active = null

  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) },
  })

  const reactStub = {
    createElement,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    Component: class {},
    createContext: v => ({ Provider: ({ children }) => children, _v: v }),
    useContext: c => c?._v,
    useState: (init) => {
      const owner = active
      const slot = owner.cursor++
      if (!(slot in owner.states)) owner.states[slot] = typeof init === 'function' ? init() : init
      const set = (next) => {
        owner.states[slot] = typeof next === 'function' ? next(owner.states[slot]) : next
      }
      return [owner.states[slot], set]
    },
    useRef: (init) => {
      const slot = active.cursor++
      if (!(slot in active.refs)) active.refs[slot] = { current: init }
      return active.refs[slot]
    },
    useMemo: (fn, deps) => {
      const slot = active.cursor++
      const prev = active.memos[slot]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        const value = fn()
        active.memos[slot] = { deps, value }
        return value
      }
      return prev.value
    },
    useCallback: (fn, deps) => reactStub.useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const slot = active.cursor++
      const prev = active.effects[slot]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        if (typeof prev?.cleanup === 'function') prev.cleanup()
        const cleanup = fn()
        active.effects[slot] = { deps, cleanup }
      }
    },
    useLayoutEffect: (fn, deps) => reactStub.useEffect(fn, deps),
  }

  const reactDomStub = {
    createPortal: (children) => ({ type: 'portal', props: { children: [children].flat(Infinity) } }),
  }

  const addMap = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(fn)
  }
  const delMap = (map, type, fn) => { map.get(type)?.delete(fn) }

  const makeEl = () => ({
    getBoundingClientRect: () => ({ left: 16, right: 160, top: 10, bottom: 40, width: 144, height: 30 }),
    focus: () => {},
    contains: () => false,
    setAttribute: () => {},
    removeAttribute: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    scrollHeight: 200,
    clientHeight: 200,
    scrollTop: 0,
    children: [],
  })

  const headChildren = []
  const documentStub = {
    head: {
      appendChild: (el) => { headChildren.push(el); return el },
      children: headChildren,
    },
    createElement: (tag) => {
      const attrs = new Map()
      const el = {
        tagName: String(tag).toUpperCase(),
        textContent: '',
        dataset: {},
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) ?? null,
        remove: () => {
          const idx = headChildren.indexOf(el)
          if (idx >= 0) headChildren.splice(idx, 1)
        },
      }
      return el
    },
    body: {
      dataset: {},
      style: { setProperty: () => {} },
      toggleAttribute: () => {},
    },
    documentElement: {
      dataset: {},
      clientHeight: 460,
      clientWidth: 640,
      style: { setProperty: () => {} },
    },
    addEventListener: (type, fn, capture) => addMap(capture ? docCaptureListeners : docBubbleListeners, type, fn),
    removeEventListener: (type, fn, capture) => delMap(capture ? docCaptureListeners : docBubbleListeners, type, fn),
    querySelectorAll: () => [],
  }

  const windowStub = {
    innerWidth: 640,
    innerHeight: 460,
    navigator: { platform: 'MacIntel', userAgent: '' },
    document: documentStub,
    addEventListener: (type, fn) => addMap(winListeners, type, fn),
    removeEventListener: (type, fn) => delMap(winListeners, type, fn),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)) },
      removeItem: k => { storage.delete(k) },
    },
  }

  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === 'react') return reactStub
      if (id === 'react-dom') return reactDomStub
      if (id === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          MarkdownText: ({ text }) => createElement('div', { className: 'bt-md' }, text),
          writeClipboard: async () => true,
        }
      }
      throw new Error(`unexpected require(${id})`)
    },
    window: windowStub,
    document: documentStub,
    navigator: windowStub.navigator,
    localStorage: windowStub.localStorage,
    matchMedia: windowStub.matchMedia,
    requestAnimationFrame: windowStub.requestAnimationFrame,
    cancelAnimationFrame: windowStub.cancelAnimationFrame,
    HTMLElement: class {},
    Element: class {},
    setTimeout,
    clearTimeout,
    console,
  })

  const mount = (Component, props) => {
    const inst = { states: {}, refs: {}, memos: {}, effects: {}, cursor: 0 }
    const childInsts = new Map()
    const expand = (node, path = '0') => {
      if (node === null || node === undefined || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map((c, i) => expand(c, `${path}.${i}`))
      if (typeof node.type === 'function') {
        let sub = childInsts.get(path)
        if (!sub) {
          sub = { states: {}, refs: {}, memos: {}, effects: {}, cursor: 0 }
          childInsts.set(path, sub)
        }
        const prev = active
        active = sub
        sub.cursor = 0
        try {
          const rendered = node.type(node.props ?? {})
          return expand(rendered, `${path}>`)
        } finally {
          active = prev
        }
      }
      if (node.props?.ref && typeof node.props.ref === 'object' && node.props.ref.current === null) {
        node.props.ref.current = makeEl()
      }
      const kids = node.props?.children
      if (kids !== undefined) {
        return { ...node, props: { ...node.props, children: expand(kids, `${path}.c`) } }
      }
      return node
    }
    const render = (nextProps = props) => {
      props = nextProps
      const prev = active
      active = inst
      inst.cursor = 0
      try {
        return expand(Component(props), 'root')
      } finally {
        active = prev
      }
    }
    const unmount = () => {
      for (const rec of [inst, ...childInsts.values()]) {
        for (const eff of Object.values(rec.effects)) {
          if (typeof eff?.cleanup === 'function') eff.cleanup()
        }
      }
    }
    return { render, unmount }
  }

  const dispatchKey = (key) => {
    const event = {
      key,
      defaultPrevented: false,
      isComposing: false,
      keyCode: key === 'Escape' ? 27 : 0,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() {},
    }
    for (const fn of [...(docCaptureListeners.get('keydown') ?? [])]) fn(event)
    if (!event.defaultPrevented) {
      for (const fn of [...(docBubbleListeners.get('keydown') ?? [])]) fn(event)
    }
    if (!event.defaultPrevented) {
      for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(event)
    }
    return event
  }

  return { mod: mod.exports, mount, dispatchKey, storage, headChildren }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children) findAll(node.props.children, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

describe('Quick Assistant renderer real contracts', () => {
  test('extractQuickTurns parses real DSH SessionLog frames without dropping settled replies or leaking non-user/tool-call text', () => {
    const { mod } = createHarness()
    let log = mod.emptyLog()

    // 1. Real user message + compaction/system message (must be filtered out)
    log = mod.applyFrame(log, {
      type: 'snapshot',
      header: { id: 'sess-main-1' },
      cursor: 3,
      records: [
        {
          event: {
            seq: 1,
            type: 'user/message',
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'Summarize today\'s release' }],
            },
          },
        },
        {
          event: {
            seq: 2,
            type: 'user/message',
            data: {
              source: { kind: 'compaction' },
              content: [{ type: 'text', text: 'Compaction checkpoint summary' }],
            },
          },
        },
        {
          event: {
            seq: 3,
            type: 'assistant/message',
            data: {
              turn: 1,
              message: {
                role: 'assistant',
                content: [
                  { type: 'text', text: 'Release v0.4.15 is ready.</DSML invoke>' },
                ],
              },
            },
          },
        },
      ],
    }).log

    const settledTurns = mod.extractQuickTurns(log)
    assert.equal(settledTurns.length, 2)
    assert.equal(settledTurns[0].role, 'user')
    assert.equal(settledTurns[0].text, 'Summarize today\'s release')
    assert.equal(settledTurns[1].role, 'assistant')
    assert.equal(settledTurns[1].text, 'Release v0.4.15 is ready.')

    // 2. Streaming attempt settles into a real committed assistant/message frame (must NOT disappear)
    log = mod.applyFrame(log, {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'att-1', revision: 1, turn: 2, step: 1, startedAfterSeq: 3 },
    }).log
    log = mod.applyFrame(log, {
      type: 'assistant-stream',
      frame: { type: 'chunk', attemptId: 'att-1', revision: 2, index: 0, time: 100, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    }).log
    log = mod.applyFrame(log, {
      type: 'assistant-stream',
      frame: { type: 'chunk', attemptId: 'att-1', revision: 3, index: 1, time: 110, chunk: { type: 'text-delta', index: 0, text: 'Streaming answer...' } },
    }).log
    const duringStream = mod.extractQuickTurns(log)
    assert.equal(duringStream.at(-1).streaming, true)
    assert.equal(duringStream.at(-1).text, 'Streaming answer...')

    log = mod.applyFrame(log, {
      type: 'event',
      event: {
        seq: 4,
        type: 'assistant/message',
        data: {
          turn: 2,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Streaming answer... done!' }],
          },
        },
      },
    }).log
    const afterSettle = mod.extractQuickTurns(log)
    assert.equal(afterSettle.length, 3)
    assert.equal(afterSettle[2].role, 'assistant')
    assert.equal(afterSettle[2].text, 'Streaming answer... done!')
    assert.equal(afterSettle[2].streaming, undefined)
  })

  test('QuickAssistantApp honours real useAnchoredMenu/useEscape, real openFeed events, privacy Bot protection, and theme sync', async () => {
    const { mod, mount, dispatchKey, storage } = createHarness()

    let stateCalls = 0
    let currentRoster = {
      mainBotId: 'bot-main',
      prefs: { appearance: { mode: 'dark' } },
      bots: [
        { id: 'bot-main', name: 'Main Bot', sessionId: 'sess-main-1' },
        { id: 'bot-secret', name: 'Vault Bot', sessionId: 'sess-secret-1', private: true },
      ],
    }
    let feedHandler = null
    let shownHandler = null
    let hiddenCount = 0
    const contentProtectionCalls = []
    const themeCalls = []
    const modeCalls = []

    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => { hiddenCount += 1 },
        setPinned: async p => ({ pinned: p }),
        setContentProtection: (enabled) => { contentProtectionCalls.push(enabled) },
        setTheme: (mode) => { themeCalls.push(mode) },
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: (fn) => { shownHandler = fn; return () => {} },
        onState: () => () => {},
      },
      globalShortcuts: {
        getState: async () => ({
          wayland: false,
          items: { 'quick-assistant': { binding: { code: 'Space', mod: false, ctrl: false, alt: true, shift: true }, registered: true } },
        }),
        onChange: () => () => {},
      },
    }

    const rpc = async (method) => {
      if (method === 'state') {
        stateCalls += 1
        return currentRoster
      }
      return true
    }
    const followFeed = (cb) => {
      feedHandler = cb
      return () => {}
    }
    const followSession = () => ({ close: () => {}, reopen: () => {} })

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc,
      followFeed,
      followSession,
      applyMode: (m) => { modeCalls.push(m) },
      feedDebounceMs: 0,
    })

    let tree = app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()

    assert.equal(stateCalls, 1)
    assert.equal(modeCalls.at(-1), 'dark')
    assert.equal(themeCalls.at(-1), 'dark')

    // 1. Real useAnchoredMenu contract: clicking Bot pill opens menu without throwing TypeError
    const pill = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]
    assert.ok(pill)
    assert.equal(pill.props['aria-expanded'], false)
    pill.props.onClick()
    tree = app.render()
    // Second render applies layout effect's setPlace -> isOpen === true
    tree = app.render()

    const pillOpen = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]
    assert.equal(pillOpen.props['aria-expanded'], true)
    const menuItems = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio')
    assert.equal(menuItems.length, 2)

    // 2. First Escape closes only the Bot menu (does NOT hide the floating window)
    dispatchKey('Escape')
    tree = app.render()
    assert.equal(hiddenCount, 0)
    const pillAfterEsc = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]
    assert.equal(pillAfterEsc.props['aria-expanded'], false)

    // 3. Second Escape hides the floating window
    dispatchKey('Escape')
    assert.equal(hiddenCount, 1)

    // 4. Selecting a private Bot shows Private badge, enables content protection, and does NOT persist to localStorage
    pillAfterEsc.props.onClick()
    tree = app.render()
    tree = app.render()
    const secretItem = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Vault Bot'))[0]
    assert.ok(secretItem)
    secretItem.props.onClick()
    tree = app.render()
    assert.equal(storage.get('ds-bot:quick-assistant-bot'), undefined)
    assert.equal(contentProtectionCalls.at(-1), true)
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Private/)

    // Re-opening unpinned resets away from private Bot back to Main Bot
    shownHandler?.({ pinned: false })
    tree = app.render()
    assert.equal(contentProtectionCalls.at(-1), false)
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Main Bot/)

    // 5. Real api/bot/feed SSE events (`revision` and `live`) reload state & sync light theme
    currentRoster = {
      ...currentRoster,
      prefs: { appearance: { mode: 'light' } },
      bots: [
        ...currentRoster.bots,
        { id: 'bot-new', name: 'Fresh Bot', sessionId: 'sess-new-1' },
      ],
    }
    feedHandler?.('revision', { rev: 2 })
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(stateCalls, 2)
    assert.equal(modeCalls.at(-1), 'light')
    assert.equal(themeCalls.at(-1), 'light')

    feedHandler?.('live', {})
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(stateCalls, 3)

    app.unmount()
  })

  test('switching Bots synchronously resets follow cursor and avoids rendering stale session turns, and send retries reuse requestId without fresh:true', async () => {
    const { mod, mount } = createHarness()

    const roster = {
      mainBotId: 'bot-main',
      bots: [
        { id: 'bot-main', name: 'Main Bot', sessionId: 'sess-main-1' },
        { id: 'bot-secret', name: 'Vault Bot', sessionId: 'sess-secret-1', private: true },
      ],
    }
    const followCalls = []
    const sendPayloads = []
    let failNextSend = true

    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => {},
        setPinned: async p => ({ pinned: p }),
        setContentProtection: () => {},
        setTheme: () => {},
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: () => () => {},
        onState: () => () => {},
      },
      globalShortcuts: {
        getState: async () => ({ wayland: false, items: {} }),
        onChange: () => () => {},
      },
    }

    const rpc = async (method, payload) => {
      if (method === 'state') return roster
      if (method === 'send') {
        sendPayloads.push(payload)
        if (failNextSend) {
          failNextSend = false
          throw new Error('DELIVERED_UNKNOWN')
        }
        return true
      }
      return true
    }

    const followSession = (opts, cb) => {
      const initialAfter = opts.after()
      followCalls.push({ sessionId: opts.sessionId, initialAfter, cb })
      return { close: () => {}, reopen: () => {} }
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc,
      followFeed: () => () => {},
      followSession,
      applyMode: () => {},
    })

    app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    let tree = app.render()

    assert.equal(followCalls.length, 1)
    assert.equal(followCalls[0].sessionId, 'sess-main-1')
    assert.equal(followCalls[0].initialAfter, -1)

    // Deliver a snapshot on sess-main-1 so logRef.current.cursor becomes 5
    followCalls[0].cb('frame', {
      type: 'snapshot',
      header: { id: 'sess-main-1' },
      cursor: 5,
      records: [
        {
          event: {
            seq: 5,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Main secret prompt' }] },
          },
        },
      ],
    })
    tree = app.render()
    assert.match(textOf(tree), /Main secret prompt/)

    // Switch to Vault Bot: openSessionFollow MUST see after() === -1 synchronously and NOT render Main Bot's turns
    const pill = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]
    pill.props.onClick()
    tree = app.render()
    tree = app.render()
    const secretItem = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Vault Bot'))[0]
    secretItem.props.onClick()
    tree = app.render()

    assert.equal(followCalls.length, 2)
    assert.equal(followCalls[1].sessionId, 'sess-secret-1')
    assert.equal(followCalls[1].initialAfter, -1)
    assert.doesNotMatch(textOf(tree), /Main secret prompt/)

    // Send a prompt -> first attempt fails with DELIVERED_UNKNOWN (has fresh: true);
    // retrying the restored draft reuses the exact same requestId and omits fresh: true.
    const textarea = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textarea.props.onChange({ target: { value: 'Check deployment status' } })
    tree = app.render()
    const sendBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0]
    sendBtn.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()

    assert.equal(sendPayloads.length, 1)
    assert.equal(sendPayloads[0].fresh, true)
    assert.ok(typeof sendPayloads[0].requestId === 'string' && sendPayloads[0].requestId.startsWith('qa-'))
    const firstRequestId = sendPayloads[0].requestId

    // Retry after editing draft and reverting back to the original prompt in the same session:
    // reuses the exact same requestId and omits fresh: true.
    const textareaEdit = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textareaEdit.props.onChange({ target: { value: 'Check deployment status now' } })
    tree = app.render()
    const textareaRevert = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textareaRevert.props.onChange({ target: { value: 'Check deployment status' } })
    tree = app.render()

    // Retry with restored draft
    const retryBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0]
    retryBtn.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()

    assert.equal(sendPayloads.length, 2)
    assert.equal(sendPayloads[1].requestId, firstRequestId)
    assert.equal('fresh' in sendPayloads[1], false)

    // Subsequent new message with the same text gets a new requestId with fresh: true
    const textarea2 = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textarea2.props.onChange({ target: { value: 'Check deployment status' } })
    tree = app.render()
    const sendBtn2 = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0]
    sendBtn2.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))

    assert.equal(sendPayloads.length, 3)
    assert.notEqual(sendPayloads[2].requestId, firstRequestId)
    assert.equal(sendPayloads[2].fresh, true)

    // Switching Bots clears any pending retry slot so re-sending the same text later is fresh
    failNextSend = true
    const textarea3 = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textarea3.props.onChange({ target: { value: '继续' } })
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(sendPayloads.length, 4)
    const failedContinueId = sendPayloads[3].requestId

    const pill2 = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]
    pill2.props.onClick()
    tree = app.render()
    tree = app.render()
    const mainItem = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Main Bot'))[0]
    mainItem.props.onClick()
    tree = app.render()
    const pill3 = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]
    pill3.props.onClick()
    tree = app.render()
    tree = app.render()
    const secretItem2 = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Vault Bot'))[0]
    secretItem2.props.onClick()
    tree = app.render()

    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sendPayloads.length, 5)
    assert.notEqual(sendPayloads[4].requestId, failedContinueId)
    assert.equal(sendPayloads[4].fresh, true)

    app.unmount()
  })

  test('footer hotkey hint is hidden when the global shortcut is not registered', async () => {
    const { mod, mount } = createHarness()
    let onChangeHandler = null
    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => {},
        setPinned: async p => ({ pinned: p }),
        setContentProtection: () => {},
        setTheme: () => {},
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: () => () => {},
        onState: () => () => {},
      },
      globalShortcuts: {
        getState: async () => ({
          wayland: false,
          items: {
            'quick-assistant': {
              binding: { code: 'Space', mod: false, ctrl: false, alt: true, shift: true },
              registered: false,
              error: 'os-conflict',
            },
          },
        }),
        onChange: (fn) => { onChangeHandler = fn; return () => {} },
      },
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc: async () => ({ mainBotId: 'bot-main', bots: [{ id: 'bot-main', name: 'Main Bot', sessionId: 'sess-1' }] }),
      followFeed: () => () => {},
      followSession: () => ({ close: () => {}, reopen: () => {} }),
      applyMode: () => {},
    })

    app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    let tree = app.render()
    const hintsUnregistered = findAll(tree, n => n.props?.className === 'bt-qa-hints')[0]
    assert.ok(hintsUnregistered)
    assert.doesNotMatch(textOf(hintsUnregistered), /to toggle/i)
    assert.match(textOf(hintsUnregistered), /Esc/i)

    // Once registered becomes true, the toggle hint appears.
    onChangeHandler?.({
      wayland: false,
      items: {
        'quick-assistant': {
          binding: { code: 'Space', mod: false, ctrl: false, alt: true, shift: true },
          registered: true,
          error: null,
        },
      },
    })
    tree = app.render()
    const hintsRegistered = findAll(tree, n => n.props?.className === 'bt-qa-hints')[0]
    assert.match(textOf(hintsRegistered), /to toggle/i)

    app.unmount()
  })

  test('handles followSession lost/error/bot-stale, guards saved private Bots, and mounts team theme CSS', async () => {
    const { mod, mount, storage, headChildren } = createHarness()
    // Pre-seed localStorage with a Bot that has since become private: true.
    storage.set('ds-bot:quick-assistant-bot', 'bot-formerly-public')

    const followHandles = []
    let followCb = null
    let followOpts = null
    let onStateHandler = null
    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => {},
        setPinned: async p => ({ pinned: p }),
        setContentProtection: () => {},
        setTheme: () => {},
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: () => () => {},
        onState: (fn) => { onStateHandler = fn; return () => {} },
      },
      globalShortcuts: {
        getState: async () => ({ wayland: false, items: {} }),
        onChange: () => () => {},
      },
    }

    const roster = {
      mainBotId: 'bot-main',
      prefs: {
        appearance: { mode: 'dark', theme: 'ocean', font: 'mono' },
        accent: '#0ea5e9',
      },
      bots: [
        { id: 'bot-main', name: 'Main Bot', sessionId: 'sess-main' },
        { id: 'bot-formerly-public', name: 'Now Private Bot', sessionId: 'sess-priv', private: true },
      ],
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc: async (method) => (method === 'state' ? roster : true),
      followFeed: () => () => {},
      followSession: (opts, cb) => {
        followOpts = opts
        followCb = cb
        const handle = { reopenCount: 0, closeCount: 0, reopen() { this.reopenCount += 1 }, close() { this.closeCount += 1 } }
        followHandles.push(handle)
        return handle
      },
      applyMode: () => {},
    })

    app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    let tree = app.render()

    // 1. Saved Bot that became private must NOT be auto-selected; falls back to Main Bot.
    const pill = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]
    assert.match(textOf(pill), /Main Bot/)
    assert.doesNotMatch(textOf(pill), /Now Private Bot/)

    // 2. Team theme/accent/font <style data-bt-qa-theme> is mounted in document.head.
    const styleEl = headChildren.find(el => el.dataset && 'btQaTheme' in el.dataset)
    assert.ok(styleEl)
    assert.match(styleEl.textContent, /--bt-/)

    // 3. Selecting private Bot explicitly works, and hiding unpinned via onState({ visible: false }) resets off it.
    pill.props.onClick()
    tree = app.render()
    tree = app.render()
    const privItem = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Now Private Bot'))[0]
    privItem.props.onClick()
    tree = app.render()
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Now Private Bot/)
    onStateHandler?.({ pinned: false, visible: false })
    tree = app.render()
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Main Bot/)

    // 4. 'lost' event renders Reconnecting status
    followCb('lost', {})
    tree = app.render()
    assert.match(textOf(tree), /Reconnecting/)

    // 5. 'error' with bot/stale triggers a one-time cursor-less reopen (after() === -1)
    followCb('frame', { type: 'snapshot', header: { id: 'sess-main' }, cursor: 9, records: [] })
    assert.equal(followOpts.after(), 9)
    const handle = followHandles.at(-1)
    followCb('error', { code: 'bot/stale', message: 'Stale cursor' })
    assert.equal(handle.reopenCount, 1)
    assert.equal(followOpts.after(), -1)

    // 6. Terminal 'error' clears writing/isGenerating and shows Reconnect button
    followCb('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1, startedAfterSeq: 9 },
    })
    tree = app.render()
    assert.equal(findAll(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-qa-stop')).length, 1)

    followCb('error', { code: 'bot/not-found', message: 'Session unavailable' })
    tree = app.render()
    assert.equal(findAll(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-qa-stop')).length, 0)
    assert.match(textOf(tree), /Session unavailable/)
    const reconnectBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-retry-btn')[0]
    assert.ok(reconnectBtn)
    reconnectBtn.props.onClick()
    assert.equal(handle.reopenCount, 2)

    app.unmount()
  })

  test('coalesces rapid feed refreshes, ignores out-of-order state responses, and clears stale retry state after intervening sends', async () => {
    const { mod, mount } = createHarness()

    const stateResolvers = []
    const sendPayloads = []
    let feedHandler = null
    const failTexts = new Set(['First prompt'])

    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => {},
        setPinned: async p => ({ pinned: p }),
        setContentProtection: () => {},
        setTheme: () => {},
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: () => () => {},
        onState: () => () => {},
      },
      globalShortcuts: {
        getState: async () => ({ wayland: false, items: {} }),
        onChange: () => () => {},
      },
    }

    const rpc = (method, payload) => {
      if (method === 'state') {
        return new Promise((resolve) => { stateResolvers.push(resolve) })
      }
      if (method === 'send') {
        sendPayloads.push(payload)
        if (failTexts.has(payload.text)) {
          failTexts.delete(payload.text)
          return Promise.reject(new Error('DELIVERED_UNKNOWN'))
        }
        return Promise.resolve(true)
      }
      return Promise.resolve(true)
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc,
      followFeed: (cb) => { feedHandler = cb; return () => {} },
      followSession: () => ({ close: () => {}, reopen: () => {} }),
      applyMode: () => {},
      feedDebounceMs: 30,
    })

    app.render()
    assert.equal(stateResolvers.length, 1)

    // Rapid revision + live events coalesce into a single debounced state request.
    feedHandler?.('revision', { rev: 2 })
    feedHandler?.('live', {})
    feedHandler?.('revision', { rev: 3 })
    assert.equal(stateResolvers.length, 1)
    await new Promise(resolve => setTimeout(resolve, 45))
    assert.equal(stateResolvers.length, 2)

    // Newer state response (#2) resolves first, then older stale response (#1) resolves later:
    // the stale response must NOT overwrite the newer roster.
    stateResolvers[1]({
      mainBotId: 'bot-main',
      bots: [{ id: 'bot-main', name: 'New Bot Name', sessionId: 'sess-main' }],
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    let tree = app.render()
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /New Bot Name/)

    stateResolvers[0]({
      mainBotId: 'bot-main',
      bots: [{ id: 'bot-main', name: 'Stale Bot Name', sessionId: 'sess-main' }],
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    tree = app.render()
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /New Bot Name/)

    // Send prompt A -> fails with DELIVERED_UNKNOWN (fresh: true).
    const textarea1 = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textarea1.props.onChange({ target: { value: 'First prompt' } })
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(sendPayloads.length, 1)
    assert.equal(sendPayloads[0].fresh, true)
    const firstId = sendPayloads[0].requestId

    // Send a different prompt B -> succeeds and clears prompt A's stale retry slot.
    const textarea2 = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textarea2.props.onChange({ target: { value: 'Second prompt' } })
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(sendPayloads.length, 2)
    assert.notEqual(sendPayloads[1].requestId, firstId)
    assert.equal(sendPayloads[1].fresh, true)

    // Sending prompt A again later is an intentional new send -> fresh requestId with fresh: true.
    const textarea3 = findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
    textarea3.props.onChange({ target: { value: 'First prompt' } })
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sendPayloads.length, 3)
    assert.notEqual(sendPayloads[2].requestId, firstId)
    assert.equal(sendPayloads[2].fresh, true)

    app.unmount()
  })

  test('applies Fei theme SERIF_REPLIES font stack to .bt-qa-prose when no custom uiFont is set', async () => {
    const { mod, mount, headChildren } = createHarness()
    let feedHandler = null
    let activeTheme = 'fei'
    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => {},
        setPinned: async p => ({ pinned: p }),
        setContentProtection: () => {},
        setTheme: () => {},
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: () => () => {},
        onState: () => () => {},
      },
      globalShortcuts: {
        getState: async () => ({ wayland: false, items: {} }),
        onChange: () => () => {},
      },
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc: async (method) => {
        if (method === 'state') {
          return {
            mainBotId: 'bot-main',
            prefs: { theme: activeTheme, appearance: {} },
            bots: [{ id: 'bot-main', name: 'Main Bot', sessionId: 'sess-main' }],
          }
        }
        return true
      },
      followFeed: (cb) => { feedHandler = cb; return () => {} },
      followSession: () => ({ reopen() {}, close() {} }),
      applyMode: () => {},
      feedDebounceMs: 0,
    })

    app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    app.render()

    const styleEl = headChildren.find(el => el.dataset && 'btQaTheme' in el.dataset)
    assert.ok(styleEl)
    assert.match(styleEl.textContent, /\.bt-qa-prose,\.bt-qa-prose \.bt-md,\.bt-qa-prose \.bt-md :is\(h1,h2,h3,h4,h5,h6,th,td\)\{font-family:var\(--bt-reply-font,"DS Bot Serif"/)

    // Switching to a non-serif theme removes the .bt-qa-prose serif rule.
    activeTheme = 'deepseek'
    feedHandler?.('hello', { resumed: false })
    await new Promise(resolve => setTimeout(resolve, 10))
    app.render()
    assert.doesNotMatch(styleEl.textContent, /\.bt-qa-prose,\.bt-qa-prose \.bt-md/)

    app.unmount()
  })

  test('clears pending retry state on window hide/show and when a delivered user/message arrives on the stream', async () => {
    const { mod, mount } = createHarness()
    let onStateCb = null
    let onShownCb = null
    let followCb = null
    const sendPayloads = []
    let failNext = false

    const bridge = {
      quickAssistant: {
        getState: async () => ({ pinned: false }),
        setPinned: async p => ({ pinned: p }),
        setContentProtection: () => {},
        setTheme: () => {},
        openInMain: () => {},
        hide: () => {},
        onShown: (cb) => { onShownCb = cb; return () => { onShownCb = null } },
        onState: (cb) => { onStateCb = cb; return () => { onStateCb = null } },
      },
      globalShortcuts: {
        getState: async () => ({ wayland: false, items: {} }),
        onChange: () => () => {},
      },
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc: async (method, payload) => {
        if (method === 'state') {
          return {
            mainBotId: 'bot-main',
            bots: [{ id: 'bot-main', name: 'Main Bot', sessionId: 'sess-main' }],
          }
        }
        if (method === 'send') {
          sendPayloads.push(payload)
          if (failNext) {
            failNext = false
            throw new Error('DELIVERED_UNKNOWN')
          }
          return true
        }
        return true
      },
      followFeed: () => () => {},
      followSession: (_opts, cb) => {
        followCb = cb
        return { reopen() {}, close() {} }
      },
      applyMode: () => {},
    })

    let tree = app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()

    // 1. Fail sending '继续', then hide & re-show the window -> next '继续' must be fresh.
    failNext = true
    findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
      .props.onChange({ target: { value: '继续' } })
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(sendPayloads.length, 1)
    const idBeforeHide = sendPayloads[0].requestId

    onStateCb?.({ visible: false, pinned: false })
    onShownCb?.({ pinned: false })
    tree = app.render()

    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(sendPayloads.length, 2)
    assert.notEqual(sendPayloads[1].requestId, idBeforeHide)
    assert.equal(sendPayloads[1].fresh, true)

    // 2. Fail sending '继续', then stream confirms Host delivered '继续' -> next '继续' must be fresh.
    failNext = true
    findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
      .props.onChange({ target: { value: '继续' } })
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(sendPayloads.length, 3)
    const idBeforeStream = sendPayloads[2].requestId

    followCb?.('frame', {
      type: 'snapshot',
      header: { id: 'sess-main' },
      cursor: 1,
      records: [{ event: { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } } }],
    })
    tree = app.render()

    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sendPayloads.length, 4)
    assert.notEqual(sendPayloads[3].requestId, idBeforeStream)
    assert.equal(sendPayloads[3].fresh, true)

    // 3. Buffer has 3 events (seq 1..3), sending '继续' fails, then a shorter reconnect
    // snapshot (length 1 < prevLen 3) replaces the buffer with seq 10 containing '继续' ->
    // pending retry state must still clear so the next '继续' is fresh.
    followCb?.('frame', {
      type: 'snapshot',
      header: { id: 'sess-main' },
      cursor: 3,
      records: [
        { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } } },
        { event: { seq: 2, type: 'assistant/message', data: { message: { content: 'ok' } } } },
        { event: { seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'other' }] } } },
      ],
    })
    tree = app.render()

    failNext = true
    findAll(tree, n => n.type === 'textarea' && n.props?.className === 'bt-qa-input')[0]
      .props.onChange({ target: { value: '继续' } })
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.equal(sendPayloads.length, 5)
    const idBeforeShorterSnapshot = sendPayloads[4].requestId

    followCb?.('frame', {
      type: 'snapshot',
      header: { id: 'sess-main' },
      cursor: 10,
      records: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } } },
      ],
    })
    tree = app.render()

    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-send')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sendPayloads.length, 6)
    assert.notEqual(sendPayloads[5].requestId, idBeforeShorterSnapshot)
    assert.equal(sendPayloads[5].fresh, true)

    app.unmount()
  })

  test('awaits async OS content protection IPC before rendering a private Bot and cancels superseded switches', async () => {
    const { mod, mount } = createHarness()
    let resolveProtect = null
    const protectionCalls = []
    let stateHandler = null

    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => {},
        setPinned: async p => ({ pinned: p }),
        setContentProtection: (enabled) => {
          protectionCalls.push(enabled)
          if (enabled) {
            return new Promise((resolve) => {
              resolveProtect = () => resolve({ contentProtected: true })
            })
          }
          return Promise.resolve({ contentProtected: false })
        },
        setTheme: () => {},
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: () => () => {},
        onState: (fn) => { stateHandler = fn; return () => {} },
      },
      globalShortcuts: {
        getState: async () => ({ wayland: false, items: {} }),
        onChange: () => () => {},
      },
    }

    const roster = {
      mainBotId: 'bot-main',
      bots: [
        { id: 'bot-main', name: 'Main Bot', sessionId: 'sess-main' },
        { id: 'bot-secret', name: 'Vault Bot', private: true, sessionId: 'sess-secret' },
      ],
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc: async () => roster,
      followFeed: () => () => {},
      followSession: () => ({ close: () => {}, reopen: () => {} }),
      applyMode: () => {},
    })

    let tree = app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()

    // Open menu and pick Vault Bot (private)
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0].props.onClick()
    tree = app.render()
    tree = app.render()
    const secretItem = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Vault Bot'))[0]
    secretItem.props.onClick()
    tree = app.render()

    // While setContentProtection(true) IPC is still in flight, Vault Bot MUST NOT render yet
    assert.equal(protectionCalls.at(-1), true)
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Main Bot/)

    // Once OS content protection resolves, Vault Bot renders safely
    resolveProtect?.()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Vault Bot/)

    // Hide resets back to Main Bot; if a new private switch is superseded by hide before resolving, it stays on Main Bot
    stateHandler?.({ pinned: false, visible: false })
    tree = app.render()
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Main Bot/)

    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0].props.onClick()
    tree = app.render()
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Vault Bot'))[0].props.onClick()
    tree = app.render()
    stateHandler?.({ pinned: false, visible: false })
    resolveProtect?.()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Main Bot/)
    assert.equal(protectionCalls.at(-1), false)

    app.unmount()
  })

  test('rapidly switching between two private Bots does not disable content protection when the first IPC resolves early', async () => {
    const { mod, mount } = createHarness()
    const pendingProtects = []
    const protectionCalls = []

    const bridge = {
      quickAssistant: {
        isQuickAssistant: true,
        hide: () => {},
        setPinned: async p => ({ pinned: p }),
        setContentProtection: (enabled) => {
          protectionCalls.push(enabled)
          if (enabled) {
            return new Promise((resolve) => {
              pendingProtects.push(() => resolve({ contentProtected: true }))
            })
          }
          return Promise.resolve({ contentProtected: false })
        },
        setTheme: () => {},
        getState: async () => ({ pinned: false }),
        openInMain: () => {},
        onShown: () => () => {},
        onState: () => () => {},
      },
      globalShortcuts: {
        getState: async () => ({ wayland: false, items: {} }),
        onChange: () => () => {},
      },
    }

    const roster = {
      mainBotId: 'bot-main',
      bots: [
        { id: 'bot-main', name: 'Main Bot', sessionId: 'sess-main' },
        { id: 'bot-secret-a', name: 'Vault A', private: true, sessionId: 'sess-secret-a' },
        { id: 'bot-secret-b', name: 'Vault B', private: true, sessionId: 'sess-secret-b' },
      ],
    }

    const app = mount(mod.QuickAssistantApp, {
      bridge,
      rpc: async () => roster,
      followFeed: () => () => {},
      followSession: () => ({ close: () => {}, reopen: () => {} }),
      applyMode: () => {},
    })

    let tree = app.render()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()
    protectionCalls.length = 0

    // Start switching to Vault A (private)
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0].props.onClick()
    tree = app.render()
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Vault A'))[0].props.onClick()
    tree = app.render()

    // Immediately switch to Vault B (private) before Vault A's IPC resolves
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0].props.onClick()
    tree = app.render()
    tree = app.render()
    findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes('Vault B'))[0].props.onClick()
    tree = app.render()

    assert.equal(pendingProtects.length, 2)

    // Vault A's setContentProtection(true) resolves first while Vault B is still pending
    pendingProtects[0]()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()

    // Must NOT have disabled content protection while Vault B is the latest private target
    assert.deepEqual(protectionCalls, [true, true])
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Main Bot/)

    // Now Vault B's setContentProtection(true) resolves and renders Vault B with protection still enabled
    pendingProtects[1]()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = app.render()

    assert.equal(protectionCalls.includes(false), false)
    assert.match(textOf(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-qa-bot-pill')[0]), /Vault B/)

    app.unmount()
  })
})
