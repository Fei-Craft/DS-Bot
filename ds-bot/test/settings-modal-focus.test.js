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
      export { PopoverMenu, useAnchoredMenu } from './src/client/ui/popover.js'
      export { acquireInert, ESCAPE_PRIORITY, releaseInert, useEscape, useInert, useModalFocusTrap } from './src/client/overlay-hooks.js'
      export { TOUR_SEEN_KEY } from './src/client/settings-tour.js'
      export { CommandPalette } from './src/client/palette.js'
      export { FolderMenu } from './src/client/folder-menu.js'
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

    // 3. Maskless sheet with ariaModal: true (e.g. NewChat / CreateBot) must NOT inert the visible sidebar.
    trigger.focus()
    renderDialog({ variant: 'sheet', ariaModal: true })
    assert.equal(Boolean(bg.inert), false, 'unmasked ariaModal sheet must not inert visible background/sidebar')
    assert.equal(pressTab(false).defaultPrevented, false, 'unmasked ariaModal sheet does not trap Tab')
    renderDialog(null)
    assert.equal(Boolean(bg.inert), false)

    // 4. Explicit focusTrap: false opts out even when ariaModal: true (e.g. Inbox) or masked.
    trigger.focus()
    renderDialog({ variant: 'sheet', ariaModal: true, focusTrap: false })
    assert.equal(Boolean(bg.inert), false, 'focusTrap: false on ariaModal sheet does not inert background')
    assert.equal(pressTab(false).defaultPrevented, false, 'focusTrap: false does not hijack Tab')
    renderDialog(null)

    trigger.focus()
    renderDialog({ variant: 'modal', focusTrap: false })
    assert.equal(Boolean(bg.inert), false, 'focusTrap: false on masked modal does not inert background')
    assert.equal(pressTab(false).defaultPrevented, false)
    renderDialog(null)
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

