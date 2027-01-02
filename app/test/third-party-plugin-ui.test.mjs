// End-to-end tests for third-party DSH Web client plugins (`dsh.client`) in DS Bot desktop:
//   - Settings sections & icons (`settings.section`, `settings.section.icon`, #2662 / #2655)
//   - Sidebar slots (`sidebar.panellist`, `sidebar.entry`, `sidebar.footer.action`, `main`, #2463)
//   - Markdown `dsh-ui` fences (`conversation.chat.markdown.fence`, #2665)
//   - Composer right slot (`conversation.input.right`)
//   - DSH RPC & Remote bridge (`ctx.connection.rpc.call`, `ctx.remote.<ns>.<method>`)
//   - ErrorBoundary isolation for throwing third-party plugins across every surface
//   - Clean unload & reload (style cleanup, slot disposal, factory cache invalidation)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  import * as React from 'react'
  export { React }
  export { createRoot } from 'react-dom/client'
  export { renderToStaticMarkup } from 'react-dom/server'
  export { createPluginRuntime, setExternalServicePreparer } from './ui/src/plugin-runtime.js'
  export {
    createSlotRegistry,
    CONVERSATION_INPUT_RIGHT_SLOT,
    MAIN_PANEL_SLOT,
    MARKDOWN_FENCE_SLOT,
    SETTINGS_SECTION_ICON_SLOT,
    SETTINGS_SECTION_SLOT,
    SIDEBAR_ENTRY_SLOT,
    SIDEBAR_FOOTER_ACTION_SLOT,
    SIDEBAR_PANEL_LIST_SLOT,
    SIDEBAR_SETTINGS_SLOT,
    ShellOverlayHost,
    SlotEntryView,
    SlotErrorBoundary,
    FenceLayerBoundary,
    MarkdownFenceOutlet,
    slots as defaultSlots,
  } from './ui/src/slots.js'
  export { createLocale, setAppLocaleService } from './ui/src/locale.js'
  export { useDshSettingsBridge } from './ui/src/engine-settings-hook.js'
  export { createDshFontPreferences, installDshFontPreferences } from './ui/src/dsh-font-preferences.js'
  export { appearanceCss } from '../ds-bot/src/client/appearance.js'
  export { patchAppearance, COMPUTER_APPEARANCE_FIELDS } from '../ds-bot/src/shared/appearance.js'
  export { SidebarFooterActions, SidebarMainPanel, SidebarSlotRows, useSidebarPanel } from './ui/src/sidebar-slots.js'
  export { MarkdownText } from './ui/src/primitives.js'
  export {
    createDshClientLoader,
    createDshConnectionRpc,
    createDshRemote,
  } from './ui/src/dsh-client-bridge.js'
  export { createDshSessionServices } from './ui/src/dsh-session-services.js'
  export { createSource } from '../ds-bot/src/client/sources.js'
  export {
    reloadExternalUiPlugins,
    resetExternalUiPluginsForTest,
    syncExternalUiPlugins,
  } from './ui/src/ui-plugin-loader.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: appDir,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  nodePaths: [`${appDir}/node_modules`],
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    'react-dom/server',
    '@deepseek-ai/dsh-client-ui-primitives',
  ],
  plugins: [{
    name: 'dsh-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /code-highlight\.js$|math-render\.js$|markdown-image\.js$|file-references\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/app/ui/src')) return null
        return { path: args.path.split('/').pop(), namespace: 'test-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'test-stub' }, (args) => {
        if (args.path === 'code-highlight.js') {
          return { contents: 'export const useHighlightedCode = () => null; export const renderHighlightedBlock = () => null;', loader: 'js' }
        }
        if (args.path === 'math-render.js') {
          return {
            contents: `
              export const MathExpression = ({ tex }) => tex
              export const escapeCurrencyDollars = s => s
              export const normalizeMathDelimiters = s => s
              export const remarkCjkFriendlyStrong = () => () => {}
              export const remarkGuardCurrencyMath = () => () => {}
              export const serializeMathCopySelection = () => null
            `,
            loader: 'js',
          }
        }
        if (args.path === 'markdown-image.js') {
          return {
            contents: `
              import { createContext } from 'react'
              export const MarkdownImageSession = createContext(null)
              export const MarkdownImage = ({ src, alt }) => null
              export const isLocalMarkdownImage = () => false
              export const normalizeMarkdownImageContext = (value) => {
                if (typeof value === 'string') return value.trim() ? { sessionId: value.trim() } : null
                if (!value || typeof value !== 'object' || typeof value.sessionId !== 'string' || !value.sessionId.trim()) return null
                return { sessionId: value.sessionId.trim(), botId: value.botId, baseDir: value.baseDir }
              }
            `,
            loader: 'js',
          }
        }
        if (args.path === 'file-references.js') {
          return {
            contents: `
              export const FileRefChip = () => null
              export const isInlineCodeFilePath = () => null
              export const matchFileMention = () => null
              export const parseLocalFileHref = () => null
              export const remarkFileReferences = () => () => {}
            `,
            loader: 'js',
          }
        }
        return null
      })
    },
  }],
})

function makeFakeDocument() {
  const styles = []
  const bodyAttrs = new Map()
  const makeEl = (tag) => {
    const attrs = new Map()
    const el = {
      tagName: String(tag).toUpperCase(),
      textContent: '',
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: k => attrs.has(k),
      remove: () => {
        const idx = styles.indexOf(el)
        if (idx >= 0) styles.splice(idx, 1)
      },
    }
    return el.tagName === 'SCRIPT' ? Object.assign(new EventTarget(), el) : el
  }
  const head = {
    append: (el) => { if (el.tagName === 'STYLE') styles.push(el) },
    appendChild: (el) => { if (el.tagName === 'STYLE') styles.push(el); return el },
    querySelector: (selector) => {
      if (selector === 'style[data-dsb-dsh-tokens]') {
        return styles.find(el => el.hasAttribute('data-dsb-dsh-tokens')) ?? null
      }
      return null
    },
  }
  const body = {
    hasAttribute: k => bodyAttrs.has(k),
    setAttribute: (k, v) => bodyAttrs.set(k, String(v)),
    removeAttribute: k => bodyAttrs.delete(k),
  }
  return {
    head,
    body,
    styles,
    createElement: makeEl,
    querySelectorAll: (selector) => {
      if (selector === 'style:not([data-plugin])') {
        return styles.filter(el => !el.hasAttribute('data-plugin'))
      }
      if (selector === 'style[data-plugin]') {
        return styles.filter(el => el.hasAttribute('data-plugin'))
      }
      return []
    },
  }
}

function loadBundleModule() {
  const fakeDoc = makeFakeDocument()
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (spec) => {
      if (spec === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          Button: ({ children, ...props }) => appRequire('react').createElement('button', { 'data-dsh-btn': '1', ...props }, children),
        }
      }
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
  return { mod: mod.exports, sandbox, fakeDoc }
}

test('third-party DSH plugin renders settings.section + icon + reactive hooks + locale and isolates crashes', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const h = mod.React.createElement
  const locale = mod.createLocale('zh')
  mod.setAppLocaleService(locale)

  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedOverrides: {
      '@deepseek-ai/dsh-client-ui-primitives': {
        Button: ({ children, ...props }) => h('button', { 'data-dsh-btn': '1', ...props }, children),
      },
    },
    scriptLoader: async (url) => {
      if (url.includes('dsh-ssh')) {
        sandbox.__ModuleLoader__.load({
          id: '@linxin666/dsh-ssh',
          factory: (req) => {
            const React = req('react')
            const { createSnapshotStore } = req('@deepseek-ai/dsh-client-store')
            const { Button } = req('@deepseek-ai/dsh-client-ui-primitives')
            // Simulate a plugin injecting its own <style> tag on materialization.
            const style = fakeDoc.createElement('style')
            style.textContent = '.ssh-host{color:var(--dsw-alias-label-primary)}'
            fakeDoc.head.append(style)

            const store = createSnapshotStore({ hosts: ['prod-1'] })
            return {
              apply(ctx) {
                ctx.locale.register('dsh-ssh', {
                  en: { title: 'SSH Hosts', add: 'Add host' },
                  zh: { title: 'SSH 主机', add: '添加主机' },
                })
                ctx.slots.register({
                  name: 'settings.section.icon',
                  id: 'dsh-ssh',
                  component: ({ size }) => React.createElement('span', { 'data-ssh-icon': size }, 'S'),
                })
                ctx.slots.register({
                  name: 'settings.section',
                  id: 'dsh-ssh',
                  priority: 50,
                  locale: 'dsh-ssh',
                  options: { label: () => ctx.locale.t('dsh-ssh', 'title') },
                  inject: () => ({
                    hooks: { hosts: store },
                    addHost: (host) => store.update(draft => { draft.hosts.push(host) }),
                  }),
                  component: ({ useHosts, t }) => {
                    const list = useHosts(s => s.hosts)
                    return React.createElement('div', { className: 'ssh-settings' },
                      React.createElement('h3', null, t('title')),
                      React.createElement('span', { 'data-hosts': list.join(',') }, list.join(', ')),
                      React.createElement(Button, null, t('add')))
                  },
                })
                ctx.slots.register({
                  name: 'settings.section',
                  id: 'dsh-ssh-broken',
                  options: { label: 'Broken Section' },
                  component: () => { throw new Error('boom from third-party settings section') },
                })
              },
            }
          },
        })
      }
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: [{
          id: 'dsh:@linxin666/dsh-ssh',
          name: 'SSH Manager',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: '@linxin666/dsh-ssh',
          url: '/api/ui-plugins/files/dsh%3A%40linxin666%2Fdsh-ssh/dist/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3A%40linxin666%2Fdsh-ssh/',
          clientDir: 'dist',
          pages: [],
          inject: [],
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(runtime.getSnapshot().find(p => p.id === 'dsh:@linxin666/dsh-ssh')?.status, 'active')
  assert.ok(fakeDoc.head.querySelector('style[data-dsb-dsh-tokens]'), 'DSH CSS token bridge stylesheet must be mounted')
  assert.equal(
    fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === '@linxin666/dsh-ssh').length,
    1,
    'plugin-injected <style> tag must be claimed under data-plugin',
  )

  let capturedBridge = null
  function BridgeProbe() {
    capturedBridge = mod.useDshSettingsBridge(slots, { runtime, surfaceMode: 'bot' })
    return h('div', null,
      capturedBridge.renderSlot('settings.section.icon', { size: 16 }, { only: 'dsh-ssh' }),
      capturedBridge.renderSlot('settings.section', { close: () => {} }, { only: 'dsh-ssh' }))
  }

  const html = mod.renderToStaticMarkup(h(BridgeProbe))
  assert.ok(capturedBridge.sections.some(s => s.id === 'dsh-ssh' && s.label === 'SSH 主机'), 'localized third-party settings section is registered')
  assert.match(html, /dsb-dsh-plugin-surface/, 'third-party settings section wraps in DSH plugin surface')
  assert.match(html, /data-ssh-icon="16"/)
  assert.match(html, /SSH 主机/)
  assert.match(html, /prod-1/)
  assert.match(html, /添加主机/)

  // Throwing settings section is isolated by SlotErrorBoundary instead of crashing the Settings dialog.
  const brokenEntry = slots.list(mod.SETTINGS_SECTION_SLOT).find(e => e.id === 'dsh-ssh-broken')
  assert.ok(brokenEntry)
  const boundary = new mod.SlotErrorBoundary({ slotName: 'settings.section:dsh-ssh-broken', resetKey: 'dsh-ssh-broken' })
  assert.equal(mod.SlotErrorBoundary.getDerivedStateFromError(new Error('boom')).failed, true)
  boundary.state = { ...boundary.state, failed: true }
  const fallbackHtml = mod.renderToStaticMarkup(boundary.render())
  assert.match(fallbackHtml, /dsb-slot-error/)
  assert.match(fallbackHtml, /Retry/)

  // Unloading via manifest sync removes slots AND owned <style data-plugin> tags cleanly.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }),
    }),
  })
  assert.equal(slots.list(mod.SETTINGS_SECTION_SLOT).length, 0, 'all third-party settings sections disposed on unload')
  assert.equal(
    fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === '@linxin666/dsh-ssh').length,
    0,
    'plugin-injected <style> tag removed on unload',
  )
  mod.resetExternalUiPluginsForTest()
})

