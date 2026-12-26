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
      export { settingsOwnsKeyboard } from './src/client/overlay-hooks.js'
      export { Dialog, DIALOG_VARIANTS } from './src/client/ui/dialog.js'
      export { acquireInert, closeTopCloseLayer, ESCAPE_PRIORITY, hasRelevantModalMutation, releaseInert, useEscape, useInert, useModalFocusTrap } from './src/client/overlay-hooks.js'
      export { registerPopupOwner } from './src/client/popup-ownership.js'
      export { QuotaHoverRow } from './src/client/quota-strip.js'
      export { MemoryDialog } from './src/client/memory-panel.js'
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
    const renderTour = (shortcutsOpen) => act(() => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(SettingsDialog, {
          page: 'overview',
          id: null,
          roster: baseRoster,
          actions,
          useUpdate: sel => sel({}),
        }),
        React.createElement(ForegroundShortcuts, { open: shortcutsOpen }),
      ))
    })

    // Going on to the pages for the first time starts SettingsTour; the input alone does not.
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

  let settingsOpen = true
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
      settingsOpen ? React.createElement(SettingsDialog, {
        page: settingsPage,
        id: null,
        roster: baseRoster,
        actions,
        useUpdate: sel => sel({}),
      }) : null,
      React.createElement(ShortcutsDialog, {
        open: shortcutsOpen,
        onCustomize: () => { actions.openSettings('shortcuts') },
        onClose: () => { shortcutsOpen = false },
      }),
    ))
  })

  try {
    // 1. Open the settings pages -> SettingsTour auto-starts at step 1 and marks background inert.
    renderAll()
    act(() => { dom.window.document.querySelector('.bt-intent-go').click() })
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

    // 6. Dismiss SettingsTour -> SettingsDialog retains background isolation until Settings itself closes.
    const tourCloseBtn = dom.window.document.querySelector('.bt-tour-close')
    assert.ok(tourCloseBtn)
    act(() => { tourCloseBtn.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(Boolean(bgShell.inert), true, 'SettingsDialog retains background isolation after tour dismisses')

    // 7. Close SettingsDialog -> background inert clears completely (zero leaked ref-counted inert locks).
    settingsOpen = false
    renderAll()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(Boolean(bgShell.inert), false, 'closing SettingsDialog releases all ref-counted inert locks')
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

test('Dialog enables focus trapping by default for masked and aria-modal dialogs, supports focusTrap: false opt-out, and restores focus on close', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="trigger" type="button">Open</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { Dialog, DIALOG_VARIANTS } = loadSettingsModule()
  const bg = dom.window.document.getElementById('bg')
  const trigger = dom.window.document.getElementById('trigger')
  const root = createRoot(dom.window.document.getElementById('root'))

  const pressTab = (shiftKey = false) => {
    const evt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
    act(() => {
      (dom.window.document.activeElement || dom.window.document.body).dispatchEvent(evt)
    })
    return evt
  }

  try {
    // Verify DIALOG_VARIANTS defaults: masked variants trap by default, maskless do not.
    for (const v of ['modal', 'console', 'palette', 'lightbox']) {
      assert.equal(DIALOG_VARIANTS[v].trap, true, `DIALOG_VARIANTS.${v}.trap must be true`)
    }
    for (const v of ['sheet', 'anchored', 'inline', 'coach', 'stage']) {
      assert.equal(DIALOG_VARIANTS[v].trap, false, `DIALOG_VARIANTS.${v}.trap must be false`)
    }

    // 1. Default masked modal traps Tab/Shift+Tab, marks background inert, and restores focus on close.
    trigger.focus()
    assert.equal(dom.window.document.activeElement, trigger)

    const renderDialog = (props) => act(() => {
      root.render(props
        ? React.createElement(Dialog, { label: 'Test dialog', ...props },
            React.createElement('button', { id: 'first', type: 'button' }, 'First'),
            React.createElement('button', { id: 'second', type: 'button' }, 'Second'))
        : null)
    })

    renderDialog({ variant: 'modal' })
    const first = dom.window.document.getElementById('first')
    const second = dom.window.document.getElementById('second')
    assert.equal(Boolean(bg.inert), true, 'masked modal marks background inert by default')
    assert.equal(dom.window.document.activeElement, first, 'focus moves to first focusable control on open')
    assert.equal(pressTab(false).defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, second)
    assert.equal(pressTab(false).defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, first, 'Tab wraps inside modal')
    assert.equal(pressTab(true).defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, second, 'Shift+Tab wraps backward inside modal')

    renderDialog(null)
    assert.equal(Boolean(bg.inert), false, 'closing modal releases background inert')
    assert.equal(dom.window.document.activeElement, trigger, 'closing modal restores focus to trigger')

    // 2. Portaled lightbox on document.body traps focus and restores focus on close.
    trigger.focus()
    renderDialog({ variant: 'lightbox', portalTarget: dom.window.document.body })
    assert.equal(Boolean(bg.inert), true, 'body-portaled lightbox marks background inert')
    assert.equal(dom.window.document.activeElement, dom.window.document.getElementById('first'))
    renderDialog(null)
    assert.equal(Boolean(bg.inert), false)
    assert.equal(dom.window.document.activeElement, trigger, 'closing lightbox restores focus to trigger')

    // 3. Maskless sheet with ariaModal: true (e.g. NewChat / CreateBot) keeps visible sidebar interactive by default.
    trigger.focus()
    renderDialog({ variant: 'sheet', ariaModal: true })
    assert.equal(Boolean(bg.inert), false, 'maskless ariaModal sheet does not inert visible sidebar by default')
    assert.equal(pressTab(false).defaultPrevented, false, 'maskless ariaModal sheet does not hijack Tab by default')
    renderDialog(null)

    // 3b. Maskless sheet can still opt into focusTrap: true explicitly.
    trigger.focus()
    renderDialog({ variant: 'sheet', ariaModal: true, focusTrap: true, autoFocus: true })
    assert.equal(Boolean(bg.inert), true, 'explicit focusTrap: true on sheet marks background inert')
    assert.ok(dom.window.document.activeElement === dom.window.document.getElementById('first'), 'opted-in sheet with autoFocus: true focuses first control')
    assert.equal(pressTab(false).defaultPrevented, true)
    assert.ok(dom.window.document.activeElement === dom.window.document.getElementById('second'))
    renderDialog(null)
    assert.equal(Boolean(bg.inert), false)
    assert.ok(dom.window.document.activeElement === trigger, 'closing opted-in sheet restores focus to trigger')

    // 4. Explicit focusTrap: false opts out on masked variants.
    trigger.focus()
    renderDialog({ variant: 'modal', focusTrap: false })
    assert.equal(Boolean(bg.inert), false, 'focusTrap: false on masked modal does not inert background')
    assert.equal(pressTab(false).defaultPrevented, false)
    renderDialog(null)

    // 5. autoFocus: false on a trapped Dialog focuses the dialog container instead of controls[0].
    trigger.focus()
    renderDialog({ variant: 'console', autoFocus: false, className: 'console-no-autofocus' })
    const consoleEl = dom.window.document.querySelector('.console-no-autofocus')
    assert.equal(Boolean(bg.inert), true, 'console with autoFocus: false still isolates background')
    assert.equal(dom.window.document.activeElement, consoleEl, 'autoFocus: false focuses container instead of first control')
    assert.equal(pressTab(false).defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, dom.window.document.getElementById('first'), 'Tab still moves into dialog controls')
    renderDialog(null)
    assert.equal(Boolean(bg.inert), false)
    assert.equal(dom.window.document.activeElement, trigger)
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('Nested local aria-modal Dialog inside a parent Dialog yields inert and Tab cleanly and restores focus on close', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app-bg"><button id="open-parent" type="button">Open</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { Dialog } = loadSettingsModule()
  const appBg = dom.window.document.getElementById('app-bg')
  const openBtn = dom.window.document.getElementById('open-parent')
  const root = createRoot(dom.window.document.getElementById('root'))

  function NestedHarness({ parentOpen, childOpen, onOpenChild, onCloseChild }) {
    const childInputRef = React.useRef(null)
    if (!parentOpen) return null
    return React.createElement(Dialog, { variant: 'console', label: 'Parent console', className: 'parent-console' },
      React.createElement('div', { id: 'parent-body' },
        React.createElement('button', { id: 'open-child', type: 'button', onClick: onOpenChild }, 'Open child')),
      childOpen ? React.createElement(Dialog, {
        variant: 'palette',
        local: true,
        label: 'Nested palette',
        initialFocusRef: childInputRef,
        onClose: onCloseChild,
        className: 'nested-palette',
      },
      React.createElement('input', { ref: childInputRef, id: 'child-input', type: 'text' }),
      React.createElement('button', { id: 'child-done', type: 'button' }, 'Done')) : null)
  }

  let parentOpen = true
  let childOpen = false
  const renderHarness = () => act(() => {
    root.render(React.createElement(NestedHarness, {
      parentOpen,
      childOpen,
      onOpenChild: () => { childOpen = true; renderHarness() },
      onCloseChild: () => { childOpen = false; renderHarness() },
    }))
  })

  const pressTab = (shiftKey = false) => {
    const evt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
    act(() => {
      (dom.window.document.activeElement || dom.window.document.body).dispatchEvent(evt)
    })
    return evt
  }

  try {
    openBtn.focus()
    renderHarness()
    const parentEl = dom.window.document.querySelector('.parent-console')
    const parentBody = dom.window.document.getElementById('parent-body')
    const openChildBtn = dom.window.document.getElementById('open-child')
    assert.ok(parentEl && parentBody && openChildBtn)
    assert.equal(Boolean(appBg.inert), true, 'parent Dialog isolates background shell')
    assert.equal(dom.window.document.activeElement, openChildBtn, 'focus enters parent Dialog on open')

    // Open nested local palette Dialog inside parent Dialog.
    act(() => { openChildBtn.click() })
    const childInput = dom.window.document.getElementById('child-input')
    const childDone = dom.window.document.getElementById('child-done')
    assert.ok(childInput && childDone)
    assert.equal(dom.window.document.activeElement, childInput, 'nested palette focuses initialFocusRef input')
    assert.equal(Boolean(appBg.inert), true, 'background stays inert while nested palette is open')
    assert.equal(Boolean(parentBody.inert), true, 'parent sibling content is inert while nested palette is open')

    // Tab cycles inside nested palette without escaping to parent.
    assert.equal(pressTab(false).defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, childDone)
    assert.equal(pressTab(false).defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, childInput)

    // Close nested palette with Escape -> focus returns to trigger inside parent Dialog.
    act(() => {
      childInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.querySelector('.nested-palette'), null)
    assert.equal(Boolean(parentBody.inert), false, 'parent content is interactive again after nested palette closes')
    assert.equal(Boolean(appBg.inert), true, 'background stays inert while parent Dialog remains open')
    assert.equal(dom.window.document.activeElement, openChildBtn, 'closing nested palette returns focus to trigger')

    // Close parent Dialog -> focus returns to background trigger and background inert clears.
    parentOpen = false
    renderHarness()
    assert.equal(Boolean(appBg.inert), false, 'closing parent Dialog clears background inert')
    assert.equal(dom.window.document.activeElement, openBtn, 'closing parent Dialog returns focus to trigger')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('SettingsDialog with paged && !hasKeyboard() focuses dialog container instead of search input (autoFocus: false)', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app-bg"><button id="open-settings" type="button">Settings</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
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

  dom.window.matchMedia = (query) => ({
    matches: query === '(pointer: coarse)',
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'iPad', userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' },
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
  dom.window.localStorage.setItem('ds-bot:settings-tour-v1', '1')

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog } = loadSettingsModule()
  const appBg = dom.window.document.getElementById('app-bg')
  const openBtn = dom.window.document.getElementById('open-settings')
  const root = createRoot(dom.window.document.getElementById('root'))

  const actions = {
    openSettings() {},
    closeSettings() {},
    providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
    folders: () => Promise.resolve({ team: '/work' }),
    setPrefs: () => Promise.resolve(),
  }

  try {
    openBtn.focus()
    act(() => {
      root.render(React.createElement(SettingsDialog, {
        page: 'general',
        id: null,
        roster: baseRoster,
        actions,
        useUpdate: sel => sel({}),
      }))
    })
    const dialogEl = dom.window.document.querySelector('[data-shortcut-modal="settings"]')
    const inputEl = dom.window.document.querySelector('.bt-intent-input')
    assert.ok(dialogEl && inputEl, 'SettingsDialog renders dialog and search input')
    assert.equal(dialogEl.hasAttribute('data-pages'), true, 'SettingsDialog opens in paged mode')
    assert.equal(Boolean(appBg.inert), true, 'SettingsDialog isolates background shell')
    assert.ok(dom.window.document.activeElement === dialogEl, 'on touch (paged && !hasKeyboard()), focus stays on dialog container rather than stealing to search input')
    assert.ok(dom.window.document.activeElement !== inputEl, 'search input is not focused on touch')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
    else delete globalThis.navigator
    globalThis.window = prev.window
    globalThis.document = prev.document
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

test('useModalFocusTrap yields Tab to owned popup menus so window bubble handlers can close them', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="bg-btn" type="button">Bg</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { Dialog, registerPopupOwner } = loadSettingsModule()
  const bg = dom.window.document.getElementById('bg')
  const root = createRoot(dom.window.document.getElementById('root'))

  let bubbleTabSeen = 0
  let bubbleDefaultPrevented = null

  function MenuChild({ menuOpen, onCloseMenu }) {
    const triggerRef = React.useRef(null)
    const menuRef = React.useRef(null)
    React.useLayoutEffect(() => registerPopupOwner(triggerRef, menuRef), [])
    React.useEffect(() => {
      if (!menuOpen) return undefined
      const onBubbleTab = (event) => {
        if (event.key !== 'Tab') return
        bubbleTabSeen += 1
        bubbleDefaultPrevented = event.defaultPrevented
        onCloseMenu()
        triggerRef.current?.focus({ preventScroll: true })
      }
      dom.window.addEventListener('keydown', onBubbleTab, false)
      return () => dom.window.removeEventListener('keydown', onBubbleTab, false)
    }, [menuOpen, onCloseMenu])
    return React.createElement(React.Fragment, null,
      React.createElement('button', { ref: triggerRef, id: 'menu-trigger', type: 'button' }, 'Open menu'),
      menuOpen ? ReactDOM.createPortal(
        React.createElement('div', { ref: menuRef, id: 'owned-menu', role: 'menu' },
          React.createElement('button', { id: 'menu-item-1', type: 'button', role: 'menuitem' }, 'Item 1')),
        dom.window.document.body,
      ) : null)
  }

  function PopupInModal({ menuOpen, onCloseMenu }) {
    return React.createElement(Dialog, { variant: 'modal', label: 'Modal with menu' },
      React.createElement(MenuChild, { menuOpen, onCloseMenu }),
      React.createElement('button', { id: 'next-btn', type: 'button' }, 'Next'))
  }

  let menuOpen = true
  const render = () => act(() => {
    root.render(React.createElement(PopupInModal, {
      menuOpen,
      onCloseMenu: () => { menuOpen = false; render() },
    }))
  })

  try {
    render()
    const menuEl = dom.window.document.getElementById('owned-menu')
    const menuItem = dom.window.document.getElementById('menu-item-1')
    const trigger = dom.window.document.getElementById('menu-trigger')
    assert.ok(menuEl && menuItem && trigger)
    assert.equal(Boolean(bg.inert), true, 'background is inert')
    assert.equal(Boolean(menuEl.inert), false, 'owned popup is not inert')

    menuItem.focus()
    assert.equal(dom.window.document.activeElement, menuItem)
    const evt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { menuItem.dispatchEvent(evt) })

    assert.equal(bubbleTabSeen, 1, 'window bubble Tab handler runs when focus is inside an owned popup')
    assert.equal(bubbleDefaultPrevented, false, 'useModalFocusTrap does not pre-empt Tab before the menu handler')
    assert.equal(dom.window.document.getElementById('owned-menu'), null, 'menu closed on Tab')
    assert.equal(dom.window.document.activeElement, trigger, 'focus returned to trigger')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('QuotaHoverRow inside a trapped console Dialog stays non-inert when portaled to body', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="bg-btn" type="button">Bg</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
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
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { Dialog, QuotaHoverRow } = loadSettingsModule()
  const bg = dom.window.document.getElementById('bg')
  const root = createRoot(dom.window.document.getElementById('root'))

  let refreshes = 0
  const quota = {
    status: 'ok',
    fetchedAt: Date.now(),
    groups: [{ label: null, windows: [{ window: '5h', remainingFraction: 0.75, resetAt: Date.now() + 3_600_000 }] }],
  }

  try {
    act(() => {
      root.render(React.createElement(Dialog, { variant: 'console', label: 'Settings console' },
        React.createElement(QuotaHoverRow, {
          route: 'claude',
          quota,
          loading: false,
          onRefresh: () => { refreshes += 1 },
        }, React.createElement('span', { className: 'row-label' }, 'Claude'))))
    })

    const row = dom.window.document.querySelector('.bt-la-hover-quota')
    assert.ok(row, 'QuotaHoverRow rendered inside console Dialog')
    assert.equal(Boolean(bg.inert), true, 'background is inert while console Dialog is open')

    // Click row to pin the body-portaled quota popover.
    act(() => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await act(async () => { await Promise.resolve() })

    const pop = dom.window.document.querySelector('.bt-la-q-pop')
    const refreshBtn = pop?.querySelector('.bt-la-q-refresh')
    assert.ok(pop && refreshBtn, 'quota popover and refresh button mounted in document.body')
    assert.equal(pop.parentElement, dom.window.document.body, 'quota popover is portaled to document.body')
    assert.equal(Boolean(pop.inert), false, 'owned quota popover must not be marked inert by console Dialog focus trap')
    assert.equal(refreshBtn.closest('[inert]'), null, 'refresh button inside quota popover is interactive')

    act(() => { refreshBtn.click() })
    assert.equal(refreshes, 1, 'refresh button inside portaled quota popover triggers onRefresh')

    // Tab and Shift+Tab cycle between the dialog and the role="region" quota popover with preventDefault().
    refreshBtn.focus()
    assert.equal(dom.window.document.activeElement, refreshBtn)
    const tabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { refreshBtn.dispatchEvent(tabEvt) })
    assert.equal(tabEvt.defaultPrevented, true, 'Tab from role="region" quota popover is trapped with preventDefault()')
    assert.equal(dom.window.document.activeElement, row, 'Tab wraps from quota popover refresh button back to row inside Dialog')

    const shiftTabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    act(() => { row.dispatchEvent(shiftTabEvt) })
    assert.equal(shiftTabEvt.defaultPrevented, true, 'Shift+Tab is trapped with preventDefault()')
    assert.equal(dom.window.document.activeElement, refreshBtn, 'Shift+Tab cycles back into quota popover refresh button')

    // Pressing Escape while focus is inside the pinned quota popover closes it and restores focus to the trigger row.
    const escEvt = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => { refreshBtn.dispatchEvent(escEvt) })
    assert.equal(dom.window.document.querySelector('.bt-la-q-pop'), null, 'Escape closes pinned quota popover')
    assert.equal(dom.window.document.activeElement, row, 'Escape restores focus to triggering QuotaHoverRow')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('Closing a lingering trapped Dialog while focus is inside an owned QuotaHoverRow popover restores returnFocus', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="bg-btn" type="button">Bg</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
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
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { Dialog, QuotaHoverRow, closeTopCloseLayer } = loadSettingsModule()
  const bgBtn = dom.window.document.getElementById('bg-btn')
  const root = createRoot(dom.window.document.getElementById('root'))

  const quota = {
    status: 'ok',
    fetchedAt: Date.now(),
    groups: [{ label: null, windows: [{ window: '5h', remainingFraction: 0.75, resetAt: Date.now() + 3_600_000 }] }],
  }

  let open = true
  let leaving = false
  const render = () => act(() => {
    root.render(React.createElement(Dialog, {
      variant: 'console',
      label: 'Settings console',
      open,
      leaving,
      onClose: () => {
        open = false
        leaving = true
        render()
      },
    }, React.createElement(QuotaHoverRow, {
      route: 'claude',
      quota,
      loading: false,
      onRefresh: () => {},
    }, React.createElement('span', { className: 'row-label' }, 'Claude'))))
  })

  try {
    bgBtn.focus()
    assert.equal(dom.window.document.activeElement, bgBtn)
    render()

    const row = dom.window.document.querySelector('.bt-la-hover-quota')
    assert.ok(row)
    act(() => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await act(async () => { await Promise.resolve() })

    const refreshBtn = dom.window.document.querySelector('.bt-la-q-refresh')
    assert.ok(refreshBtn)
    refreshBtn.focus()
    assert.equal(dom.window.document.activeElement, refreshBtn)

    // Close the Dialog via Cmd/Ctrl+W close layer while focus is still in the body-portaled popover.
    act(() => { closeTopCloseLayer() })
    await act(async () => { await Promise.resolve() })

    assert.equal(dom.window.document.activeElement, bgBtn, 'returnFocus is restored even while leaving dialog and owned popover are still mounted')

    // Finish exit animation and unmount both Dialog and QuotaHoverRow popover.
    leaving = false
    render()
    await act(async () => { await Promise.resolve() })

    assert.equal(dom.window.document.querySelector('.bt-la-q-pop'), null, 'owned popover unmounted with Dialog')
    assert.equal(dom.window.document.activeElement, bgBtn, 'focus remains on background trigger after exit animation completes')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('MemoryDialog MoveMenu stays non-inert, restores focus on Escape, and closes cleanly on Tab', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="bg-btn" type="button">Bg</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { MemoryDialog } = loadSettingsModule()
  const bg = dom.window.document.getElementById('bg')
  const root = createRoot(dom.window.document.getElementById('root'))

  const view = {
    entries: [{ scope: 'own', topic: 'Prefs', text: 'Uses dark theme', pinned: false, always: false }],
    summary: { text: 'Summary', at: Date.now() },
    fresh: true,
    summarizing: false,
    sizes: { own: 15, team: 0, group: 0 },
    limits: { own: 2000, team: 2000, group: 2000 },
    keys: { own: 'bot:alpha', team: 'team' },
    places: [
      { kind: 'bot', key: 'bot:alpha', name: 'Alpha' },
      { kind: 'bot', key: 'bot:beta', name: 'Beta' },
    ],
  }
  const actions = {
    memoryView: async () => view,
    closeMemory: () => {},
    memoryMove: async () => view,
    memoryForget: async () => view,
    memoryPin: async () => view,
    memoryLayer: async () => view,
    memoryAsk: async () => ({ reply: '', changes: [], view }),
    memoryRestore: async () => view,
    memoryTidyUndo: async () => view,
  }

  try {
    act(() => {
      root.render(React.createElement(MemoryDialog, {
        owner: { id: 'alpha', name: 'Alpha', group: false },
        actions,
      }))
    })
    await act(async () => { await Promise.resolve() })

    assert.equal(Boolean(bg.inert), true, 'background is inert while MemoryDialog is open')

    // Open options menu and navigate to All entries.
    const optsBtn = dom.window.document.querySelector('button[aria-label="Memory options"]')
    assert.ok(optsBtn)
    act(() => { optsBtn.click() })
    const allEntriesItem = [...dom.window.document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.includes('All entries'))
    assert.ok(allEntriesItem)
    act(() => { allEntriesItem.click() })
    await act(async () => { await Promise.resolve() })

    const moveBtn = dom.window.document.querySelector('button[aria-label="Move to…"]')
    assert.ok(moveBtn, 'Move to… trigger button rendered')
    act(() => { moveBtn.click() })
    await act(async () => { await Promise.resolve() })

    const moveMenu = dom.window.document.querySelector('.bt-mem-move')
    const menuItems = moveMenu ? [...moveMenu.querySelectorAll('[role="menuitem"]')] : []
    assert.ok(moveMenu && menuItems.length > 0, 'MoveMenu rendered with menu items')
    assert.equal(Boolean(moveMenu.inert), false, 'MoveMenu sibling popup is not marked inert by MemoryDialog focus trap')
    assert.equal(menuItems[0].closest('[inert]'), null, 'MoveMenu item is interactive')

    // Escape closes MoveMenu and returns focus to the Move to… trigger button.
    menuItems[0].focus()
    assert.equal(dom.window.document.activeElement, menuItems[0])
    act(() => { menuItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    assert.equal(moveMenu.hasAttribute('data-leaving'), true, 'Escape starts closing MoveMenu')
    assert.equal(dom.window.document.activeElement, moveBtn, 'Escape restores focus to Move to… button')

    // Re-open MoveMenu and verify Tab closes it cleanly while keeping focus trapped inside MemoryDialog.
    act(() => { moveBtn.click() })
    await act(async () => { await Promise.resolve() })
    const reopenedMenu = dom.window.document.querySelector('.bt-mem-move')
    const reopenedItem = reopenedMenu?.querySelector('[role="menuitem"]')
    assert.ok(reopenedMenu && reopenedItem)
    reopenedItem.focus()
    const tabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { reopenedItem.dispatchEvent(tabEvt) })
    assert.equal(tabEvt.defaultPrevented, true, 'Tab stays trapped inside MemoryDialog after MoveMenu closes')
    const dialogEl = dom.window.document.querySelector('.bt-mem')
    assert.equal(dialogEl.contains(dom.window.document.activeElement), true, 'focus stays inside MemoryDialog after Tab from MoveMenu')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('QuotaHoverRow Escape while pinned leaves focus on another dialog control untouched', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="bg-btn" type="button">Bg</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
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
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { Dialog, QuotaHoverRow } = loadSettingsModule()
  const root = createRoot(dom.window.document.getElementById('root'))

  const quota = {
    status: 'ok',
    fetchedAt: Date.now(),
    groups: [{ label: null, windows: [{ window: '5h', remainingFraction: 0.75, resetAt: Date.now() + 3_600_000 }] }],
  }

  try {
    act(() => {
      root.render(React.createElement(Dialog, { variant: 'console', label: 'Settings console' },
        React.createElement(QuotaHoverRow, {
          route: 'claude',
          quota,
          loading: false,
          onRefresh: () => {},
        }, React.createElement('span', { className: 'row-label' }, 'Claude')),
        React.createElement('button', { id: 'other-ctrl', type: 'button' }, 'Sign out')))
    })

    const row = dom.window.document.querySelector('.bt-la-hover-quota')
    const otherCtrl = dom.window.document.getElementById('other-ctrl')
    assert.ok(row && otherCtrl)

    // Pin the quota popover, then move focus to another control in the same dialog.
    act(() => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await act(async () => { await Promise.resolve() })
    assert.ok(dom.window.document.querySelector('.bt-la-q-pop'), 'quota popover is pinned open')

    otherCtrl.focus()
    assert.equal(dom.window.document.activeElement, otherCtrl)

    // Pressing Escape dismisses the pinned popover without stealing focus back to the quota row.
    const escEvt = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => { otherCtrl.dispatchEvent(escEvt) })
    assert.equal(dom.window.document.querySelector('.bt-la-q-pop'), null, 'Escape dismisses pinned quota popover')
    assert.equal(dom.window.document.activeElement, otherCtrl, 'focus remains on the other dialog control')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('MemoryDialog Shift+Tab from Memory options menu when view is null wraps to Close memory instead of a leaving menu item', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="bg"><button id="bg-btn" type="button">Bg</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.Event = dom.window.Event
  globalThis.getComputedStyle = dom.window.getComputedStyle
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { createRoot } = await import('react-dom/client')
  const { MemoryDialog } = loadSettingsModule()
  const root = createRoot(dom.window.document.getElementById('root'))

  const actions = {
    memoryView: () => new Promise(() => {}),
    closeMemory: () => {},
  }

  try {
    act(() => {
      root.render(React.createElement(MemoryDialog, {
        owner: { id: 'alpha', name: 'Alpha', group: false },
        actions,
      }))
    })
    await act(async () => { await Promise.resolve() })

    const optsBtn = dom.window.document.querySelector('button[aria-label="Memory options"]')
    const closeBtn = dom.window.document.querySelector('button[aria-label="Close memory"]')
    const input = dom.window.document.querySelector('.bt-mem-input')
    assert.ok(optsBtn && closeBtn && input)
    assert.equal(input.disabled, true, 'footer input is disabled while view is null')
    assert.equal(dom.window.document.activeElement, optsBtn, 'Memory options is the first focusable control')

    // Open Memory options menu and focus the first menu item.
    act(() => { optsBtn.click() })
    const menu = dom.window.document.querySelector('.bt-mem-menu')
    const allEntriesItem = menu?.querySelector('[role="menuitem"]')
    assert.ok(menu && allEntriesItem)
    allEntriesItem.focus()
    assert.equal(dom.window.document.activeElement, allEntriesItem)

    // Shift+Tab must close the menu and wrap directly to Close memory, never landing on a leaving menu item.
    const shiftTabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    act(() => { allEntriesItem.dispatchEvent(shiftTabEvt) })
    assert.equal(shiftTabEvt.defaultPrevented, true, 'Shift+Tab is handled by the focus trap')
    assert.equal(menu.hasAttribute('data-leaving'), true, 'Memory options menu enters leaving state')
    assert.equal(dom.window.document.activeElement, closeBtn, 'Shift+Tab wraps to Close memory instead of a leaving menu item')

    // Subsequent Tab/Shift+Tab during the linger window also skips leaving menu items.
    const tabAgain = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { closeBtn.dispatchEvent(tabAgain) })
    assert.equal(dom.window.document.activeElement, optsBtn, 'Tab wraps back to Memory options, skipping leaving menu items')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('SettingsDialog moves focus to search input when clicking All settings on keyboard devices, and keeps container focus on touch', async () => {
  for (const coarse of [false, true]) {
    const dom = new JSDOM('<!doctype html><html><body><div id="app-bg"><button id="open-settings" type="button">Settings</button></div><div id="root"></div></body></html>', { url: 'http://localhost/' })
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
      MouseEvent: globalThis.MouseEvent,
      Event: globalThis.Event,
      localStorage: globalThis.localStorage,
      getComputedStyle: globalThis.getComputedStyle,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    }

    dom.window.matchMedia = (query) => ({
      matches: coarse && query === '(pointer: coarse)',
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })
    globalThis.window = dom.window
    globalThis.document = dom.window.document
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: coarse ? 'iPad' : 'MacIntel', userAgent: coarse ? 'Mozilla/5.0 (iPad)' : 'Mozilla/5.0 (Macintosh)' },
    })
    globalThis.HTMLElement = dom.window.HTMLElement
    globalThis.Element = dom.window.Element
    globalThis.Node = dom.window.Node
    globalThis.MutationObserver = dom.window.MutationObserver
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
    globalThis.KeyboardEvent = dom.window.KeyboardEvent
    globalThis.MouseEvent = dom.window.MouseEvent
    globalThis.Event = dom.window.Event
    globalThis.localStorage = dom.window.localStorage
    globalThis.getComputedStyle = dom.window.getComputedStyle
    globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
    globalThis.cancelAnimationFrame = id => clearTimeout(id)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    dom.window.localStorage.setItem('ds-bot:settings-tour-v1', '1')

    const { createRoot } = await import('react-dom/client')
    const { SettingsDialog } = loadSettingsModule()
    const root = createRoot(dom.window.document.getElementById('root'))

    const actions = {
      openSettings() {},
      closeSettings() {},
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      folders: () => Promise.resolve({ team: '/work' }),
      setPrefs: () => Promise.resolve(),
    }

    try {
      act(() => {
        root.render(React.createElement(SettingsDialog, {
          page: 'overview',
          id: null,
          roster: baseRoster,
          actions,
          useUpdate: sel => sel({}),
        }))
      })

      const allBtn = dom.window.document.querySelector('.bt-intent-go')
      assert.ok(allBtn, 'All settings button is visible in input mode')
      // Simulate real user click: button receives focus, then unmounts when paged flips to true.
      act(() => {
        allBtn.focus()
        allBtn.click()
      })
      await act(async () => { await Promise.resolve() })

      const dialogEl = dom.window.document.querySelector('[data-shortcut-modal="settings"]')
      const inputEl = dom.window.document.querySelector('.bt-intent-input')
      assert.ok(dialogEl && inputEl)
      assert.equal(dialogEl.hasAttribute('data-pages'), true, 'clicking All settings switches to paged mode')
      if (coarse) {
        assert.equal(dom.window.document.activeElement, dialogEl, 'on touch, focus stays on dialog container after clicking All settings')
      } else {
        assert.equal(dom.window.document.activeElement, inputEl, 'with a keyboard, focus moves to search input after clicking All settings')
      }
    } finally {
      act(() => { root.unmount() })
      dom.window.close()
      if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
      else delete globalThis.navigator
      globalThis.window = prev.window
      globalThis.document = prev.document
      globalThis.HTMLElement = prev.HTMLElement
      globalThis.Element = prev.Element
      globalThis.Node = prev.Node
      globalThis.MutationObserver = prev.MutationObserver
      globalThis.ResizeObserver = prev.ResizeObserver
      globalThis.KeyboardEvent = prev.KeyboardEvent
      globalThis.MouseEvent = prev.MouseEvent
      globalThis.Event = prev.Event
      globalThis.localStorage = prev.localStorage
      globalThis.getComputedStyle = prev.getComputedStyle
      globalThis.requestAnimationFrame = prev.requestAnimationFrame
      globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
    }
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
