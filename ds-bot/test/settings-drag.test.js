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
    contents: "export { SettingsDialog } from './src/client/settings.js'",
    resolveDir: join(repoRoot, 'ds-bot'),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const primitivesStub = { IconSettingsOutlineMedium: () => null }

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

const roster = {
  bots: [{ id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/deepseek-chat' }],
  rooms: [],
  models: [{ ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', providerName: 'DeepSeek' }],
  byId: { chief: { id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/deepseek-chat' } },
  roomsById: {},
  prefs: { enterToSend: true },
  browser: true,
}
const actions = {
  openSettings() {},
  closeSettings() {},
  providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
  folders: () => Promise.resolve({ team: '/work' }),
  setPrefs: () => Promise.resolve(),
}

// The window is 1440x900 and the dialog is 1100x780, centered in it. jsdom lays nothing out,
// so the two boxes the drag reads are stubbed to that.
const FRAME = { left: 0, top: 0, right: 1440, bottom: 900 }
const BOX = { left: 170, top: 60, right: 1270, bottom: 840, width: 1100, height: 780 }
const rect = box => ({ ...box, x: box.left, y: box.top, toJSON() {} })
// The dialog's own box follows the transform it was given, as a laid-out page would report it.
const boxOf = (dialog) => {
  const moved = /translate\((-?\d+)px, (-?\d+)px\)/.exec(dialog.style.transform)
  const dx = moved ? Number(moved[1]) : 0
  const dy = moved ? Number(moved[2]) : 0
  return rect({ left: BOX.left + dx, top: BOX.top + dy, right: BOX.right + dx, bottom: BOX.bottom + dy, width: BOX.width, height: BOX.height })
}

test('Settings moves with a header drag, keeps its header reachable, and starts centered again', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    localStorage: globalThis.localStorage,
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
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' } })
  // Keep the first-open walkthrough out of the way.
  dom.window.localStorage.setItem('ds-bot:settings-tour-v1', '1')

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog } = loadSettingsModule()
  let root = createRoot(dom.window.document.getElementById('root'))
  const draw = () => act(() => {
    root.render(React.createElement(SettingsDialog, { page: 'general', id: null, roster, actions, useUpdate: sel => sel({}) }))
  })
  const pointer = (type, target, clientX, clientY) => act(() => {
    target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }))
  })

  try {
    draw()
    const dialog = dom.window.document.querySelector('.bt-settings')
    const head = dom.window.document.querySelector('.bt-settings-head')
    assert.ok(dialog && head, 'SettingsDialog renders its header')
    dialog.getBoundingClientRect = () => boxOf(dialog)
    dialog.parentElement.getBoundingClientRect = () => rect(FRAME)

    // 1. A drag on the header moves the dialog by the pointer's travel.
    pointer('pointerdown', head, 400, 80)
    assert.equal(dialog.hasAttribute('data-dragging'), true, 'the drag is on while the button is held')
    pointer('pointermove', dom.window, 600, 200)
    assert.equal(dialog.style.transform, 'translate(200px, 120px)')
    pointer('pointerup', dom.window, 600, 200)
    assert.equal(dialog.hasAttribute('data-dragging'), false, 'releasing ends the drag')
    assert.equal(dialog.style.transform, 'translate(200px, 120px)', 'the dialog stays where it was dropped')

    // 2. A second drag continues from there instead of jumping back.
    pointer('pointerdown', head, 600, 200)
    pointer('pointermove', dom.window, 650, 230)
    assert.equal(dialog.style.transform, 'translate(250px, 150px)')
    pointer('pointerup', dom.window, 650, 230)

    // 3. Dragging far past the top-left corner stops with the header still inside the window:
    // the top edge at the frame's top and 72px of the dialog on screen.
    pointer('pointerdown', head, 650, 230)
    pointer('pointermove', dom.window, -5000, -5000)
    assert.equal(dialog.style.transform, 'translate(-1198px, -60px)')
    pointer('pointerup', dom.window, -5000, -5000)

    // 4. A drag on a header button (the section guide) is the button's, not a move.
    const guide = head.querySelector('button')
    assert.ok(guide, 'the header has a button')
    const before = dialog.style.transform
    pointer('pointerdown', guide, 900, 80)
    pointer('pointermove', dom.window, 1000, 300)
    assert.equal(dialog.hasAttribute('data-dragging'), false, 'a button press never starts a drag')
    assert.equal(dialog.style.transform, before)

    // 5. A drag back toward the middle starts from where the dialog is now.
    pointer('pointerdown', head, 400, 80)
    pointer('pointermove', dom.window, 1200, 700)
    pointer('pointerup', dom.window, 1200, 700)
    assert.equal(dialog.style.transform, 'translate(-398px, 560px)')

    // 6. A smaller window clamps the moved dialog again, so its header stays reachable:
    // 468px down puts the top edge above the 600px frame's bottom.
    dialog.parentElement.getBoundingClientRect = () => rect({ left: 0, top: 0, right: 800, bottom: 600 })
    act(() => { dom.window.dispatchEvent(new dom.window.Event('resize')) })
    assert.equal(dialog.style.transform, 'translate(-398px, 468px)', 'the offset is clamped to the smaller window')

    // 7. Closing and opening Settings again starts centered.
    act(() => root.unmount())
    root = createRoot(dom.window.document.getElementById('root'))
    draw()
    const reopened = dom.window.document.querySelector('.bt-settings')
    assert.ok(reopened)
    assert.equal(reopened.style.transform, '', 'a reopened dialog is centered again')
    assert.equal(reopened.hasAttribute('data-dragging'), false)
  } finally {
    act(() => root.unmount())
    globalThis.window = saved.window
    globalThis.document = saved.document
    Object.defineProperty(globalThis, 'navigator', saved.navigator)
    for (const key of ['HTMLElement', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'Event', 'MouseEvent', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']) {
      globalThis[key] = saved[key]
    }
    dom.window.close()
  }
})

test('Settings does not drag at phone width, where the dialog fills the screen', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    localStorage: globalThis.localStorage,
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
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'iPhone', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' } })
  dom.window.localStorage.setItem('ds-bot:settings-tour-v1', '1')
  dom.window.matchMedia = query => ({ matches: query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog } = loadSettingsModule()
  const root = createRoot(dom.window.document.getElementById('root'))
  const pointer = (type, target, clientX, clientY) => act(() => {
    target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }))
  })

  try {
    act(() => {
      root.render(React.createElement(SettingsDialog, { page: 'general', id: null, roster, actions, useUpdate: sel => sel({}) }))
    })
    const dialog = dom.window.document.querySelector('.bt-settings')
    const head = dom.window.document.querySelector('.bt-settings-head')
    dialog.getBoundingClientRect = () => rect({ left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 })
    dialog.parentElement.getBoundingClientRect = () => rect({ left: 0, top: 0, right: 390, bottom: 844 })
    pointer('pointerdown', head, 100, 40)
    pointer('pointermove', dom.window, 200, 300)
    assert.equal(dialog.hasAttribute('data-dragging'), false)
    assert.equal(dialog.style.transform, '')
    pointer('pointerup', dom.window, 200, 300)
  } finally {
    act(() => root.unmount())
    globalThis.window = saved.window
    globalThis.document = saved.document
    Object.defineProperty(globalThis, 'navigator', saved.navigator)
    for (const key of ['HTMLElement', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'Event', 'MouseEvent', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']) {
      globalThis[key] = saved[key]
    }
    dom.window.close()
  }
})
