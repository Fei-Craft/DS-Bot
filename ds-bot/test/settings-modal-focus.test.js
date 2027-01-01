import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import React, { act } from 'react'
import ReactDOM from 'react-dom'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS ?? join(repoRoot, 'ds-bot', 'dev', 'harness'), 'package.json'))
const { JSDOM } = harnessReq('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { SettingsDialog } from './src/client/settings-home.js'
      export { SettingsPages } from './src/client/settings.js'
      export { settingsOwnsKeyboard } from './src/client/overlay-hooks.js'
      export { hasRelevantModalMutation, useModalFocusTrap } from './src/client/focus-trap.js'
      export { acquireInert, ESCAPE_PRIORITY, releaseInert, useEscape, useInert } from './src/client/overlay-hooks.js'
      export { registerPopupOwner } from './src/client/popup-ownership.js'
      export { SelectMenu } from './src/client/select-menu.js'
      export { TOUR_SEEN_KEY } from './src/client/settings-tour.js'
      export { ShortcutsDialog } from '../app/ui/src/shortcuts-dialog.js'
    `,
    resolveDir: join(repoRoot, 'ds-bot'),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const primitivesStub = {
  IconSettingsOutlineMedium: () => null,
  IconUserOutlineMedium: () => null,
  IconArchiveOutlineMedium: () => null,
  IconAgentPresetOutlineMedium: () => null,
}

function loadSettingsModule() {
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, (id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
    return req(id)
  })
  return mod.exports
}

const baseRoster = {
  bots: [{ id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/deepseek-chat' }],
  rooms: [],
  models: [{ ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', providerName: 'DeepSeek' }],
  byId: { chief: { id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/deepseek-chat' } },
  roomsById: {},
  prefs: { enterToSend: true },
  browser: true,
}

test('covered surfaces release only their own inert lock on close', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  const { window, document, IS_REACT_ACT_ENVIRONMENT } = globalThis
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createRoot } = await import('react-dom/client')
  const { acquireInert, releaseInert, useInert } = loadSettingsModule()
  const root = createRoot(dom.window.document.getElementById('root'))
  function Conversation({ covered }) {
    const ref = React.useRef(null)
    useInert(ref, covered)
    return React.createElement('main', { ref })
  }
  const render = covered => act(() => root.render(React.createElement(Conversation, { covered })))
  try {
    render(true)
    const main = dom.window.document.querySelector('main')
    assert.equal(main.inert, true)
    render(false)
    assert.equal(main.inert, false)

    render(true)
    acquireInert(main)
    render(false)
    assert.equal(main.inert, true)
    releaseInert(main)
    assert.equal(main.inert, false)
  } finally {
    act(() => root.unmount())
    Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT })
    dom.window.close()
  }
})

test('⌘K goes to the Settings input, ignores repeat holds and never steals focus from a foreground modal dialog', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    localStorage: globalThis.localStorage,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
  })
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.Event = dom.window.Event
  globalThis.localStorage = dom.window.localStorage
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  // Prevent SettingsTour from auto-starting during the test.
  dom.window.localStorage.setItem('ds-bot:settings-tour-v1', '1')

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog, settingsOwnsKeyboard } = loadSettingsModule()
  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)

  const actions = {
    openSettings() {},
    closeSettings() {},
    providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
    folders: () => Promise.resolve({ team: '/work' }),
    setPrefs: () => Promise.resolve(),
  }

  function ForegroundShortcutsModal({ open }) {
    const closeBtn = React.useRef(null)
    React.useEffect(() => {
      if (open) closeBtn.current?.focus()
    }, [open])
    if (!open) return null
    return ReactDOM.createPortal(
      React.createElement('div', { className: 'dsb-shortcuts-layer' },
        React.createElement('div', { className: 'dsb-shortcuts', role: 'dialog', 'aria-modal': true, 'aria-label': 'Keyboard shortcuts' },
          React.createElement('button', { ref: closeBtn, type: 'button', className: 'dsb-shortcuts-close' }, 'Close'))),
      dom.window.document.body,
    )
  }

  const renderTree = (shortcutsOpen) => {
    act(() => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(SettingsDialog, {
          page: 'general',
          id: null,
          roster: baseRoster,
          actions,
          useUpdate: sel => sel({}),
        }),
        React.createElement(ForegroundShortcutsModal, { open: shortcutsOpen }),
      ))
    })
  }

  const pressCmdK = (extra = {}) => {
    const event = new dom.window.KeyboardEvent('keydown', {
      key: 'k',
      code: 'KeyK',
      metaKey: true,
      bubbles: true,
      cancelable: true,
      ...extra,
    })
    act(() => {
      dom.window.dispatchEvent(event)
    })
    return event
  }

  try {
    // 1. Settings alone: ⌘K goes to the input from anywhere in the window.
    renderTree(false)
    const settingsEl = dom.window.document.querySelector('.bt-settings')
    assert.ok(settingsEl, 'the settings pages must be mounted')
    assert.equal(settingsOwnsKeyboard(settingsEl, dom.window.document), true)
    const input = dom.window.document.querySelector('.bt-intent-input')
    const elsewhere = dom.window.document.querySelector('.bt-settings-item')
    act(() => { elsewhere.focus() })
    assert.notEqual(dom.window.document.activeElement, input)
    pressCmdK()
    assert.equal(dom.window.document.activeElement, input, '⌘K goes to the input when Settings owns the top modal layer')

    // 2. Holding ⌘K (repeat: true) and pressing it again leave the keyboard there.
    pressCmdK({ repeat: true })
    pressCmdK()
    assert.equal(dom.window.document.activeElement, input)

    // 3. Without the modifier, with the other platform's, or with one more key held, it is a
    //    key like any other.
    act(() => { elsewhere.focus() })
    for (const extra of [{ metaKey: false }, { metaKey: false, ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      assert.equal(pressCmdK(extra).defaultPrevented, false)
      assert.notEqual(dom.window.document.activeElement, input)
    }

    // 4. Mount a foreground modal (ShortcutsDialog) on top of Settings:
    //    ⌘K must NOT steal focus from the foreground modal.
    renderTree(true)
    const closeBtn = dom.window.document.querySelector('.dsb-shortcuts-close')
    assert.ok(closeBtn)
    assert.equal(dom.window.document.activeElement, closeBtn)
    assert.equal(settingsOwnsKeyboard(settingsEl, dom.window.document), false)

    const blocked = pressCmdK()
    assert.equal(blocked.defaultPrevented, false, 'SettingsDialog must not swallow ⌘K when covered by a foreground modal')
    assert.equal(dom.window.document.activeElement, closeBtn, 'focus must stay on foreground ShortcutsDialog')

    // 5. Repeat ⌘K while covered also stays a no-op.
    pressCmdK({ repeat: true })
    assert.equal(dom.window.document.activeElement, closeBtn)

    // 6. A fading-out modal (data-leaving) does NOT block SettingsDialog once dismissed.
    const leavingLayer = dom.window.document.createElement('div')
    leavingLayer.setAttribute('data-leaving', '')
    const leavingModal = dom.window.document.createElement('div')
    leavingModal.setAttribute('aria-modal', 'true')
    leavingLayer.appendChild(leavingModal)
    dom.window.document.body.appendChild(leavingLayer)

    renderTree(false)
    assert.equal(settingsOwnsKeyboard(settingsEl, dom.window.document), true, 'fading-out modal must not block Settings')
    pressCmdK()
    assert.equal(dom.window.document.activeElement, input, '⌘K works again after foreground modal closes')
    leavingLayer.remove()

    // 7. An open alertdialog (e.g. sign-out confirmation) also blocks Settings ⌘K.
    const alertDialog = dom.window.document.createElement('div')
    alertDialog.setAttribute('role', 'alertdialog')
    dom.window.document.body.appendChild(alertDialog)
    assert.equal(settingsOwnsKeyboard(settingsEl, dom.window.document), false)
    alertDialog.remove()
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    globalThis.window = prev.window
    globalThis.document = prev.document
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
    else delete globalThis.navigator
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Element = prev.Element
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.ResizeObserver = prev.ResizeObserver
    globalThis.KeyboardEvent = prev.KeyboardEvent
    globalThis.Event = prev.Event
    globalThis.localStorage = prev.localStorage
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
  }
})

test('Two-phase Escape preserves plugin-mode DSH Modal layering and SettingsTour yields inertness to foreground modals', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    localStorage: globalThis.localStorage,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
  })
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.Event = dom.window.Event
  globalThis.localStorage = dom.window.localStorage
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog, ESCAPE_PRIORITY, useEscape } = loadSettingsModule()
  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)

  try {
    // 1. Plugin-mode Escape layering against DSH's real `useModalLayer` (bubble listener on `document`).
    const closed = []
    let layers = { settings: true, dshModal: true, selectMenu: true }
    const dshModalListener = (event) => {
      if (!layers.dshModal) return
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        layers = { ...layers, dshModal: false }
        closed.push('dsh-modal')
      }
    }
    dom.window.document.addEventListener('keydown', dshModalListener, false)
    function LayerHarness({ state }) {
      useEscape(() => { layers = { ...layers, settings: false }; closed.push('settings') }, state.settings, { priority: ESCAPE_PRIORITY.DIALOG })
      useEscape(() => { layers = { ...layers, selectMenu: false }; closed.push('select-menu') }, state.selectMenu, { priority: ESCAPE_PRIORITY.SELECT_MENU })
      return React.createElement('div', null, 'layers')
    }
    const renderLayers = () => act(() => { root.render(React.createElement(LayerHarness, { state: layers })) })
    const pressEsc = () => act(() => {
      dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    renderLayers()
    // 1st Esc: SelectMenu (document capture) closes BEFORE DSH Modal (document bubble).
    pressEsc()
    renderLayers()
    assert.deepEqual(closed, ['select-menu'])
    assert.equal(layers.dshModal, true, 'DSH Modal must stay open when DS Bot SelectMenu handles Escape')
    assert.equal(layers.settings, true)
    // 2nd Esc: DSH Modal (document bubble) closes BEFORE SettingsDialog (window bubble).
    pressEsc()
    renderLayers()
    assert.deepEqual(closed, ['select-menu', 'dsh-modal'])
    assert.equal(layers.settings, true, 'SettingsDialog must stay open when DSH Modal handles Escape')
    // 3rd Esc: SettingsDialog (window bubble) closes cleanly.
    pressEsc()
    renderLayers()
    assert.deepEqual(closed, ['select-menu', 'dsh-modal', 'settings'])
    dom.window.document.removeEventListener('keydown', dshModalListener, false)

    // 2. SettingsTour auto-starts on first open, inerts background siblings, and YIELDS inertness
    //    when an external foreground modal (e.g. ShortcutsDialog) mounts on document.body!
    const sibling = dom.window.document.createElement('div')
    sibling.id = 'app-shell-bg'
    dom.window.document.body.appendChild(sibling)

    let closeClicks = 0
    const actions = {
      openSettings() {},
      closeSettings() {},
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      folders: () => Promise.resolve({ team: '/work' }),
      setPrefs: () => Promise.resolve(),
    }
    function ForegroundShortcuts({ open }) {
      if (!open) return null
      return ReactDOM.createPortal(
        React.createElement('div', { className: 'dsb-shortcuts-layer' },
          React.createElement('div', { className: 'dsb-shortcuts', role: 'dialog', 'aria-modal': true, 'aria-label': 'Keyboard shortcuts' },
            React.createElement('button', { type: 'button', className: 'dsb-shortcuts-close', onClick: () => { closeClicks += 1 } }, 'Close'))),
        dom.window.document.body,
      )
    }
    const compactRoster = { ...baseRoster, prefs: { ...baseRoster.prefs, settingsExpanded: false } }
    const renderTour = (shortcutsOpen) => act(() => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(SettingsDialog, {
          page: 'overview',
          id: null,
          roster: compactRoster,
          actions,
          useUpdate: sel => sel({}),
        }),
        React.createElement(ForegroundShortcuts, { open: shortcutsOpen }),
      ))
    })

    // Going on to the pages from compact input mode starts SettingsTour; the input alone does not.
    renderTour(false)
    assert.equal(dom.window.document.querySelector('.bt-tour-card'), null)
    act(() => { dom.window.document.querySelector('.bt-intent-go').click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.ok(dom.window.document.querySelector('.bt-tour-card'), 'SettingsTour auto-starts on first open')
    assert.equal(Boolean(sibling.inert), true, 'SettingsTour marks non-settings body siblings inert')

    // Mount ShortcutsDialog over Settings + SettingsTour -> tour yields inertness!
    renderTour(true)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    const shortcutsLayer = dom.window.document.querySelector('.dsb-shortcuts-layer')
    assert.ok(shortcutsLayer, 'ShortcutsDialog mounted on document.body')
    assert.equal(Boolean(shortcutsLayer.inert), false, 'ShortcutsDialog must NEVER be marked inert by SettingsTour')
    assert.equal(Boolean(sibling.inert), false, 'SettingsTour yields inertness while foreground modal is open')
    const closeBtn = dom.window.document.querySelector('.dsb-shortcuts-close')
    act(() => { closeBtn.click() })
    assert.equal(closeClicks, 1, 'ShortcutsDialog close button remains clickable over SettingsTour')

    // Closing ShortcutsDialog lets SettingsTour resume cleanly.
    renderTour(false)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(Boolean(sibling.inert), true, 'SettingsTour restores isolation after foreground modal closes')
    sibling.remove()
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    globalThis.window = prev.window
    globalThis.document = prev.document
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
    else delete globalThis.navigator
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Element = prev.Element
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.ResizeObserver = prev.ResizeObserver
    globalThis.KeyboardEvent = prev.KeyboardEvent
    globalThis.Event = prev.Event
    globalThis.localStorage = prev.localStorage
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
  }
})

test('ShortcutsDialog traps Tab/Shift+Tab, blocks SettingsTour ArrowRight/ArrowLeft, and preserves ref-counted inert isolation over SettingsTour', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app-shell-bg"><button id="bg-btn" type="button">Main Pill</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    localStorage: globalThis.localStorage,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
  })
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.Event = dom.window.Event
  globalThis.localStorage = dom.window.localStorage
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog, ShortcutsDialog } = loadSettingsModule()
  const container = dom.window.document.getElementById('root')
  const bgShell = dom.window.document.getElementById('app-shell-bg')
  const root = createRoot(container)

  let settingsPage = 'overview'
  let shortcutsOpen = false
  const openedPages = []

  const actions = {
    openSettings(nextPage) {
      openedPages.push(nextPage)
      settingsPage = nextPage ?? 'overview'
      shortcutsOpen = false
    },
    closeSettings() {},
    providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
    folders: () => Promise.resolve({ team: '/work' }),
    setPrefs: () => Promise.resolve(),
  }

  const renderAll = () => act(() => {
    root.render(React.createElement(React.Fragment, null,
      React.createElement(SettingsDialog, {
        page: settingsPage,
        id: null,
        roster: baseRoster,
        actions,
        useUpdate: sel => sel({}),
      }),
      React.createElement(ShortcutsDialog, {
        open: shortcutsOpen,
        onCustomize: () => { actions.openSettings('shortcuts') },
        onClose: () => { shortcutsOpen = false },
      }),
    ))
  })

  try {
    // 1. Default full settings opens directly on the pages -> SettingsTour auto-starts at step 1 and marks background inert.
    renderAll()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    const initialStep = dom.window.document.querySelector('.bt-tour-count')?.textContent?.trim()
    assert.ok(initialStep && initialStep.startsWith('1 /'), `tour starts at step 1 (got ${initialStep})`)
    assert.equal(Boolean(bgShell.inert), true, 'SettingsTour marks main shell inert')

    // 2. Open real ShortcutsDialog over SettingsDialog + SettingsTour.
    shortcutsOpen = true
    renderAll()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })

    const shortcutsEl = dom.window.document.querySelector('.dsb-shortcuts')
    const closeBtn = dom.window.document.querySelector('.dsb-shortcuts-close')
    const customizeBtn = dom.window.document.querySelector('.dsb-shortcuts-customize')
    assert.ok(shortcutsEl && closeBtn && customizeBtn, 'ShortcutsDialog controls rendered')
    assert.equal(shortcutsEl.closest('[inert]'), null, 'ShortcutsDialog itself is never inert')
    assert.equal(Boolean(bgShell.inert), true, 'background shell stays inert while ShortcutsDialog is open over SettingsTour')
    assert.equal(dom.window.document.activeElement, closeBtn, 'initial focus lands on ShortcutsDialog Close button')

    // 3. ArrowRight / ArrowLeft must NOT advance hidden SettingsTour or close ShortcutsDialog!
    act(() => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    renderAll()
    assert.equal(shortcutsOpen, true, 'ArrowRight/ArrowLeft must NOT close ShortcutsDialog')
    assert.equal(openedPages.length, 0, 'ArrowRight/ArrowLeft must NOT navigate Settings behind ShortcutsDialog')
    assert.equal(dom.window.document.querySelector('.bt-tour-count')?.textContent?.trim(), initialStep, 'hidden SettingsTour step must NOT advance')

    // 4. Tab / Shift+Tab cycles strictly between ShortcutsDialog controls and NEVER escapes to background!
    const pressTab = (shiftKey = false) => {
      const evt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      act(() => {
        (dom.window.document.activeElement || dom.window.document.body).dispatchEvent(evt)
      })
      return evt
    }
    // From closeBtn -> Tab wraps to customizeBtn -> Tab cycles back to closeBtn.
    const t1 = pressTab(false)
    assert.equal(t1.defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, customizeBtn, 'Tab from Close cycles to Customize')
    const t2 = pressTab(false)
    assert.equal(t2.defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, closeBtn, 'Tab from Customize cycles back to Close without escaping dialog')
    const t3 = pressTab(true)
    assert.equal(t3.defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, customizeBtn, 'Shift+Tab from Close cycles to Customize')
    assert.equal(shortcutsEl.contains(dom.window.document.activeElement), true)

    // 5. Close ShortcutsDialog -> SettingsTour regains keyboard control and ArrowRight advances step.
    shortcutsOpen = false
    renderAll()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(dom.window.document.querySelector('.dsb-shortcuts'), null)
    assert.equal(Boolean(bgShell.inert), true, 'SettingsTour retains background isolation after ShortcutsDialog closes')

    act(() => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    const nextStep = dom.window.document.querySelector('.bt-tour-count')?.textContent?.trim()
    assert.ok(nextStep && nextStep.startsWith('2 /'), `ArrowRight advances SettingsTour once ShortcutsDialog is closed (got ${nextStep})`)

    // 6. Dismiss SettingsTour -> background inert clears completely (zero leaked ref-counted inert locks).
    const tourCloseBtn = dom.window.document.querySelector('.bt-tour-close')
    assert.ok(tourCloseBtn)
    act(() => { tourCloseBtn.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(Boolean(bgShell.inert), false, 'dismissing tour releases all ref-counted inert locks')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    globalThis.window = prev.window
    globalThis.document = prev.document
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
    else delete globalThis.navigator
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Element = prev.Element
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.ResizeObserver = prev.ResizeObserver
    globalThis.KeyboardEvent = prev.KeyboardEvent
    globalThis.Event = prev.Event
    globalThis.localStorage = prev.localStorage
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
  }
})

test('hasRelevantModalMutation filters streaming chat/composer mutations and useModalFocusTrap coalesces relevant updates', async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body>'
    + '<div id="shell">'
    + '  <div data-bt-scroll id="bt-scroll"><div id="scroll-child"></div><div data-bt-flow id="bt-flow"><div id="msg"></div></div></div>'
    + '  <div data-bt-composer id="composer"><div id="ed"></div></div>'
    + '  <div id="other"></div>'
    + '</div>'
    + '<div id="root"></div>'
    + '</body></html>',
    { url: 'http://localhost/' },
  )
  const doc = dom.window.document
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  globalThis.window = dom.window
  globalThis.document = doc
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { hasRelevantModalMutation, registerPopupOwner, useModalFocusTrap } = loadSettingsModule()
  const root = createRoot(doc.getElementById('root'))

  try {
    // 1. Direct unit checks for hasRelevantModalMutation across all 3 stream containers.
    const plainSpan = doc.createElement('span')
    plainSpan.textContent = 'token'
    for (const id of ['msg', 'scroll-child', 'ed']) {
      const target = doc.getElementById(id)
      assert.equal(
        hasRelevantModalMutation([{ type: 'childList', target, addedNodes: [plainSpan], removedNodes: [] }], doc),
        false,
        `plain childList mutation inside #${id} must be ignored`,
      )
    }

    // Adding or removing a real modal/alertdialog/dialog inside a stream container IS relevant.
    const modalWrap = doc.createElement('div')
    const nestedAlert = doc.createElement('div')
    nestedAlert.setAttribute('role', 'alertdialog')
    modalWrap.appendChild(nestedAlert)
    assert.equal(
      hasRelevantModalMutation([{ type: 'childList', target: doc.getElementById('msg'), addedNodes: [modalWrap], removedNodes: [] }], doc),
      true,
      'nested alertdialog added inside stream container must trigger sync',
    )
    const dialogEl = doc.createElement('div')
    dialogEl.setAttribute('role', 'dialog')
    assert.equal(
      hasRelevantModalMutation([{ type: 'childList', target: doc.getElementById('ed'), addedNodes: [], removedNodes: [dialogEl] }], doc),
      true,
      'removed [role="dialog"] inside composer must trigger sync',
    )
    const ariaModalEl = doc.createElement('div')
    ariaModalEl.setAttribute('aria-modal', 'true')
    assert.equal(
      hasRelevantModalMutation([{ type: 'childList', target: doc.getElementById('msg'), addedNodes: [], removedNodes: [ariaModalEl] }], doc),
      true,
      'removed [aria-modal="true"] inside stream container must trigger sync',
    )
    // A real popup portal mounted/removed on document.body (the real registerPopupOwner() path)
    // triggers sync via target === doc.body without requiring any synthetic DOM attribute.
    const portalPopup = doc.createElement('div')
    assert.equal(
      hasRelevantModalMutation([{ type: 'childList', target: doc.body, addedNodes: [portalPopup], removedNodes: [] }], doc),
      true,
      'popup portal mounted on document.body must trigger sync',
    )
    assert.equal(
      hasRelevantModalMutation([{ type: 'childList', target: doc.body, addedNodes: [], removedNodes: [portalPopup] }], doc),
      true,
      'popup portal removed from document.body must trigger sync',
    )
    // Mutations on non-stream nodes and attributes remain relevant.
    assert.equal(
      hasRelevantModalMutation([{ type: 'childList', target: doc.getElementById('other'), addedNodes: [plainSpan], removedNodes: [] }], doc),
      true,
    )
    assert.equal(
      hasRelevantModalMutation([{ type: 'attributes', target: doc.getElementById('msg') }], doc),
      true,
    )

    // 2. End-to-end useModalFocusTrap: streaming tokens cause ZERO document.querySelectorAll scans;
    //    real registerPopupOwner() document.body portals trigger sync and stay interactive (non-inert);
    //    bursts of relevant mutations coalesce via queueMicrotask; unmount disposed guard suppresses late sync.
    function Modal({ open }) {
      const ref = React.useRef(null)
      useModalFocusTrap(ref, open)
      if (!open) return null
      return React.createElement('div', { ref, role: 'dialog', 'aria-modal': 'true' },
        React.createElement('button', { type: 'button', id: 'modal-btn' }, 'OK'))
    }
    act(() => root.render(React.createElement(Modal, { open: true })))

    let modalQueries = 0
    const origQsa = doc.querySelectorAll.bind(doc)
    doc.querySelectorAll = (selector) => {
      if (String(selector).includes('aria-modal')) modalQueries += 1
      return origQsa(selector)
    }

    // Stream 15 tokens across [data-bt-flow], [data-bt-scroll], and [data-bt-composer].
    for (let i = 0; i < 5; i += 1) {
      for (const id of ['msg', 'scroll-child', 'ed']) {
        const s = doc.createElement('span')
        s.textContent = `tok-${i}`
        doc.getElementById(id).appendChild(s)
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(modalQueries, 0, 'streaming mutations inside chat/composer must trigger zero modal DOM scans')

    // Real registerPopupOwner() portal mounted onto document.body triggers sync and stays non-inert.
    const triggerBtn = doc.getElementById('modal-btn')
    const livePortal = doc.createElement('div')
    livePortal.id = 'owned-portal-popup'
    const unregisterPopup = registerPopupOwner({ current: triggerBtn }, { current: livePortal })
    doc.body.appendChild(livePortal)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(modalQueries, 1, 'mounting a registerPopupOwner() document.body portal must trigger sync')
    assert.equal(Boolean(livePortal.inert), false, 'owned popup portaled to document.body must not be marked inert')
    doc.body.removeChild(livePortal)
    unregisterPopup()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(modalQueries, 2, 'removing a document.body portal must trigger sync')

    // Multiple non-stream mutations in the same tick coalesce into one sync.
    modalQueries = 0
    const other = doc.getElementById('other')
    other.appendChild(doc.createElement('div'))
    other.appendChild(doc.createElement('div'))
    other.appendChild(doc.createElement('div'))
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(modalQueries, 1, 'burst of relevant mutations must coalesce into a single sync')

    // Unmounting before a queued microtask runs must not invoke sync after disposal.
    modalQueries = 0
    other.appendChild(doc.createElement('div'))
    act(() => root.render(React.createElement(Modal, { open: false })))
    await new Promise(resolve => setTimeout(resolve, 10))
    // One query may occur during restorePreviousFocus on unmount; none from a stale post-dispose sync.
    const queriesAfterUnmount = modalQueries
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(modalQueries, queriesAfterUnmount)
  } finally {
    act(() => root.unmount())
    dom.window.close()
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Element = prev.Element
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
  }
})

