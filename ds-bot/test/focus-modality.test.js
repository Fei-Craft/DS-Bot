import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installFocusModality } from '../src/client/focus-modality.js'
import { installDeferredTrackers } from '../src/client/motion-rest.js'

function createMockDoc() {
  const attrs = new Map()
  const listeners = new Map()
  const root = {
    setAttribute(name, value) { attrs.set(name, String(value)) },
    removeAttribute(name) { attrs.delete(name) },
    hasAttribute(name) { return attrs.has(name) },
  }
  return {
    documentElement: root,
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
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)

  // Typing or arrow-keying inside a clicked textarea must not enable keyboard focus rings.
  const textarea = { tagName: 'TEXTAREA' }
  doc.dispatch('keydown', { key: 'a', target: textarea })
  doc.dispatch('keydown', { key: 'ArrowLeft', target: textarea })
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
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  off2()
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
  // macOS Option and Windows/Linux AltGr (ctrlKey + altKey) printable character input also stays in pointer modality.
  doc.dispatch('keydown', { key: '#', altKey: true, target: textarea })
  doc.dispatch('keydown', { key: '€', altKey: true, shiftKey: true, target: textarea })
  doc.dispatch('keydown', { key: '@', ctrlKey: true, altKey: true, target: textarea })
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
  doc.dispatch('keydown', { key: 'ArrowDown', target: combobox })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)

  off()
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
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
    doc.dispatch('keydown', { key: 'Tab', target: { tagName: 'TEXTAREA' } })
    assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
    assert.equal(errors.some(([tag]) => tag === 'focus-modality'), false)
    stop()
    assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    console.error = prevErr
  }
})