test('Dialog: unmasked sheet does not inert sidebar, autoFocus: false focuses container, and Tab yields to open menus', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="sidebar"><button id="side-btn">Side</button></div><div id="app"></div></body>')
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
    Event: dom.window.Event,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: el => dom.window.getComputedStyle(el),
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const { Dialog } = loadSettingsModule()
  const root = createRoot(dom.window.document.getElementById('app'))
  const sidebar = dom.window.document.getElementById('sidebar')
  try {
    // 1. Unmasked sheet with ariaModal: true must NOT inert the visible sidebar.
    act(() => {
      root.render(React.createElement(Dialog, {
        open: true,
        variant: 'sheet',
        ariaModal: true,
        portal: true,
        label: 'New chat',
        className: 'test-sheet',
        onClose: () => {},
      }, React.createElement('button', { type: 'button', className: 'sheet-btn' }, 'Start')))
    })
    assert.equal(Boolean(sidebar.inert), false, 'unmasked sheet must not inert the visible sidebar')

    // 2. Masked console with autoFocus: false must focus container instead of controls[0].
    act(() => {
      root.render(React.createElement(Dialog, {
        open: true,
        variant: 'console',
        autoFocus: false,
        portal: true,
        label: 'Settings',
        className: 'test-console',
        onClose: () => {},
      },
      React.createElement('input', { type: 'text', className: 'console-input' }),
      React.createElement('div', { role: 'menu', className: 'inline-menu' },
        React.createElement('button', { type: 'button', role: 'menuitem', className: 'inline-menuitem' }, 'Item'))))
    })
    const consoleDlg = dom.window.document.querySelector('.test-console')
    const consoleInput = dom.window.document.querySelector('.console-input')
    const menuItem = dom.window.document.querySelector('.inline-menuitem')
    assert.equal(Boolean(sidebar.inert), true, 'masked console traps and inerts background sidebar')
    assert.equal(dom.window.document.activeElement, consoleDlg, 'autoFocus: false focuses container instead of controls[0]')
    assert.notEqual(dom.window.document.activeElement, consoleInput)

    // 3. Tab inside an open popup menu yields to the menu instead of being swallowed by capture trap.
    act(() => { menuItem.focus() })
    let sawBubble = false
    const onBubble = () => { sawBubble = true }
    dom.window.addEventListener('keydown', onBubble)
    const tabEv = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { menuItem.dispatchEvent(tabEv) })
    dom.window.removeEventListener('keydown', onBubble)
    assert.equal(tabEv.defaultPrevented, false, 'useModalFocusTrap must not preventDefault Tab inside an open menu')
    assert.equal(sawBubble, true, 'Tab inside an open menu must bubble to the menu Tab handler')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('CommandPalette traps Tab from the last listbox result back to the search input instead of escaping', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>')
  dom.window.Element.prototype.scrollIntoView = () => {}
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
    Event: dom.window.Event,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: el => dom.window.getComputedStyle(el),
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const { CommandPalette } = loadSettingsModule()
  const root = createRoot(dom.window.document.getElementById('app'))
  try {
    const paletteRoster = {
      ...baseRoster,
      bots: [
        ...baseRoster.bots,
        { id: 'bot-2', name: 'Helper', role: 'Assistant', session: 'sess-2', parts: ['sess-2'], look: 'sky' },
      ],
      rooms: [],
      exchangeTurns: {},
    }
    const actions = {
      closePalette() {},
      openSession() {},
      openSettings() {},
      openNewChat() {},
      openMemory() {},
      openInbox() {},
      setFlags: async () => {},
    }
    act(() => {
      root.render(React.createElement(CommandPalette, {
        start: '',
        token: 1,
        roster: paletteRoster,
        actions,
        useSessions: fn => fn({ byId: {}, projectionsBySession: {} }),
      }))
    })
    const input = dom.window.document.querySelector('.bt-palette input')
    const options = Array.from(dom.window.document.querySelectorAll('#bt-palette-list [role="option"]'))
    assert.ok(input, 'search input renders')
    assert.ok(options.length >= 2, `expected multiple result buttons in listbox, got ${options.length}`)

    const lastOption = options.at(-1)
    act(() => { lastOption.focus() })
    assert.equal(dom.window.document.activeElement, lastOption)

    const tabFwd = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { lastOption.dispatchEvent(tabFwd) })
    assert.equal(tabFwd.defaultPrevented, true, 'Tab on last listbox option must be trapped by CommandPalette dialog')
    assert.equal(dom.window.document.activeElement, input, 'Tab on last listbox option wraps focus back to search input')

    const tabBack = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    act(() => { input.dispatchEvent(tabBack) })
    assert.equal(tabBack.defaultPrevented, true, 'Shift+Tab on search input must be trapped')
    assert.equal(dom.window.document.activeElement, lastOption, 'Shift+Tab on search input wraps focus to last listbox option')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('FolderMenu manual path view traverses Tab from path field to Use this folder and Add folder without discarding input', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>')
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: el => dom.window.getComputedStyle(el),
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const setNativeValue = (el, val) => {
    const proto = el.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val)
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  }
  const { createRoot } = await import('react-dom/client')
  const { FolderMenu } = loadSettingsModule()
  const root = createRoot(dom.window.document.getElementById('app'))
  try {
    // 1. Single-folder mode: input -> Tab -> "Use this folder" keeps menu open and preserves typed path.
    const picked = []
    const actions = { folders: async () => ({ picker: 'type', folders: [] }) }
    await act(async () => {
      root.render(React.createElement(FolderMenu, {
        value: '',
        actions,
        onPick: dir => picked.push(dir),
      }))
      await Promise.resolve()
    })
    const trigger = dom.window.document.querySelector('button.bt-folder-trigger')
    assert.ok(trigger, 'FolderMenu trigger renders')
    await act(async () => { trigger.click(); await Promise.resolve() })
    const enterPathItem = Array.from(dom.window.document.querySelectorAll('[role="menuitem"]'))
      .find(el => /enter a path/i.test(el.textContent || ''))
    assert.ok(enterPathItem, 'Enter a path menu item renders')
    await act(async () => { enterPathItem.click(); await Promise.resolve() })

    const pathInput = dom.window.document.querySelector('input.bt-folder-input')
    const useBtn = dom.window.document.querySelector('button.bt-folder-use')
    assert.ok(pathInput && useBtn, 'manual path input and Use this folder button render')
    act(() => { setNativeValue(pathInput, '/tmp/example-dir') })
    assert.equal(useBtn.disabled, false, 'Use this folder enables after typing a path')

    act(() => { pathInput.focus() })
    const tabToUse = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { pathInput.dispatchEvent(tabToUse) })
    assert.equal(tabToUse.defaultPrevented, true, 'Tab from path input must be handled within form view')
    assert.equal(dom.window.document.activeElement, useBtn, 'Tab focuses Use this folder instead of closing the menu')
    assert.ok(dom.window.document.querySelector('.bt-folder-view'), 'FolderMenu stays open with typed path intact')
    await act(async () => { useBtn.click(); await Promise.resolve() })
    assert.deepEqual(picked, ['/tmp/example-dir'], 'clicking Use this folder commits typed path')

    // 2. Multi-folder mode: textarea -> Tab -> "Add folder" -> Shift+Tab -> textarea -> Tab past boundary closes.
    const committed = []
    await act(async () => {
      root.render(React.createElement(FolderMenu, {
        value: '/tmp/primary',
        extraDirs: ['/tmp/existing'],
        multiple: true,
        actions,
        onCommit: sel => committed.push(sel),
      }))
      await Promise.resolve()
    })
    const multiTrigger = dom.window.document.querySelector('button.bt-folder-trigger')
    await act(async () => { multiTrigger.click(); await Promise.resolve() })
    const enterPathsItem = Array.from(dom.window.document.querySelectorAll('[role="menuitem"]'))
      .find(el => /enter paths/i.test(el.textContent || ''))
    assert.ok(enterPathsItem, 'Enter paths menu item renders in multi mode')
    await act(async () => { enterPathsItem.click(); await Promise.resolve() })

    const pathArea = dom.window.document.querySelector('textarea.bt-folder-textarea')
    const addBtn = dom.window.document.querySelector('button.bt-folder-use')
    assert.ok(pathArea && addBtn, 'multi-path textarea and Add folder button render')
    act(() => { setNativeValue(pathArea, '/tmp/extra-two') })
    assert.equal(addBtn.disabled, false, 'Add folder enables after typing a path')

    act(() => { pathArea.focus() })
    const tabToAdd = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { pathArea.dispatchEvent(tabToAdd) })
    assert.equal(tabToAdd.defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, addBtn, 'Tab from textarea focuses Add folder')

    const shiftTabBack = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    act(() => { addBtn.dispatchEvent(shiftTabBack) })
    assert.equal(shiftTabBack.defaultPrevented, true)
    assert.equal(dom.window.document.activeElement, pathArea, 'Shift+Tab from Add folder returns to textarea')

    // Tabbing past the last control (Add folder) dismisses cleanly and restores trigger focus.
    act(() => { addBtn.focus() })
    const tabPastEnd = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { addBtn.dispatchEvent(tabPastEnd) })
    assert.equal(tabPastEnd.defaultPrevented, false)
    assert.equal(dom.window.document.activeElement, multiTrigger, 'Tab past last form control dismisses and restores trigger focus')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('PopoverMenu marks leaving menu inert and wraps Tab/Shift+Tab at modal focus boundaries', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="bg"><button id="bg-btn">BG</button></div><div id="app"></div></body>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const { Dialog, PopoverMenu, useAnchoredMenu } = loadSettingsModule()

  function ModalWithBoundaryMenus() {
    const firstMenu = useAnchoredMenu(160, 'left')
    const lastMenu = useAnchoredMenu(160, 'right')
    return React.createElement(Dialog, {
      open: true,
      variant: 'modal',
      label: 'Boundary modal',
      onClose: () => {},
    },
    React.createElement('button', {
      ref: firstMenu.button,
      id: 'first-trigger',
      type: 'button',
      onClick: () => (firstMenu.isOpen ? firstMenu.close() : firstMenu.open()),
    }, 'First Menu'),
    React.createElement('button', { id: 'mid-btn', type: 'button' }, 'Middle'),
    React.createElement('button', {
      ref: lastMenu.button,
      id: 'last-trigger',
      type: 'button',
      onClick: () => (lastMenu.isOpen ? lastMenu.close() : lastMenu.open()),
    }, 'Last Menu'),
    React.createElement(PopoverMenu, {
      menuRef: firstMenu.menu,
      place: firstMenu.shownPlace,
      leaving: firstMenu.leaving,
      label: 'First menu',
    }, React.createElement('button', { type: 'button', role: 'menuitem', id: 'first-item' }, 'Alpha')),
    React.createElement(PopoverMenu, {
      menuRef: lastMenu.menu,
      place: lastMenu.shownPlace,
      leaving: lastMenu.leaving,
      label: 'Last menu',
    }, React.createElement('button', { type: 'button', role: 'menuitem', id: 'last-item' }, 'Omega')))
  }

  const root = createRoot(dom.window.document.getElementById('app'))
  try {
    await act(async () => { root.render(React.createElement(ModalWithBoundaryMenus)) })
    const firstTrigger = dom.window.document.getElementById('first-trigger')
    const lastTrigger = dom.window.document.getElementById('last-trigger')

    // 1. Open menu on the LAST modal trigger -> Tab wraps cleanly to FIRST modal control and marks menu inert.
    await act(async () => { lastTrigger.click() })
    const lastMenuEl = dom.window.document.querySelector('[aria-label="Last menu"]')
    const lastItem = dom.window.document.getElementById('last-item')
    assert.ok(lastMenuEl && lastItem, 'last menu opens')
    assert.equal(Boolean(lastMenuEl.inert), false)
    assert.equal(lastMenuEl.hasAttribute('inert'), false)
    act(() => { lastItem.focus() })
    const tabWrapFwd = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { lastItem.dispatchEvent(tabWrapFwd) })
    assert.equal(tabWrapFwd.defaultPrevented, true, 'Tab at last modal boundary prevents native escape to browser chrome')
    assert.equal(dom.window.document.activeElement, firstTrigger, 'Tab wraps cleanly to first modal control')
    assert.equal(lastMenuEl.inert, true, 'leaving PopoverMenu is marked inert immediately')
    assert.equal(lastMenuEl.hasAttribute('inert'), true, 'leaving PopoverMenu sets inert attribute')

    // 2. Open menu on the FIRST modal trigger -> Shift+Tab wraps cleanly to LAST modal control and marks menu inert.
    await act(async () => { firstTrigger.click() })
    const firstMenuEl = dom.window.document.querySelector('[aria-label="First menu"]')
    const firstItem = dom.window.document.getElementById('first-item')
    assert.ok(firstMenuEl && firstItem, 'first menu opens')
    act(() => { firstItem.focus() })
    const tabWrapBack = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    act(() => { firstItem.dispatchEvent(tabWrapBack) })
    assert.equal(tabWrapBack.defaultPrevented, true, 'Shift+Tab at first modal boundary prevents native escape')
    assert.equal(dom.window.document.activeElement, lastTrigger, 'Shift+Tab wraps cleanly to last modal control')
    assert.equal(firstMenuEl.inert, true, 'leaving first PopoverMenu is marked inert immediately')

    // 3. Reopening the leaving PopoverMenu inside the modal within 120ms clears inert BEFORE
    //    focusFirstMenuItem runs (syncModalFocusTraps releases modal trap lock before .focus()).
    await act(async () => { await Promise.resolve() })
    let inertAtFocusTime = null
    const origFocus = firstItem.focus.bind(firstItem)
    firstItem.focus = (...args) => {
      inertAtFocusTime = Boolean(firstMenuEl.inert || firstMenuEl.hasAttribute('inert'))
      return origFocus(...args)
    }
    await act(async () => { firstTrigger.click() })
    assert.equal(inertAtFocusTime, false, 'menu must already be non-inert when focusFirstMenuItem calls .focus()')
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    const reopenedFirst = dom.window.document.querySelector('[aria-label="First menu"]')
    assert.equal(reopenedFirst, firstMenuEl, 'reuses leaving PopoverMenu node during 120ms linger')
    assert.equal(reopenedFirst.inert, false, 'reopened PopoverMenu inside modal must not remain inert')
    assert.equal(reopenedFirst.hasAttribute('inert'), false, 'reopened PopoverMenu must clear inert attribute')
    assert.equal(dom.window.document.activeElement, dom.window.document.getElementById('first-item'), 'focus enters reopened menu item')
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

test('Raw useAnchoredMenu caller clears ref-counted inert lock when reopened within linger window after Tab dismissal', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const { useAnchoredMenu } = loadSettingsModule()

  function RawAnchoredMenuCaller() {
    const m = useAnchoredMenu(160, 'left')
    return React.createElement('div', null,
      React.createElement('button', {
        ref: m.button,
        id: 'raw-trigger',
        type: 'button',
        onClick: () => (m.isOpen ? m.close() : m.open()),
      }, 'Raw menu'),
      m.shownPlace && React.createElement('div', {
        ref: m.menu,
        id: 'raw-menu',
        role: 'menu',
        'data-leaving': m.leaving ? '' : undefined,
      }, React.createElement('button', { type: 'button', role: 'menuitem', id: 'raw-item' }, 'Item 1')))
  }

  const root = createRoot(dom.window.document.getElementById('app'))
  try {
    await act(async () => { root.render(React.createElement(RawAnchoredMenuCaller)) })
    const trigger = dom.window.document.getElementById('raw-trigger')
    await act(async () => { trigger.click() })
    const menuEl = dom.window.document.getElementById('raw-menu')
    const item = dom.window.document.getElementById('raw-item')
    assert.ok(menuEl && item)
    act(() => { item.focus() })

    // Dismiss with Tab -> acquires inert lock synchronously during linger.
    const tabEv = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { item.dispatchEvent(tabEv) })
    assert.equal(menuEl.inert, true, 'raw anchored menu is marked inert while lingering after Tab dismissal')
    assert.equal(menuEl.hasAttribute('inert'), true)

    // Reopen before the 120ms linger timer unmounts the node -> lock must release cleanly.
    await act(async () => { trigger.click() })
    assert.equal(dom.window.document.getElementById('raw-menu'), menuEl, 'reuses same DOM node during linger')
    assert.equal(menuEl.inert, false, 'reopened raw anchored menu must not stay stuck inert')
    assert.equal(menuEl.hasAttribute('inert'), false)
  } finally {
    act(() => { root.unmount() })
    dom.window.close()
    Object.assign(globalThis, prev)
  }
})