test('useModalFocusTrap ignores inline non-modal alertdialogs and wraps Tab cleanly out of an open SelectMenu', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="opener" type="button">Open</button></div><div id="root"></div><div id="inline-confirm" role="alertdialog" data-variant="inline"><button id="inline-cancel" type="button">Cancel</button></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { SelectMenu, useModalFocusTrap } = loadSettingsModule()
  const doc = dom.window.document
  const bg = doc.getElementById('bg')
  const opener = doc.getElementById('opener')
  const inlineConfirm = doc.getElementById('inline-confirm')
  const root = createRoot(doc.getElementById('root'))

  try {
    function TrappedModal({ open }) {
      const ref = React.useRef(null)
      useModalFocusTrap(ref, open)
      if (!open) return null
      return React.createElement('div', { ref, role: 'dialog', 'aria-modal': 'true' },
        React.createElement('button', { type: 'button', id: 'dlg-first' }, 'First'),
        React.createElement(SelectMenu, {
          id: 'dlg-sel',
          label: 'Choice',
          value: 'a',
          options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
          onChange: () => {},
        }))
    }

    // 1. Focus opener before opening modal; inline non-modal role="alertdialog" is mounted AFTER #root in DOM order.
    opener.focus()
    assert.equal(doc.activeElement, opener)
    act(() => root.render(React.createElement(TrappedModal, { open: true })))

    // Inline non-modal alertdialog must NOT cause useModalFocusTrap to yield inertness or Tab trapping.
    assert.equal(Boolean(bg.inert), true, 'background stays inert despite inline non-modal alertdialog')
    assert.equal(Boolean(inlineConfirm.inert), true, 'inline non-modal alertdialog is isolated by trapped modal')
    const firstBtn = doc.getElementById('dlg-first')
    const selBtn = doc.getElementById('dlg-sel')
    assert.equal(doc.activeElement, firstBtn)

    // Modified Tab shortcuts (Ctrl+Tab, Meta+Tab, Alt+Tab) and already-prevented Tab events must not be hijacked.
    for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      const ev = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...mods })
      act(() => { firstBtn.dispatchEvent(ev) })
      assert.equal(ev.defaultPrevented, false, `Tab with ${Object.keys(mods)[0]} must not be prevented`)
      assert.equal(doc.activeElement, firstBtn, `Tab with ${Object.keys(mods)[0]} must not move modal focus`)
    }
    const upstreamPrevent = (event) => { if (event.key === 'Tab') event.preventDefault() }
    dom.window.addEventListener('keydown', upstreamPrevent, true)
    try {
      const preventedEv = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      act(() => { firstBtn.dispatchEvent(preventedEv) })
      assert.equal(preventedEv.defaultPrevented, true)
      assert.equal(doc.activeElement, firstBtn, 'already-defaultPrevented Tab must not move modal focus')
    } finally {
      dom.window.removeEventListener('keydown', upstreamPrevent, true)
    }

    // 2. Open SelectMenu inside the trapped modal, then press Tab.
    act(() => { selBtn.click() })
    const listbox = doc.querySelector('[role="listbox"]')
    assert.ok(listbox, 'SelectMenu listbox portal mounts on document.body')
    assert.equal(Boolean(listbox.inert), false, 'open SelectMenu popup stays interactive')

    // Modified Tab shortcuts (Ctrl/Meta/Alt+Tab) and already-defaultPrevented Tab events while SelectMenu is open must pass through without closing or refocusing trigger.
    const focusBeforeModTab = doc.activeElement
    for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      act(() => {
        listbox.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...mods }))
      })
      assert.equal(listbox.hasAttribute('data-leaving'), false, `SelectMenu must ignore Tab with ${Object.keys(mods)[0]}`)
      assert.equal(selBtn.getAttribute('aria-expanded'), 'true', `SelectMenu must stay open on Tab with ${Object.keys(mods)[0]}`)
      assert.equal(doc.activeElement, focusBeforeModTab, `SelectMenu must not move focus on Tab with ${Object.keys(mods)[0]}`)
    }
    const preventedSelectTab = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    preventedSelectTab.preventDefault()
    act(() => {
      listbox.dispatchEvent(preventedSelectTab)
    })
    assert.equal(listbox.hasAttribute('data-leaving'), false, 'SelectMenu must ignore already-defaultPrevented Tab')
    assert.equal(selBtn.getAttribute('aria-expanded'), 'true', 'SelectMenu must stay open on already-defaultPrevented Tab')
    assert.equal(doc.activeElement, focusBeforeModTab, 'SelectMenu must not move focus on already-defaultPrevented Tab')

    // If focus moved outside an open SelectMenu (e.g. via a global shortcut), pressing Tab closes the menu without yanking focus back to trigger.
    let activeAfterSelectMenuKey = null
    const captureAfterWindow = () => { activeAfterSelectMenuKey = doc.activeElement }
    dom.window.addEventListener('keydown', captureAfterWindow, true)
    try {
      act(() => {
        firstBtn.focus()
        firstBtn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
      })
    } finally {
      dom.window.removeEventListener('keydown', captureAfterWindow, true)
    }
    assert.equal(listbox.hasAttribute('data-leaving'), true, 'Tab dismisses stale open SelectMenu when focus is elsewhere')
    assert.equal(activeAfterSelectMenuKey === firstBtn, true, 'SelectMenu Tab handler does not yank focus to trigger when menu no longer owns focus')
    assert.equal(doc.activeElement === selBtn, true, 'Tab advances normally from firstBtn to selBtn instead of wrapping from a yanked trigger')

    // Reopen SelectMenu so focus is owned by the listbox again, then press Tab.
    act(() => {
      selBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(doc.activeElement === listbox, true, 'reopened SelectMenu owns focus before owned-Tab check')

    // Press Tab from inside the open SelectMenu: focus must wrap cleanly to firstBtn (NOT jump into closing listbox options).
    act(() => {
      listbox.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    assert.equal(listbox.hasAttribute('data-leaving'), true, 'Tab marks closing SelectMenu listbox data-leaving synchronously')
    assert.equal(Boolean(listbox.inert), true, 'useModalFocusTrap marks leaving SelectMenu listbox inert during linger')
    assert.equal(doc.activeElement, firstBtn, 'Tab wraps cleanly to first dialog control instead of landing in closing listbox')

    // Reopen the same SelectMenu immediately within MENU_EXIT_MS (120ms) linger while listbox.inert is still true:
    // pointer click (detail: 1) must transfer focus into the reopened listbox once inert clears.
    act(() => {
      selBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(doc.querySelector('[role="listbox"]') === listbox, true, 'reopen within linger reuses the same listbox node')
    assert.equal(Boolean(listbox.inert), false, 'reopened listbox is no longer inert')
    assert.equal(doc.activeElement === listbox, true, 'pointer reopen within 120ms linger transfers focus into listbox after inert clears')

    // Repeat with keyboard reopen (Tab -> ArrowDown on trigger within 120ms linger):
    // if the previously selected option becomes disabled while inert is clearing,
    // focusMenu() must re-query live options and focus the first enabled option instead.
    act(() => {
      listbox.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    assert.equal(Boolean(listbox.inert), true)
    const initialSelectedOpt = listbox.querySelector('button[role="option"][aria-selected="true"]')
    assert.ok(initialSelectedOpt)
    act(() => {
      selBtn.focus()
      selBtn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      initialSelectedOpt.disabled = true
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(Boolean(listbox.inert), false)
    const fallbackEnabledOpt = listbox.querySelector('button[role="option"]:not(:disabled)')
    assert.ok(fallbackEnabledOpt)
    assert.equal(doc.activeElement === fallbackEnabledOpt, true, 'inert microtask retry re-queries live options instead of focusing a newly disabled option')
    initialSelectedOpt.disabled = false

    // If a reopened SelectMenu listbox stays inert past the microtask retries, openIntent must be cleared
    // so a later window resize after inert clears does not unexpectedly steal focus back into the listbox.
    act(() => {
      listbox.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    assert.equal(Boolean(listbox.inert), true)
    const inertBlocker = doc.createElement('div')
    inertBlocker.setAttribute('role', 'alertdialog')
    inertBlocker.innerHTML = '<button id="higher-alert-btn" type="button">Confirm</button>'
    doc.body.appendChild(inertBlocker)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    // A higher non-inline role="alertdialog" (even without aria-modal="true") must cause useModalFocusTrap to yield.
    assert.equal(Boolean(bg.inert), false, 'higher non-inline role="alertdialog" yields focus-trap inert isolation')
    // Dynamically toggling data-variant="inline" on the mounted alertdialog must re-sync inert isolation immediately.
    inertBlocker.setAttribute('data-variant', 'inline')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(Boolean(bg.inert), true, 'setting data-variant="inline" on mounted alertdialog restores focus-trap inert isolation')
    inertBlocker.removeAttribute('data-variant')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(Boolean(bg.inert), false, 'removing data-variant="inline" on mounted alertdialog yields focus-trap inert isolation')
    // Keep listbox explicitly inert while reopening to exhaust the microtask retries.
    listbox.inert = true
    act(() => {
      selBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    inertBlocker.remove()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(Boolean(bg.inert), true, 'removing higher alertdialog restores focus-trap inert isolation')
    listbox.inert = false
    firstBtn.focus()
    assert.equal(doc.activeElement, firstBtn)
    act(() => { dom.window.dispatchEvent(new dom.window.Event('resize')) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(doc.activeElement, firstBtn, 'exhausted inert retry clears openIntent so resize does not steal focus')

    // 3. Closing the trapped modal restores focus to opener (NOT into the inline non-modal alertdialog).
    act(() => root.render(React.createElement(TrappedModal, { open: false })))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(Boolean(bg.inert), false)
    assert.equal(doc.activeElement, opener, 'closing trapped modal restores focus to original trigger rather than inline alertdialog')

    // 4. Programmatically closing the trapped modal while focus is inside its body-portaled SelectMenu option
    // must still restore focus to opener instead of dropping to document.body.
    act(() => root.render(React.createElement(TrappedModal, { open: true })))
    const dialog2 = doc.querySelector('[role="dialog"]')
    const selBtn2 = doc.getElementById('dlg-sel')
    act(() => {
      selBtn2.focus()
      selBtn2.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    const listbox2 = doc.querySelector('[role="listbox"]')
    assert.ok(listbox2, 'SelectMenu listbox mounts on document.body')
    assert.equal(listbox2.contains(doc.activeElement), true, 'focus is inside body-portaled SelectMenu option before programmatic modal close')
    assert.equal(dialog2.contains(doc.activeElement), false, 'focused option is outside modal container DOM subtree')
    act(() => root.render(React.createElement(TrappedModal, { open: false })))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(Boolean(bg.inert), false)
    assert.equal(doc.activeElement, opener, 'programmatic modal close restores focus to opener when focus was inside owned body-portal popup')
  } finally {
    act(() => root.unmount())
    dom.window.close()
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Element = prev.Element
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.ResizeObserver = prev.ResizeObserver
    globalThis.KeyboardEvent = prev.KeyboardEvent
    globalThis.Event = prev.Event
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
  }
})

test('SettingsPages shares ref-counted inert locks with SettingsTour for .bt-settings-usage and covered .bt-settings-main', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  // Give JSDOM elements non-zero geometry so findTourTarget resolves [data-tour].
  const origRect = dom.window.Element.prototype.getBoundingClientRect
  dom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { left: 20, top: 20, right: 420, bottom: 120, width: 400, height: 100 }
  }

  const { createRoot } = await import('react-dom/client')
  const { SettingsPages, TOUR_SEEN_KEY } = loadSettingsModule()
  // Prevent first-open auto-tour so we start cleanly on Usage first.
  dom.window.localStorage.setItem(TOUR_SEEN_KEY, '1')
  const root = createRoot(dom.window.document.getElementById('root'))

  let page = 'usage'
  let covered = false
  const dialogRef = { current: null }
  const actions = {
    openSettings(nextPage) { page = nextPage; render() },
    closeSettings() {},
    usage: () => Promise.resolve({ firstHour: null, rows: [] }),
    providers: () => Promise.resolve({ providers: [] }),
    quotas: () => Promise.resolve({ quotas: {} }),
  }
  const render = () => act(() => root.render(
    React.createElement('div', { className: 'bt-ui-dialog bt-settings', ref: dialogRef },
      React.createElement('form', { className: 'bt-intent-ask', 'data-tour': 'search' },
        React.createElement('input', { type: 'text', 'aria-label': 'Ask' })),
      React.createElement(SettingsPages, {
        page,
        id: null,
        roster: baseRoster,
        actions,
        covered,
        frameRef: dialogRef,
        useUpdate: sel => sel({}),
      })),
  ))

  try {
    // 1. Visit Usage so .bt-settings-usage stays mounted, then move to Overview.
    render()
    const usageEl = dom.window.document.querySelector('.bt-settings-usage')
    assert.ok(usageEl, '.bt-settings-usage mounts on first visit')
    assert.equal(Boolean(usageEl.inert), false, 'active Usage page starts non-inert')

    page = 'overview'
    render()
    assert.equal(usageEl.inert, true, 'background Usage page becomes inert via useInert')

    // 2. Start Overview tour -> advance to Step 3 (ov-tiles) -> click Usage tile/rail to return to Usage.
    const guideBtn = dom.window.document.querySelector('.bt-tour-trigger')
    assert.ok(guideBtn, 'Overview Guide button renders')
    act(() => guideBtn.click())
    const dots = dom.window.document.querySelectorAll('.bt-tour-dot')
    assert.ok(dots.length >= 3, 'Overview tour renders 3 step dots')
    act(() => dots[2].click())
    assert.equal(usageEl.inert, true, 'background Usage page stays inert during Overview tour')

    // Navigate back to Usage via the rail/Overview click path (dismissTour + go('usage') in same turn).
    const usageTile = [...dom.window.document.querySelectorAll('.bt-ov-tile')].find(el => /usage|days/i.test(el.textContent || ''))
    assert.ok(usageTile, 'Overview Usage tile renders')
    act(() => usageTile.click())
    assert.equal(page, 'usage')
    assert.equal(Boolean(usageEl.inert), false, 'returning to previously visited Usage from Overview tour must NOT leave Usage permanently inert')

    // 3. Return to Overview, start Overview tour on Step 0 (search), then open covered overlay (typing in Quick Command bar).
    page = 'overview'
    render()
    const mainEl = dom.window.document.querySelector('.bt-settings-main')
    assert.ok(mainEl)
    const guideBtn2 = dom.window.document.querySelector('.bt-tour-trigger')
    act(() => guideBtn2.click())
    assert.equal(mainEl.inert, true, 'SettingsTour isolates .bt-settings-main during Step 0 (search)')

    // Cover activates -> dismisses tour -> .bt-settings-main MUST stay inert while covered === true!
    covered = true
    render()
    assert.equal(dom.window.document.querySelector('.bt-tour-layer'), null, 'covered overlay dismisses active tour')
    assert.equal(mainEl.inert, true, 'dismissing tour while Quick Command cover is active must keep .bt-settings-main inert')

    // Cover closes -> .bt-settings-main releases its final inert lock cleanly.
    covered = false
    render()
    assert.equal(Boolean(mainEl.inert), false, 'closing cover releases final inert lock on .bt-settings-main')
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
  } finally {
    act(() => root.unmount())
    dom.window.Element.prototype.getBoundingClientRect = origRect
    dom.window.close()
    globalThis.window = prev.window
    globalThis.document = prev.document
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Element = prev.Element
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.ResizeObserver = prev.ResizeObserver
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
  }
})