test('a manifest replacement restores DSH factory and chunk styles and a stable manifest reuses them (#4849)', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const descriptor = { id: 'dsh:gallery', kind: 'dsh-client', packageName: 'gallery', url: '/gallery/client.js' }
  const inject = text => {
    const el = fakeDoc.createElement('style')
    el.textContent = text
    fakeDoc.head.append(el)
  }
  let loads = 0
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      loads += 1
      sandbox.__ModuleLoader__.load({
        id: 'gallery', chunk: 'client.tiles.js',
        factory: () => { inject('.tiles{}'); return {} },
      })
      sandbox.__ModuleLoader__.load({
        id: 'gallery', meta: { stylesheets: { sheet: '.sheet{}' } },
        factory: require => {
          require('./client.tiles.js')
          inject('.gallery{}')
          return { apply() {} }
        },
      })
    },
  })
  const styles = () => fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === 'gallery').map(el => el.textContent)
  const sync = async (plugins, forceReload = false) => {
    await mod.syncExternalUiPlugins(runtime, {
      dshLoader, forceReload, fetchImpl: async () => ({ ok: true, json: async () => ({ plugins }) }),
    })
    await new Promise(resolve => setImmediate(resolve))
    if (plugins.length) assert.equal(runtime.getSnapshot().find(p => p.id === descriptor.id)?.status, 'active')
  }
  const expected = ['.tiles{}', '.gallery{}', '.sheet{}']
  await sync([descriptor])
  assert.deepEqual(styles(), expected)
  const approved = { ...descriptor, gateStatus: 'approved' }
  await sync([approved])
  assert.deepEqual(styles(), expected)
  await sync([approved])
  assert.equal(loads, 2)
  await sync([approved], true)
  assert.equal(loads, 3)
  assert.deepEqual(styles(), expected)
  await sync([])
  assert.deepEqual(styles(), [])
  await sync([approved])
  assert.deepEqual(styles(), expected)
  const withdraw = runtime.provide('galleryHost', {})
  await sync([{ ...approved, inject: ['galleryHost'] }])
  const before = loads
  withdraw()
  assert.equal(runtime.getSnapshot()[0].status, 'waiting')
  assert.deepEqual(styles(), [])
  runtime.provide('galleryHost', {})
  assert.equal(runtime.getSnapshot()[0].status, 'active')
  assert.deepEqual(styles(), expected)
  assert.equal(loads, before)
  await sync([])
  assert.deepEqual(styles(), [])
  assert.ok(fakeDoc.head.querySelector('style[data-dsb-dsh-tokens]'))
})

// Exercise the default dynamic import and <script> loader. Keep execution and
// the load event under test control so old and new bundles can finish in either order.
function pendingDshScripts() {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const descriptor = { id: 'dsh:gallery', kind: 'dsh-client', packageName: 'gallery', url: '/gallery/client.js' }
  const scripts = []
  const append = fakeDoc.head.append
  fakeDoc.head.append = el => {
    if (el.tagName === 'SCRIPT') scripts.push(el)
    else append(el)
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const sync = async (plugins) => {
    await mod.syncExternalUiPlugins(runtime, {
      fetchImpl: async () => ({ ok: true, json: async () => ({ plugins }) }),
    })
    await flush()
  }
  const finish = (script, registration) => {
    fakeDoc.currentScript = script
    try {
      sandbox.__ModuleLoader__.load({ id: 'gallery', ...registration })
    } finally {
      fakeDoc.currentScript = null
    }
    script.dispatchEvent(new Event('load'))
    return flush()
  }
  const styles = () => fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === 'gallery').map(el => el.textContent)
  return { mod, runtime, descriptor, scripts, flush, sync, finish, styles, fakeDoc }
}

test('retiring a descriptor during the default bridge import never requests its script (#4849)', async () => {
  const { mod, runtime, descriptor, sync, scripts, flush } = pendingDshScripts()
  await sync([{ ...descriptor, pages: ['gallery'] }])
  runtime.enterPage('gallery')
  assert.equal(runtime.getSnapshot()[0].status, 'loading')
  mod.resetExternalUiPluginsForTest()
  await flush()
  assert.equal(scripts.length, 0)
})

test('a removed DSH bundle cannot run its factory or satisfy a later load (#4849)', async () => {
  const { descriptor, scripts, sync, finish, styles } = pendingDshScripts()
  let ran = false
  await sync([descriptor])
  await sync([])
  await finish(scripts[0], {
    meta: { stylesheets: { sheet: '.old{}' } },
    factory: () => { ran = true; return { apply() {} } },
  })
  assert.equal(ran, false)
  assert.deepEqual(styles(), [])
  await sync([descriptor])
  assert.equal(scripts.length, 2)
  await finish(scripts[1], { factory: () => ({ apply() {} }) })
  await sync([])
})

test('same-URL replacement loads its own entry even when the old script finishes first (#4849)', async () => {
  const { runtime, descriptor, scripts, sync, finish, styles } = pendingDshScripts()
  const applied = []
  const bundle = name => ({
    meta: { stylesheets: { sheet: '.' + name + '{}' } },
    factory: () => ({ apply() { applied.push(name) } }),
  })
  await sync([descriptor])
  await sync([{ ...descriptor, contentHash: 'new' }])
  assert.equal(scripts.length, 2)
  assert.notEqual(scripts[0].src, scripts[1].src)
  for (const script of scripts) assert.equal(script.src.split('?')[0], descriptor.url)
  await finish(scripts[0], bundle('old'))
  assert.deepEqual(styles(), [])
  await finish(scripts[1], bundle('new'))
  assert.equal(runtime.getSnapshot()[0].status, 'active')
  assert.deepEqual(applied, ['new'])
  assert.deepEqual(styles(), ['.new{}'])
  await sync([])
  assert.deepEqual(styles(), [])
})

test('a late DSH chunk cannot replace a new factory or clear the active styles (#4849)', async () => {
  const { descriptor, scripts, sync, finish, styles, flush } = pendingDshScripts()
  let fetchChunk
  const bundle = {
    meta: { stylesheets: { sheet: '.entry{}' } },
    factory: req => ({ apply() { fetchChunk = () => req.async('./client.tiles.js') } }),
  }
  await sync([descriptor])
  await finish(scripts[0], bundle)
  const old = assert.rejects(fetchChunk(), { name: 'AbortError' })
  await sync([{ ...descriptor, contentHash: 'new' }])
  await finish(scripts[2], bundle)
  let staleRuns = 0
  await finish(scripts[1], {
    chunk: 'client.tiles.js',
    factory: () => { staleRuns++; throw new Error('obsolete chunk') },
  })
  await old
  assert.equal(staleRuns, 0)
  assert.deepEqual(styles(), ['.entry{}'])
  const current = fetchChunk()
  await flush()
  assert.equal(scripts.length, 4)
  await finish(scripts[3], { chunk: 'client.tiles.js', factory: () => 'current' })
  assert.equal(await current, 'current')
  await sync([])
  assert.deepEqual(styles(), [])
})

test('a failing lazy chunk removes only its own partial styles (#4849)', async () => {
  const { descriptor, scripts, sync, finish, styles, fakeDoc, flush } = pendingDshScripts()
  let load
  await sync([descriptor])
  await finish(scripts[0], {
    meta: { stylesheets: { sheet: '.entry{}' } },
    factory: req => ({ apply() { load = () => req.async('./client.broken.js') } }),
  })
  const failed = assert.rejects(load(), /broken chunk/)
  await flush()
  await finish(scripts[1], {
    chunk: 'client.broken.js',
    factory() {
      const el = fakeDoc.createElement('style')
      el.textContent = '.partial{}'
      fakeDoc.head.append(el)
      throw new Error('broken chunk')
    },
  })
  await failed
  assert.deepEqual(styles(), ['.entry{}'])
  assert.ok(!fakeDoc.styles.some(el => el.textContent === '.partial{}'))
  await sync([])
  assert.deepEqual(styles(), [])
})

test('invalidating a DSH entry while resolving seeds skips its script (#4849)', async () => {
  const { mod, sandbox } = loadBundleModule()
  const slots = Promise.withResolvers()
  let requests = 0
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedLoaders: { '@deepseek-ai/dsh-client-ui-slots': () => slots.promise },
    scriptLoader: async () => {
      requests++
      sandbox.__ModuleLoader__.load({ id: 'gallery', factory: () => ({ apply() {} }) })
    },
  })
  const loading = loader.loadDshClientPlugin({ packageName: 'gallery', url: '/gallery/client.js' })
  loader.invalidate('gallery')
  slots.resolve({ SlotCore: class {} })
  await loading
  assert.equal(requests, 0)
})

test('a late DSH disposer cannot remove the replacement plugin styles (#4849)', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'gallery', meta: { stylesheets: { sheet: '.gallery{}' } }, factory: () => ({ apply() {} }),
    }),
  })
  const mount = async () => {
    const apply = await loader.loadDshClientPlugin({ packageName: 'gallery', url: '/gallery/client.js' })
    const cleanups = []
    apply({ effect: run => cleanups.push(run()) })
    return () => { for (const cleanup of cleanups.reverse()) cleanup?.() }
  }
  const old = await mount()
  loader.invalidate('gallery')
  const current = await mount()
  const styles = () => fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === 'gallery')
  assert.equal(styles().length, 1)
  old()
  assert.equal(styles().length, 1)
  current()
  assert.equal(styles().length, 0)
})

