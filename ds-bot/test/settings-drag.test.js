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
const NARROW = '(max-width: 768px)'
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

const GLOBALS = ['HTMLElement', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'Event', 'MouseEvent', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']

// Settings in a jsdom window, with the phone-width media query under the test's control.
async function mount({ narrow = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    ...Object.fromEntries(GLOBALS.map(key => [key, globalThis[key]])),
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

  const listeners = new Set()
  const media = {
    matches: narrow,
    media: NARROW,
    addEventListener: (type, listener) => { if (type === 'change') listeners.add(listener) },
    removeEventListener: (type, listener) => { listeners.delete(listener) },
  }
  dom.window.matchMedia = query => (query.includes('max-width')
    ? media
    : { matches: false, media: query, addEventListener() {}, removeEventListener() {} })

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog } = loadSettingsModule()
  let root = createRoot(dom.window.document.getElementById('root'))
  const frame = { ...FRAME }
  const draw = () => act(() => {
    root.render(React.createElement(SettingsDialog, { page: 'general', id: null, roster, actions, useUpdate: sel => sel({}) }))
  })
  // Closing and opening Settings again: the dialog is a new mount, as it is when the shell
  // stops rendering it and later renders it anew.
  const reopen = () => {
    act(() => root.unmount())
    root = createRoot(dom.window.document.getElementById('root'))
    draw()
  }
  const pointer = (type, target, clientX, clientY) => act(() => {
    target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }))
  })
  const resize = () => act(() => { dom.window.dispatchEvent(new dom.window.Event('resize')) })
  const changeMedia = () => act(() => { for (const listener of listeners) listener({ matches: media.matches }) })
  // jsdom lays nothing out: the dialog follows its own transform and the mask is the frame.
  const layout = (dialog) => {
    dialog.getBoundingClientRect = () => boxOf(dialog)
    dialog.parentElement.getBoundingClientRect = () => rect(frame)
  }
  const close = () => {
    act(() => root.unmount())
    globalThis.window = saved.window
    globalThis.document = saved.document
    Object.defineProperty(globalThis, 'navigator', saved.navigator)
    for (const key of GLOBALS) globalThis[key] = saved[key]
    dom.window.close()
  }
  return { dom, media, frame, draw, reopen, pointer, resize, changeMedia, layout, close }
}

test('Settings moves with a header drag, keeps its header reachable, and starts centered again', async () => {
  const app = await mount()
  try {
    app.draw()
    const dialog = app.dom.window.document.querySelector('.bt-settings')
    const head = app.dom.window.document.querySelector('.bt-settings-head')
    assert.ok(dialog && head, 'SettingsDialog renders its header')
    app.layout(dialog)

    // 1. A drag on the header moves the dialog by the pointer's travel.
    app.pointer('pointerdown', head, 400, 80)
    assert.equal(dialog.hasAttribute('data-dragging'), true, 'the drag is on while the button is held')
    app.pointer('pointermove', app.dom.window, 600, 200)
    assert.equal(dialog.style.transform, 'translate(200px, 120px)')
    app.pointer('pointerup', app.dom.window, 600, 200)
    assert.equal(dialog.hasAttribute('data-dragging'), false, 'releasing ends the drag')
    assert.equal(dialog.style.transform, 'translate(200px, 120px)', 'the dialog stays where it was dropped')

    // 2. A second drag continues from there instead of jumping back.
    app.pointer('pointerdown', head, 600, 200)
    app.pointer('pointermove', app.dom.window, 650, 230)
    assert.equal(dialog.style.transform, 'translate(250px, 150px)')
    app.pointer('pointerup', app.dom.window, 650, 230)

    // 3. Dragging far past the top-left corner stops with the header still inside the window:
    // the top edge at the frame's top and 72px of the dialog on screen.
    app.pointer('pointerdown', head, 650, 230)
    app.pointer('pointermove', app.dom.window, -5000, -5000)
    assert.equal(dialog.style.transform, 'translate(-1198px, -60px)')
    app.pointer('pointerup', app.dom.window, -5000, -5000)

    // 4. A drag on a header button (the section guide) is the button's, not a move.
    const guide = head.querySelector('button')
    assert.ok(guide, 'the header has a button')
    const before = dialog.style.transform
    app.pointer('pointerdown', guide, 900, 80)
    app.pointer('pointermove', app.dom.window, 1000, 300)
    assert.equal(dialog.hasAttribute('data-dragging'), false, 'a button press never starts a drag')
    assert.equal(dialog.style.transform, before)

    // 5. A drag back toward the middle starts from where the dialog is now.
    app.pointer('pointerdown', head, 400, 80)
    app.pointer('pointermove', app.dom.window, 1200, 700)
    app.pointer('pointerup', app.dom.window, 1200, 700)
    assert.equal(dialog.style.transform, 'translate(-398px, 560px)')

    // 6. A smaller window clamps the moved dialog again, so its header stays reachable:
    // 468px down puts the top edge above the 600px frame's bottom.
    Object.assign(app.frame, { right: 800, bottom: 600 })
    app.resize()
    assert.equal(dialog.style.transform, 'translate(-398px, 468px)', 'the offset is clamped to the smaller window')

    // 7. Closing and opening Settings again starts centered.
    app.reopen()
    const reopened = app.dom.window.document.querySelector('.bt-settings')
    assert.ok(reopened)
    assert.equal(reopened.style.transform, '', 'a reopened dialog is centered again')
    assert.equal(reopened.hasAttribute('data-dragging'), false)
  } finally {
    app.close()
  }
})

