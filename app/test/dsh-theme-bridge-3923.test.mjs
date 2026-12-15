// End-to-end regression for #3923: a third-party DSH Web plugin injected with
// `ctx.inject(['theme'], c => c.theme.getTheme())` failed on DS Bot desktop with
// `TypeError: c.theme.getTheme is not a function`.
//
// The desktop bridge exposes `ctx.theme`, but at the reported build it only carried
// `{ mode, getSnapshot, subscribe }` — no `getTheme()`, `setTheme()`, `register()` or
// `overrideTokens()`, and no `theme/change` broadcast — while the official
// `@deepseek-ai/dsh-client-ui-theme` service offers the whole ThemeRuntime.
//
// The loader, plugin runtime and bundle are the real ones; only the DOM and the plugin
// bundle are faked, so a green run here means a real third-party plugin can read the theme.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  export { createDshClientLoader } from './ui/src/dsh-client-bridge.js'
  export { createPluginRuntime } from './ui/src/plugin-runtime.js'
  export { createSlotRegistry } from './ui/src/slots.js'
  export { resetExternalUiPluginsForTest, syncExternalUiPlugins } from './ui/src/ui-plugin-loader.js'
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
  // This test never renders: the React packages stay outside the sandbox.
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{
    name: 'dsh-theme-test-stubs',
    setup(bundler) {
      // The bridge pulls the whole UI graph in; these modules only matter to rendering.
      bundler.onResolve({ filter: /code-highlight\.js$|math-render\.js$|markdown-image\.js$|file-references\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/app/ui/src')) return null
        return { path: args.path.split('/').pop(), namespace: 'theme-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'theme-stub' }, (args) => {
        if (args.path === 'code-highlight.js') return { contents: 'export const useHighlightedCode = () => null; export const renderHighlightedBlock = () => null;', loader: 'js' }
        return {
          contents: `export const MathExpression = () => null; export const escapeCurrencyDollars = s => s; export const normalizeMathDelimiters = s => s;
            export const remarkCjkFriendlyStrong = () => () => {}; export const remarkGuardCurrencyMath = () => () => {}; export const serializeMathCopySelection = () => null;
            export const MarkdownImageSession = null; export const MarkdownImage = () => null; export const isLocalMarkdownImage = () => false;
            export const normalizeMarkdownImageContext = () => null; export const FileRefChip = () => null; export const isInlineCodeFilePath = () => null;
            export const matchFileMention = () => null; export const parseLocalFileHref = () => null; export const remarkFileReferences = () => () => {};`,
          loader: 'js',
        }
      })
    },
  }],
})

// A DOM just large enough for the bridge: attribute state on <body>, a <head> for the
// token stylesheet, and MutationObserver wired to the attribute writes.
function makeFakeDocument() {
  const attrs = new Map()
  const observers = new Set()
  const styles = []
  const inlineStyle = new Map()
  const styleWrites = [];
  const notify = () => {
    for (const observer of observers) {
      observer.records.push([...attrs.keys()])
      observer.callback(observer.takeRecords())
    }
  }
  const body = {
    // The bridge observes this node, so it carries the set its MutationObserver joins.
    observers,
    style: {
      setProperty: (name, value) => { styleWrites.push(name); inlineStyle.set(name, String(value)) },
      removeProperty: (name) => inlineStyle.delete(name),
      getPropertyValue: name => inlineStyle.get(name) ?? '',
    },
    hasAttribute: name => attrs.has(name),
    getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => { attrs.set(name, String(value)); notify() },
    removeAttribute: (name) => { attrs.delete(name); notify() },
    append: () => {},
    appendChild: el => el,
  }
  const makeEl = (tag) => {
    const own = new Map()
    const el = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      style: {},
      textContent: '',
      setAttribute: (k, v) => own.set(k, String(v)),
      getAttribute: k => (own.has(k) ? own.get(k) : null),
      hasAttribute: k => own.has(k),
      append: () => {},
      remove: () => { const at = styles.indexOf(el); if (at >= 0) styles.splice(at, 1) },
    }
    return el
  }
  const head = {
    append: (el) => { if (el.tagName === 'STYLE') styles.push(el) },
    appendChild: (el) => { if (el.tagName === 'STYLE') styles.push(el); return el },
    querySelector: selector => (selector === 'style[data-dsb-dsh-tokens]' ? styles.find(el => el.hasAttribute('data-dsb-dsh-tokens')) ?? null : null),
  }
  return {
    documentElement: {
      // The host writes its preference here; the bridge follows it.
      dataset: {},
      observers,
      setAttribute(name, value) {
        if (name === 'data-ds-theme-source') this.dataset.dsThemeSource = String(value)
        notify()
      },
      removeAttribute(name) {
        if (name === 'data-ds-theme-source') delete this.dataset.dsThemeSource
        notify()
      },
    },
    head,
    body,
    styleWrites,
    styles,
    observers,
    attrs,
    inlineStyle,
    createElement: makeEl,
    querySelectorAll: selector => (selector === 'style[data-dsb-dsh-tokens]' ? styles.filter(el => el.hasAttribute('data-dsb-dsh-tokens')) : []),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
}