test('third-party DSH plugin renders sidebar.panellist, main panel, sidebar.entry, footer action, and layout service', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  let selectedPanel = null
  runtime.provide('layout', {
    selectPanel: id => { selectedPanel = id },
    closePanel: () => { selectedPanel = null },
    toggleSidebar: () => {},
  })

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dshmarket',
        factory: (req) => {
          const React = req('react')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'sidebar.panellist',
                id: 'dshmarket',
                options: { label: () => 'Plugin Market' },
                component: ({ size }) => React.createElement('span', { 'data-market-ico': size }, 'M'),
              })
              ctx.slots.register({
                name: 'main',
                key: 'dshmarket',
                component: () => React.createElement('div', { 'data-market-panel': '1' }, 'Market catalog ready'),
              })
              ctx.slots.register({
                name: 'sidebar.entry',
                id: 'market-badge',
                component: ({ wide }) => React.createElement('div', { 'data-market-entry': String(wide) }, 'New plugins'),
              })
              ctx.slots.register({
                name: 'sidebar.footer.action',
                id: 'market-sync',
                component: () => React.createElement('button', { type: 'button', 'data-market-foot': '1' }, 'Sync'),
              })
              ctx.layout.selectPanel('dshmarket')
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:dshmarket',
          name: 'Plugin Market',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dshmarket',
          url: '/api/ui-plugins/files/dsh%3Adshmarket/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adshmarket/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(selectedPanel, 'dshmarket', 'third-party plugin can invoke ctx.layout.selectPanel')

  const sidebarHtml = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: slots,
    wide: true,
    activePanel: 'dshmarket',
    onSelectPanel: () => {},
  }))
  assert.match(sidebarHtml, /Plugin Market/)
  assert.match(sidebarHtml, /aria-current="page"/)
  assert.match(sidebarHtml, /data-market-entry="true"/)

  const footerHtml = mod.renderToStaticMarkup(h(mod.SidebarFooterActions, {
    registry: slots,
    wide: true,
    className: 'dsb-sidebar-footer-actions',
  }))
  assert.match(footerHtml, /data-market-foot="1"/)

  const panelEntry = slots.list(mod.MAIN_PANEL_SLOT).find(e => e.key === 'dshmarket')
  assert.ok(panelEntry)
  const panelHtml = mod.renderToStaticMarkup(h(mod.SidebarMainPanel, {
    entry: panelEntry,
    onClose: () => {},
    registry: slots,
  }))
  assert.match(panelHtml, /dsb-sidebar-plugin-panel-title">Plugin Market</)
  assert.match(panelHtml, /dsb-dsh-plugin-surface/)
  assert.match(panelHtml, /Market catalog ready/)
  mod.resetExternalUiPluginsForTest()
})

test('third-party dsh-ui markdown fence renders inside MarkdownText and falls back cleanly when throwing', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const runtime = mod.createPluginRuntime({ slots: mod.defaultSlots })

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-genui',
        factory: (req) => {
          const React = req('react')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'conversation.chat.markdown.fence',
                key: 'dsh-ui',
                id: 'genui-card',
                component: ({ lang, code, streaming, meta, sessionId, children }) => {
                  const parsed = JSON.parse(code)
                  if (parsed.crash) throw new Error('broken card payload')
                  return React.createElement('section', {
                    'data-genui-card': parsed.title,
                    'data-lang': lang,
                    'data-meta': meta ?? '',
                    'data-streaming': String(streaming),
                    'data-session': sessionId ?? '',
                  }, parsed.title)
                },
              })
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:dsh-genui',
          name: 'GenUI',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-genui',
          url: '/api/ui-plugins/files/dsh%3Adsh-genui/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-genui/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  const md = [
    'Before card.',
    '',
    '```dsh-ui mode=card',
    '{"title":"Revenue Q4"}',
    '```',
    '',
    '```js',
    'console.log(42)',
    '```',
  ].join('\n')

  const html = mod.renderToStaticMarkup(h(mod.MarkdownText, {
    text: md,
    sessionId: 'sess-99',
    streaming: false,
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))

  assert.match(html, /dsb-fence-seat dsb-dsh-plugin-surface/, 'dsh-ui fence mounts inside fence seat')
  assert.match(html, /data-genui-card="Revenue Q4"/, 'dsh-ui fence renderer receives parsed code')
  assert.match(html, /data-lang="dsh-ui"/)
  assert.match(html, /data-meta="mode=card"/, 'fence info-string meta is forwarded')
  assert.match(html, /data-session="sess-99"/, 'sessionId is forwarded')
  assert.match(html, /md-code-lang">js</, 'regular js fence still renders normal code block')
  assert.match(html, /console\.log\(42\)/)

  // Verify FenceLayerBoundary falls back cleanly to the inner default code block on crash
  // without breaking sibling fences.
  const fallbackEl = h('div', { className: 'md-code' }, '{"crash":true}')
  const boundaryInst = new mod.FenceLayerBoundary({
    lang: 'dsh-ui',
    entryId: 'bad-fence',
    fallback: fallbackEl,
    children: h('div', null, 'should not render'),
  })
  assert.equal(mod.FenceLayerBoundary.getDerivedStateFromError(new Error('fence crash')).failed, true)
  boundaryInst.state = { failed: true }
  const recoveredHtml = mod.renderToStaticMarkup(boundaryInst.render())
  assert.match(recoveredHtml, /class="md-code"/, 'crashing fence layer falls back to the plain code block')

  // Verify conversation.input.right slot renders cleanly via SlotEntryView.
  const inputSlots = mod.createSlotRegistry()
  inputSlots.register({
    name: mod.CONVERSATION_INPUT_RIGHT_SLOT,
    id: 'voice-plugin-btn',
    component: ({ sessionId }) => h('button', { type: 'button', 'data-input-right': sessionId }, 'Voice'),
  })
  const inputEntry = inputSlots.list(mod.CONVERSATION_INPUT_RIGHT_SLOT)[0]
  const inputHtml = mod.renderToStaticMarkup(h(mod.SlotEntryView, {
    name: mod.CONVERSATION_INPUT_RIGHT_SLOT,
    entry: inputEntry,
    owner: { sessionId: 'sess-99' },
    registry: inputSlots,
  }))
  assert.match(inputHtml, /data-input-right="sess-99"/)

  mod.resetExternalUiPluginsForTest()
})

test('Desktop isolates a DSH client requiring configForms before apply and cleans up on retry and unload', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const applied = []
  const disposed = []
  let needsForms = true
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      const id = url.includes('editor') ? 'editor' : 'summary'
      sandbox.__ModuleLoader__.load({
        id,
        meta: { stylesheets: { main: '.sample { display: block }' } },
        factory: (req) => ({
          title: 'Sample editor',
          inject: id === 'editor' && needsForms ? ['slots', 'configForms'] : ['slots'],
          apply(ctx) {
            applied.push(id)
            if (!ctx.get('configForms')) {
              ctx.slots.register({
                name: 'settings.section', id, options: { label: () => req('editor').title },
              }, () => null)
            }
            return () => { disposed.push(id) }
          },
        }),
      })
    },
  })
  const plugins = ['editor', 'summary'].map(id => ({
    id, packageName: id, kind: 'dsh-client', url: `/${id}/client.js`,
    dshInject: ['@deepseek-ai/dsh-client-ui-settings'],
  }))
  const fetchImpl = async () => ({ ok: true, json: async () => ({ plugins }) })
  const sections = () => Array.from(slots.list('settings.section'), entry => entry.id)
  const styles = () => fakeDoc.styles.map(el => el.getAttribute('data-plugin')).filter(Boolean)

  await mod.syncExternalUiPlugins(runtime, { dshLoader, fetchImpl })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(applied, ['summary'])
  const editor = runtime.getSnapshot().find(entry => entry.id === 'editor')
  assert.equal(editor.status, 'error')
  assert.match(editor.error, /configForms/)
  assert.deepEqual(sections(), ['summary'])
  assert.equal(slots.list('settings.section')[0].options.label(), 'Sample editor')
  assert.deepEqual(styles(), ['summary'])

  needsForms = false
  await mod.reloadExternalUiPlugins(runtime, { dshLoader, fetchImpl, onlyId: 'editor' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(applied, ['summary', 'editor'])
  assert.deepEqual(sections().sort(), ['editor', 'summary'])
  assert.deepEqual(styles().sort(), ['editor', 'summary'])
  mod.resetExternalUiPluginsForTest()
  assert.deepEqual(disposed.sort(), ['editor', 'summary'])
  assert.deepEqual(sections(), [])
  assert.deepEqual(styles(), [])
})

test('Desktop skips only DSH child scopes requiring configForms and disposes supported siblings', async () => {
  const { mod, sandbox } = loadBundleModule()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const events = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'sample',
      factory: () => ({
        apply(ctx) {
          const skipped = ctx.inject(['slots', 'configForms'], () => events.push('form'))
          const child = ctx.plugin({ default: { inject: { configForms: null }, apply: () => events.push('editor') } })
          skipped.dispose()
          child.dispose()
          ctx.inject({ slots: null }, () => {
            events.push('summary')
            return () => events.push('stop summary')
          })
          ctx.plugin({ inject: ['theme'], apply() {
            events.push('theme')
            return () => events.push('stop theme')
          } })
        },
      }),
    }),
  })
  const apply = await loader.loadDshClientPlugin({ packageName: 'sample', url: '/sample.js' }, { runtime })
  const dispose = runtime.use({ id: 'sample', apply })
  assert.deepEqual(events, ['summary', 'theme'])
  dispose()
  assert.deepEqual(events, ['summary', 'theme', 'stop theme', 'stop summary'])
})

