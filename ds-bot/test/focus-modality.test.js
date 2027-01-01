import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installFocusModality } from '../src/client/focus-modality.js'
import { installDeferredTrackers } from '../src/client/motion-rest.js'

function createMockDoc({ platform = 'Win32' } = {}) {
  const attrs = new Map()
  const listeners = new Map()
  const root = {
    setAttribute(name, value) { attrs.set(name, String(value)) },
    removeAttribute(name) { attrs.delete(name) },
    hasAttribute(name) { return attrs.has(name) },
  }
  return {
    documentElement: root,
    defaultView: { navigator: { platform } },
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
  }
}

test('installFocusModality sets data-bt-kbd on Tab/nav keys and clears on pointerdown', () => {
  const doc = createMockDoc()
  const off = installFocusModality(doc)
  assert.equal(doc.documentElement.hasAttribute('data-bt-modality'), true)
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Typing or arrow-keying inside a clicked textarea must not enable keyboard focus rings.
  const textarea = { tagName: 'TEXTAREA' }
  doc.dispatch('keydown', { key: 'a', target: textarea })
  doc.dispatch('keydown', { key: 'ArrowLeft', target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Shadow-DOM-hosted inputs use composedPath()[0] rather than retargeted shadow host.
  const shadowHost = { tagName: 'DIV' }
  const shadowInput = { tagName: 'INPUT', type: 'text' }
  const shadowCombo = { tagName: 'INPUT', type: 'text', getAttribute: name => (name === 'role' ? 'combobox' : null) }
  doc.dispatch('keydown', { key: 'a', target: shadowHost, composedPath: () => [shadowInput, shadowHost] })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  doc.dispatch('keydown', { key: 'ArrowDown', target: shadowHost, composedPath: () => [shadowCombo, shadowHost] })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: shadowHost })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Tab always activates keyboard modality, even from inside a text input.
  doc.dispatch('keydown', { key: 'Tab', target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)

  // Pointer interaction clears keyboard modality.
  doc.dispatch('pointerdown', { target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Arrow keys on non-editable controls (buttons/menus) activate keyboard modality.
  doc.dispatch('keydown', { key: 'ArrowDown', target: { tagName: 'BUTTON' } })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)

  // Ref-counted installs keep listeners active until the last disposer runs.
  const off2 = installFocusModality(doc)
  off()
  assert.equal(doc.documentElement.hasAttribute('data-bt-modality'), true)
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  off2()
  assert.equal(doc.documentElement.hasAttribute('data-bt-modality'), false)
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
})

test('installFocusModality handles command shortcuts, type-to-search, and combobox navigation', () => {
  const doc = createMockDoc()
  const off = installFocusModality(doc)
  const textarea = { tagName: 'TEXTAREA' }
  const combobox = { tagName: 'INPUT', type: 'text', getAttribute: name => (name === 'role' ? 'combobox' : null) }
  const sidebar = { tagName: 'ASIDE' }

  // Bare modifier keys and standard text-editing shortcuts inside a clicked textarea do not activate keyboard modality.
  doc.dispatch('keydown', { key: 'Meta', metaKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'c', metaKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'v', ctrlKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'Enter', metaKey: true, target: textarea })
  // Windows/Linux AltGr (ctrlKey + altKey or AltGraph) printable character input stays in pointer modality.
  doc.dispatch('keydown', { key: '@', ctrlKey: true, altKey: true, target: textarea })
  doc.dispatch('keydown', { key: '€', altKey: true, getModifierState: m => m === 'AltGraph', target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Plain Alt+printable shortcuts (e.g. Alt+D / Alt+F) on Windows/Linux engage keyboard modality.
  doc.dispatch('keydown', { key: 'd', altKey: true, target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Non-printable Alt navigation keys and Meta+Alt command shortcuts still activate keyboard modality.
  doc.dispatch('keydown', { key: 'F6', altKey: true, target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: textarea })
  doc.dispatch('keydown', { key: 'i', metaKey: true, altKey: true, target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Command/navigation shortcuts (e.g. Mod+K palette, Mod+I inbox, Mod+[ switch) activate keyboard modality.
  doc.dispatch('keydown', { key: 'k', ctrlKey: true, target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Type-to-search in a non-editable area activates keyboard modality.
  doc.dispatch('keydown', { key: 'm', target: sidebar })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: combobox })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // List navigation keys inside a role="combobox" input activate keyboard modality, while typing does not.
  doc.dispatch('keydown', { key: 'a', target: combobox })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  // Word/line editing shortcuts inside a mouse-clicked textarea or combobox do not flash focus rings.
  doc.dispatch('keydown', { key: 'Backspace', altKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'Backspace', ctrlKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'Backspace', metaKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'Delete', altKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'ArrowLeft', altKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'ArrowRight', ctrlKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'ArrowUp', metaKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'Home', ctrlKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'End', ctrlKey: true, target: textarea })
  doc.dispatch('keydown', { key: 'Backspace', altKey: true, target: combobox })
  doc.dispatch('keydown', { key: 'ArrowLeft', ctrlKey: true, target: combobox })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  // Combobox vertical/list navigation still activates keyboard modality (even when modified).
  doc.dispatch('keydown', { key: 'ArrowDown', altKey: true, target: combobox })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: combobox })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  doc.dispatch('keydown', { key: 'ArrowDown', target: combobox })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)

  off()
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
})

test('installFocusModality exempts macOS Cocoa/Emacs Ctrl text-editing shortcuts inside editable fields while keeping Cmd+K active', () => {
  const doc = createMockDoc({ platform: 'MacIntel' })
  const off = installFocusModality(doc)
  const textarea = { tagName: 'TEXTAREA' }
  const div = { tagName: 'DIV' }

  // Standard macOS Emacs Ctrl editing bindings and Option printable character input inside a mouse-clicked textarea must not flash focus rings.
  for (const key of ['k', 'e', 'a', 'u', 'w', 'd', 'h', 'b', 'f', 'n', 'p', 't', 'o']) {
    doc.dispatch('keydown', { key, ctrlKey: true, target: textarea })
  }
  doc.dispatch('keydown', { key: '#', altKey: true, target: textarea })
  doc.dispatch('keydown', { key: '€', altKey: true, shiftKey: true, target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Ctrl+Option+printable on macOS is a command shortcut and activates keyboard modality.
  doc.dispatch('keydown', { key: 'd', ctrlKey: true, altKey: true, target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Cmd+K (metaKey) on macOS is the command palette / settings shortcut and must activate keyboard modality.
  doc.dispatch('keydown', { key: 'k', metaKey: true, target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  doc.dispatch('pointerdown', { target: textarea })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Ctrl+K outside an editable field still engages keyboard modality.
  doc.dispatch('keydown', { key: 'k', ctrlKey: true, target: div })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)

  off()
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
})

test('installFocusModality binds capture listeners on doc.defaultView so window shortcuts with stopPropagation still engage keyboard modality', () => {
  const winListeners = new Map()
  const win = {
    addEventListener(type, fn, capture) {
      assert.equal(capture, true)
      const set = winListeners.get(type) ?? new Set()
      set.add(fn)
      winListeners.set(type, set)
    },
    removeEventListener(type, fn, capture) {
      assert.equal(capture, true)
      winListeners.get(type)?.delete(fn)
    },
    dispatch(type, event) {
      let stopped = false
      const ev = { ...event, stopPropagation() { stopped = true } }
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(ev)
      return stopped
    },
  }
  const doc = createMockDoc()
  doc.defaultView = win
  const off = installFocusModality(doc)
  // Simulate a later window-capture shortcut (e.g. SettingsIntent Mod+K) calling stopPropagation().
  const shortcut = (event) => { event.stopPropagation() }
  win.addEventListener('keydown', shortcut, true)
  const stopped = win.dispatch('keydown', { key: 'k', metaKey: true, target: { tagName: 'DIV' } })
  assert.equal(stopped, true)
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  win.dispatch('pointerdown', { target: { tagName: 'DIV' } })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  win.removeEventListener('keydown', shortcut, true)
  off()
  assert.equal(winListeners.get('keydown')?.size ?? 0, 0)
  assert.equal(winListeners.get('pointerdown')?.size ?? 0, 0)
})

test('installDeferredTrackers installs focus modality and isolates tracker errors', () => {
  const prevDoc = globalThis.document
  const prevErr = console.error
  const doc = createMockDoc()
  const errors = []
  globalThis.document = doc
  console.error = () => {}
  let stop = null
  try {
    stop = installDeferredTrackers((tag, err) => { errors.push([tag, err]) })
    assert.equal(stop.focusModalityInstalled, true)
    doc.dispatch('keydown', { key: 'Tab', target: { tagName: 'TEXTAREA' } })
    assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
    assert.equal(errors.some(([tag]) => tag === 'focus-modality'), false)
    stop()
    assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

    // When installFocusModality throws, focusModalityInstalled is false so cold-start fallback stays active.
    const brokenDoc = {
      documentElement: doc.documentElement,
      addEventListener() { throw new Error('boom') },
      removeEventListener() {},
    }
    globalThis.document = brokenDoc
    const failedErrors = []
    const failedStop = installDeferredTrackers((tag, err) => { failedErrors.push([tag, err]) })
    assert.equal(failedStop.focusModalityInstalled, false)
    assert.equal(failedErrors.some(([tag]) => tag === 'focus-modality'), true)
    failedStop()
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    console.error = prevErr
  }
})