class FakeMutationObserver {
  constructor(callback) { this.callback = callback; this.records = [] }
  observe(target, options) { this.target = target; this.options = options; target?.observers?.add(this) }
  disconnect() { this.target?.observers?.delete(this) }
  takeRecords() { const out = this.records; this.records = []; return out }
  flush() { if (this.records.length > 0) this.callback(this.takeRecords()) }
}

function loadBundle() {
  const fakeDoc = makeFakeDocument()
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: spec => appRequire(spec),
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
    navigator: {},
    MutationObserver: FakeMutationObserver,
    localStorage: {
      map: new Map(),
      getItem(key) { return this.map.has(key) ? this.map.get(key) : null },
      setItem(key, value) { this.map.set(key, String(value)) },
      removeItem(key) { this.map.delete(key) },
    },
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return { mod: mod.exports, sandbox, fakeDoc }
}

const waitFor = async (check, ms = 4000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return check()
}

// The default third-party plugin: the one from the report, reading the theme through
// `ctx.inject(['theme'], …)` and overriding a brand token.
function themeProbe(ctx, seen) {
  ctx.inject(['theme'], (c) => {
    const theme = c.theme
    seen.theme = theme
    seen.hasGetTheme = typeof theme?.getTheme === 'function'
    try {
      seen.snapshot = theme.getTheme()
    } catch (error) {
      seen.injectError = error
    }
    seen.events = []
    ctx.on('theme/change', snapshot => { seen.events.push(snapshot) })
    if (typeof theme?.overrideTokens === 'function') {
      seen.disposeOverrides = theme.overrideTokens('dsh-guizang-design', {
        '--dsw-alias-brand-primary': { light: '#112233', dark: '#aabbcc' },
      })
    }
    return () => { seen.unmounted = true }
  })
}

// Mount one loader with any number of third-party plugin bundles over it.
async function mountPlugins(t, plugins) {
  const { mod, sandbox, fakeDoc } = loadBundle()
  mod.resetExternalUiPluginsForTest?.()
  const states = new Map()
  for (const plugin of plugins) states.set(plugin.id, { events: [] })
  let registered = false
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      if (registered) return
      registered = true
      for (const plugin of plugins) {
        const seen = states.get(plugin.id)
        sandbox.__ModuleLoader__.load({
          id: plugin.id,
          factory: () => ({
            apply(ctx) {
              seen.ctx = ctx
              seen.theme = ctx.theme
              seen.snapshot = ctx.theme.getTheme()
              seen.events = []
              ctx.on('theme/change', snapshot => { seen.events.push(snapshot) })
              return plugin.apply?.(ctx, seen)
            },
          }),
        })
      }
    },
  })
  t.after(() => { dshLoader.dispose?.() })
  const syncing = mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: plugins.map(plugin => ({
          id: `dsh:${plugin.id}`,
          name: plugin.name ?? plugin.id,
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: plugin.id,
          url: `/api/ui-plugins/files/${encodeURIComponent(`dsh:${plugin.id}`)}/dist/client.js`,
          assetsBase: `/api/ui-plugins/files/${encodeURIComponent(`dsh:${plugin.id}`)}/`,
          clientDir: 'dist',
          pages: [],
          inject: [],
        })),
      }),
    }),
  })
  t.after(() => { void syncing })
  await waitFor(() => plugins.every(plugin => states.get(plugin.id).ctx !== undefined))
  return { mod, sandbox, fakeDoc, states, runtime, loader: dshLoader }
}

