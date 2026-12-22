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
