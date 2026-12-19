import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyShortInputSpellcheck, installShortInputSpellcheck } from '../ui/src/desktop-native.js'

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
  dispose()
  assert.equal(removed, true)
})

test('app.css sets native desktop selection, drag, and overscroll defaults without blocking content', () => {
  assert.match(appCss, /html,body,#root\{[^}]*overscroll-behavior:none/)
  assert.match(appCss, /body\{[^}]*-webkit-user-select:none;user-select:none/)
  assert.match(appCss, /img:not\(\[draggable="true"\]\),a:not\(\[draggable="true"\]\)\{-webkit-user-drag:none\}/)
  for (const selector of [
    'input',
    'textarea',
    '[data-text-interaction-source]',
    '.bt-bubble',
    '.bt-ububble',
    '.dsb-dsh-user-bubble',
    '.dsb-dsh-asst-body',
    '.md_markdown',
    '.dsb-tool-body',
    '.dsb-pv-path',
    '.dsb-pv-body',
    '.dsb-chg-banner',
    '.dsb-chg-summary',
    '.dsb-chg-body',
    '.dsb-quote-note',
  ]) {
    assert.ok(appCss.includes(selector), `expected ${selector} in selectable allowlist`)
  }
  assert.match(appCss, /button,summary,\[role="tab"\],\[role="switch"\],\[role="menuitem"\]\{-webkit-user-select:none;user-select:none\}/)
  assert.match(mainJs, /installShortInputSpellcheck\(document\)/)
})
