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
  export { readXtermTheme } from './ui/src/workspace-terminal.js'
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
      bundler.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, args => ({ path: args.path, namespace: 'theme-stub' }))
      bundler.onResolve({ filter: /code-highlight\.js$|math-render\.js$|markdown-image\.js$|file-references\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/app/ui/src')) return null
        return { path: args.path.split('/').pop(), namespace: 'theme-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'theme-stub' }, (args) => {
        if (args.path === '@xterm/xterm') return { contents: 'export class Terminal {}', loader: 'js' }
        if (args.path === '@xterm/addon-fit') return { contents: 'export class FitAddon {}', loader: 'js' }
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
    querySelector: (selector) => {
      if (selector === 'style[data-dsb-dsh-tokens]') return styles.find(el => el.hasAttribute('data-dsb-dsh-tokens')) ?? null
      if (selector === 'style[data-dsb-dsh-theme-overrides]') return styles.find(el => el.hasAttribute('data-dsb-dsh-theme-overrides')) ?? null
      return null
    },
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
    querySelectorAll: (selector) => {
      if (selector === 'style[data-dsb-dsh-tokens]') return styles.filter(el => el.hasAttribute('data-dsb-dsh-tokens'))
      if (selector === 'style[data-dsb-dsh-theme-overrides]') return styles.filter(el => el.hasAttribute('data-dsb-dsh-theme-overrides'))
      return []
    },
    getComputedStyle: () => ({
      getPropertyValue: prop => inlineStyle.get(prop) ?? '',
      color: '#141414',
    }),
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
    getComputedStyle: fakeDoc.getComputedStyle,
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

function surfaceToken(fakeDoc, name) {
  const text = fakeDoc.styles.find(el => el.hasAttribute('data-dsb-dsh-theme-overrides'))?.textContent ?? ''
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|[\\s{;])${escaped}\\s*:\\s*([^;\\n}]+)`).exec(text)
  return match ? match[1].trim() : undefined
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
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-brand-primary'), undefined, 'plugin token must not pollute body.style')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-brand-primary'), '#aaaaaa', 'the plugin surface stylesheet keeps only live layers')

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
  assert.ok(names.every(name => name.startsWith('--dsw-')))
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
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), undefined, 'opposite-scheme base stays off body.style')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-bg-base'), '#141414', 'the dark base matches DS Bot DeepSeek dark')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-label-primary'), '#f2f2f2')
  assert.equal(surfaceToken(fakeDoc, 'color'), 'var(--dsw-alias-label-primary, var(--bt-ink))')
  assert.equal(surfaceToken(fakeDoc, 'background-color'), 'var(--dsw-alias-bg-base)')
  assert.equal(surfaceToken(fakeDoc, 'color-scheme'), 'dark')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-label-dimmed'), 'rgba(242,242,242,0.36)')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-menu-icon'), 'rgba(242,242,242,0.6)')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-state-warn-primary'), '#f0b84a')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-state-error-primary'), '#ff6b72')
  assert.equal(surfaceToken(fakeDoc, '--dsw-specific-sidebar-fill'), '#1b1b1b')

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
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-bg-base'), undefined, 'the plugin base is gone with the plugin')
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
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined, 'text font stays off body.style')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-code-font-family'), undefined, 'code font stays off body.style')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), '16px')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-code-font-family'), 'JetBrains Mono')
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
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), undefined, 'the scoped surface variable is removed')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-code-font-family'), undefined)
})

test('#3923 the bridge writes a token once and refuses the host tokens', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme
  const before = fakeDoc.styleWrites.length
  theme.setTheme('light')
  theme.setTheme('light')
  theme.setFontSize('code', 12)
  theme.setFontSize('terminal', 15)
  theme.setFontSize('terminal', 15)
  const writes = fakeDoc.styleWrites.slice(before)
  assert.equal(writes.filter(name => name === '--dsw-font-markdown-code').length, 0, 'code font stays off body.style')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-code'), '12px')
  assert.equal(writes.filter(name => name === '--dsw-font-terminal-size').length, 1, 'the same terminal value is not written twice')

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
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined, 'text size stays off body.style')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), '17px')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-terminal-family'), 'Fira Code')

  // The loader itself goes away: the variables it wrote must not outlive it.
  loader.dispose()
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), undefined, 'the size alias is removed')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-terminal-family'), undefined, 'the family alias is removed')
})

// ---------------------------------------------------------------------------
// Auto-Review (P1 + 4 P2) and Margo (9 inline) regressions.
// ---------------------------------------------------------------------------

test('#3923 released facade is revoked on unload and reload with the same packageName stays isolated', async t => {
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [{
    id: 'dsh-reload-plugin',
    apply: (ctx, seen) => { seen.theme = ctx.theme },
  }])
  const oldTheme = states.get('dsh-reload-plugin').theme
  oldTheme.setTheme('dark')
  oldTheme.setFontSize('text', 17)
  assert.equal(oldTheme.getTheme().active.colorScheme, 'dark')

  // Unload the plugin instance.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }) }),
  })
  await waitFor(() => runtime.getSnapshot().every(plugin => plugin.id !== 'dsh:dsh-reload-plugin'))

  // Stale async writes on the unloaded facade must throw and mutate nothing.
  assert.throws(() => oldTheme.setTheme('dark'), /released/)
  assert.throws(() => oldTheme.register({ id: 'stale-theme', colorScheme: 'dark', tokens: {} }), /released/)
  assert.throws(() => oldTheme.overrideTokens('stale-layer', { '--dsw-alias-bg-base': { light: '#000', dark: '#000' } }), /released/)
  assert.throws(() => oldTheme.setFontSize('text', 18), /released/)
  assert.throws(() => oldTheme.setFontFamily('code', 'Mono'), /released/)
  assert.equal(oldTheme.getTheme().preference, 'system')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), undefined)
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined)

  // Activate a brand-new instance using the exact same packageName via syncExternalUiPlugins.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: [{
          id: 'dsh:dsh-reload-plugin',
          name: 'dsh-reload-plugin',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-reload-plugin',
          url: '/api/ui-plugins/files/dsh%3Adsh-reload-plugin/dist/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-reload-plugin/',
          clientDir: 'dist',
          pages: [],
          inject: [],
        }],
      }),
    }),
  })
  await waitFor(() => states.get('dsh-reload-plugin').theme !== oldTheme)
  const newTheme = states.get('dsh-reload-plugin').theme
  assert.notEqual(newTheme, oldTheme, 'reloaded instance gets a distinct facade')
  newTheme.register({ id: 'fresh-theme', colorScheme: 'dark', tokens: { '--dsw-alias-bg-base': '#121316' } })
  newTheme.setTheme('fresh-theme')
  assert.throws(() => oldTheme.setTheme('light'), /released/)
  assert.equal(newTheme.getTheme().active.id, 'fresh-theme')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), undefined, 'fresh theme stays off body.style')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-bg-base'), '#121316')
})

test('#3923 subscribe and mode.subscribe release on plugin unload and loader dispose', async t => {
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [{
    id: 'dsh-sub-owner',
    apply: (ctx, seen) => { seen.theme = ctx.theme },
  }])
  const theme = states.get('dsh-sub-owner').theme
  let topCalls = 0
  let modeCalls = 0
  let manualCalls = 0
  theme.subscribe(() => { topCalls += 1 })
  theme.mode.subscribe(() => { modeCalls += 1 })
  const offManual = theme.mode.subscribe(() => { manualCalls += 1 })
  offManual()
  offManual() // idempotent

  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(topCalls, 1)
  assert.equal(modeCalls, 1)
  assert.equal(manualCalls, 0)

  // Unload without calling unsubscribe manually.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }) }),
  })
  await waitFor(() => runtime.getSnapshot().every(plugin => plugin.id !== 'dsh:dsh-sub-owner'))

  // New subscriptions on a released facade are no-ops.
  let lateCalls = 0
  const offLate = theme.subscribe(() => { lateCalls += 1 })
  const offLateMode = theme.mode.subscribe(() => { lateCalls += 1 })
  offLate()
  offLateMode()

  fakeDoc.body.removeAttribute('data-ds-dark-theme')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(topCalls, 1, 'unloaded top-level subscribe listener must not fire')
  assert.equal(modeCalls, 1, 'unloaded mode.subscribe listener must not fire')
  assert.equal(lateCalls, 0, 'released facade must ignore new subscriptions')

  // Verify loader.dispose() also tears down active listeners.
  const second = await mountPlugins(t, [{ id: 'dsh-sub-dispose', apply: (ctx, seen) => { seen.theme = ctx.theme } }])
  let aliveCalls = 0
  second.states.get('dsh-sub-dispose').theme.mode.subscribe(() => { aliveCalls += 1 })
  second.loader.dispose()
  second.fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(aliveCalls, 0, 'loader.dispose() must unsubscribe mode.subscribe listeners')
})

test('#3923 font reset restores active --dsw-font-* token from override layer or registered theme', async t => {
  const { fakeDoc, states } = await mountPlugins(t, [
    { id: 'dsh-font-a', apply: (ctx, seen) => { seen.theme = ctx.theme } },
    { id: 'dsh-token-b', apply: (ctx, seen) => { seen.theme = ctx.theme } },
  ])
  const fontA = states.get('dsh-font-a').theme
  const tokenB = states.get('dsh-token-b').theme

  // Cross-plugin: B overrides --dsw-font-markdown-base to 18px; A sets text font size to 16px, then resets to 14.
  tokenB.overrideTokens('dsh-token-b', { '--dsw-font-markdown-base': { light: '18px', dark: '18px' } })
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined)
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), '18px')
  fontA.setFontSize('text', 16)
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), '16px', 'font setter takes precedence while active')
  fontA.setFontSize('text', 14)
  assert.equal(tokenB.getTheme().active.tokens['--dsw-font-markdown-base'], '18px')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), '18px', 'resetting font must restore B token instead of deleting it')

  // Same-plugin: registered theme sets --dsw-font-markdown-code to 12px; code font size 14 -> reset 11 restores 12px.
  const disposeTheme = tokenB.register({
    id: 'code-12',
    colorScheme: 'light',
    tokens: { '--dsw-font-markdown-code': '12px' },
  })
  tokenB.setTheme('code-12')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-code'), '12px')
  tokenB.setFontSize('code', 14)
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-code'), '14px')
  tokenB.setFontSize('code', 11)
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-code'), '12px', 'resetting code font to default restores registered theme token')
  disposeTheme()
})

test('#3923 active.icons is preserved in getTheme() and theme/change with and without overrides', async t => {
  const { seen } = await mountPlugins(t, [{ id: 'dsh-icon-theme', apply: (ctx, s) => { s.theme = ctx.theme } }])
    .then(res => ({ ...res, seen: res.states.get('dsh-icon-theme') }))
  const icons = { 'logo-mark': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>' }
  seen.theme.register({
    id: 'icon-skin',
    colorScheme: 'light',
    tokens: { '--dsw-alias-bg-base': '#fefefe' },
    icons,
  })
  seen.theme.setTheme('icon-skin')
  assert.equal(seen.theme.getTheme().active.icons?.['logo-mark'], icons['logo-mark'], 'icons preserved without overrides')
  assert.equal(seen.events.at(-1).active.icons?.['logo-mark'], icons['logo-mark'], 'theme/change includes icons without overrides')

  const disposeLayer = seen.theme.overrideTokens('icon-extra', { '--dsw-alias-brand-primary': { light: '#334455', dark: '#556677' } })
  assert.equal(seen.theme.getTheme().active.icons?.['logo-mark'], icons['logo-mark'], 'icons preserved with overrides')
  assert.equal(seen.events.at(-1).active.icons?.['logo-mark'], icons['logo-mark'], 'theme/change includes icons with overrides')
  disposeLayer()
})

test('#3923 token validation strictly allows only --dsw-* tokens in register and overrideTokens', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme
  fakeDoc.body.style.setProperty('--dsb-band', '52px')
  assert.throws(() => theme.overrideTokens('design', { '--dsb-band': { light: '0px', dark: '0px' } }), /--dsw-\*/)
  assert.throws(() => theme.register({ id: 'bad-dsb', colorScheme: 'light', tokens: { '--dsb-band': '0px' } }), /--dsw-\*/)
  assert.throws(() => theme.overrideTokens('design', { '--custom-var': { light: '1px', dark: '1px' } }), /--dsw-\*/)
  assert.throws(() => theme.register({ id: 'bad-custom', colorScheme: 'light', tokens: { '--custom-var': '1px' } }), /--dsw-\*/)
  assert.equal(fakeDoc.inlineStyle.get('--dsb-band'), '52px')
})

test('#3923 host DOM mutations never overwrite an active plugin explicit light/dark preference or emit no-op revisions', async t => {
  const { seen, fakeDoc } = await mountPlugin(t)
  const theme = seen.theme
  fakeDoc.documentElement.setAttribute('data-ds-theme-source', 'system')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  await new Promise(resolve => setTimeout(resolve, 0))

  theme.setTheme('dark')
  const revAfterSet = theme.getTheme().revision
  const eventsBefore = seen.events.length

  // User flips host setting from system -> light while DOM scheme stays light.
  fakeDoc.documentElement.setAttribute('data-ds-theme-source', 'light')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(theme.getTheme().preference, 'dark', 'host attribute change must not overwrite plugin explicit preference')
  assert.equal(theme.getTheme().active.colorScheme, 'dark')
  assert.equal(theme.getTheme().revision, revAfterSet, 'no-op host mutation must not bump revision')
  assert.equal(seen.events.length, eventsBefore, 'no-op host mutation must not emit theme/change')

  // Host switches actual DOM scheme to dark: plugin keeps explicit dark and drops opposite-scheme base.
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(theme.getTheme().preference, 'dark')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), undefined, 'opposite-scheme base drops once host matches dark')
})

test('#3923 stacked preference and font layers fall back to still-active plugin and ignore identical re-sets', async t => {
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [
    { id: 'dsh-stack-a', apply: (ctx, seen) => { seen.theme = ctx.theme } },
    { id: 'dsh-stack-b', apply: (ctx, seen) => { seen.theme = ctx.theme } },
  ])
  const a = states.get('dsh-stack-a').theme
  const b = states.get('dsh-stack-b').theme

  a.setTheme('dark')
  b.setTheme('light')
  a.setFontSize('text', 16)
  b.setFontSize('text', 16) // identical value records B's layer without disturbing A on unload
  a.setFontFamily('code', 'JetBrains Mono')
  b.setFontFamily('code', 'Fira Code')

  assert.equal(a.getTheme().preference, 'light')
  assert.equal(a.getTheme().fontSizes.text, 16)
  assert.equal(a.getTheme().fontFamilies.code, 'Fira Code')

  // Unload B: A's dark preference, 16px text size, and JetBrains Mono must survive.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: [{
          id: 'dsh:dsh-stack-a',
          name: 'dsh-stack-a',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-stack-a',
          url: '/api/ui-plugins/files/dsh%3Adsh-stack-a/dist/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-stack-a/',
          clientDir: 'dist',
          pages: [],
          inject: [],
        }],
      }),
    }),
  })
  await waitFor(() => runtime.getSnapshot().every(p => p.id !== 'dsh:dsh-stack-b'))
  assert.equal(a.getTheme().preference, 'dark', 'unloading B restores A preference')
  assert.equal(a.getTheme().fontSizes.text, 16, 'B re-setting 16 must not clear A ownership')
  assert.equal(a.getTheme().fontFamilies.code, 'JetBrains Mono', 'unloading B restores A font family')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined)
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-code-font-family'), undefined)
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-base'), '16px')
  assert.equal(surfaceToken(fakeDoc, '--dsw-font-markdown-code-font-family'), 'JetBrains Mono')

  // Unload A: reverts cleanly to host declared preference and defaults.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }) }),
  })
  await waitFor(() => runtime.getSnapshot().every(p => p.id !== 'dsh:dsh-stack-a'))
  assert.equal(a.getTheme().preference, 'system')
  assert.equal(a.getTheme().fontSizes.text, 14)
  assert.equal(a.getTheme().fontFamilies.code, '')
})

test('#3923 readXtermTheme reflects terminal font role overrides and code default matches stylesheet', async t => {
  const { mod, fakeDoc, states } = await mountPlugins(t, [{ id: 'dsh-term-font', apply: (ctx, seen) => { seen.theme = ctx.theme } }])
  const theme = states.get('dsh-term-font').theme

  // Stylesheet default matches THEME_FONT_SPECS (code=11px, text=14px, terminal=13px).
  const cssText = fakeDoc.styles.find(el => el.hasAttribute('data-dsb-dsh-tokens'))?.textContent ?? ''
  assert.equal(theme.getTheme().fontSizes.code, 11)
  assert.match(cssText, /--dsw-font-markdown-code:\s*11px/)
  assert.match(cssText, /--dsw-font-markdown-code-block:\s*11px/)
  assert.match(cssText, /--dsw-font-markdown-base:\s*14px/)
  assert.match(cssText, /--dsw-font-terminal-size:\s*13px/)

  fakeDoc.body.style.setProperty('--bt-mono', 'Menlo, monospace')
  assert.equal(mod.readXtermTheme().fontFamily, 'Menlo, monospace')
  assert.equal(mod.readXtermTheme().fontSize, 13)

  theme.setFontSize('terminal', 17)
  theme.setFontFamily('terminal', 'Fira Code, monospace')
  assert.equal(mod.readXtermTheme().fontSize, 17, 'readXtermTheme consumes --dsw-font-terminal-size')
  assert.equal(mod.readXtermTheme().fontFamily, 'Fira Code, monospace', 'readXtermTheme consumes --dsw-font-terminal-family')

  theme.setFontSize('terminal', 13)
  theme.setFontFamily('terminal', '')
  assert.equal(mod.readXtermTheme().fontSize, 13, 'resetting terminal size restores default')
  assert.equal(mod.readXtermTheme().fontFamily, 'Menlo, monospace', 'resetting terminal family restores --bt-mono')
})

test('#3923 exportInspectTokens matches official BUILTIN_INSPECT_TOKENS and accurate valueTypes', async t => {
  const { seen } = await mountPlugin(t)
  const theme = seen.theme
  theme.register({
    id: 'custom-inspect',
    colorScheme: 'light',
    tokens: { '--dsw-alias-custom-accent': '#123456' },
  })
  const entries = new Map(Array.from(theme.exportInspectTokens(), e => [e.name, e]))
  for (const required of [
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-specific-sidebar-fill',
  ]) {
    assert.equal(entries.get(required)?.valueType, 'CSS color', `official built-in ${required} must be CSS color`)
    assert.equal(entries.get(required)?.requiresLightAndDark, true)
  }
  assert.equal(entries.get('--dsw-radius-sm')?.valueType, 'CSS length')
  assert.equal(entries.get('--dsw-font-markdown-base')?.valueType, 'CSS length')
  assert.equal(entries.get('--dsw-font-markdown-base-strong')?.valueType, 'CSS font-weight')
  assert.equal(entries.get('--dsw-font-family')?.valueType, 'CSS font-family')
  assert.equal(entries.get('--dsw-mask-blur')?.valueType, 'CSS filter')
  assert.equal(entries.get('--dsw-elevation-soft')?.valueType, 'CSS shadow')
  assert.equal(entries.get('--dsw-elevation-stroke')?.valueType, 'CSS shadow')
  assert.equal(entries.get('--dsw-alias-button-floating-fill')?.valueType, 'CSS color')
  assert.equal(entries.get('--dsw-alias-custom-accent')?.valueType, 'CSS value')
})

test('#3923 opposite-scheme light base on dark host covers text, border, surface, interactive, and status aliases', async t => {
  const { fakeDoc, states } = await mountPlugins(t, [{ id: 'dsh-light-on-dark', apply: (ctx, seen) => { seen.theme = ctx.theme } }])
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  for (const observer of [...fakeDoc.observers]) observer.flush()
  await new Promise(resolve => setTimeout(resolve, 0))

  const theme = states.get('dsh-light-on-dark').theme
  theme.setTheme('light')
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), undefined, 'opposite-scheme light base stays off body.style')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-bg-base'), '#fcfcfc')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-label-primary'), '#141414')
  assert.equal(surfaceToken(fakeDoc, 'color'), 'var(--dsw-alias-label-primary, var(--bt-ink))')
  assert.equal(surfaceToken(fakeDoc, 'background-color'), 'var(--dsw-alias-bg-base)')
  assert.equal(surfaceToken(fakeDoc, 'color-scheme'), 'light')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-label-dimmed'), 'rgba(20,20,20,0.36)')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-menu-icon'), 'rgba(20,20,20,0.6)')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-state-warn-primary'), '#8a5a00')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-state-error-primary'), '#E02135')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-border-l1'), 'rgba(20,20,20,0.08)')

  // A label-only override should keep the surface transparent once the schemes match.
  theme.overrideTokens('labels', { '--dsw-alias-label-primary': { light: '#222222', dark: '#eeeeee' } })
  theme.setTheme('dark')
  assert.equal(surfaceToken(fakeDoc, '--dsw-alias-label-primary'), '#eeeeee')
  assert.equal(surfaceToken(fakeDoc, 'background-color'), undefined)
  assert.equal(surfaceToken(fakeDoc, 'color-scheme'), undefined)
})

test('#3923 plugin theme and text font overrides stay scoped to plugin surfaces without polluting body or Deep View', async t => {
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [{
    id: 'dsh-scoped-surface',
    apply: (ctx, seen) => { seen.theme = ctx.theme },
  }])
  const theme = states.get('dsh-scoped-surface').theme
  theme.setTheme('dark')
  theme.setFontFamily('text', 'Comic Sans MS')
  theme.setFontSize('text', 16)

  // Deep View cards and desktop --bt-font read body; plugin theme and text font must not pollute body inline styles.
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-bg-base'), undefined)
  assert.equal(fakeDoc.inlineStyle.get('--dsw-alias-label-primary'), undefined)
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-family'), undefined)
  assert.equal(fakeDoc.inlineStyle.get('--dsw-font-markdown-base'), undefined)

  const overrideCss = fakeDoc.styles.find(el => el.hasAttribute('data-dsb-dsh-theme-overrides'))?.textContent ?? ''
  assert.match(overrideCss, /\.dsb-dsh-plugin-surface\s*\{/)
  assert.match(overrideCss, /--dsw-alias-bg-base:\s*#141414/)
  assert.match(overrideCss, /--dsw-alias-label-primary:\s*#f2f2f2/)
  assert.match(overrideCss, /--dsw-font-family:\s*Comic Sans MS/)
  assert.match(overrideCss, /--dsw-font-markdown-base:\s*16px/)
  assert.match(overrideCss, /font-family:\s*var\(--dsw-font-family\)/)

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }) }),
  })
  await waitFor(() => runtime.getSnapshot().every(p => p.id !== 'dsh:dsh-scoped-surface'))
  assert.equal(fakeDoc.styles.some(el => el.hasAttribute('data-dsb-dsh-theme-overrides')), false)
})

test('#3923 unloading the first plugin preserves same-value theme and font settings of an online second plugin', async t => {
  const { mod, fakeDoc, states, runtime, loader } = await mountPlugins(t, [
    { id: 'dsh-same-a', apply: (ctx, seen) => { seen.theme = ctx.theme } },
    { id: 'dsh-same-b', apply: (ctx, seen) => { seen.theme = ctx.theme } },
  ])
  const a = states.get('dsh-same-a').theme
  const b = states.get('dsh-same-b').theme
  const bEvents = states.get('dsh-same-b').events

  a.setTheme('dark')
  a.setFontSize('text', 16)
  a.setFontFamily('code', 'JetBrains Mono')
  const revAfterA = b.getTheme().revision
  const eventsAfterA = bEvents.length

  // Plugin B sets the exact same values: it must still record ownership without emitting duplicate updates.
  b.setTheme('dark')
  b.setFontSize('text', 16)
  b.setFontFamily('code', 'JetBrains Mono')
  assert.equal(b.getTheme().revision, revAfterA, 'same-value writes must not bump revision')
  assert.equal(bEvents.length, eventsAfterA, 'same-value writes must not emit duplicate theme/change')

  // Unload A while B stays online: B's theme and font settings must remain active.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: [{
          id: 'dsh:dsh-same-b',
          name: 'dsh-same-b',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-same-b',
          url: '/api/ui-plugins/files/dsh%3Adsh-same-b/dist/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-same-b/',
          clientDir: 'dist',
          pages: [],
          inject: [],
        }],
      }),
    }),
  })
  await waitFor(() => runtime.getSnapshot().every(p => p.id !== 'dsh:dsh-same-a'))
  assert.equal(b.getTheme().preference, 'dark', 'online B keeps dark preference after A unloads')
  assert.equal(b.getTheme().fontSizes.text, 16, 'online B keeps 16px text size after A unloads')
  assert.equal(b.getTheme().fontFamilies.code, 'JetBrains Mono', 'online B keeps code font family after A unloads')
  const overrideCss = fakeDoc.styles.find(el => el.hasAttribute('data-dsb-dsh-theme-overrides'))?.textContent ?? ''
  assert.match(overrideCss, /--dsw-font-markdown-base:\s*16px/)
  assert.match(overrideCss, /--dsw-font-markdown-code-font-family:\s*JetBrains Mono/)

  // Unload B: everything returns to host defaults cleanly.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader: loader,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }) }),
  })
  await waitFor(() => runtime.getSnapshot().every(p => p.id !== 'dsh:dsh-same-b'))
  assert.equal(b.getTheme().preference, 'system')
  assert.equal(b.getTheme().fontSizes.text, 14)
  assert.equal(b.getTheme().fontFamilies.code, '')
})

test('#3923 loading a DSH plugin does not lock workspace terminal font size to 13px when appearance font size is set', async t => {
  const { mod, sandbox, fakeDoc, states, runtime, loader } = await mountPlugins(t, [{
    id: 'dsh-term-appearance',
    apply: (ctx, seen) => { seen.theme = ctx.theme },
  }])
  const theme = states.get('dsh-term-appearance').theme

  // Emulate real getComputedStyle: evaluate `html body { --var: val }` rules from injected <style> tags beneath inline styles.
  const prevComputed = sandbox.getComputedStyle
  const computedWithSheets = () => ({
    getPropertyValue: (prop) => {
      if (fakeDoc.inlineStyle.has(prop)) return fakeDoc.inlineStyle.get(prop)
      let found = ''
      for (const el of fakeDoc.styles) {
        const text = String(el.textContent ?? '')
        const blockRe = /html\s+body\s*\{([^}]*)\}/g
        let block
        while ((block = blockRe.exec(text)) !== null) {
          const declRe = new RegExp(`${prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+)`, 'g')
          let decl
          while ((decl = declRe.exec(block[1])) !== null) found = decl[1].trim()
        }
      }
      return found
    },
    color: '#141414',
  })
  sandbox.getComputedStyle = computedWithSheets
  fakeDoc.getComputedStyle = computedWithSheets
  try {
    fakeDoc.body.style.setProperty('--bt-content-fs', '16px')
    assert.equal(mod.readXtermTheme().fontSize, 15, 'appearance --bt-content-fs 16px scales terminal to 15px even with a plugin loaded')

    theme.setFontSize('terminal', 16)
    assert.equal(mod.readXtermTheme().fontSize, 16, 'explicit plugin terminal size 16px overrides appearance font size')

    await mod.syncExternalUiPlugins(runtime, {
      dshLoader: loader,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }) }),
    })
    await waitFor(() => runtime.getSnapshot().every(p => p.id !== 'dsh:dsh-term-appearance'))
    assert.equal(mod.readXtermTheme().fontSize, 15, 'unloading the plugin restores appearance terminal font size')

    // Even if an external stylesheet puts a default 13px rule on html body, appearance font size must win.
    const extStyle = fakeDoc.createElement('style')
    extStyle.textContent = 'html body { --dsw-font-terminal-size: 13px; }'
    fakeDoc.head.append(extStyle)
    assert.equal(mod.readXtermTheme().fontSize, 15, 'stylesheet default 13px must not mask appearance --bt-content-fs')
  } finally {
    sandbox.getComputedStyle = prevComputed
    fakeDoc.getComputedStyle = prevComputed
  }
})