const mountPlugin = async (t, plugin = { id: 'dsh-guizang-design', apply: themeProbe }) => {
  const mounted = await mountPlugins(t, [plugin])
  return { ...mounted, seen: mounted.states.get(plugin.id) }
}

test('#3923 ctx.theme exposes getTheme() and a ThemeSnapshot to a third-party plugin', async t => {
  const { seen } = await mountPlugin(t)
  assert.equal(seen.injectError, undefined, `inject must not throw: ${seen.injectError?.message ?? ''}`)
  assert.equal(seen.hasGetTheme, true, 'a third-party plugin must find ctx.theme.getTheme()')

  const snapshot = seen.snapshot
  assert.ok(snapshot && typeof snapshot === 'object', 'getTheme() returns the theme snapshot')
  assert.equal(snapshot.active?.colorScheme, 'light', 'the page starts in the light theme')
  assert.equal(typeof snapshot.active?.id, 'string', 'the active theme is named')
  assert.ok(snapshot.active?.tokens && typeof snapshot.active.tokens === 'object', 'the snapshot carries the alias tokens')
  assert.equal(typeof snapshot.preference, 'string')
  assert.ok(Array.isArray(snapshot.themes), 'the snapshot lists the registered themes')
  assert.equal(typeof snapshot.revision, 'number')
})

test('#3923 a plugin can override tokens and the override is undone on unload', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme
  assert.equal(typeof theme.overrideTokens, 'function', 'ctx.theme must offer overrideTokens()')
  assert.equal(typeof theme.register, 'function', 'ctx.theme must offer register()')
  assert.equal(typeof theme.setTheme, 'function', 'ctx.theme must offer setTheme()')

  const brand = () => theme.getTheme().active.tokens['--dsw-alias-brand-primary']
  assert.equal(brand(), '#112233', 'the light palette takes the override')
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(brand(), '#aabbcc', 'the dark palette takes its own override value')

  // The disposer (or the plugin unmount) must remove the layer again.
  if (typeof seen.disposeOverrides === 'function') seen.disposeOverrides()
  else theme.overrideTokens('dsh-guizang-design', {})
  assert.equal(brand(), undefined, 'an undone override is gone')
})

test('#3923 a dark-mode switch is broadcast to plugins and visible through getTheme()', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme
  const before = theme.getTheme()

  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  const broadcast = await waitFor(() => seen.events.length > 0)

  assert.equal(broadcast, true, 'a theme switch must reach ctx.on("theme/change")')
  const latest = seen.events.at(-1)
  assert.equal(latest.active?.colorScheme, 'dark')
  assert.ok(latest.revision > before.revision, 'the revision moves with the snapshot')
  assert.equal(theme.getTheme().active.colorScheme, 'dark', 'getTheme() reads the live snapshot')

  fakeDoc.body.removeAttribute('data-ds-dark-theme')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  await waitFor(() => theme.getTheme().active.colorScheme === 'light')
  assert.equal(theme.getTheme().active.colorScheme, 'light')
})

// ---------------------------------------------------------------------------
// The rest of the ThemeRuntime contract a third-party plugin may rely on.
// ---------------------------------------------------------------------------

