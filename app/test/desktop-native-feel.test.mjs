import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installFocusModality } from '../../ds-bot/src/client/focus-modality.js'
import { applyShortInputSpellcheck, installShortInputSpellcheck, primeFocusModality } from '../ui/src/desktop-native.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const appCss = readFileSync(join(ROOT, 'ui', 'src', 'app.css'), 'utf8')
const mainJs = readFileSync(join(ROOT, 'ui', 'src', 'main.js'), 'utf8')

function fakeInput({ tagName = 'INPUT', type = 'text', explicitSpellcheck = null } = {}) {
  const attrs = new Map()
  if (explicitSpellcheck !== null) attrs.set('spellcheck', explicitSpellcheck)
  return {
    tagName,
    type,
    spellcheck: explicitSpellcheck === null ? true : explicitSpellcheck !== 'false',
    hasAttribute(name) {
      return attrs.has(String(name).toLowerCase())
    },
  }
}

test('applyShortInputSpellcheck disables spellcheck only on untagged single-line text inputs', () => {
  for (const type of ['text', 'search', 'url', 'email', '']) {
    const el = fakeInput({ type })
    assert.equal(applyShortInputSpellcheck(el), true, `expected type "${type}" to be disabled`)
    assert.equal(el.spellcheck, false)
  }

  const explicitTrue = fakeInput({ type: 'text', explicitSpellcheck: 'true' })
  assert.equal(applyShortInputSpellcheck(explicitTrue), false)
  assert.equal(explicitTrue.spellcheck, true)

  const textarea = fakeInput({ tagName: 'TEXTAREA', type: 'textarea' })
  assert.equal(applyShortInputSpellcheck(textarea), false)
  assert.equal(textarea.spellcheck, true)

  const password = fakeInput({ type: 'password' })
  assert.equal(applyShortInputSpellcheck(password), false)
  assert.equal(password.spellcheck, true)
})

test('installShortInputSpellcheck attaches and removes a capture focusin listener', () => {
  let handler = null
  let removed = false
  const doc = {
    addEventListener(type, fn, capture) {
      assert.equal(type, 'focusin')
      assert.equal(capture, true)
      handler = fn
    },
    removeEventListener(type, fn, capture) {
      assert.equal(type, 'focusin')
      assert.equal(fn, handler)
      assert.equal(capture, true)
      removed = true
    },
  }
  const dispose = installShortInputSpellcheck(doc)
  const input = fakeInput({ type: 'search' })
  handler({ target: input })
  assert.equal(input.spellcheck, false)
  const composer = fakeInput({ tagName: 'TEXTAREA', type: 'textarea' })
  handler({ target: composer })
  assert.equal(composer.spellcheck, true)
  const shadowInput = fakeInput({ type: 'text' })
  const shadowHost = fakeInput({ tagName: 'DIV', type: '' })
  handler({ target: shadowHost, composedPath: () => [shadowInput, shadowHost] })
  assert.equal(shadowInput.spellcheck, false)
  dispose()
  assert.equal(removed, true)
})

function findRuleDeclarations(css, requiredSelector) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  const ruleRe = /([^{}]+)\{([^{}]+)\}/g
  for (const match of withoutComments.matchAll(ruleRe)) {
    const selectors = match[1].split(',').map(s => s.trim()).filter(Boolean)
    const decls = match[2].split(';').map(d => d.trim().replace(/\s*:\s*/, ':')).filter(Boolean)
    if (selectors.includes(requiredSelector)) rules.push({ selectors, decls })
  }
  return rules
}