test('Settings stops below the caption band of a frameless desktop window', async () => {
  const app = await mount()
  try {
    app.draw()
    const dialog = app.dom.window.document.querySelector('.bt-settings')
    const head = app.dom.window.document.querySelector('.bt-settings-head')
    const root = app.dom.window.document.documentElement
    app.layout(dialog)
    const dragUp = () => {
      app.pointer('pointerdown', head, 400, 80)
      app.pointer('pointermove', app.dom.window, 400, -5000)
      app.pointer('pointerup', app.dom.window, 400, -5000)
      return dialog.style.transform
    }

    // A window with no caption band: the top edge reaches the frame's top (60px down from
    // the centered position).
    assert.equal(dragUp(), 'translate(0px, -60px)')

    // The desktop app's own band at the top of the window (52px) keeps the dialog below it,
    // so the native window controls and the window's drag strip stay clear.
    root.setAttribute('data-windows-titlebar', '')
    root.style.setProperty('--dsb-band', '52px')
    assert.equal(dragUp(), 'translate(0px, -8px)')

    // A band inside the mask, from the window's title bar height (40px, mask at the top):
    // the same height the stylesheet gives --bt-modal-drag-h.
    root.style.removeProperty('--dsb-band')
    root.style.setProperty('--bt-titlebar-h', '40px')
    assert.equal(dragUp(), 'translate(0px, -20px)')

    // A title bar the frame already starts below leaves nothing to keep clear.
    root.style.setProperty('--bt-chrome-top', '40px')
    assert.equal(dragUp(), 'translate(0px, -60px)')

    // macOS keeps a 40px band for the traffic lights.
    root.style.removeProperty('--bt-chrome-top')
    root.style.removeProperty('--bt-titlebar-h')
    root.removeAttribute('data-windows-titlebar')
    root.setAttribute('data-platform', 'darwin')
    assert.equal(dragUp(), 'translate(0px, -20px)')

    // Full screen has no band, so the top edge reaches the frame's top again.
    root.setAttribute('data-fullscreen', '')
    assert.equal(dragUp(), 'translate(0px, -60px)')
  } finally {
    app.close()
  }
})

test('Settings drops a move when the window narrows to phone width', async () => {
  const app = await mount()
  try {
    app.draw()
    const dialog = app.dom.window.document.querySelector('.bt-settings')
    const head = app.dom.window.document.querySelector('.bt-settings-head')
    app.layout(dialog)

    app.pointer('pointerdown', head, 400, 80)
    app.pointer('pointermove', app.dom.window, 720, 230)
    app.pointer('pointerup', app.dom.window, 720, 230)
    assert.equal(dialog.style.transform, 'translate(320px, 150px)')

    // The window narrows: the dialog fills the screen and takes no drag, so the move is
    // dropped and it sits at the origin again.
    app.media.matches = true
    app.resize()
    assert.equal(dialog.style.transform, '')
    assert.equal(dialog.hasAttribute('data-dragging'), false)

    // A press at that width does not start a drag.
    app.pointer('pointerdown', head, 100, 40)
    app.pointer('pointermove', app.dom.window, 200, 300)
    assert.equal(dialog.hasAttribute('data-dragging'), false)
    assert.equal(dialog.style.transform, '')
    app.pointer('pointerup', app.dom.window, 200, 300)

    // A gesture that is still held when the window narrows ends with it, and the held
    // pointer no longer moves the dialog.
    app.media.matches = false
    app.resize()
    app.pointer('pointerdown', head, 400, 80)
    app.pointer('pointermove', app.dom.window, 500, 200)
    assert.equal(dialog.hasAttribute('data-dragging'), true)
    app.media.matches = true
    app.changeMedia()
    assert.equal(dialog.hasAttribute('data-dragging'), false)
    assert.equal(dialog.style.transform, '')
    app.pointer('pointermove', app.dom.window, 900, 500)
    assert.equal(dialog.style.transform, '')
    app.pointer('pointerup', app.dom.window, 900, 500)
  } finally {
    app.close()
  }
})