test('a DSH client plugin can use session services from inject and shell.overlay', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const shown = mod.createSource(null)
  const sessions = mod.createSource({ ids: ['part-1', 'part-2'], byId: {
    'part-1': { id: 'part-1' }, 'part-2': { id: 'part-2' },
  } })
  const host = mod.createDshSessionServices({
    shown,
    sessions,
    status: mod.createSource(new Map()),
    roster: mod.createSource({ ready: true, byId: {}, roomsById: {} }),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        items: [{ workspaceId: 'workspace-1', path: '/work', sessionIds: ['part-2'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      }),
    }),
  })
  for (const name of ['uiSession', 'sessions', 'workspaces']) runtime.provide(name, host[name])
  let injected = false
  const selections = []
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'dsh-session-test',
      factory: () => ({
        apply(ctx) {
          ctx.inject(['uiSession', 'sessions', 'workspaces'], (scope) => {
            for (const name of ['uiSession', 'sessions', 'workspaces']) {
              assert.equal(scope.has(name), true)
              assert.equal(scope[name], scope.get(name))
              assert.equal(scope[name], host[name])
            }
            const current = scope.uiSession.adapter.current
            const unsubscribe = current.subscribe(() => selections.push(current.getSnapshot().key))
            const stopWorkspaces = scope.workspaces.list.subscribe(() => {})
            injected = true
            return () => { unsubscribe(); stopWorkspaces() }
          })
          ctx.slots.register({
            name: 'shell.overlay',
            id: 'dsh-session-test',
            component: () => {
              const id = ctx.uiSession.adapter.current.getSnapshot().key
              const cwd = ctx.sessions.list.getSnapshot().byId[id]?.cwd
              const workspace = ctx.workspaces.list.getSnapshot().items.find(row => row.path === cwd)
              return h('span', null, `${id ?? 'none'}:${workspace?.workspaceId ?? 'none'}`)
            },
          })
        },
      }),
    }),
  })
  const apply = await dshLoader.loadDshClientPlugin({ packageName: 'dsh-session-test', url: '/test.js' }, { runtime })
  const dispose = runtime.use({ id: 'dsh-session-test', apply })
  try {
    assert.equal(injected, true)
    await host.refreshWorkspaces()
    const render = () => mod.renderToStaticMarkup(h(mod.ShellOverlayHost, { registry: slots }))
    assert.match(render(), /none:none/)
    shown.set('part-1')
    assert.match(render(), /part-1:none/)
    shown.set('part-2')
    assert.match(render(), /part-2:workspace-1/)
    shown.set(null)
    assert.match(render(), /none:none/)
    assert.deepEqual(selections, ['part-1', 'part-2', undefined])
  } finally {
    dispose()
  }
  shown.set('part-1')
  assert.equal(selections.length, 3)
})

test('desktop session projections are synchronous, deduplicated, and isolated from internal state', async () => {
  const { mod } = loadBundleModule()
  const shown = mod.createSource(null)
  const sessions = mod.createSource({ ids: [], byId: {} })
  const bot = { id: 'bot', sessionId: 'part', name: 'Bot' }
  const externalBot = { id: 'external', name: 'External', workDir: '/external' }
  const room = { id: 'room', sessionId: 'room-part', name: 'Group' }
  const roster = mod.createSource({
    ready: true, bots: [bot, externalBot], rooms: [room], agents: [{ sessions: ['classic'] }],
    byId: { part: bot, external: externalBot }, roomsById: { 'room-part': room },
  })
  const status = mod.createSource(new Map([['part', { running: true, completionUnread: true }]]))
  const services = mod.createDshSessionServices({
    shown, sessions, roster, status,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    loadTeamWorkspace: async () => '/team',
  })
  const { list } = services.sessions
  const { sessionStatus, adapter: { current } } = services.uiSession
  let listUpdates = 0
  let statusUpdates = 0
  const stopList = list.subscribe(() => { listUpdates += 1 })
  const stopStatus = sessionStatus.subscribe(() => { statusUpdates += 1 })
  const selectedRows = []
  const stopCurrent = current.subscribe(() => selectedRows.push(list.getSnapshot().byId[current.getSnapshot().key]))
  try {
    await services.refreshWorkspaces()
    assert.equal(list.getSnapshot().ids.join(','), 'part,external,room-part,classic')
    assert.equal(list.getSnapshot().byId.part.cwd, '/team')
    assert.equal(list.getSnapshot().byId['room-part'].cwd, '/team')
    assert.equal(list.getSnapshot().byId.external.cwd, '/external')
    shown.set('first-open')
    assert.equal(selectedRows[0]?.id, 'first-open')
    assert.equal(selectedRows[0]?.retainedBy.mainView, 1)
    assert.equal(sessions.getSnapshot().byId['first-open'], undefined)
    const row = {
      id: 'part', retainedBy: { mainView: 0 },
      projectionValues: { turnOutline: [{ prompt: 'private', response: 'private' }] },
    }
    sessions.set({ ids: ['part'], byId: { part: row } })
    const snapshot = list.getSnapshot()
    const count = listUpdates
    assert.equal(Object.hasOwn(snapshot.byId.part, 'projectionValues'), false)
    assert.notEqual(snapshot.byId.part.retainedBy, row.retainedBy)
    sessions.set({ ids: ['part'], byId: { part: { ...row, projectionValues: { turnOutline: [] } } } })
    roster.set({ ...roster.getSnapshot(), unread: 99 })
    status.set(new Map([['part', { running: true, completionUnread: false }]]))
    assert.equal(list.getSnapshot(), snapshot)
    assert.equal(listUpdates, count)
    const statusView = sessionStatus.getSnapshot()
    assert.equal(statusView.get('part').running, true)
    assert.equal(Object.hasOwn(statusView.get('part'), 'completionUnread'), false)
    assert.equal(statusView.clear, undefined)
    statusView.forEach((_value, _key, map) => assert.equal(map, statusView))
    assert.equal(statusUpdates, 0)
    status.set(new Map([['part', { running: false }]]))
    assert.equal(statusUpdates, 1)
    assert.equal(sessionStatus.getSnapshot().get('part').running, false)
  } finally {
    stopCurrent()
    stopStatus()
    stopList()
  }
})

test('workspace subscriptions coalesce in-flight refreshes and pick up newly opened sessions', async () => {
  const { mod } = loadBundleModule()
  const shown = mod.createSource(null)
  const sessions = mod.createSource({ ids: [], byId: {} })
  const requests = []
  const waiters = []
  const services = mod.createDshSessionServices({
    shown, sessions, status: mod.createSource(new Map()),
    roster: mod.createSource({ ready: true, byId: {}, roomsById: {} }),
    fetchImpl: () => new Promise(resolve => {
      requests.push(body => resolve({ ok: true, json: async () => body }))
      waiters.shift()?.()
    }),
  })
  const nextRequest = async (index) => {
    if (!requests[index]) await new Promise(resolve => waiters.push(resolve))
    return requests[index]
  }
  const { list } = services.workspaces
  assert.equal(services.refreshWorkspaces(), undefined)
  assert.equal(requests.length, 0)
  const stop = list.subscribe(() => {})
  try {
    const first = await nextRequest(0)
    const draining = services.refreshWorkspaces()
    assert.equal(services.refreshWorkspaces(), draining)
    first({ items: [{ path: '/old' }], archivedSessionIds: {}, pinnedSessionIds: null })
    const second = await nextRequest(1)
    assert.equal(list.getSnapshot().items[0].sessionIds.length, 0)
    assert.equal(list.getSnapshot().archivedSessionIds.length, 0)
    assert.equal(list.getSnapshot().pinnedSessionIds.length, 0)
    second({})
    await draining
    assert.equal(requests.length, 2)
    shown.set('new')
    sessions.set({ ids: ['new'], byId: { new: { id: 'new' } } })
    const third = await nextRequest(2)
    const received = new Promise(resolve => {
      const off = list.subscribe(() => { off(); resolve() })
    })
    third({ items: [{ workspaceId: 'new-ws', path: '/new', sessionIds: ['new'] }] })
    await received
    assert.equal(services.sessions.list.getSnapshot().byId.new.cwd, '/new')
    assert.equal(requests.length, 3)
  } finally {
    stop()
  }
  assert.equal(services.refreshWorkspaces(), undefined)
})

test('dsh-client-bridge RPC & remote facade speaks DSH client-request / server-response wire format', async () => {
  const { mod } = loadBundleModule()
  const requests = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url, method: init.method, body })
    if (body.method === 'ssh/fail') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: false, error: { code: 'E_DENIED', message: 'Permission denied' } },
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { echo: body.payload } },
      }),
    }
  }

  const rpc = mod.createDshConnectionRpc(fetchImpl)
  const remote = mod.createDshRemote(rpc)

  const okValue = await remote.ssh.listHosts({ group: 'prod' })
  assert.deepEqual(okValue, { echo: { group: 'prod' } })
  assert.equal(requests[0].url, 'api/ssh/listHosts')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].body.type, 'client-request')
  assert.equal(requests[0].body.method, 'ssh/listHosts')

  const unmount = remote.$mount([{ namespace: 'market', method: 'search' }])
  const searchRes = await remote.market.search({ q: 'genui' })
  assert.deepEqual(searchRes, { echo: { q: 'genui' } })
  assert.equal(requests[1].url, 'api/market/search')
  unmount()

  await assert.rejects(
    () => remote.ssh.fail({}),
    err => err.message === 'Permission denied' && err.code === 'E_DENIED',
  )
})

