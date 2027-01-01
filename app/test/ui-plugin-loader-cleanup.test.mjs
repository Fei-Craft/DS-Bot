// A manifest cleanup must not evaluate the lazy dsh-client-bridge module when no
// bridge owner can exist yet (the module was never imported). Evaluating it would
// install the appearance host factory into mode.js even though no host was ever
// created — the state that used to silence the eager OS colour-scheme painter.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  export { createPluginRuntime } from './ui/src/plugin-runtime.js'
  export { createSlotRegistry } from './ui/src/slots.js'
  export { syncExternalUiPlugins, resetExternalUiPluginsForTest } from './ui/src/ui-plugin-loader.js'
  export { appearanceHostFor } from './ui/src/mode.js'
  export const loadBridgeForTest = () => import('./ui/src/dsh-client-bridge.js')
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  nodePaths: [`${appDir}/node_modules`],
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{
    name: 'loader-cleanup-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /code-highlight\.js$|math-render\.js$|markdown-image\.js$|file-references\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/app/ui/src')) return null
        return { path: args.path.split('/').pop(), namespace: 'loader-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'loader-stub' }, (args) => {
        if (args.path === 'code-highlight.js') return { contents: 'export const useHighlightedCode = () => null; export const renderHighlightedBlock = () => null;', loader: 'js' }
        if (args.path === 'math-render.js') return { contents: 'export const MathExpression = ({ tex }) => tex; export const escapeCurrencyDollars = s => s; export const normalizeMathDelimiters = s => s; export const remarkCjkFriendlyStrong = () => () => {}; export const remarkGuardCurrencyMath = () => () => {}; export const serializeMathCopySelection = () => null;', loader: 'js' }
        if (args.path === 'markdown-image.js') return { contents: 'import { createContext } from "react"; export const MarkdownImageSession = createContext(null); export const MarkdownImage = () => null; export const isLocalMarkdownImage = () => false; export const normalizeMarkdownImageContext = () => null;', loader: 'js' }
        if (args.path === 'file-references.js') return { contents: 'export const FileRefChip = () => null; export const isInlineCodeFilePath = () => null; export const matchFileMention = () => null; export const parseLocalFileHref = () => null; export const remarkFileReferences = () => () => {};', loader: 'js' }
        return null
      })
    },
  }],
})

function loadBundleModule() {
  const styles = []
  const makeEl = (tag) => {
    const attrs = new Map()
    const el = {
      tagName: String(tag).toUpperCase(),
      textContent: '',
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: k => attrs.has(k),
      remove: () => {},
    }
    return el.tagName === 'SCRIPT' ? Object.assign(new EventTarget(), el) : el
  }
  const fakeDoc = {
    head: {
      append: (el) => { if (el.tagName === 'STYLE') styles.push(el) },
      querySelector: () => null,
    },
    body: {
      hasAttribute: () => false,
      setAttribute() {},
      removeAttribute() {},
    },
    documentElement: { dataset: {} },
    styles,
    createElement: makeEl,
    querySelectorAll: () => [],
  }
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (spec) => {
      if (spec === '@deepseek-ai/dsh-client-ui-primitives') return { Button: () => null }
      return appRequire(spec)
    },
    console,
    process,
    Buffer,
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    structuredClone,
    document: fakeDoc,
    window: null,
    navigator: {},
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null },
      setItem(k, v) { this._map.set(k, String(v)) },
      removeItem(k) { this._map.delete(k) },
    },
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return { mod: mod.exports, sandbox }
}

test('removing a dsh-client entry whose load never started does not import the bridge module', async () => {
  const { mod } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  // pages: ['settings'] keeps the entry idle: its load (and so the lazy bridge
  // import) has not started when the manifest removes it again.
  let plugins = [{
    id: 'dsh:dormant', name: 'Dormant', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'dormant', url: '/api/dormant/client.js', pages: ['settings'], inject: [],
  }]
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ plugins }) })
  await mod.syncExternalUiPlugins(runtime, { fetchImpl })
  assert.equal(mod.appearanceHostFor({}), null, 'the bridge module is still unevaluated')

  plugins = []
  await mod.syncExternalUiPlugins(runtime, { fetchImpl })
  assert.equal(mod.appearanceHostFor({}), null, 'cleanup must not evaluate the bridge module just to invalidate an owner that cannot exist')

  // The bridge module still loads normally when a plugin actually needs it.
  const bridge = await mod.loadBridgeForTest()
  assert.equal(typeof bridge.createDshClientLoader, 'function')
  assert.notEqual(mod.appearanceHostFor({}), null, 'loading the bridge module installs the host factory')
})
