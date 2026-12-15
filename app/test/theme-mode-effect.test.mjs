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
const { createElement: h, act, createRoot, useTheme, appearanceHostFor } = await import(pathToFileURL(bundlePath).href)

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