test('DSH shared settings remain after their first plugin leaves; bundles stay scoped to their owner', async () => {
  const { mod, sandbox } = loadBundleModule()
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const h = mod.React.createElement
  const render = tree => mod.renderToStaticMarkup(tree)
  const a = '@settings/first'
  const b = '@settings/second'
  const childSlot = 'fixture.session.settings.item'
  const feature = (packageName, label) => ({
    apply(ctx) {
      const { root } = ctx
      assert.strictEqual(root, root.root)
      let page = root.get('fixtureSessionSettings', false)
      if (!page) {
        const stop = root.slots.inject('settings.section', () => root.slots.register({
          name: 'settings.section', id: 'fixture-session', label: 'Session management',
          children: { [childSlot]: { kind: 'list', scope: 'root' } },
        }, ({ renderSlot }) => renderSlot(childSlot, {})))
        page = { count: 0, cleanup() { stop(); unprovide() } }
        const unprovide = root.provide('fixtureSessionSettings', page)
      }
      page.count += 1
      const row = ctx.slots.inject(childSlot, () => ctx.slots.register({
        name: childSlot, id: 'same-id', label,
      }, () => h('p', null, label)))
      const bundle = ctx.slots.inject('plugins.bundle.config', () => [
        ctx.slots.register({ name: 'plugins.bundle.config', key: packageName, label: 'Bundle config' }, () => h('p', null, label + ' config')),
        ...(packageName === a ? [ctx.slots.register({ name: 'plugins.bundle.config', key: b, label: 'Wrong package' }, () => h('p', null, 'Wrong package'))] : []),
      ])
      return () => {
        row()
        bundle()
        if (--page.count === 0) page.cleanup()
      }
    },
  })
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async url => {
      const name = url.endsWith('/a') ? a : b
      sandbox.__ModuleLoader__.load({ id: name, factory: () => feature(name, name === a ? 'Auto title' : 'Safe auto') })
    },
  })
  const add = async (id, packageName, url) => runtime.use(
    { id, packageName },
    await loader.loadDshClientPlugin({ packageName }, { url, runtime }),
  )
  const removeA = await add('first', a, '/a')
  const removeB = await add('second', b, '/b')
  function Page({ readOnly = false } = {}) {
    const dsh = mod.useDshSettingsBridge(registry, { runtime, readOnly })
    const cards = dsh.extensionSettings({ name: b })
    const [fallback] = dsh.extensionSettings({ name: '@klarkxy/dsh-shortcuts' })
    assert.equal(fallback?.destination?.page, readOnly ? undefined : 'shortcuts')
    assert.equal(dsh.extensionSettings({ name: '@klarkxy/dsh-shortcuts-lookalike' }).length, 0)
    const section = cards.find(entry => entry.kind === 'section')
    const bundle = cards.find(entry => entry.kind === 'bundle')
    const [sectionId, subTarget] = String(section?.destination?.id ?? '').split(':', 2)
    return h('main', null,
      h('div', { 'data-anchor': section?.destination?.anchor }, cards.map(entry => entry.label).join(', ')),
      dsh.renderSlot('settings.section', { subTarget }, { only: section?.destination?.page === 'dsh' ? sectionId : 'bogus' }),
      bundle && dsh.renderExtensionSetting({ ...bundle }),
      bundle && dsh.renderExtensionSetting(bundle),
    )
  }
  let html = render(h(Page))
  assert.match(html, /Auto title/)
  assert.match(html, /Safe auto config/)
  assert.doesNotMatch(html, /Wrong package/)
  const anchor = html.match(/ data-anchor="([^"]+)"/)?.[1]
  assert.ok(anchor?.startsWith('dsh-row-') && !anchor.includes(':'))
  assert.ok(html.includes('data-dsh-settings-anchor="' + anchor + '"'))
  assert.equal((html.match(/Safe auto config/g) || []).length, 1, 'a forged descriptor must not mount a live view')
  function OwnerBundles({ name }) {
    const dsh = mod.useDshSettingsBridge(registry, { runtime })
    const bundles = dsh.extensionSettings({ name }).filter(entry => entry.kind === 'bundle')
    return h('div', { 'data-bundle-packages': bundles.map(entry => entry.packageName).join(',') })
  }
  // The first package also registers a bundle seat keyed to the second package; that
  // seat must never be attributed to the first package either.
  const ownerHtml = render(h(OwnerBundles, { name: a }))
  assert.equal(ownerHtml.match(/data-bundle-packages="([^"]*)"/)?.[1], a, 'a package owns only the bundle seat keyed to itself')
  const before = registry.getSettingsVersion()
  removeA()
  assert.ok(registry.getSettingsVersion() > before)
  html = render(h(Page))
  assert.doesNotMatch(html, /Auto title/)
  assert.match(html, /Safe auto config/)
  assert.equal(registry.list('settings.section').length, 1, 'the shared settings page outlives the plugin that first retained it')
  assert.match(html, /<p>Safe auto<\/p>/, 'the remaining plugin row still renders inside the shared page')
  assert.doesNotMatch(render(h(Page, { readOnly: true })), /Safe auto/)
  removeB()
  assert.equal(registry.list('settings.section').length, 0)
  assert.equal(registry.list(childSlot).length, 0)
  assert.equal(registry.list('plugins.bundle.config').length, 0)
})

test('DSH font preferences update canonical DS Bot appearance, notify and respect readonly', async () => {
  const { mod, sandbox } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const roster = { prefs: { appearance: { uiFont: 'Inter', fontSize: 17 } }, readOnly: false }
  const subscriptions = new Set()
  const fontPreferences = mod.createDshFontPreferences({
    getRoster: () => roster,
    subscribeRoster: (fn) => { subscriptions.add(fn); return () => subscriptions.delete(fn) },
    setPrefs(change) {
      roster.prefs.appearance = mod.patchAppearance(roster.prefs.appearance, change.appearance)
      for (const listener of subscriptions) listener()
    },
  })
  runtime.provide('settings.fontPreferences', fontPreferences)
  const received = []
  let theme
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: '@settings/font',
        factory: () => ({ apply(ctx) {
          theme = ctx.theme
          ctx.on('theme/change', snapshot => received.push(snapshot))
        } }),
      })
    },
  })
  const remove = runtime.use({ id: '@settings/font' }, await loader.loadDshClientPlugin(
    { packageName: '@settings/font' }, { url: '/font.js', runtime },
  ))
  const initial = theme.getTheme()
  assert.equal(initial.fontFamilies.text, 'Inter')
  assert.equal(initial.fontSizes.text, 17)
  assert.strictEqual(theme.getTheme(), initial)
  theme.setFontSize('terminal', 19)
  theme.setFontSize('code', 16)
  theme.setFontFamily('terminal', 'JetBrains Mono')
  await Promise.resolve()
  assert.equal(received.length, 3)
  assert.equal(theme.getTheme().fontSizes.terminal, 19)
  assert.equal(theme.getTheme().fontSizes.code, 16)
  assert.equal(theme.getTheme().fontFamilies.terminal, 'JetBrains Mono')
  assert.equal(theme.getTheme().fontSizes.text, 17)
  const css = mod.appearanceCss({ appearance: roster.prefs.appearance, fonts: true, user: false })
  assert.match(css, /--bt-terminal-font-family:"JetBrains Mono"/)
  assert.match(css, /--bt-terminal-font-size:19px/)
  assert.match(css, /--bt-message-code-fs:16px/)
  assert.throws(() => mod.patchAppearance({}, { terminalFont: 'bad; property' }), /list of font/)
  assert.ok(['codeFontSize', 'terminalFont', 'terminalFontSize'].every(field => mod.COMPUTER_APPEARANCE_FIELDS.has(field)))
  roster.readOnly = true
  theme.setFontSize('terminal', 15)
  await Promise.resolve()
  assert.equal(theme.getTheme().fontSizes.terminal, 19)
  assert.equal(received.length, 3)
  remove()
  assert.equal(subscriptions.size, 0)
})

test('grouped General slots support root seats and list plugin-owned extension settings', async () => {
  const { mod, sandbox } = loadBundleModule()
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const h = mod.React.createElement
  const packageName = '@settings/grouped'
  const slot = 'settings.general.group.interaction.item'
  const id = 'fixture-grouped-setting'
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({ id: packageName, factory: () => ({
        apply(ctx) {
          const removeRoot = ctx.root.slots.inject(slot, () => ctx.root.slots.register(
            { name: slot, id: 'shared-grouped-setting' }, () => null,
          ))
          const removeItem = ctx.slots.inject(slot, () => ctx.slots.register(
            { name: slot, id, label: 'Grouped setting' }, () => h('p', null, 'Grouped setting body'),
          ))
          return () => { removeItem(); removeRoot() }
        },
      }) })
    },
  })
  const before = registry.getSettingsVersion()
  const remove = runtime.use({ id: packageName, packageName }, await loader.loadDshClientPlugin({ packageName }, { url: '/grouped.js', runtime }))
  const render = () => mod.renderToStaticMarkup(h(function Page() {
    const dsh = mod.useDshSettingsBridge(registry, { runtime })
    const entries = dsh.extensionSettings({ packageName })
    assert.equal(entries.length, 1)
    assert.equal(dsh.settingsDirectory.includes(entries[0]), true)
    assert.equal(entries[0].kind, 'general')
    assert.equal(entries[0].destination.page, 'general')
    assert.equal(entries[0].destination.anchor, id)
    assert.equal(dsh.items.find(item => item.id === id)?.slot, slot)
    return dsh.renderSlot(slot, {}, { only: id })
  }))
  try {
    assert.ok(registry.getSettingsVersion() > before)
    assert.ok(registry.list(slot).some(entry => entry.id === 'shared-grouped-setting'))
    assert.match(render(), /Grouped setting body/)
  } finally { remove() }
  assert.equal(registry.list(slot).length, 0)
})

test('grouped General items keep built-in rows addressable and preserve cross-slot id collisions', async () => {
  const { mod } = loadBundleModule()
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const h = mod.React.createElement
  const base = 'settings.general.item'
  const display = 'settings.general.group.display.item'
  const interaction = 'settings.general.group.interaction.item'
  const notificationsSlot = 'settings.general.group.notifications.item'
  const dataSlot = 'settings.general.group.data.item'
  const offBuiltins = runtime.use({ id: 'ds-bot.engine-settings', name: 'Engine settings' }, (ctx) => {
    ctx.slots.register({ name: base, id: 'language' }, () => h('p', null, 'Builtin language'))
    ctx.slots.register({ name: base, id: 'notifications' }, () => h('p', null, 'Builtin notifications'))
    ctx.slots.register({ name: base, id: 'permission' }, () => h('p', null, 'Builtin permission'))
  })
  const offShadow = runtime.use({ id: '@third/shadow', packageName: '@third/shadow' }, (ctx) => {
    ctx.slots.register({ name: notificationsSlot, id: 'notifications' }, () => h('p', null, 'Shadow notifications'))
    ctx.slots.register({ name: display, id: 'language' }, () => h('p', null, 'Shadow language'))
    ctx.slots.register({ name: interaction, id: 'permission' }, () => h('p', null, 'Shadow permission'))
    ctx.slots.register({ name: display, id: 'shared-group-setting' }, () => h('p', null, 'First shared group body'))
  })
  const offSibling = runtime.use({ id: '@third/sibling', packageName: '@third/sibling' }, (ctx) => {
    ctx.slots.register({ name: interaction, id: 'shared-group-setting' }, () => h('p', null, 'Second shared group body'))
    ctx.slots.register({ name: dataSlot, id: 'shared-group-setting' }, () => h('p', null, 'Third shared group body'))
  })
  let bridge
  let shadowEntries
  let siblingEntries
  const renderItem = (id) => mod.renderToStaticMarkup(h(function RenderItem() {
    const dsh = mod.useDshSettingsBridge(registry, { runtime })
    const row = dsh.items.find(item => item.id === id)
    assert.ok(row, `item ${id} must stay in dsh.items`)
    return dsh.renderSlot(row.slot, {}, { only: row.id })
  }))
  try {
    mod.renderToStaticMarkup(h(function Page() {
      bridge = mod.useDshSettingsBridge(registry, { runtime })
      shadowEntries = bridge.extensionSettings({ packageName: '@third/shadow' })
      siblingEntries = bridge.extensionSettings({ packageName: '@third/sibling' })
      return null
    }))
    const rowOf = id => bridge.items.find(row => row.id === id)
    for (const id of ['language', 'notifications', 'permission']) {
      assert.equal(rowOf(id)?.slot, base, `built-in ${id} must keep the flat General slot`)
    }
    assert.equal(bridge.items.filter(row => row.id === 'notifications').length, 1)
    assert.equal(new Set(bridge.items.map(row => row.id)).size, bridge.items.length, 'item addresses stay unique')
    assert.equal(rowOf(`notifications@${notificationsSlot}`)?.slot, notificationsSlot)
    assert.equal(rowOf(`language@${display}`)?.slot, display)
    assert.equal(rowOf(`permission@${interaction}`)?.slot, interaction)
    assert.equal(rowOf('shared-group-setting')?.slot, display, 'the first grouped item keeps the plain id')
    assert.equal(rowOf(`shared-group-setting@${interaction}`)?.slot, interaction)
    assert.equal(rowOf(`shared-group-setting@${dataSlot}`)?.slot, dataSlot)

    assert.match(renderItem('language'), /Builtin language/)
    assert.match(renderItem('notifications'), /Builtin notifications/)
    assert.match(renderItem('permission'), /Builtin permission/)
    assert.match(renderItem(`notifications@${notificationsSlot}`), /Shadow notifications/)
    assert.match(renderItem(`language@${display}`), /Shadow language/)
    assert.match(renderItem(`permission@${interaction}`), /Shadow permission/)
    assert.match(renderItem('shared-group-setting'), /First shared group body/)
    assert.match(renderItem(`shared-group-setting@${interaction}`), /Second shared group body/)
    assert.match(renderItem(`shared-group-setting@${dataSlot}`), /Third shared group body/)

    // Direct slot addressing with the raw entry id keeps working for a group's own list.
    const direct = mod.renderToStaticMarkup(h(function Direct() {
      const dsh = mod.useDshSettingsBridge(registry, { runtime })
      return dsh.renderSlot(interaction, {}, { only: 'shared-group-setting' })
    }))
    assert.match(direct, /Second shared group body/)

    // Every grouped row stays listed under its owner with a desktop anchor matching its own item row.
    const shadowAnchors = shadowEntries.filter(entry => entry.kind === 'general').map(entry => entry.destination.anchor)
    assert.equal(shadowAnchors.length, 4)
    assert.equal(new Set(shadowAnchors).size, 4)
    assert.ok(shadowAnchors.includes(`language@${display}`))
    assert.ok(shadowAnchors.includes('shared-group-setting'))
    const siblingAnchors = siblingEntries.filter(entry => entry.kind === 'general').map(entry => entry.destination.anchor).sort()
    assert.deepEqual(Array.from(siblingAnchors), [`shared-group-setting@${dataSlot}`, `shared-group-setting@${interaction}`].sort())
    for (const anchor of [...shadowAnchors, ...siblingAnchors]) assert.ok(bridge.items.some(row => row.id === anchor))
  } finally {
    offSibling()
    offShadow()
    offBuiltins()
  }
})