test('#3923 overrideTokens validates its layers and one source keeps one top layer', async t => {
  const { seen } = await mountPlugin(t)
  const theme = seen.theme

  const TOKEN = '--dsw-alias-test-layer'
  assert.throws(() => theme.overrideTokens('design', { [TOKEN]: '#112233' }), /bare string/)
  assert.throws(() => theme.overrideTokens('design', { 'test-layer': { light: '#112233', dark: '#aabbcc' } }), /custom property name/)
  assert.throws(() => theme.overrideTokens('', {}), /source name/)
  assert.throws(() => theme.overrideTokens('design', { [TOKEN]: { light: '#112233' } }), /light, dark/)

  const first = theme.overrideTokens('design', { [TOKEN]: { light: '#111111', dark: '#222222' } })
  assert.equal(theme.getTheme().active.tokens[TOKEN], '#111111')
  // Registering the same source again replaces the layer and moves it to the top.
  const second = theme.overrideTokens('design', { [TOKEN]: { light: '#333333', dark: '#444444' } })
  assert.equal(theme.getTheme().active.tokens[TOKEN], '#333333')
  first()
  assert.equal(theme.getTheme().active.tokens[TOKEN], '#333333', 'a replaced layer\'s disposer is a no-op')
  second()
  assert.equal(theme.getTheme().active.tokens[TOKEN], undefined)
})

test('#3923 a plugin can register a theme, switch to it, and its removal falls back', async t => {
  const { seen } = await mountPlugin(t)
  const theme = seen.theme

  assert.throws(() => theme.register({ id: 'system', colorScheme: 'light' }), /preference/)
  assert.throws(() => theme.register({ id: 'light', colorScheme: 'light' }), /already registered/)
  assert.throws(() => theme.register({ id: 'guizang', colorScheme: 'sepia' }), /colorScheme/)
  assert.throws(() => theme.setTheme('nope'), /not a registered theme/)

  const dispose = theme.register({
    id: 'guizang',
    colorScheme: 'light',
    tokens: { '--dsw-alias-bg-base': '#f7f3ea' },
  })
  assert.ok(theme.getTheme().themes.some(entry => entry.id === 'guizang'), 'the registered theme is listed')
  assert.throws(() => theme.register({ id: 'guizang', colorScheme: 'light' }), /already registered/)

  theme.setTheme('guizang')
  assert.equal(theme.getTheme().preference, 'guizang')
  assert.equal(theme.getTheme().active.id, 'guizang')
  assert.equal(theme.getTheme().active.tokens['--dsw-alias-bg-base'], '#f7f3ea')

  // Disposing the theme backing the active preference returns to the default palette.
  dispose()
  assert.equal(theme.getTheme().preference, 'system')
  assert.ok(!theme.getTheme().themes.some(entry => entry.id === 'guizang'))
  theme.setTheme('dark')
  assert.equal(theme.getTheme().active.colorScheme, 'dark')
  theme.setTheme('dark')
  assert.equal(theme.getTheme().preference, 'dark')
})