test('app.css sets native desktop selection, drag, and overscroll defaults without blocking content', () => {
  assert.match(appCss, /html,body,#root\{[^}]*overscroll-behavior:none/)
  assert.match(appCss, /body\{[^}]*-webkit-user-select:none;user-select:none/)
  assert.match(appCss, /img:not\(\[draggable="true"\]\),a:not\(\[draggable="true"\]\)\{-webkit-user-drag:none\}/)

  const selectableRules = findRuleDeclarations(appCss, '[data-text-interaction-source]')
    .filter(r => r.decls.includes('-webkit-user-select:text') && r.decls.includes('user-select:text'))
  assert.equal(selectableRules.length, 1, 'expected exactly one canonical selectable allowlist rule')
  const allowlist = new Set(selectableRules[0].selectors)
  for (const selector of [
    'input',
    'textarea',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[contenteditable=""]',
    '[data-text-interaction-source]',
    '[role="alert"]',
    '.bt-bubble',
    '.bt-ububble',
    ':not(.bt-q-fold)>.bt-q-text',
    '.bt-q-error',
    '.bt-q-summary',
    '.bt-q-expand',
    '.bt-q-kv-val',
    '.bt-card-error-min',
    '.dv-view-body',
    '.dsb-dsh-user-bubble',
    '.dsb-dsh-asst-body',
    '.dsb-dsh-plugin-surface',
    '.md_markdown',
    '.dsb-tool-body',
    '.dsb-composer-error',
    '.dsb-failed-meta',
    '.dsb-composer-notice-text',
    '.dsb-plan-card-note',
    '.dsb-risk-body',
    '.dsb-risk-error',
    '.dsb-term-cwd',
    '.dsb-rp-error',
    '.dsb-pv-path',
    '.dsb-pv-body',
    '.dsb-chg-banner',
    '.dsb-chg-summary',
    '.dsb-chg-body',
  ]) {
    assert.ok(allowlist.has(selector), `expected ${selector} in canonical user-select:text rule`)
  }
  assert.equal(allowlist.has('.xterm'), false, '.xterm must stay governed by xterm.css user-select:none')

  const quoteNoteRules = findRuleDeclarations(appCss, '.dsb-quote-note')
    .filter(r => r.decls.includes('-webkit-user-select:text') && r.decls.includes('user-select:text'))
  assert.equal(quoteNoteRules.length, 1, 'expected .dsb-quote-note to restore user-select:text')

  assert.match(appCss, /button,summary,\[role="tab"\],\[role="switch"\],\[role="menuitem"\],\.bt-q-fold,\.bt-q-fold \.bt-q-text\{-webkit-user-select:none;user-select:none\}/)
  assert.match(mainJs, /installShortInputSpellcheck\(document\)/)
  assert.match(mainJs, /primeFocusModality\(document\)/)
})

test('primeFocusModality captures cold-start Tab/F6 and hands off without clearing data-bt-kbd', () => {
  const attrs = new Map()
  const listeners = new Map()
  const doc = {
    documentElement: {
      setAttribute(name, value) { attrs.set(name, String(value)) },
      removeAttribute(name) { attrs.delete(name) },
      hasAttribute(name) { return attrs.has(name) },
    },
    addEventListener(type, fn, capture) {
      assert.equal(capture, true)
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn, capture) {
      assert.equal(capture, true)
      listeners.get(type)?.delete(fn)
    },
  }
  const dispatch = (type, ev) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(ev)
  }
  const stop = primeFocusModality(doc)
  assert.equal(doc.documentElement.hasAttribute('data-bt-modality'), true)
  // Targetless / synthetic non-modifier keydown matches focus-modality.js (!editable -> true).
  dispatch('keydown', { key: 'a' })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  dispatch('pointerdown', {})
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  // Typing or standard edit shortcuts inside editable fields stay in pointer modality.
  dispatch('keydown', { key: 'a', target: { tagName: 'INPUT', type: 'text' } })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  dispatch('keydown', { key: 'a', metaKey: true, target: { tagName: 'TEXTAREA' } })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  // Command shortcuts (e.g. Mod+K), non-editable controls, and combobox arrows engage keyboard modality.
  dispatch('keydown', { key: 'k', metaKey: true, target: { tagName: 'TEXTAREA' } })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  dispatch('pointerdown', {})
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  dispatch('keydown', { key: 'ArrowDown', target: { tagName: 'BUTTON' } })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  dispatch('pointerdown', {})
  dispatch('keydown', { key: 'ArrowDown', target: { tagName: 'INPUT', type: 'text', getAttribute: () => 'combobox' } })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  dispatch('pointerdown', {})
  dispatch('keydown', { key: 'Tab' })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  dispatch('pointerdown', {})
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false)
  dispatch('keydown', { key: 'F6' })
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  // Handoff removes bootstrap listeners but keeps active data-bt-kbd/data-bt-modality intact for installFocusModality.
  stop()
  assert.equal(doc.documentElement.hasAttribute('data-bt-modality'), true)
  assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
  assert.equal(listeners.get('keydown')?.size ?? 0, 0)
  assert.equal(listeners.get('pointerdown')?.size ?? 0, 0)
})