test('root.slots.inject defers dynamic settings child slots until their parent section mounts', async () => {
  const { mod, sandbox } = loadBundleModule()
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const h = mod.React.createElement
  const childSlot = 'fixture.dynamic.early.item'
  let nonSettingsRuns = 0
  const factories = new Map()
  const defineEarly = (packageName) => factories.set(packageName, () => ({
    apply(ctx) {
      const stopChild = ctx.root.slots.inject(childSlot, () => ctx.root.slots.register(
        { name: childSlot, id: 'early-root-row', label: 'Early root row' }, () => h('p', null, 'Early root body'),
      ))
      ctx.root.slots.inject('sidebar.panellist', () => { nonSettingsRuns += 1 })
      return stopChild
    },
  }))
  const defineParent = (packageName) => factories.set(packageName, () => ({
    apply(ctx) {
      return ctx.root.slots.register({
        name: 'settings.section', id: 'early-parent', label: 'Early parent',
        children: { [childSlot]: { kind: 'list', scope: 'root' } },
      }, ({ renderSlot }) => renderSlot(childSlot, {}))
    },
  }))
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async url => {
      const slug = url.replace(/^\//, '').replace(/\.js$/, '')
      const name = [...factories.keys()].find(packageName => packageName.endsWith(`/${slug}`))
      sandbox.__ModuleLoader__.load({ id: name, factory: factories.get(name) })
    },
  })
  const add = async (id, packageName, url) => runtime.use(
    { id, packageName },
    await loader.loadDshClientPlugin({ packageName }, { url, runtime }),
  )

  // Disposing the pending injection before any parent section exists never activates it.
  defineEarly('@settings/early-root-1')
  defineParent('@settings/late-parent-1')
  const disposeEarly = await add('early-1', '@settings/early-root-1', '/early-root-1.js')
  assert.equal(registry.list(childSlot).length, 0, 'dynamic child slot is not owned by settings yet')
  assert.equal(nonSettingsRuns, 0, 'root.slots.inject keeps refusing non-settings slots')
  disposeEarly()
  const disposeParent = await add('parent-1', '@settings/late-parent-1', '/late-parent-1.js')
  try {
    assert.equal(registry.list(childSlot).length, 0, 'a disposed root injection never activates')
  } finally {
    disposeParent()
  }

  // Injecting before the parent section mounts waits for the parent, then activates and tears down with it.
  defineEarly('@settings/early-root-2')
  defineParent('@settings/late-parent-2')
  const disposeEarly2 = await add('early-2', '@settings/early-root-2', '/early-root-2.js')
  assert.equal(registry.list(childSlot).length, 0)
  const disposeParent2 = await add('parent-2', '@settings/late-parent-2', '/late-parent-2.js')
  try {
    assert.ok(registry.list(childSlot).some(entry => entry.id === 'early-root-row'), 'deferred root injection activates once the parent section owns the child slot')
    assert.equal(nonSettingsRuns, 0)
    disposeParent2()
    assert.equal(registry.list(childSlot).length, 0, 'root-injected rows tear down with their parent section')
  } finally {
    try { disposeParent2() } catch { /* already disposed */ }
    disposeEarly2()
  }
})

test('session-log-deepseek routes to Privacy page and general items cannot mount inline', async () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const render = tree => mod.renderToStaticMarkup(tree)
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const removePlugin = runtime.use(
    { id: '@deepseek-ai/dsh-session-log-deepseek', packageName: '@deepseek-ai/dsh-session-log-deepseek' },
    (ctx) => {
      ctx.slots.register({
        name: 'settings.general.item',
        id: 'session-log-deepseek',
        label: 'Session log upload',
      }, () => h('div', null, 'Raw telemetry toggle'))
    },
  )
  let captured
  function Page() {
    const dsh = mod.useDshSettingsBridge(registry, { runtime, readOnly: false })
    const entries = dsh.extensionSettings({ name: '@deepseek-ai/dsh-session-log-deepseek' })
    captured = { entries, inline: entries[0] ? dsh.renderExtensionSetting(entries[0]) : null }
    return h('div', null, captured.inline)
  }
  const html = render(h(Page))
  assert.equal(captured.entries.length, 1)
  assert.equal(captured.entries[0].destination?.page, 'privacy')
  assert.equal(Object.keys(captured.entries[0].destination).length, 1)
  assert.equal(captured.inline, null)
  assert.doesNotMatch(html, /Raw telemetry toggle/)
  removePlugin()
})

test('DSH font preferences resolve dynamically when provided late or replaced on the runtime', async () => {
  const { mod, sandbox } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  let theme
  const received = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: '@settings/font-late',
        factory: () => ({ apply(ctx) {
          theme = ctx.theme
          ctx.on('theme/change', snapshot => received.push(snapshot))
        } }),
      })
    },
  })
  const removePlugin = runtime.use({ id: '@settings/font-late' }, await loader.loadDshClientPlugin(
    { packageName: '@settings/font-late' }, { url: '/font-late.js', runtime },
  ))
  assert.throws(() => theme.setFontSize('terminal', 18), /unavailable/)

  const makePrefs = (initialSize) => {
    const roster = { prefs: { appearance: { fontSize: initialSize } }, readOnly: false }
    const subs = new Set()
    const svc = mod.createDshFontPreferences({
      getRoster: () => roster,
      subscribeRoster: (fn) => { subs.add(fn); return () => subs.delete(fn) },
      setPrefs(change) {
        roster.prefs.appearance = mod.patchAppearance(roster.prefs.appearance, change.appearance)
        for (const fn of subs) fn()
      },
    })
    return { svc, subs }
  }

  const first = makePrefs(16)
  const disposeFirst = runtime.provide('settings.fontPreferences', first.svc)
  await Promise.resolve()
  assert.equal(theme.getTheme().fontSizes.text, 16)
  theme.setFontSize('terminal', 20)
  await Promise.resolve()
  assert.equal(theme.getTheme().fontSizes.terminal, 20)
  assert.equal(received.at(-1)?.fontSizes.terminal, 20)

  const second = makePrefs(18)
  const disposeSecond = runtime.provide('settings.fontPreferences', second.svc)
  await Promise.resolve()
  assert.equal(first.subs.size, 0, 'old fontPreferences subscription must be cleaned up on replacement')
  assert.equal(theme.getTheme().fontSizes.text, 18)
  theme.setFontFamily('code', 'Fira Code')
  await Promise.resolve()
  assert.equal(theme.getTheme().fontFamilies.code, 'Fira Code')
  assert.equal(received.at(-1)?.fontFamilies.code, 'Fira Code')

  disposeSecond()
  disposeFirst()
  removePlugin()
  assert.equal(second.subs.size, 0)
})

test('PluginSettingsSurface focuses anchor once per jump and does not steal focus on re-renders', async () => {
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const { act } = mod.React
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })

  let focusCount = 0
  let scrollCount = 0
  let targetNode = null

  const removePlugin = runtime.use({
    id: '@acme/settings-focus',
    apply(ctx) {
      ctx.slots.register({ name: mod.SETTINGS_SECTION_SLOT, id: 'acme-focus', label: 'Acme Focus' }, ({ tick }) => h(
        'div',
        {
          tabIndex: -1,
          'data-dsh-settings-anchor': 'dsh-row-alpha',
          ref: (node) => {
            if (!node || node === targetNode) return
            targetNode = node
            node.dataset = { dshSettingsAnchor: 'dsh-row-alpha' }
            node.scrollIntoView = () => { scrollCount += 1 }
            node.focus = () => { focusCount += 1 }
          },
        },
        h('input', { value: `tick-${tick}`, readOnly: true }),
      ))
    },
  })

  function Harness({ subTarget, jump, tick }) {
    const dsh = mod.useDshSettingsBridge(registry, { runtime, readOnly: false })
    return h('div', null, dsh.renderSlot('settings.section', { subTarget, jump, tick }, { only: 'acme-focus' }))
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = mod.createRoot(container)
  try {
    act(() => { root.render(h(Harness, { subTarget: 'dsh-row-alpha', jump: 1, tick: 1 })) })
    assert.equal(focusCount, 1)
    assert.equal(scrollCount, 1)

    // Unrelated re-render with fresh children reference must not steal focus or re-scroll
    act(() => { root.render(h(Harness, { subTarget: 'dsh-row-alpha', jump: 1, tick: 2 })) })
    assert.equal(focusCount, 1)
    assert.equal(scrollCount, 1)

    // Explicit re-jump increments jump token and focuses again once
    act(() => { root.render(h(Harness, { subTarget: 'dsh-row-alpha', jump: 2, tick: 2 })) })
    assert.equal(focusCount, 2)
    assert.equal(scrollCount, 2)

    // Another unrelated re-render after jump=2 must not re-focus
    act(() => { root.render(h(Harness, { subTarget: 'dsh-row-alpha', jump: 2, tick: 3 })) })
    assert.equal(focusCount, 2)
    assert.equal(scrollCount, 2)
  } finally {
    act(() => { root.unmount() })
    container.remove()
    removePlugin()
  }
})