test('#3923 unloading a plugin reclaims its themes, layers and listeners only', async t => {
  const kept = { id: 'dsh-kept-design', apply: (ctx, seen) => { seen.theme = ctx.theme } }
  const leaving = {
    id: 'dsh-leaving-design',
    apply: (ctx, seen) => {
      seen.theme = ctx.theme
      seen.disposeTheme = ctx.theme.register({ id: 'leaving', colorScheme: 'dark', tokens: { '--dsw-alias-bg-base': '#101010' } })
      seen.disposeLayer = ctx.theme.overrideTokens('leaving-design', { '--dsw-alias-label-primary': { light: '#111111', dark: '#eeeeee' } })
    },
  }
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [kept, leaving])
  const keptSeen = states.get(kept.id)
  const leavingSeen = states.get(leaving.id)
  keptSeen.theme.overrideTokens('kept-design', { '--dsw-alias-brand-primary': { light: '#aaaaaa', dark: '#bbbbbb' } })
  leavingSeen.theme.overrideTokens('leaving-design', { '--dsw-alias-brand-primary': { light: '#111111', dark: '#222222' } })
  assert.equal(keptSeen.theme.getTheme().active.tokens['--dsw-alias-brand-primary'], '#111111', 'a later layer wins')

  // The next manifest keeps only one plugin: the other unloads.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: [{
          id: `dsh:${kept.id}`,
          name: kept.id,
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: kept.id,
          url: `/api/ui-plugins/files/${encodeURIComponent(`dsh:${kept.id}`)}/dist/client.js`,
          assetsBase: `/api/ui-plugins/files/${encodeURIComponent(`dsh:${kept.id}`)}/`,
          clientDir: 'dist',
          pages: [],
          inject: [],
        }],
      }),
    }),
  })
  await waitFor(() => runtime.getSnapshot().every(plugin => plugin.id !== `dsh:${leaving.id}`))

  const after = keptSeen.theme.getTheme()
  assert.ok(!after.themes.some(entry => entry.id === 'leaving'), 'the unloaded plugin\'s theme is gone')
  assert.equal(after.active.tokens['--dsw-alias-brand-primary'], '#aaaaaa', 'the unloaded plugin\'s layer is gone, the kept one stays')
  assert.equal(after.active.tokens['--dsw-alias-label-primary'], undefined)
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-brand-primary'), '#aaaaaa', 'the DOM keeps only live layers')

  // A palette switch no longer reaches the unloaded plugin.
  const before = leavingSeen.events.length
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(leavingSeen.events.length, before, 'an unloaded plugin receives no theme/change')
  assert.ok(keptSeen.events.length > 0, 'the live plugin still does')
})

test('#3923 the legacy observable API and the font/token inspection stay intact', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme

  // Backward compatibility: mode, getSnapshot() and subscribe() behave as before.
  assert.equal(theme.mode.getSnapshot(), 'light')
  assert.equal(theme.getSnapshot(), theme.mode.getSnapshot())
  let sawMode = 0
  const off = theme.subscribe(() => { sawMode += 1 })
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  await new Promise(resolve => setTimeout(resolve, 0))
  off()
  assert.equal(sawMode, 1, 'subscribe() keeps reporting palette changes')
  fakeDoc.body.removeAttribute('data-ds-dark-theme')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(sawMode, 1, 'an unsubscribed listener is released')

  assert.throws(() => theme.setFontSize('code', 99), /outside 10\.\.16/)
  assert.throws(() => theme.setFontSize('body', 12), /role must be one of/)
  assert.throws(() => theme.setFontFamily('body', 'x'), /role must be one of/)
  theme.setFontSize('text', 16)
  theme.setFontFamily('code', 'JetBrains Mono, monospace')
  assert.equal(theme.getTheme().fontSizes.text, 16)
  assert.equal(theme.getTheme().fontFamilies.code, 'JetBrains Mono, monospace')

  const inspected = theme.exportInspectTokens()
  assert.ok(Array.isArray(inspected) && inspected.length > 0, 'the token directory lists overridable names')
  // The array comes from the sandbox realm, so compare host copies of its values.
  const names = Array.from(inspected, entry => entry.name)
  assert.deepEqual(names, [...names].sort())
  assert.ok(names.every(name => name.startsWith('--')))
  assert.ok(Array.from(inspected).every(entry => entry.requiresLightAndDark === true))
})

// ---------------------------------------------------------------------------
// The review round: opposite-scheme base, host preference, fonts and host tokens.
// ---------------------------------------------------------------------------

test('#3923 a fresh bridge reports the whole alias catalogue', async t => {
  const { seen } = await mountPlugin(t)
  const names = Array.from(seen.theme.exportInspectTokens(), entry => entry.name)
  assert.ok(names.length >= 70, `the bridge stylesheet defines the catalogue: ${names.length}`)
  assert.ok(names.every(name => name.startsWith('--dsw-')), 'every catalogue entry is a DSH alias token')
  assert.deepEqual(names, [...names].sort())
})