test('primeFocusModality aligns editable shortcut exemptions with focus-modality.js', () => {
  const makeDoc = (platform) => {
    const attrs = new Map()
    const listeners = new Map()
    const view = {
      navigator: { platform },
      addEventListener(type, fn, capture) {
        assert.equal(capture, true)
        const set = listeners.get(type) ?? new Set()
        set.add(fn)
        listeners.set(type, set)
      },
      removeEventListener(type, fn, capture) {
        assert.equal(capture, true)
        listeners.get(type)?.delete(fn)
      },
    }
    const doc = {
      defaultView: view,
      documentElement: {
        setAttribute(name, value) { attrs.set(name, String(value)) },
        removeAttribute(name) { attrs.delete(name) },
        hasAttribute(name) { return attrs.has(name) },
      },
    }
    const dispatch = (type, ev) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(ev)
    }
    return { doc, dispatch }
  }

  const textarea = { tagName: 'TEXTAREA' }

  // macOS: IME Process/Dead, Cocoa Ctrl edit keys, Option printable, and word/line edit stay in pointer modality.
  {
    const { doc, dispatch } = makeDoc('MacIntel')
    const stop = primeFocusModality(doc)
    for (const ev of [
      { key: 'Process', target: textarea },
      { key: 'Dead', target: textarea },
      { key: 'e', ctrlKey: true, target: textarea },
      { key: 'k', ctrlKey: true, target: textarea },
      { key: 'Backspace', metaKey: true, target: textarea },
      { key: 'ArrowLeft', altKey: true, target: textarea },
      { key: 'ArrowUp', metaKey: true, target: textarea },
      { key: 'é', altKey: true, target: textarea },
    ]) {
      dispatch('keydown', ev)
      assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false, `macOS expected no kbd for ${JSON.stringify(ev)}`)
    }
    // Cmd+K still engages keyboard modality.
    dispatch('keydown', { key: 'k', metaKey: true, target: textarea })
    assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
    stop()
  }

  // Windows/Linux: AltGr printable and Ctrl word-edit stay in pointer modality, while Ctrl+K and Alt+D engage kbd.
  {
    const { doc, dispatch } = makeDoc('Win32')
    const stop = primeFocusModality(doc)
    for (const ev of [
      { key: '@', ctrlKey: true, altKey: true, target: textarea },
      { key: '@', altKey: true, getModifierState: m => m === 'AltGraph', target: textarea },
      { key: 'Backspace', ctrlKey: true, target: textarea },
      { key: 'ArrowLeft', ctrlKey: true, target: textarea },
    ]) {
      dispatch('keydown', ev)
      assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), false, `Win32 expected no kbd for ${JSON.stringify(ev)}`)
    }
    dispatch('keydown', { key: 'd', altKey: true, target: textarea })
    assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
    dispatch('pointerdown', {})
    dispatch('keydown', { key: 'k', ctrlKey: true, target: textarea })
    assert.equal(doc.documentElement.hasAttribute('data-bt-kbd'), true)
    stop()
  }

  // Matrix parity: primeFocusModality and installFocusModality must agree on every platform/target/event.
  const targets = [
    ['none', undefined],
    ['null', null],
    ['textarea', { tagName: 'TEXTAREA' }],
    ['input-text', { tagName: 'INPUT', type: 'text' }],
    ['input-checkbox', { tagName: 'INPUT', type: 'checkbox' }],
    ['combobox', { tagName: 'INPUT', type: 'text', getAttribute: () => 'combobox' }],
    ['contenteditable', { tagName: 'DIV', isContentEditable: true }],
    ['button', { tagName: 'BUTTON' }],
    ['shadow-input', { tagName: 'DIV', composedTarget: { tagName: 'INPUT', type: 'search' } }],
  ]
  const events = [
    { key: 'Shift' },
    { key: 'Dead' },
    { key: 'Process' },
    { key: 'Unidentified' },
    { key: 'Tab' },
    { key: 'F6' },
    { key: 'a' },
    { key: 'ArrowDown' },
    { key: 'Home' },
    { key: 'a', metaKey: true },
    { key: 'k', metaKey: true },
    { key: 'k', ctrlKey: true },
    { key: 'e', ctrlKey: true },
    { key: 'd', altKey: true },
    { key: 'é', altKey: true },
    { key: '@', ctrlKey: true, altKey: true },
    { key: '@', altKey: true, getModifierState: m => m === 'AltGraph' },
    { key: 'Backspace', ctrlKey: true },
    { key: 'ArrowLeft', altKey: true },
    { key: 'ArrowUp', metaKey: true },
  ]
  for (const platform of ['MacIntel', 'Win32', 'Linux x86_64']) {
    const a = makeDoc(platform)
    const b = makeDoc(platform)
    const stopA = primeFocusModality(a.doc)
    const stopB = installFocusModality(b.doc)
    for (const [tName, tObj] of targets) {
      for (const baseEv of events) {
        a.dispatch('pointerdown', {})
        b.dispatch('pointerdown', {})
        const ev = tObj?.composedTarget
          ? { ...baseEv, target: { tagName: tObj.tagName }, composedPath: () => [tObj.composedTarget, { tagName: tObj.tagName }] }
          : (tObj === undefined ? { ...baseEv } : { ...baseEv, target: tObj })
        a.dispatch('keydown', ev)
        b.dispatch('keydown', ev)
        assert.equal(
          a.doc.documentElement.hasAttribute('data-bt-kbd'),
          b.doc.documentElement.hasAttribute('data-bt-kbd'),
          `parity mismatch on ${platform} / ${tName} / ${JSON.stringify(baseEv)}`,
        )
      }
    }
    stopA()
    stopB()
  }
})