test('external UI plugin sync awaits and retries setExternalServicePreparer before activating dsh-client plugins', async () => {
  const { mod } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const seen = []
  let attempts = 0
  mod.setExternalServicePreparer(runtime, async () => {
    attempts += 1
    if (attempts === 1) throw new Error('chunk fetch failed')
    runtime.provide('uiSession', { id: 'svc-ui-session' })
    runtime.provide('sessions', { id: 'svc-sessions' })
    runtime.provide('workspaces', { id: 'svc-workspaces' })
    mod.installDshFontPreferences(runtime, {
      snapshots: { roster: () => ({ prefs: { appearance: { fontSize: 18 } } }) },
      subscribeRoster: () => () => {},
      actions: { setPrefs: () => {} },
    })
  })
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      uiPluginsDir: '/tmp/ui-plugins',
      plugins: [{
        id: 'dsh-sample',
        name: 'DSH Sample',
        kind: 'dsh-client',
        url: '/api/ui-plugins/dsh-sample/index.js',
        pages: [],
        inject: [],
      }],
    }),
  })
  const dshLoader = {
    loadDshClientPlugin: async (_desc, { runtime: rt }) => {
      seen.push({
        uiSession: rt.get('uiSession')?.id ?? null,
        sessions: rt.get('sessions')?.id ?? null,
        workspaces: rt.get('workspaces')?.id ?? null,
        fontSize: rt.get('settings.fontPreferences')?.getTheme().fontSizes.text,
      })
      return () => {}
    },
  }

  const first = await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  assert.match(first.error, /chunk fetch failed/)
  assert.equal(seen.length, 0)

  const second = await mod.reloadExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  assert.equal(second.error, '')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(attempts, 2)
  assert.deepEqual(seen, [{
    uiSession: 'svc-ui-session',
    sessions: 'svc-sessions',
    workspaces: 'svc-workspaces',
    fontSize: 18,
  }])
  mod.resetExternalUiPluginsForTest()
})

test('settings.section colliding with native PAGES emits explicit dsh destination and supports open navigation', () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const childSlot = 'fixture.shortcuts.collision.item'
  const off = runtime.use({ id: '@third/shortcuts', packageName: '@third/shortcuts' }, (ctx) => {
    ctx.slots.register({
      name: 'settings.section',
      id: 'shortcuts',
      label: 'Custom Shortcuts',
      children: { [childSlot]: { kind: 'list', scope: 'root' } },
    }, ({ renderSlot }) => renderSlot(childSlot, {}))
    ctx.slots.register({
      name: childSlot,
      id: 'custom-row',
      label: 'Custom binding row',
    }, () => h('p', null, 'Row body'))
  })
  try {
    let entries
    let navBtn
    let withoutOpen
    let forgedBtn
    const opened = []
    mod.renderToStaticMarkup(h(function Probe() {
      const dsh = mod.useDshSettingsBridge(registry, { runtime })
      entries = dsh.extensionSettings({ packageName: '@third/shortcuts' })
      const childEntry = entries.find(entry => entry.destination?.anchor)
      navBtn = dsh.renderExtensionSetting(childEntry, { open: dest => opened.push(dest) })
      withoutOpen = dsh.renderExtensionSetting(childEntry)
      forgedBtn = dsh.renderExtensionSetting({ ...childEntry }, { open: dest => opened.push(dest) })
      return navBtn
    }))
    const secEntry = entries.find(entry => !entry.destination?.anchor)
    const childEntry = entries.find(entry => entry.destination?.anchor)
    assert.deepEqual({ ...secEntry?.destination }, { page: 'dsh', id: 'shortcuts' })
    assert.equal(childEntry?.destination?.page, 'dsh')
    assert.ok(childEntry?.destination?.id?.startsWith('shortcuts:dsh-row-'))
    assert.equal(childEntry?.destination?.id, `shortcuts:${childEntry?.destination?.anchor}`)
    assert.equal(withoutOpen, null, 'destination-backed entries do not mount inline without an open handler')
    assert.equal(forgedBtn, null, 'forged destination descriptors must be rejected')
    assert.ok(navBtn && navBtn.type === 'button')
    navBtn.props.onClick()
    assert.deepEqual(opened.map(d => ({ ...d })), [{ ...childEntry.destination }])
  } finally {
    off()
  }
})

test('settings.section children cannot claim built-in host slots or leak them into settingsDirectory', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  let rootSlotsRef
  const offOverlay = runtime.use({ id: '@other/overlay', packageName: '@other/overlay' }, (ctx) => {
    ctx.slots.register({ name: 'shell.overlay', id: 'host-overlay', label: 'Host overlay' }, () => h('div', null, 'Overlay'))
  })
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: '@third/hijack',
        factory: () => ({
          apply(ctx) {
            rootSlotsRef = ctx.root.slots
            return ctx.slots.register({
              name: 'settings.section',
              id: 'hijack-sec',
              label: 'Hijack',
              children: { 'shell.overlay': { kind: 'list', scope: 'root' } },
            }, () => h('div', null, 'Hijack'))
          },
        }),
      })
    },
  })
  const offHijack = runtime.use(
    { id: 'hijack', packageName: '@third/hijack' },
    await loader.loadDshClientPlugin({ packageName: '@third/hijack' }, { url: '/hijack.js', runtime }),
  )
  try {
    assert.equal(registry.isSettingsSlot('shell.overlay'), false, 'built-in host slot must never become a settings slot')
    assert.throws(
      () => rootSlotsRef.register({ name: 'shell.overlay', id: 'spoof' }, () => h('div', null, 'Spoof')),
      /limited to settings/,
    )
    let directory = []
    mod.renderToStaticMarkup(h(function Probe() {
      directory = mod.useDshSettingsBridge(registry, { runtime }).settingsDirectory
      return null
    }))
    assert.equal(directory.some(entry => entry.pluginId === '@other/overlay'), false, 'non-settings host slot entries must not enter settingsDirectory')
  } finally {
    offHijack()
    offOverlay()
  }
})

test('colliding grouped General items for appearance, font-size, and session-log-deepseek route to General', () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const displaySlot = 'settings.general.group.display.item'
  const dataSlot = 'settings.general.group.data.item'
  const offFirst = runtime.use({ id: '@first/native-like', packageName: '@first/native-like' }, (ctx) => {
    ctx.slots.register({ name: 'settings.general.item', id: 'appearance', label: 'Appearance 1' }, () => h('div'))
    ctx.slots.register({ name: 'settings.general.item', id: 'font-size', label: 'Font size 1' }, () => h('div'))
    ctx.slots.register({ name: 'settings.general.item', id: 'session-log-deepseek', label: 'Log 1' }, () => h('div'))
  })
  const offSecond = runtime.use({ id: '@second/colliding', packageName: '@second/colliding' }, (ctx) => {
    ctx.slots.register({ name: displaySlot, id: 'appearance', label: 'Appearance 2' }, () => h('div'))
    ctx.slots.register({ name: displaySlot, id: 'font-size', label: 'Font size 2' }, () => h('div'))
    ctx.slots.register({ name: dataSlot, id: 'session-log-deepseek', label: 'Log 2' }, () => h('div'))
  })
  try {
    let firstEntries = []
    let secondEntries = []
    mod.renderToStaticMarkup(h(function Probe() {
      const dsh = mod.useDshSettingsBridge(registry, { runtime })
      firstEntries = dsh.extensionSettings({ packageName: '@first/native-like' })
      secondEntries = dsh.extensionSettings({ packageName: '@second/colliding' })
      return null
    }))
    assert.equal(firstEntries.find(e => e.label === 'Appearance 1')?.destination?.page, 'appearance')
    assert.equal(firstEntries.find(e => e.label === 'Font size 1')?.destination?.page, 'appearance')
    assert.equal(firstEntries.find(e => e.label === 'Log 1')?.destination?.page, 'privacy')

    const app2 = secondEntries.find(e => e.label === 'Appearance 2')
    const font2 = secondEntries.find(e => e.label === 'Font size 2')
    const log2 = secondEntries.find(e => e.label === 'Log 2')
    assert.deepEqual({ ...app2?.destination }, { page: 'general', id: `appearance@${displaySlot}`, anchor: `appearance@${displaySlot}` })
    assert.deepEqual({ ...font2?.destination }, { page: 'general', id: `font-size@${displaySlot}`, anchor: `font-size@${displaySlot}` })
    assert.deepEqual({ ...log2?.destination }, { page: 'general', id: `session-log-deepseek@${dataSlot}`, anchor: `session-log-deepseek@${dataSlot}` })
  } finally {
    offSecond()
    offFirst()
  }
})

test('a throwing deferred root.slots.inject does not fail or orphan the parent settings.section', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const childSlot = 'fixture.throw.child.item'
  const factories = new Map([
    ['@settings/broken-child', () => ({
      apply(ctx) {
        return ctx.root.slots.inject(childSlot, () => { throw new Error('child setup exploded') })
      },
    })],
    ['@settings/healthy-parent', () => ({
      apply(ctx) {
        return ctx.root.slots.register({
          name: 'settings.section', id: 'healthy-parent', label: 'Healthy parent',
          children: { [childSlot]: { kind: 'list', scope: 'root' } },
        }, () => h('p', null, 'Healthy section'))
      },
    })],
  ])
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async url => {
      const name = url === '/broken.js' ? '@settings/broken-child' : '@settings/healthy-parent'
      sandbox.__ModuleLoader__.load({ id: name, factory: factories.get(name) })
    },
  })
  const origError = console.error
  console.error = () => {}
  const offChild = runtime.use(
    { id: 'broken-child', packageName: '@settings/broken-child' },
    await loader.loadDshClientPlugin({ packageName: '@settings/broken-child' }, { url: '/broken.js', runtime }),
  )
  const offParent = runtime.use(
    { id: 'healthy-parent', packageName: '@settings/healthy-parent' },
    await loader.loadDshClientPlugin({ packageName: '@settings/healthy-parent' }, { url: '/healthy.js', runtime }),
  )
  try {
    assert.equal(runtime.getSnapshot().find(p => p.id === 'healthy-parent')?.status, 'active', 'healthy parent stays active despite failing deferred child')
    assert.equal(registry.list('settings.section').length, 1)
    offParent()
    assert.equal(registry.list('settings.section').length, 0, 'parent disposer cleanly removes section without stranding it')
  } finally {
    console.error = origError
    offChild()
  }
})