test('#3923 picking the other scheme paints readable base tokens and undoes them on unload', async t => {
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [{
    id: 'dsh-guizang-design',
    apply: (ctx, seen) => { seen.theme = ctx.theme },
  }])
  const theme = states.get('dsh-guizang-design').theme
  assert.equal(fakeDoc.body.hasAttribute('data-ds-dark-theme'), false, 'the host starts light')

  theme.setTheme('dark')
  assert.equal(theme.getTheme().active.colorScheme, 'dark')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), '#16171a', 'the dark base is written for the plugin surface')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-label-primary'), '#f2f3f5')

  // Unloading the plugin hands the preference back to the host and drops its base.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }),
    }),
  })
  await waitFor(() => runtime.getSnapshot().every(plugin => plugin.id !== 'dsh:dsh-guizang-design'))
  assert.equal(theme.getTheme().preference, 'system', 'the host preference comes back')
  assert.equal(theme.getTheme().active.colorScheme, 'light')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), undefined, 'the plugin base is gone with the plugin')
  assert.equal(fakeDoc.inlineStyle.get('--bt-msg-w'), undefined, 'host inline tokens were never written')
})

test('#3923 the host going back to system is followed, not frozen to a fixed scheme', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme
  fakeDoc.documentElement.setAttribute('data-ds-theme-source', 'system')
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(theme.getTheme().preference, 'system', 'the host preference is system, not a frozen dark')
  assert.equal(theme.getTheme().active.colorScheme, 'dark', 'and the palette follows the attribute')
})

test('#3923 font roles write the alias variables, reject prototype keys and roll back', async t => {
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [{
    id: 'dsh-font-design',
    apply: (ctx, seen) => { seen.theme = ctx.theme },
  }])
  const theme = states.get('dsh-font-design').theme
  assert.throws(() => theme.setFontSize('toString', 12), /role must be one of/)
  assert.throws(() => theme.setFontFamily('constructor', 'x'), /role must be one of/)

  theme.setFontSize('text', 16)
  theme.setFontFamily('code', 'JetBrains Mono')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), '16px')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-code-font-family'), 'JetBrains Mono')
  assert.equal(theme.getTheme().fontSizes.text, 16)

  // The plugin's own writes go back to the defaults when it unloads.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }),
    }),
  })
  await waitFor(() => runtime.getSnapshot().every(plugin => plugin.id !== 'dsh:dsh-font-design'))
  assert.equal(theme.getTheme().fontSizes.text, 14, 'the snapshot is back to the default size')
  assert.equal(theme.getTheme().fontFamilies.code, '', 'and to the default family')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined, 'the DOM variable is removed')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-code-font-family'), undefined)
})

test('#3923 the bridge writes a token once and refuses the host tokens', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme
  const before = fakeDoc.styleWrites.length
  theme.setTheme('light')
  theme.setTheme('light')
  theme.setFontSize('code', 12)
  const writes = fakeDoc.styleWrites.slice(before)
  assert.equal(writes.filter(name => name === '--dsw-font-markdown-code').length, 1, 'the same value is not written twice')

  const hostToken = '--bt-msg-w'
  fakeDoc.body.style.setProperty(hostToken, '777px')
  assert.throws(() => theme.overrideTokens('design', { [hostToken]: { light: '1px', dark: '2px' } }), /host inline token/)
  assert.throws(() => theme.register({ id: 'bt', colorScheme: 'light', tokens: { [hostToken]: '1px' } }), /host inline token/)
  assert.equal(fakeDoc.inlineStyle.get(hostToken), '777px', 'the host inline token is still there')
})

test('#3923 disposing the loader removes the font variables it wrote', async t => {
  const { fakeDoc, states, loader } = await mountPlugins(t, [{
    id: 'dsh-font-dispose',
    apply: (ctx, seen) => { seen.theme = ctx.theme },
  }])
  const theme = states.get('dsh-font-dispose').theme
  theme.setFontSize('text', 17)
  theme.setFontFamily('terminal', 'Fira Code')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), '17px')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-terminal-family'), 'Fira Code')

  // The loader itself goes away: the variables it wrote must not outlive it.
  loader.dispose()
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined, 'the size alias is removed')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-terminal-family'), undefined, 'the family alias is removed')
})
