// Regression test for the app theme effect's dependency: it must depend on the
// resolved mode scalar, so an unrelated appearance change (which creates a new
// prefs.appearance object) cannot re-run paintMode and clear a plugin theme override.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()
document.head.append = (...nodes) => nodes.forEach(n => document.head.appendChild(n))
document.body.append = (...nodes) => nodes.forEach(n => document.body.appendChild(n))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
if (typeof globalThis.matchMedia !== 'function') {
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.window.matchMedia = globalThis.matchMedia
}

const appDir = fileURLToPath(new URL('..', import.meta.url))
const reactEntry = fileURLToPath(import.meta.resolve('react'))
const reactDomEntry = fileURLToPath(import.meta.resolve('react-dom'))
const reactDomClientEntry = fileURLToPath(import.meta.resolve('react-dom/client'))

const dir = mkdtempSync(join(tmpdir(), 'dsb-use-theme-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const entryCode = `
  export { createElement, act } from 'react'
  export { createRoot } from 'react-dom/client'
  export { useTheme } from './ui/src/app.js'
  export { appearanceHostFor } from './ui/src/mode.js'
  export { createDshClientLoader } from './ui/src/dsh-client-bridge.js'
`
const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'use-theme-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
      bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
      bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
      bundler.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, args => ({ path: args.path, namespace: 'stub' }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)) }))
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export class Terminal { loadAddon(){} open(){} dispose(){} write(){} onData(){ return { dispose(){} } } options = {} }\nexport class FitAddon { fit(){} }\n',
        loader: 'js',
      }))
    },
  }],
})

const bundlePath = join(dir, 'bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const { createElement: h, act, createRoot, useTheme, appearanceHostFor, createDshClientLoader } = await import(pathToFileURL(bundlePath).href)

function Probe({ prefs }) {
  useTheme(prefs, {}, {}, 0)
  return null
}

test('useTheme keeps a plugin override when only another appearance field changes', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const first = { appearance: { mode: 'light', fontSize: 14 } }
  act(() => root.render(h(Probe, { prefs: first })))
  const appearance = appearanceHostFor(document)
  assert.equal(appearance.getMode(), 'light')

  appearance.setOverride('plugin', 'dark')
  assert.equal(appearance.getEffective(), 'dark')

  // New appearance object, same mode scalar: the [mode] dependency does not change.
  act(() => root.render(h(Probe, { prefs: { appearance: { mode: 'light', fontSize: 16 } } })))
  assert.equal(appearance.hasOverrides(), true, 'override survives a fontSize-only appearance change')
  assert.equal(appearance.getEffective(), 'dark')

  // A real mode change re-runs the effect and clears the override.
  act(() => root.render(h(Probe, { prefs: { appearance: { mode: 'dark', fontSize: 16 } } })))
  assert.equal(appearance.hasOverrides(), false)
  assert.equal(appearance.getMode(), 'dark')

  act(() => root.unmount())
  host.remove()
})

function makeFakeCtx(id) {
  const cleanups = []
  return {
    id,
    slots: { register: () => () => {} },
    effect(fn) {
      const cleanup = fn()
      const dispose = () => { if (typeof cleanup === 'function') cleanup() }
      cleanups.push(dispose)
      return dispose
    },
    get: () => undefined,
    has: () => false,
    provide: () => () => {},
    disposeAll() { for (const dispose of cleanups.splice(0)) dispose() },
  }
}

test('the injected theme useTheme takes a selector and the bare call returns the full snapshot', async () => {
  appearanceHostFor(document).setMode('light')
  let injected = null
  const loader = createDshClientLoader({
    targetGlobal: globalThis,
    scriptLoader: async () => {
      globalThis.__ModuleLoader__.load({
        id: 'use-theme-selector-probe',
        factory: (require) => {
          injected = require('@deepseek-ai/dsh-client-ui-theme')
          return { apply() {} }
        },
      })
    },
  })
  const install = await loader.loadDshClientPlugin({
    id: 'dsh:use-theme-selector-probe',
    packageName: 'use-theme-selector-probe',
    url: '/api/use-theme-selector-probe/client.js',
    kind: 'dsh-client',
    dshInject: ['@deepseek-ai/dsh-client-ui-theme'],
  }, {})
  install(makeFakeCtx('use-theme-selector-probe'))
  assert.ok(injected)

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const seen = []
  const objects = []
  const pickScheme = (s) => s.active.colorScheme
  const pickObject = (s) => ({ colorScheme: s.active.colorScheme })
  const eq = (a, b) => a.colorScheme === b.colorScheme
  function ThemeProbe() {
    const full = injected.useTheme()
    const scheme = injected.useTheme(pickScheme)
    const obj = injected.useTheme(pickObject, eq)
    objects.push(obj)
    seen.push({ scheme, pref: full.preference, full })
    return null
  }

  act(() => root.render(h(ThemeProbe)))
  assert.equal(seen.at(-1).scheme, 'light')
  assert.equal(seen.at(-1).pref, 'light')
  assert.equal(seen.at(-1).full.active.colorScheme, 'light')
  assert.ok(seen.at(-1).full.themes)

  act(() => injected.setTheme('dark'))
  assert.equal(seen.at(-1).scheme, 'dark')
  assert.equal(seen.at(-1).pref, 'dark')
  const darkObject = objects.at(-1)
  assert.notEqual(darkObject, objects[0], 'the selector result changed with its slice')

  act(() => injected.setFontSize('text', 16))
  assert.equal(seen.at(-1).scheme, 'dark')
  assert.equal(objects.at(-1), darkObject, 'isEqual keeps the previous result when the slice is equal')

  act(() => root.unmount())
  host.remove()
  loader.dispose()
})

test('an App remount with the same appearance mode keeps a plugin theme override and its tokens', () => {
  const appearance = appearanceHostFor(document)
  appearance.setMode('light')
  appearance.clearOverride('plugin')
  assert.equal(appearance.hasOverrides(), false)

  const loader = createDshClientLoader({ targetGlobal: globalThis, scriptLoader: async () => {} })
  const scope = loader.themeBridge.scope('remount-theme')
  scope.register({ id: 'remount-theme', colorScheme: 'dark', tokens: { '--dsw-remount-token': '#123456' } })

  const host = document.createElement('div')
  document.body.appendChild(host)
  let root = createRoot(host)
  act(() => root.render(h(Probe, { prefs: { appearance: { mode: 'light' } } })))
  assert.equal(appearance.getMode(), 'light')

  scope.setTheme('remount-theme')
  appearance.setOverride('plugin', 'dark')
  assert.equal(appearance.hasOverrides(), true)
  assert.equal(appearance.getEffective(), 'dark')
  assert.equal(document.body.style.getPropertyValue('--dsw-remount-token'), '#123456')

  // Simulate an App remount after an error: the mount effect runs paintMode(mode)
  // again with the same mode, which must not clear the plugin override.
  act(() => root.unmount())
  root = createRoot(host)
  act(() => root.render(h(Probe, { prefs: { appearance: { mode: 'light' } } })))
  assert.equal(appearance.hasOverrides(), true, 'same-mode App remount keeps the plugin override')
  assert.equal(appearance.getEffective(), 'dark')
  assert.equal(document.body.style.getPropertyValue('--dsw-remount-token'), '#123456', 'the plugin theme token stays painted after remount')

  // A real mode change is still an explicit appearance choice and clears the override.
  act(() => root.render(h(Probe, { prefs: { appearance: { mode: 'dark' } } })))
  assert.equal(appearance.hasOverrides(), false)
  assert.equal(appearance.getMode(), 'dark')
  assert.equal(document.body.style.getPropertyValue('--dsw-remount-token'), '')

  act(() => root.unmount())
  host.remove()
  appearance.clearOverride('plugin')
  loader.dispose()
})
