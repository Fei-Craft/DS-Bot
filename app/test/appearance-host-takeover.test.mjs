// The lazy dsh-client-bridge module installs the appearance host factory into
// mode.js at module evaluation. That alone must not silence the eager baseline
// painter: a host exists for the document only once createAppearanceHost(doc)
// has run (and attached its own media listener). If the bridge import is
// abandoned before a host is ever created, OS colour-scheme changes must still
// repaint through mode.js's baseline listener.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const entryCode = `
  export { paintMode } from './ui/src/mode.js'
  export { appearanceHostFor, hasAppearanceHost } from './ui/src/appearance-host.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
})

function createHarness() {
  const mediaListeners = new Set()
  const mediaQuery = {
    matches: false,
    addEventListener(name, fn) { if (name === 'change') mediaListeners.add(fn) },
    removeEventListener(name, fn) { if (name === 'change') mediaListeners.delete(fn) },
  }
  const makeDoc = ({ systemDark = false } = {}) => {
    const attrs = new Set()
    if (systemDark) attrs.add('data-ds-dark-theme')
    const dataset = {}
    return {
      head: { append() {} },
      body: {
        toggleAttribute: (name, force) => {
          const on = force === undefined ? !attrs.has(name) : Boolean(force)
          if (on) attrs.add(name)
          else attrs.delete(name)
          return on
        },
        hasAttribute: name => attrs.has(name),
      },
      documentElement: { dataset },
      createElement: () => ({ tagName: 'STYLE', setAttribute() {}, style: {} }),
    }
  }
  const document = makeDoc()
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    console: { error() {}, warn() {}, log() {} },
    URL,
    setTimeout,
    clearTimeout,
    matchMedia: () => mediaQuery,
    document,
    mediaQuery,
    mediaListeners,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  const fireColorScheme = (isDark) => {
    mediaQuery.matches = isDark
    for (const fn of Array.from(mediaListeners)) fn({ matches: isDark })
  }
  return { sandbox, exports: mod.exports, document, fireColorScheme, makeDoc }
}

test('bridge module evaluation alone does not silence the baseline OS colour-scheme listener', () => {
  // Evaluating the bundle runs appearance-host's setAppearanceHost(...) but no
  // document host has been created: this is the "bridge imported" state where a
  // plugin can be disposed before its first load ever calls createAppearanceHost.
  const { exports, document, fireColorScheme, sandbox } = createHarness()

  fireColorScheme(true)
  assert.equal(document.body.hasAttribute('data-ds-dark-theme'), true, 'baseline painter follows the OS dark scheme')
  assert.equal(document.documentElement.dataset.dsThemeSource, 'system', 'baseline painter keeps the system source')

  fireColorScheme(false)
  assert.equal(document.body.hasAttribute('data-ds-dark-theme'), false)
  assert.equal(document.documentElement.dataset.dsThemeSource, 'system')

  // A host actually created for another document must not silence this document.
  const other = makeHostDoc()
  exports.appearanceHostFor(other)
  fireColorScheme(true)
  assert.equal(document.body.hasAttribute('data-ds-dark-theme'), true, 'baseline still paints while our document has no host')
  assert.equal(document.documentElement.dataset.dsThemeSource, 'system')
})

test('once a host exists for the document the host owns the OS colour-scheme repaint', () => {
  const { exports, document, fireColorScheme, sandbox } = createHarness()
  // paintMode hands the document over to a created host (the usual startup path
  // after the bridge module has loaded).
  exports.paintMode('dark')
  assert.equal(exports.hasAppearanceHost(document), true, 'paintMode created a host for the document')
  assert.equal(document.body.hasAttribute('data-ds-dark-theme'), true)
  assert.equal(document.documentElement.dataset.dsThemeSource, 'dark')

  let bodyWrites = 0
  let sourceWrites = 0
  const toggle = document.body.toggleAttribute
  document.body.toggleAttribute = (name, force) => {
    bodyWrites += 1
    return toggle(name, force)
  }
  let source = document.documentElement.dataset.dsThemeSource
  Object.defineProperty(document.documentElement.dataset, 'dsThemeSource', {
    configurable: true,
    get: () => source,
    set: (value) => { sourceWrites += 1; source = value },
  })
  fireColorScheme(false)
  assert.equal(bodyWrites, 1, 'only the host wrote the dark attribute')
  assert.equal(sourceWrites, 1, 'only the host wrote the theme source')
  assert.equal(document.body.hasAttribute('data-ds-dark-theme'), true, 'the chosen dark mode survives the OS change')
  assert.equal(document.documentElement.dataset.dsThemeSource, 'dark')
})

function makeHostDoc() {
  const attrs = new Set()
  return {
    head: { append() {} },
    body: {
      toggleAttribute: (name, force) => {
        const on = force === undefined ? !attrs.has(name) : Boolean(force)
        if (on) attrs.add(name)
        else attrs.delete(name)
        return on
      },
      hasAttribute: name => attrs.has(name),
    },
    documentElement: { dataset: {} },
    createElement: () => ({ tagName: 'STYLE', setAttribute() {}, style: {} }),
  }
}