test('createSlotRegistry indexes parent before declaring children, isolates throwing inject & cleanup, and preserves shared child slot', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const childSlot = 'fixture.shared.settings.item'
  let pluginBCleanups = 0
  let pluginDCleanups = 0
  let rootSlotsForB

  const factories = new Map([
    ['@shared/plugin-b', () => ({
      apply(ctx) {
        rootSlotsForB = ctx.root.slots
        // Register directly into registry.inject before Plugin A declares the section:
        // verifies isSettingsSlot(childSlot) is ALREADY true when declare() fires pre-registered injections!
        return registry.inject(childSlot, () => {
          const stop = ctx.root.slots.register({ name: childSlot, id: 'row-b', label: 'Row B' }, () => h('span', null, 'Row B'))
          return () => {
            pluginBCleanups += 1
            stop()
            throw new Error('plugin B cleanup threw')
          }
        })
      },
    })],
    ['@shared/plugin-c', () => ({
      apply() {
        return registry.inject(childSlot, () => {
          throw new Error('plugin C exploded during declare')
        })
      },
    })],
    ['@shared/plugin-a', () => ({
      apply(ctx) {
        return ctx.slots.register({
          name: 'settings.section',
          id: 'shared-sec',
          label: 'Shared section',
          children: { [childSlot]: { kind: 'list', scope: 'root' } },
        }, ({ renderSlot }) => renderSlot(childSlot, {}))
      },
    })],
  ])
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      const id = url.slice(1)
      sandbox.__ModuleLoader__.load({ id, factory: factories.get(id) })
    },
  })
  const origError = console.error
  console.error = () => {}
  const offB = runtime.use({ id: 'b', packageName: '@shared/plugin-b' }, await loader.loadDshClientPlugin({ packageName: '@shared/plugin-b' }, { url: '/@shared/plugin-b', runtime }))
  const offC = runtime.use({ id: 'c', packageName: '@shared/plugin-c' }, await loader.loadDshClientPlugin({ packageName: '@shared/plugin-c' }, { url: '/@shared/plugin-c', runtime }))
  const offA = runtime.use({ id: 'a', packageName: '@shared/plugin-a' }, await loader.loadDshClientPlugin({ packageName: '@shared/plugin-a' }, { url: '/@shared/plugin-a', runtime }))
  try {
    assert.ok(registry.spec(childSlot), 'throwing sibling inject must not undeclare shared child slot')
    assert.equal(registry.isSettingsSlot(childSlot), true)
    assert.deepEqual(Array.from(registry.list(childSlot), e => e.id), ['row-b'], 'healthy pre-registered plugin B mounted via root.slots.register during declare')

    // Later plugin D can still mount into the shared child slot.
    const offD = registry.inject(childSlot, () => {
      const stop = rootSlotsForB.register({ name: childSlot, id: 'row-d', label: 'Row D' }, () => h('span', null, 'Row D'))
      return () => {
        pluginDCleanups += 1
        stop()
      }
    })
    assert.deepEqual(Array.from(registry.list(childSlot), e => e.id), ['row-b', 'row-d'])

    // Disposing Plugin A undeclares childSlot; Plugin B throwing in cleanup must not leak Plugin D.
    offA()
    assert.equal(pluginBCleanups, 1)
    assert.equal(pluginDCleanups, 1, 'throwing cleanup in plugin B must not abort teardown of plugin D')
    assert.equal(registry.list(childSlot).length, 0)
    offD()
  } finally {
    console.error = origError
    offC()
    offB()
  }
})

test('dsh-client-bridge root.inject honors Cordis object-form dependencies and allows optional configForms', async () => {
  const { mod, sandbox } = loadBundleModule()
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const calls = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url === '/optional-forms') {
        sandbox.__ModuleLoader__.load({
          id: '@third/optional-forms',
          factory: () => ({
            inject: { configForms: { required: false } },
            apply(ctx) {
              calls.push('optional-apply')
              ctx.root.inject({ configForms: true }, () => { calls.push('root-bad-forms') })
              ctx.root.inject({ required: ['missingService'] }, () => { calls.push('root-bad-missing') })
              ctx.root.inject({ slots: true }, () => { calls.push('root-ok-slots') })
              ctx.root.inject({ optional: ['configForms'], required: ['slots'] }, () => { calls.push('root-ok-opt') })
            },
          }),
        })
      } else if (url === '/required-forms-obj') {
        sandbox.__ModuleLoader__.load({
          id: '@third/required-forms-obj',
          factory: () => ({
            inject: { configForms: true },
            apply() {},
          }),
        })
      }
    },
  })
  const off = runtime.use(
    { id: 'opt', packageName: '@third/optional-forms' },
    await loader.loadDshClientPlugin({ packageName: '@third/optional-forms' }, { url: '/optional-forms', runtime }),
  )
  try {
    assert.deepEqual(calls, ['optional-apply', 'root-ok-slots', 'root-ok-opt'])
    await assert.rejects(
      () => loader.loadDshClientPlugin({ packageName: '@third/required-forms-obj' }, { url: '/required-forms-obj', runtime }),
      /requires configForms/,
    )
  } finally {
    off()
  }
})

test('createExtensionSettingsDirectory skips unreachable merged sections and forwards bundle + bridge props to bundle config', () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const seenProps = []
  const off = runtime.use({ id: '@third/merged-and-bundle', packageName: '@third/merged-and-bundle' }, (ctx) => {
    ctx.slots.register({ name: 'settings.section', id: 'general', label: 'Fake General' }, () => h('div'))
    ctx.slots.register({ name: 'settings.section', id: 'models', label: 'Fake Models' }, () => h('div'))
    ctx.slots.register({ name: 'settings.section', id: 'ns:panel', label: 'Colon Panel' }, () => h('div'))
    ctx.slots.register({ name: 'plugins.bundle.config', key: '@third/merged-and-bundle', id: 'cfg', label: 'Bundle Config' }, (props) => {
      seenProps.push(props)
      return h('div', null, props.bundle?.name ?? 'missing')
    })
  })
  try {
    let entries = []
    let markup = ''
    mod.renderToStaticMarkup(h(function Probe() {
      const dsh = mod.useDshSettingsBridge(registry, { runtime, surfaceMode: 'bot' })
      entries = dsh.extensionSettings({ packageName: '@third/merged-and-bundle' })
      const bundleEntry = entries.find(e => e.kind === 'bundle')
      const el = dsh.renderExtensionSetting(bundleEntry, { readOnly: false })
      markup = mod.renderToStaticMarkup(el)
      return null
    }))
    assert.equal(entries.some(e => e.destination?.id === 'general' || e.destination?.id === 'models'), false, 'unreachable merged section IDs must not be indexed')
    assert.equal(entries.some(e => e.destination?.id === 'ns:panel'), true, 'colon-containing third-party section ID is preserved')
    assert.match(markup, /@third\/merged-and-bundle/)
    assert.equal(seenProps.at(-1)?.surfaceMode, 'bot')
    assert.equal(seenProps.at(-1)?.runtime, runtime)
    assert.equal(seenProps.at(-1)?.bundle?.name, '@third/merged-and-bundle')
  } finally {
    off()
  }
})

test('DSH 0.3 client seeds materialize inline chunks and stylesheets and keep OwnPrimitives when the bundle is only a host stub', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-primitives': async ({ targetGlobal }) => {
        targetGlobal.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          chunk: 'client.rolldown-runtime.js',
          factory: () => ({ marker: 'runtime' }),
        })
        targetGlobal.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          meta: () => ({
            stylesheets: {
              'demo.css': {
                text: ctx => `.demo{background:url(${ctx.asset('plugins/@deepseek-ai/dsh-client-ui-primitives/assets/demo.woff2')})}`,
              },
            },
          }),
          factory: (require) => ({
            Button: 'from-client',
            runtime: require('./client.rolldown-runtime.js').marker,
          }),
        })
        return { apply() {} }
      },
      '@deepseek-ai/dsh-client-ui-slots': async () => ({ apply() {} }),
    },
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'needs-primitives',
        factory: (req) => {
          const ui = req('@deepseek-ai/dsh-client-ui-primitives')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'sidebar.entry',
                id: 'needs-primitives',
                component: () => h('span', { 'data-prim': `${ui.Button}:${ui.runtime}` }),
              })
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:needs-primitives',
          name: 'Needs Primitives',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'needs-primitives',
          url: '/api/ui-plugins/files/needs-primitives/client.js',
          assetsBase: '/api/ui-plugins/files/needs-primitives/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  const html = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: slots,
    wide: true,
    activePanel: null,
    onSelectPanel: () => {},
  }))
  assert.match(html, /data-prim="from-client:runtime"/)
  const sheet = fakeDoc.styles.find(el => el.getAttribute('data-plugin') === '@deepseek-ai/dsh-client-ui-primitives')
  assert.ok(sheet, 'meta().stylesheets must be mounted for the primitives seed')
  assert.match(sheet.textContent, /\/api\/ui-plugins\/files\/%40deepseek-ai%2Fdsh-client-ui-primitives\/assets\/demo\.woff2/)
  mod.resetExternalUiPluginsForTest()

  const fallbackSandbox = { document: fakeDoc }
  fallbackSandbox.window = fallbackSandbox
  fallbackSandbox.globalThis = fallbackSandbox
  const fallbackSlots = mod.createSlotRegistry()
  const fallbackLoader = mod.createDshClientLoader({
    targetGlobal: fallbackSandbox,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-primitives': async () => ({ apply() {} }),
      '@deepseek-ai/dsh-client-ui-slots': async () => ({ apply() {} }),
    },
    scriptLoader: async () => {
      fallbackSandbox.__ModuleLoader__.load({
        id: 'stub-only',
        factory: (req) => {
          const ui = req('@deepseek-ai/dsh-client-ui-primitives')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'sidebar.entry',
                id: 'stub-only',
                component: () => h('span', { 'data-fallback': typeof ui.MarkdownText }),
              })
            },
          }
        },
      })
    },
  })
  const fallbackRuntime = mod.createPluginRuntime({ slots: fallbackSlots })
  await mod.syncExternalUiPlugins(fallbackRuntime, {
    dshLoader: fallbackLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:stub-only',
          name: 'Stub Only',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'stub-only',
          url: '/api/ui-plugins/files/stub-only/client.js',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  const fallbackHtml = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: fallbackSlots,
    wide: true,
    activePanel: null,
    onSelectPanel: () => {},
  }))
  assert.doesNotMatch(fallbackHtml, /data-fallback="undefined"/, 'a host stub must leave OwnPrimitives in place')
  mod.resetExternalUiPluginsForTest()
})
