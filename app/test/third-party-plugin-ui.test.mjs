// End-to-end tests for third-party DSH Web client plugins (`dsh.client`) in DS Bot desktop:
//   - Settings sections & icons (`settings.section`, `settings.section.icon`, #2662 / #2655)
//   - Sidebar slots (`sidebar.panellist`, `sidebar.entry`, `sidebar.footer.action`, `main`, #2463)
//   - Markdown `dsh-ui` fences (`conversation.chat.markdown.fence`, #2665)
//   - Composer right slot (`conversation.input.right`)
//   - DSH RPC & Remote bridge (`ctx.connection.rpc.call`, `ctx.remote.<ns>.<method>`)
//   - ErrorBoundary isolation for throwing third-party plugins across every surface
//   - Clean unload & reload (style cleanup, slot disposal, factory cache invalidation)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { readAppearance } from '../../ds-bot/src/shared/appearance.js'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  import * as React from 'react'
  export { React }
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
  export { useDshSettingsBridge } from './ui/src/engine-settings-bridge.js'
  export { SidebarFooterActions, SidebarMainPanel, SidebarSlotRows, useSidebarPanel } from './ui/src/sidebar-slots.js'
  export { MarkdownText } from './ui/src/primitives.js'
  export {
    createDshClientLoader,
    createDshConnectionRpc,
    createDshRemote,
    createDshBotCall,
    createThemeBridge,
  } from './ui/src/dsh-client-bridge.js'
  export { createAppearanceHost, appearanceHostFor, paintMode } from './ui/src/mode.js'
  export { createDshSessionServices } from './ui/src/dsh-session-services.js'
  export { createSource } from '../ds-bot/src/client/sources.js'
  export { clearClientErrors, clientErrors } from '../ds-bot/src/client/diagnostics.js'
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
    toggleAttribute: (k, force) => {
      const on = force === undefined ? !bodyAttrs.has(k) : !!force
      if (on) bodyAttrs.set(k, '')
      else bodyAttrs.delete(k)
      return on
    },
  }
  return {
    head,
    body,
    documentElement: { dataset: {} },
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

const SCRIPT_LOAD_CONTEXT_SYM = Symbol.for('ds-bot.dsh-client-bridge.script-load-context')

function createBrowserLoaderWithoutAls(mod, sandbox, scriptLoader) {
  const savedProcess = sandbox.process
  sandbox.process = undefined
  try {
    return mod.createDshClientLoader({ targetGlobal: sandbox, scriptLoader })
  } finally {
    sandbox.process = savedProcess
  }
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

test('entry, lazy chunk and sibling meta stylesheets with the same sheet id all mount and clear', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  let loadChunk = null
  let loadSibling = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('client.lazy.js')) {
        sandbox.__ModuleLoader__.load({
          id: 'gallery', chunk: 'client.lazy.js',
          meta: { stylesheets: { sheet: '.chunk{}' } },
          factory: () => ({ lazy: true }),
        })
      } else if (url.includes('other')) {
        sandbox.__ModuleLoader__.load({
          id: 'other',
          meta: { stylesheets: { sheet: '.other{}' } },
          factory: () => ({ apply() {} }),
        })
      } else {
        sandbox.__ModuleLoader__.load({
          id: 'dsh-shared-lib',
          meta: { stylesheets: { sheet: '.shared{}' } },
          factory: () => ({ shared: true }),
        })
        sandbox.__ModuleLoader__.load({
          id: 'gallery',
          meta: { stylesheets: { sheet: '.entry{}' } },
          factory: (require) => ({
            apply() {
              loadChunk = () => require.async('./client.lazy.js')
              loadSibling = () => require('dsh-shared-lib')
            },
          }),
        })
      }
    },
  })
  const stylesOf = owner => fakeDoc.styles
    .filter(el => el.getAttribute('data-plugin') === owner)
    .map(el => el.textContent)
    .sort()
  const install = await loader.loadDshClientPlugin({ id: 'dsh:gallery', packageName: 'gallery', url: '/api/gallery/client.js', kind: 'dsh-client' }, {})
  install(makeFakeCtx('gallery'))
  assert.deepEqual(stylesOf('gallery'), ['.entry{}'])

  await loadChunk()
  loadSibling()
  assert.deepEqual(stylesOf('gallery'), ['.chunk{}', '.entry{}', '.shared{}'],
    'entry, lazy chunk and sibling stylesheets sharing a sheet id all mount')

  const installOther = await loader.loadDshClientPlugin({ id: 'dsh:other', packageName: 'other', url: '/api/other/client.js', kind: 'dsh-client' }, {})
  installOther(makeFakeCtx('other'))
  assert.deepEqual(stylesOf('other'), ['.other{}'])
  assert.deepEqual(stylesOf('gallery'), ['.chunk{}', '.entry{}', '.shared{}'])

  loader.invalidate('gallery')
  assert.deepEqual(stylesOf('gallery'), [], 'invalidate clears every sheet of the owner')
  assert.deepEqual(stylesOf('other'), ['.other{}'], 'another owner keeps its own sheet with the same sheet id')
  loader.dispose()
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
  await assert.rejects(loading, /invalidated while loading/)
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

test('optional configForms declarations load and run while required configForms still blocks', async () => {
  const { mod, sandbox } = loadBundleModule()
  const applied = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      const name = url.split('/')[1]
      sandbox.__ModuleLoader__.load({
        id: name,
        factory: () => ({
          inject: name === 'opt-array' ? { required: ['slots'], optional: ['configForms'] }
            : name === 'opt-false' ? { slots: null, configForms: false }
              : name === 'opt-required-false' ? { slots: null, configForms: { required: false } }
                : name === 'needs' ? ['slots', 'configForms']
                  : ['slots'],
          apply(ctx) {
            applied.push(name)
            ctx.inject({ required: ['slots'], optional: ['configForms'] }, () => applied.push(`${name}:inject-optional`))
            ctx.inject({ slots: null, configForms: { required: false } }, () => applied.push(`${name}:inject-required-false`))
            ctx.plugin({ inject: { required: ['slots'], optional: ['configForms'] }, apply: () => applied.push(`${name}:plugin-optional`) })
            ctx.plugin({ inject: { slots: null, configForms: false }, apply: () => applied.push(`${name}:plugin-false`) })
          },
        }),
      })
    },
  })
  for (const name of ['opt-array', 'opt-false', 'opt-required-false']) {
    const install = await loader.loadDshClientPlugin({ id: name, packageName: name, url: `/${name}/client.js` }, {})
    install(makeFakeCtx(name))
  }
  assert.deepEqual(applied, [
    'opt-array', 'opt-array:inject-optional', 'opt-array:inject-required-false', 'opt-array:plugin-optional', 'opt-array:plugin-false',
    'opt-false', 'opt-false:inject-optional', 'opt-false:inject-required-false', 'opt-false:plugin-optional', 'opt-false:plugin-false',
    'opt-required-false', 'opt-required-false:inject-optional', 'opt-required-false:inject-required-false', 'opt-required-false:plugin-optional', 'opt-required-false:plugin-false',
  ])

  // Required configForms is still rejected, and a child scope that requires it is skipped.
  await assert.rejects(
    loader.loadDshClientPlugin({ id: 'needs', packageName: 'needs', url: '/needs/client.js' }, {}),
    /configForms/,
  )
  // A child scope that requires configForms is still skipped (existing coverage in
  // the Desktop child-scope test), while an optional one runs (asserted above).
  loader.dispose()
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

test('dsh-client-bridge theme facade implements the DSH ThemeRuntime snapshot contract', () => {
  const { mod, sandbox } = loadBundleModule()
  const state = { source: 'system', dark: true }
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
    },
    documentElement: {
      dataset: {
        get dsThemeSource() { return state.source },
        set dsThemeSource(value) { state.source = value },
      },
    },
  }
  let mediaListener = null
  let systemDark = true
  sandbox.matchMedia = () => ({
    get matches() { return systemDark },
    addEventListener: (type, listener) => { if (type === 'change') mediaListener = listener },
  })

  const host = mod.appearanceHostFor(doc)
  const bridge = mod.createThemeBridge(doc)
  const first = bridge.service.getTheme()

  assert.equal(first.preference, 'system')
  assert.equal(first.active.id, 'dark')
  assert.equal(first.active.colorScheme, 'dark')
  assert.deepEqual({ ...first.active.tokens }, {})
  assert.deepEqual(Array.from(first.themes, (theme) => theme.id), ['light', 'dark'])
  assert.deepEqual({ ...first.fontSizes }, { text: 14, code: 11, terminal: 13 })
  assert.deepEqual({ ...first.fontFamilies }, { text: '', code: '', terminal: '' })
  assert.equal(first.revision, 0)
  assert.equal(bridge.service.getTheme(), first, 'getTheme keeps one snapshot identity until something changes')

  const seen = []
  const unsubscribe = bridge.service.subscribe((snapshot) => seen.push(snapshot))

  bridge.service.setTheme('light')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].preference, 'light')
  assert.equal(seen[0].active.id, 'light')
  assert.equal(seen[0].revision, 1)
  assert.notEqual(bridge.service.getTheme(), first)

  bridge.service.setTheme('light')
  assert.equal(seen.length, 1, 'setting the current preference emits nothing')
  assert.throws(() => bridge.service.setTheme('not-a-theme'), /theme "not-a-theme" is not registered/)

  const disposeTheme = bridge.service.register({
    id: 'solarized', colorScheme: 'dark', tokens: { '--dsw-alias-bg-base': '#002b36' },
  })
  assert.ok(bridge.service.getTheme().themes.some((theme) => theme.id === 'solarized'))
  assert.throws(() => bridge.service.register({ id: 'solarized', colorScheme: 'dark', tokens: {} }), /already registered/)
  assert.throws(() => bridge.service.register({ id: 'system', colorScheme: 'dark', tokens: {} }), /not a registrable theme id/)
  bridge.service.setTheme('solarized')
  assert.equal(bridge.service.getTheme().active.id, 'solarized')
  disposeTheme()
  assert.equal(bridge.service.getTheme().preference, 'system', 'disposing the active preference falls back to system')

  // The appearance host drives the snapshot: a mode change from the app
  // (host.setMode) and a system-scheme change (media query) both re-resolve it.
  host.setMode('light')
  assert.equal(bridge.service.getTheme().preference, 'light')
  assert.equal(bridge.service.getTheme().active.id, 'light')

  host.setMode(undefined)
  assert.equal(bridge.service.getTheme().preference, 'system')
  const beforeSystem = bridge.service.getTheme()
  systemDark = false
  mediaListener({ matches: false })
  assert.equal(bridge.service.getTheme().active.id, 'light')
  assert.equal(bridge.service.getTheme().revision, beforeSystem.revision + 1)

  unsubscribe()
  bridge.dispose()
})

test('dsh-client-bridge ctx.theme exposes the DSH ThemeRuntime facade and emits theme/change to plugins', async () => {
  const { mod, sandbox } = loadBundleModule()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  let captured = null
  const events = []
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'theme-probe',
        factory: () => ({
          apply(ctx) {
            captured = ctx
            ctx.on('theme/change', (snapshot) => { events.push(snapshot) })
          },
        }),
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
          id: 'dsh:theme-probe',
          name: 'Theme Probe',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'theme-probe',
          url: '/api/ui-plugins/files/dsh%3Atheme-probe/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Atheme-probe/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.ok(captured, 'theme probe plugin was activated')
  assert.equal(typeof captured.theme.getTheme, 'function')
  const snapshot = captured.theme.getTheme()
  assert.equal(snapshot.preference, 'system')
  assert.equal(snapshot.active.id, 'light')
  assert.ok(Array.isArray(snapshot.themes))
  assert.equal(captured.theme.getTheme(), snapshot)

  captured.theme.setTheme('dark')
  assert.equal(events.length, 1)
  assert.equal(events[0].preference, 'dark')
  assert.equal(events[0].active.id, 'dark')
  assert.notEqual(captured.theme.getTheme(), snapshot)

  mod.resetExternalUiPluginsForTest()
})

// A minimal DSH plugin context: effect() runs the callback immediately and keeps
// its cleanup, matching how the bridge registers teardown.
function makeFakeCtx(id) {
  const cleanups = []
  return {
    id,
    slots: { register: () => () => {} },
    effect(fn) {
      const cleanup = fn()
      const disposer = () => { if (typeof cleanup === 'function') cleanup() }
      cleanups.push(disposer)
      return disposer
    },
    get: () => undefined,
    has: () => false,
    provide: () => () => {},
    disposeAll() { for (const dispose of cleanups.splice(0)) dispose() },
  }
}

test('dsh-client-bridge shares one ThemeRuntime across plugins and emits one change per setTheme', async () => {
  const { mod, sandbox } = loadBundleModule()
  const contexts = {}
  const eventsA = []
  const eventsB = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      const pkg = url.includes('/api/a/') ? 'alpha' : 'beta'
      sandbox.__ModuleLoader__.load({
        id: pkg,
        factory: () => ({
          apply(ctx) {
            contexts[pkg] = ctx
            if (pkg === 'alpha') ctx.on('theme/change', (snapshot) => eventsA.push(snapshot))
            else ctx.on('theme/change', (snapshot) => eventsB.push(snapshot))
          },
        }),
      })
    },
  })

  const installA = await loader.loadDshClientPlugin({ id: 'dsh:alpha', packageName: 'alpha', url: '/api/a/client.js', kind: 'dsh-client' }, {})
  const installB = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/b/client.js', kind: 'dsh-client' }, {})
  const fakeA = makeFakeCtx('alpha')
  const fakeB = makeFakeCtx('beta')
  installA(fakeA)
  installB(fakeB)

  // A's setTheme is visible to B because both read the same shared runtime.
  contexts.alpha.theme.setTheme('dark')
  assert.equal(contexts.beta.theme.getTheme().active.id, 'dark')
  assert.equal(eventsA.length, 1)
  assert.equal(eventsB.length, 1, 'each plugin subscriber sees exactly one theme/change per setTheme')

  // A no-op setTheme must not emit.
  contexts.alpha.theme.setTheme('dark')
  assert.equal(eventsA.length, 1)
  assert.equal(eventsB.length, 1)

  // A theme registered by A is visible to B, and unloading A releases it.
  contexts.alpha.theme.register({ id: 'alpha-only', colorScheme: 'dark', tokens: {} })
  assert.ok(contexts.beta.theme.getTheme().themes.some((theme) => theme.id === 'alpha-only'))
  fakeA.disposeAll()
  assert.ok(!contexts.beta.theme.getTheme().themes.some((theme) => theme.id === 'alpha-only'), 'unloaded plugin registrations are released')

  const aCount = eventsA.length
  const bCount = eventsB.length
  contexts.beta.theme.setTheme('light')
  assert.equal(eventsA.length, aCount, 'unloaded plugin stops receiving theme/change')
  assert.equal(eventsB.length, bCount + 1)

  loader.dispose()
})

test('dsh-client-bridge resolves declared dshInject modules and fails loudly on unknown ones', async () => {
  const { mod, sandbox } = loadBundleModule()
  let captured = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedOverrides: { '@deepseek-ai/dsh-client-ui-primitives': { Button: () => null } },
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'wallpaper',
        factory: (require) => {
          const themeMod = require('@deepseek-ai/dsh-client-ui-theme')
          const localeMod = require('@deepseek-ai/dsh-client-locale')
          let missingError = null
          try { require('@deepseek-ai/dsh-client-ui-graphics') } catch (error) { missingError = error }
          return { apply(ctx) { captured = { ctx, themeMod, localeMod, missingError } } }
        },
      })
    },
  })
  const install = await loader.loadDshClientPlugin({
    id: 'dsh:wallpaper',
    packageName: 'wallpaper',
    url: '/api/w/client.js',
    kind: 'dsh-client',
    dshInject: ['@deepseek-ai/dsh-client-ui-theme', '@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-graphics'],
  }, {})
  install(makeFakeCtx('wallpaper'))

  assert.equal(typeof captured.themeMod.useTheme, 'function')
  assert.equal(typeof captured.themeMod.getTheme, 'function')
  assert.equal(typeof captured.localeMod.getLocale, 'function')
  assert.match(captured.missingError.message, /declared inject "@deepseek-ai\/dsh-client-ui-graphics" but DS Bot has no provider for it/)
  assert.equal(captured.themeMod.getTheme().active.id, 'light')
  loader.dispose()
})

test('dsh-client-bridge maps agents/subagents onto the host api/bot session-subagents endpoint', async () => {
  const { mod, sandbox } = loadBundleModule()
  const requests = []
  let capturedCtx = null
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url, init, body })
    if (body.payload?.sessionId === 'sess-refused') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: false,
          error: { code: 'bot/refused', message: 'This read is available only for DS Bot Classic sessions' },
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        value: { sessionId: body.payload?.sessionId ?? 'sess-1', descendants: [{ id: 'agent-1', title: 'Sub', agentName: 'worker', status: 'running', depth: 1 }] },
      }),
    }
  }
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    fetchImpl,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'agent-probe',
        factory: () => ({ apply(ctx) { capturedCtx = ctx } }),
      })
    },
  })
  const install = await loader.loadDshClientPlugin({ id: 'dsh:agent-probe', packageName: 'agent-probe', url: '/api/a/client.js', kind: 'dsh-client' }, {})
  install(makeFakeCtx('agent-probe'))

  const agents = capturedCtx.get('agents')
  assert.equal(agents.available, true)
  assert.equal(agents.source, 'session-subagents')
  const value = await agents.list({ sessionId: 'sess-1' })
  assert.equal(value.descendants[0].id, 'agent-1')

  const subagents = capturedCtx.get('subagents')
  const subValue = await subagents.list({ sessionId: 'sess-1' })
  assert.equal(subValue.descendants.length, 1)

  assert.equal(requests[0].url, 'api/bot')
  assert.equal(requests[0].init.method, 'POST')
  assert.equal(requests[0].init.credentials, 'same-origin')
  assert.equal(requests[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(requests[0].body, { endpoint: 'session-subagents', payload: { sessionId: 'sess-1' } })

  const fetched = await agents.get('agent-1', { sessionId: 'sess-1' })
  assert.equal(fetched.id, 'agent-1')

  await assert.rejects(
    () => agents.list({ sessionId: 'sess-refused' }),
    (error) => error.code === 'bot/refused'
      && error.message === 'This read is available only for DS Bot Classic sessions'
      && error.phase === 'not-delivered',
  )

  await assert.rejects(() => agents.spawnAgent({}), /is not provided by DS Bot's bridge/)
  loader.dispose()
})

test('session-subagents bot/refused keeps the host delivery facts and message instead of re-wrapping it', async () => {
  const { mod, sandbox } = loadBundleModule()
  let capturedCtx = null
  const payloads = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    payloads.push(body.payload)
    if (body.payload?.sessionId === 'sess-refused') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: false,
          error: {
            code: 'bot/refused',
            message: 'This read is available only for DS Bot Classic sessions',
            details: { reason: 'classic-only', sessionId: 'sess-refused' },
          },
        }),
      }
    }
    if (body.payload?.sessionId === 'sess-readonly') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: false, error: { code: 'bot/refused', message: 'This session is read-only', details: { reason: 'read-only' } } }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { sessionId: 'sess-1', descendants: [] } }) }
  }
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    fetchImpl,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({ id: 'agent-probe', factory: () => ({ apply(ctx) { capturedCtx = ctx } }) })
    },
  })
  const install = await loader.loadDshClientPlugin({ id: 'dsh:agent-probe', packageName: 'agent-probe', url: '/api/a/client.js', kind: 'dsh-client' }, {})
  install(makeFakeCtx('agent-probe'))

  const agents = capturedCtx.get('agents')
  const subagents = capturedCtx.get('subagents')
  for (const service of [agents, subagents]) {
    const error = await service.list({ sessionId: 'sess-refused' }).then(() => null, (e) => e)
    assert.ok(error, 'the refused read rejects')
    assert.equal(error.code, 'bot/refused')
    assert.equal(error.phase, 'not-delivered', 'the host delivery phase is preserved')
    assert.deepEqual(error.details, { reason: 'classic-only', sessionId: 'sess-refused' }, 'the host details are preserved')
    assert.equal(error.message, 'This read is available only for DS Bot Classic sessions', 'the host message is passed through unchanged')
  }
  // A refusal for an unrelated reason must not be relabelled "Classic sessions only".
  const readOnly = await agents.get('agent-1', { sessionId: 'sess-readonly' }).then(() => null, (e) => e)
  assert.ok(readOnly)
  assert.equal(readOnly.code, 'bot/refused')
  assert.equal(readOnly.phase, 'not-delivered')
  assert.deepEqual(readOnly.details, { reason: 'read-only' })
  assert.equal(readOnly.message, 'This session is read-only')
  assert.doesNotMatch(readOnly.message, /Classic/)
  assert.deepEqual(payloads.map(p => p.sessionId), ['sess-refused', 'sess-refused', 'sess-readonly'])
  loader.dispose()
})

test('createDshBotCall POSTs {endpoint, payload} to api/bot and unwraps {ok, value, error}', async () => {
  const { mod } = loadBundleModule()
  const requests = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url, init, body })
    if (body.endpoint === 'boom') {
      return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/refused', message: 'no thanks' } }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { echoed: body.payload } }) }
  }
  const call = mod.createDshBotCall(fetchImpl)
  assert.deepEqual(await call.call('session-subagents', { sessionId: 's1' }), { echoed: { sessionId: 's1' } })
  assert.equal(requests[0].url, 'api/bot')
  assert.equal(requests[0].init.method, 'POST')
  assert.equal(requests[0].init.credentials, 'same-origin')
  assert.equal(requests[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(requests[0].body, { endpoint: 'session-subagents', payload: { sessionId: 's1' } })

  await assert.rejects(
    () => call.call('boom', {}),
    (error) => error.code === 'bot/refused' && error.message === 'no thanks',
  )
})

test('dsh-client-bridge setTheme paints the real document and restores it when the plugin unloads', () => {
  const { mod } = loadBundleModule()
  // A document whose <body>/<html> behave like the real ones, with an inline style map.
  const state = { dark: false }
  const tokenStore = new Map()
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
      style: {
        setProperty: (name, value) => tokenStore.set(name, value),
        removeProperty: (name) => tokenStore.delete(name),
      },
    },
    documentElement: { dataset: {} },
  }

  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('wallpaper')
  assert.equal(bridge.service.getTheme().active.id, 'light')

  // The plugin registers its own dark theme, switches to it, and writes a token.
  scope.register({ id: 'wallpaper-night', colorScheme: 'dark', tokens: {} })
  scope.setTheme('wallpaper-night')
  scope.overrideTokens('wallpaper-night', { '--dsw-alias-bg-base': { light: '#001', dark: '#000' } })

  const afterSet = bridge.service.getTheme()
  assert.equal(afterSet.preference, 'wallpaper-night')
  assert.equal(afterSet.active.id, 'wallpaper-night')
  assert.equal(afterSet.active.colorScheme, 'dark')
  // The real document followed: dark attribute on, token written to <body>.
  assert.equal(state.dark, true, 'real document switched to dark')
  assert.equal(tokenStore.get('--dsw-alias-bg-base'), '#000', 'active token written to <body>')

  // Unloading the plugin restores the appearance that was live before it started.
  bridge.releaseOwner('wallpaper')
  const restored = bridge.service.getTheme()
  assert.equal(restored.preference, 'system')
  assert.equal(restored.active.id, 'light')
  assert.equal(state.dark, false, 'real document restored to light')
  assert.equal(tokenStore.has('--dsw-alias-bg-base'), false, 'stale plugin token removed from <body>')
  bridge.dispose()
})

test('dsh-client-bridge lets a real user theme change win over a plugin override, with no restore clobber', () => {
  const { mod } = loadBundleModule()
  const state = { dark: false }
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
      style: { setProperty: () => {}, removeProperty: () => {} },
    },
    documentElement: { dataset: {} },
  }
  const host = mod.appearanceHostFor(doc)
  host.setMode('light')
  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('wallpaper')
  scope.setTheme('dark')
  assert.equal(bridge.service.getTheme().preference, 'dark')
  assert.equal(state.dark, true)

  // The user switches their own appearance in DS Bot's settings: the appearance
  // host's mode change clears the plugin preference and paints the user's choice.
  host.setMode('light')
  assert.equal(bridge.service.getTheme().preference, 'light')
  assert.equal(state.dark, false)

  // Unloading the plugin must NOT clobber the user's choice with the old baseline.
  bridge.releaseOwner('wallpaper')
  assert.equal(bridge.service.getTheme().preference, 'light')
  assert.equal(state.dark, false)
  bridge.dispose()
})

test('dsh-client-bridge setFontSize/setFontFamily update the snapshot, emit once, and restore on unload', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('font-plugin')
  const seen = []
  const unsubscribe = bridge.service.subscribe((snapshot) => seen.push(snapshot))
  assert.deepEqual({ ...bridge.service.getTheme().fontSizes }, { text: 14, code: 11, terminal: 13 })

  scope.setFontSize('text', 16)
  assert.equal(seen.length, 1)
  assert.equal(bridge.service.getTheme().fontSizes.text, 16)
  scope.setFontSize('text', 16)
  assert.equal(seen.length, 1, 'no-op font size emits nothing')
  assert.throws(() => scope.setFontSize('text', 99), /text font size 99 is outside 10\.\.22/)
  assert.throws(() => scope.setFontSize('nope', 14), /unknown font role "nope"/)

  scope.setFontFamily('text', '  Inter ,  "Helvetica Neue" ')
  assert.equal(seen.length, 2)
  assert.equal(bridge.service.getTheme().fontFamilies.text, '"Inter", "Helvetica Neue"')
  // Angle brackets are stripped like DSH's normalizeFontFamily.
  scope.setFontFamily('code', 'JetBrains <Mono>')
  assert.equal(bridge.service.getTheme().fontFamilies.code, '"JetBrains Mono"')

  bridge.releaseOwner('font-plugin')
  const restored = bridge.service.getTheme()
  assert.equal(restored.fontSizes.text, 14, 'font size restored on unload')
  assert.equal(restored.fontFamilies.text, '', 'font family restored on unload')
  assert.equal(restored.fontFamilies.code, '')
  unsubscribe()
  bridge.dispose()
})

test('dsh-client-bridge exportInspectTokens merges builtins, registered and overrides, deduped and sorted', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('inspect')
  const base = bridge.service.exportInspectTokens()
  assert.equal(base.length, 14, 'reports DSH BUILTIN_INSPECT_TOKENS')
  assert.ok(base.every((token) => typeof token.description === 'string'))
  for (let i = 1; i < base.length; i++) assert.ok(base[i - 1].name.localeCompare(base[i].name) <= 0)

  scope.register({ id: 'insp', colorScheme: 'dark', tokens: { '--dsw-alias-bg-base': '#000', '--dsw-custom-one': '#111' } })
  scope.overrideTokens('insp', { '--dsw-custom-two': { light: '#1', dark: '#2' }, '--dsw-alias-bg-base': { light: '#a', dark: '#b' } })
  const all = bridge.service.exportInspectTokens()
  const names = all.map((token) => token.name)
  assert.equal(names.filter((name) => name === '--dsw-alias-bg-base').length, 1, 'duplicate token reported once')
  assert.ok(names.includes('--dsw-custom-one'), 'registered theme token included')
  assert.ok(names.includes('--dsw-custom-two'), 'override token included')
  assert.equal(all.length, 16, '14 builtin + 2 new dynamic tokens')
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].name.localeCompare(all[i].name) <= 0)
  bridge.dispose()
})

test('register validates the tokens it freezes when a getter returns different values on each read', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  let tokenReads = 0
  const disposeTheme = bridge.service.register({
    id: 'getter-tokens',
    colorScheme: 'dark',
    get tokens() {
      tokenReads += 1
      return tokenReads === 1
        ? { '--dsw-alias-bg-base': '#000' }
        : { display: 'block', 'bad token': 42 }
    },
  })
  assert.equal(tokenReads, 1, 'the theme definition is snapshotted once')
  const theme = bridge.service.getTheme().themes.find((entry) => entry.id === 'getter-tokens')
  assert.deepEqual({ ...theme.tokens }, { '--dsw-alias-bg-base': '#000' }, 'the frozen tokens are the validated ones')
  disposeTheme()

  // A getter that starts with a valid value and then returns an invalid one must
  // not let the unvalidated map slip into the registered theme.
  let sneakyReads = 0
  assert.doesNotThrow(() => bridge.service.register({
    id: 'getter-tokens-valid',
    colorScheme: 'light',
    get tokens() {
      sneakyReads += 1
      return sneakyReads === 1 ? { '--dsw-alias-bg-base': '#fff' } : { display: 'block' }
    },
  }))
  const validTheme = bridge.service.getTheme().themes.find((entry) => entry.id === 'getter-tokens-valid')
  assert.deepEqual({ ...validTheme.tokens }, { '--dsw-alias-bg-base': '#fff' })

  // Validation still rejects invalid tokens on first read.
  assert.throws(
    () => bridge.service.register({ id: 'bad-tokens', colorScheme: 'dark', tokens: { display: 'block' } }),
    /must be --dsw-\* custom properties/,
  )
  assert.throws(
    () => bridge.service.register({ id: 'bad-token-value', colorScheme: 'dark', tokens: { '--dsw-alias-bg-base': 42 } }),
    /must be a string/,
  )
  bridge.dispose()
})

test('register snapshots the theme id once so a getter cannot register a different reserved id', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  let idReads = 0
  const disposeTheme = bridge.service.register({
    get id() {
      idReads += 1
      return idReads === 1 ? 'getter-id' : 'system'
    },
    colorScheme: 'light',
    tokens: {},
  })
  assert.equal(idReads, 1, 'the definition is snapshotted once')
  const ids = bridge.service.getTheme().themes.map((theme) => theme.id)
  assert.ok(ids.includes('getter-id'), 'the validated id is the one registered')
  assert.ok(!ids.includes('system'), 'the getter cannot swap in the reserved id')
  disposeTheme()
  assert.throws(() => bridge.service.register({ id: 'system', colorScheme: 'light', tokens: {} }), /not a registrable theme id/)
  bridge.dispose()
})

test('dsh-client-bridge register validates theme icons', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null, { iconSymbols: { 'my-symbol': { path: 'M0 0h16v16H0z' } } })
  assert.throws(
    () => bridge.service.register({ id: 'bad-icon-type', colorScheme: 'light', tokens: {}, icons: { 'my-symbol': 42 } }),
    /icon "my-symbol" must be an SVG document string/,
  )
  assert.throws(
    () => bridge.service.register({ id: 'unknown-icon', colorScheme: 'light', tokens: {}, icons: { 'not-a-symbol': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>' } }),
    /icon "not-a-symbol" is not an ICON_SYMBOLS id/,
  )
  const disposeIcon = bridge.service.register({
    id: 'good-icon',
    colorScheme: 'light',
    tokens: {},
    icons: { 'my-symbol': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>' },
  })
  const theme = bridge.service.getTheme().themes.find((entry) => entry.id === 'good-icon')
  assert.ok(theme.icons && theme.icons['my-symbol'], 'validated icon kept on the theme')
  disposeIcon()
  bridge.dispose()
})

test('dsh-client-bridge resolves a sibling subpackage the bundle registers via __ModuleLoader__.load', async () => {
  const { mod, sandbox } = loadBundleModule()
  let captured = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      // One bundle ships both the engine subpackage and the main plugin; the main
      // factory requires the subpackage by its package name, like a wallpaper plugin
      // that imports its renderer as a sibling chunk.
      sandbox.__ModuleLoader__.load({
        id: 'dsh-wallpaper-engine',
        factory: () => ({ applyBackground: () => 'painted' }),
      })
      sandbox.__ModuleLoader__.load({
        id: 'wallpaper',
        factory: (require) => {
          const engine = require('dsh-wallpaper-engine')
          return { apply(ctx) { captured = { ctx, engine } } }
        },
      })
    },
  })
  const install = await loader.loadDshClientPlugin({
    id: 'dsh:wallpaper',
    packageName: 'wallpaper',
    url: '/api/w/client.js',
    kind: 'dsh-client',
  }, {})
  install(makeFakeCtx('wallpaper'))
  assert.ok(captured, 'main plugin applied')
  assert.equal(typeof captured.engine.applyBackground, 'function')
  assert.equal(captured.engine.applyBackground(), 'painted')
  loader.dispose()
})

test('dsh-client-bridge keeps per-owner theme and font stacks across out-of-order unloads', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const alpha = bridge.scope('alpha')
  const beta = bridge.scope('beta')

  alpha.setTheme('dark')
  beta.setFontSize('text', 16)
  assert.equal(bridge.service.getTheme().preference, 'dark', 'a font-only owner does not take over the theme preference')
  assert.equal(bridge.service.getTheme().fontSizes.text, 16)

  beta.setTheme('light')
  assert.equal(bridge.service.getTheme().preference, 'light')
  bridge.releaseOwner('alpha')
  assert.equal(bridge.service.getTheme().preference, 'light', 'unloading a non-top owner leaves the top in place')
  bridge.releaseOwner('beta')
  assert.equal(bridge.service.getTheme().preference, 'system')
  assert.equal(bridge.service.getTheme().fontSizes.text, 14)

  alpha.setTheme('dark')
  beta.setTheme('light')
  bridge.releaseOwner('beta')
  assert.equal(bridge.service.getTheme().preference, 'dark', 'unloading the top falls back to the remaining stack top')
  bridge.releaseOwner('alpha')

  alpha.setFontSize('text', 16)
  beta.setFontSize('text', 18)
  assert.equal(bridge.service.getTheme().fontSizes.text, 18)
  bridge.releaseOwner('alpha')
  assert.equal(bridge.service.getTheme().fontSizes.text, 18)
  bridge.releaseOwner('beta')
  assert.equal(bridge.service.getTheme().fontSizes.text, 14)

  bridge.dispose()
})

test("dsh-client-bridge setTheme('system') resolves against the host baseline, not a polluted scheme", () => {
  const { mod } = loadBundleModule()
  const state = { dark: false }
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
    },
    documentElement: { dataset: {} },
  }
  const host = mod.appearanceHostFor(doc)
  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('sys-theme')
  scope.setTheme('dark')
  assert.equal(state.dark, true)

  scope.setTheme('system')
  assert.equal(bridge.service.getTheme().preference, 'system')
  assert.equal(bridge.service.getTheme().active.id, 'light')
  assert.equal(state.dark, false, 'system resolves to the host baseline (light), not the plugin-painted dark')

  host.setMode('dark')
  assert.equal(bridge.service.getTheme().active.id, 'dark')
  scope.setTheme('system')
  assert.equal(bridge.service.getTheme().active.id, 'dark', 'system follows the host baseline in both directions')
  bridge.dispose()
})

test('an explicit user appearance choice equal to a plugin override clears the override', () => {
  const { mod } = loadBundleModule()
  const state = { dark: false }
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
    },
    documentElement: { dataset: {} },
  }
  const host = mod.appearanceHostFor(doc)
  host.setMode('light')
  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('user-choice')
  scope.setTheme('dark')
  assert.equal(host.getEffective(), 'dark')
  assert.equal(state.dark, true)

  host.setMode('dark')
  assert.equal(state.dark, true, 'the visible scheme does not change')
  assert.equal(host.hasOverrides(), false, 'the user setting clears the plugin override')
  assert.equal(bridge.service.getTheme().preference, 'dark')

  bridge.releaseOwner('user-choice')
  assert.equal(bridge.service.getTheme().preference, 'dark', 'unloading the plugin leaves the user choice')
  bridge.dispose()
})

test('the app theme effect depends on the scalar mode, not the appearance object', () => {
  const source = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  assert.ok(source.includes('useEffect(() => paintMode(mode), [mode])'), 'the theme effect depends on the resolved mode')
  assert.ok(!source.includes('useEffect(() => paintMode(mode), [prefs?.appearance])'), 'not on the appearance object')

  const modeOf = prefs => readAppearance(prefs?.appearance).mode
  const before = { appearance: { mode: 'light', fontSize: 14 } }
  const after = { appearance: { mode: 'light', fontSize: 16 } }
  assert.equal(modeOf(before), modeOf(after), 'another appearance field leaves the dependency unchanged')
  assert.notEqual(modeOf(after), modeOf({ appearance: { ...after.appearance, mode: 'dark' } }), 'a real mode change moves it')
})

test('an appearance change that leaves the mode alone keeps a plugin theme override', () => {
  const { mod } = loadBundleModule()
  const state = { dark: false }
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
    },
    documentElement: { dataset: {} },
  }
  const host = mod.appearanceHostFor(doc)
  host.setMode('light')
  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('appearance-field')
  scope.setTheme('dark')
  assert.equal(host.getEffective(), 'dark')

  // Changing fontSize gives the app a new prefs.appearance object while the
  // derived mode scalar stays 'light': the [mode] effect does not re-run.
  assert.equal(readAppearance({ mode: 'light', fontSize: 16 }).mode, 'light')
  assert.equal(host.hasOverrides(), true, 'the plugin theme override survives')
  assert.equal(state.dark, true)
  bridge.dispose()
})

test('dsh-client-bridge theme getSnapshot keeps the legacy light|dark string', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('snapshot-probe')
  assert.equal(typeof bridge.service.getSnapshot, 'function')
  assert.equal(bridge.service.getSnapshot(), 'light')
  assert.equal(scope.getSnapshot(), 'light')
  scope.setTheme('dark')
  assert.equal(scope.getSnapshot(), 'dark')
  assert.equal(bridge.service.getSnapshot(), 'dark')
  bridge.releaseOwner('snapshot-probe')
  assert.equal(scope.getSnapshot(), 'light')
  bridge.dispose()
})

test('dsh-client-bridge invalidate evicts a sibling subpackage and reload re-materializes it', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  let captured = null
  let engineRuns = 0
  const pluginStyles = () => fakeDoc.styles.filter((el) => el.hasAttribute('data-plugin'))
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-wallpaper-engine',
        factory: () => {
          engineRuns += 1
          const style = fakeDoc.createElement('style')
          style.textContent = '.wp { background: url(x) }'
          fakeDoc.head.append(style)
          return { paint: () => 'painted' }
        },
      })
      sandbox.__ModuleLoader__.load({
        id: 'wallpaper',
        factory: (require) => {
          const engine = require('dsh-wallpaper-engine')
          return { apply() { captured = engine } }
        },
      })
    },
  })
  const install = await loader.loadDshClientPlugin({ id: 'dsh:wallpaper', packageName: 'wallpaper', url: '/api/w/client.js', kind: 'dsh-client' }, {})
  assert.equal(engineRuns, 1)
  assert.equal(pluginStyles().length, 1)
  assert.equal(pluginStyles()[0].getAttribute('data-plugin'), 'wallpaper')
  const fakeCtx = makeFakeCtx('wallpaper')
  install(fakeCtx)
  assert.equal(captured.paint(), 'painted')

  fakeCtx.disposeAll()
  assert.equal(pluginStyles().length, 0)

  loader.invalidate('wallpaper')
  const installAgain = await loader.loadDshClientPlugin({ id: 'dsh:wallpaper', packageName: 'wallpaper', url: '/api/w/client.js', kind: 'dsh-client' }, {})
  assert.equal(engineRuns, 2, 'after invalidate the sibling factory runs again')
  assert.equal(pluginStyles().length, 1)
  installAgain(makeFakeCtx('wallpaper'))
  assert.equal(captured.paint(), 'painted')
  loader.dispose()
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
  }])
  mod.resetExternalUiPluginsForTest()
})

test('the theme source attribute mirrors the user mode while a plugin override is active', () => {
  const { mod, sandbox } = loadBundleModule()
  const state = { source: 'light', dark: false }
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
    },
    documentElement: {
      dataset: {
        get dsThemeSource() { return state.source },
        set dsThemeSource(value) { state.source = value },
      },
    },
  }
  let darkBySystem = false
  let mediaListener = null
  sandbox.matchMedia = () => ({
    get matches() { return darkBySystem },
    addEventListener: (type, listener) => { if (type === 'change') mediaListener = listener },
  })

  const host = mod.appearanceHostFor(doc)
  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('source-probe')
  assert.equal(state.source, 'light')
  assert.equal(state.dark, false)

  // A plugin override paints body[data-ds-dark-theme] but must not move the source attribute.
  scope.setTheme('dark')
  assert.equal(state.dark, true)
  assert.equal(state.source, 'light', 'a plugin override cannot leak into Electron nativeTheme')

  host.setMode('system')
  assert.equal(state.source, 'system')
  assert.equal(state.dark, false)

  scope.setTheme('dark')
  assert.equal(state.dark, true)
  assert.equal(state.source, 'system', 'source stays the user choice')
  darkBySystem = true
  mediaListener({ matches: true })
  assert.equal(bridge.service.getTheme().active.colorScheme, 'dark')
  assert.equal(state.source, 'system')

  scope.setTheme('system')
  assert.equal(bridge.service.getTheme().active.colorScheme, 'dark')
  assert.equal(state.source, 'system')

  scope.setTheme('dark')
  bridge.releaseOwner('source-probe')
  assert.equal(bridge.service.getTheme().preference, 'system')
  assert.equal(bridge.service.getTheme().active.colorScheme, 'dark')
  assert.equal(state.source, 'system')
  assert.equal(state.dark, true)

  darkBySystem = false
  mediaListener({ matches: false })
  assert.equal(bridge.service.getTheme().active.colorScheme, 'light')
  assert.equal(state.source, 'system')
  host.setMode('dark')
  assert.equal(state.source, 'dark')
  assert.equal(state.dark, true)
  bridge.dispose()
})

test('theme token names must be --dsw-* CSS custom properties at every entry point', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('token-guard')

  assert.throws(
    () => scope.register({ id: 'bad-plain-name', colorScheme: 'light', tokens: { display: 'block' } }),
    /token "display" is not a CSS custom property/,
  )
  assert.throws(
    () => scope.register({ id: 'bad-prefix-name', colorScheme: 'light', tokens: { '--bt-bg': '#fff' } }),
    /token "--bt-bg" is not allowed/,
  )
  assert.throws(
    () => scope.register({ id: 'bad-space-name', colorScheme: 'light', tokens: { '--dsw-has space': '#fff' } }),
    /not a valid CSS custom property name/,
  )
  assert.throws(
    () => scope.overrideTokens('guard', { display: 'block' }),
    /is not a CSS custom property/,
  )
  assert.throws(
    () => scope.overrideTokens('guard', { '--bt-ink': { light: '#000', dark: '#fff' } }),
    /is not allowed/,
  )
  assert.throws(
    () => scope.overrideTokens('guard', { '--dsw-has space': { light: '#000', dark: '#fff' } }),
    /not a valid CSS custom property name/,
  )

  const disposeOk = scope.register({ id: 'ok-token-theme', colorScheme: 'light', tokens: { '--dsw-ok-1': '#fff' } })
  assert.equal(typeof disposeOk, 'function')
  disposeOk()
  bridge.dispose()
})

test('dsh-client-bridge dispose removes every token it wrote onto body.style', () => {
  const { mod } = loadBundleModule()
  const state = { dark: false }
  const tokenStore = new Map()
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
      style: {
        setProperty: (name, value) => tokenStore.set(name, value),
        removeProperty: (name) => tokenStore.delete(name),
      },
    },
    documentElement: { dataset: {} },
  }
  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('dispose-probe')
  scope.register({
    id: 'dispose-night',
    colorScheme: 'dark',
    tokens: { '--dsw-alias-bg-base': '#000', '--dsw-dispose-extra': '#111' },
  })
  scope.setTheme('dispose-night')
  assert.equal(tokenStore.get('--dsw-alias-bg-base'), '#000')
  assert.equal(tokenStore.get('--dsw-dispose-extra'), '#111')

  bridge.dispose()
  assert.equal(tokenStore.size, 0, 'no inline --dsw-* token survives dispose')
})

test('reconcile paints body[data-ds-dark-theme] before a synchronous theme/change listener runs', () => {
  const { mod } = loadBundleModule()
  const state = { dark: false }
  const tokenStore = new Map()
  const doc = {
    body: {
      hasAttribute: (name) => name === 'data-ds-dark-theme' && state.dark,
      toggleAttribute: (name, force) => { if (name === 'data-ds-dark-theme') state.dark = !!force },
      style: {
        setProperty: (name, value) => tokenStore.set(name, value),
        removeProperty: (name) => tokenStore.delete(name),
      },
    },
    documentElement: { dataset: {} },
  }
  const bridge = mod.createThemeBridge(doc)
  const scope = bridge.scope('sync-paint')
  scope.register({ id: 'paint-night', colorScheme: 'dark', tokens: { '--dsw-alias-bg-base': '#000' } })

  const seen = []
  const off = bridge.service.subscribe((snapshot) => {
    seen.push({ id: snapshot.active.id, dark: state.dark, token: tokenStore.get('--dsw-alias-bg-base') })
  })
  scope.setTheme('paint-night')
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0], { id: 'paint-night', dark: true, token: '#000' })
  off()
  bridge.dispose()
})

test('reconcile queues a listener mutation once instead of re-entering', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('reentry')
  const seen = []
  const unsubscribe = bridge.service.subscribe((snapshot) => {
    seen.push(snapshot.fontSizes.text)
    if (seen.length === 1) scope.setFontSize('text', 16)
  })

  scope.setTheme('dark')
  assert.deepEqual(seen, [14, 16], 'the listener mutation runs as one queued reconcile, not recursively')
  assert.equal(bridge.service.getTheme().fontSizes.text, 16)
  unsubscribe()
  bridge.dispose()
})

test('a sibling subpackage can require the dshInject modules declared by its main plugin', async () => {
  const { mod, sandbox } = loadBundleModule()
  let captured = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-inject-engine',
        factory: (require) => {
          const theme = require('@deepseek-ai/dsh-client-ui-theme')
          return { useTheme: theme.useTheme, getTheme: theme.getTheme }
        },
      })
      sandbox.__ModuleLoader__.load({
        id: 'inject-host',
        factory: (require) => {
          const engine = require('dsh-inject-engine')
          return { apply(ctx) { captured = { ctx, engine } } }
        },
      })
    },
  })
  const install = await loader.loadDshClientPlugin({
    id: 'dsh:inject-host',
    packageName: 'inject-host',
    url: '/api/inject/client.js',
    kind: 'dsh-client',
    dshInject: ['@deepseek-ai/dsh-client-ui-theme'],
  }, {})
  install(makeFakeCtx('inject-host'))
  assert.ok(captured, 'main plugin applied')
  assert.equal(typeof captured.engine.useTheme, 'function')
  assert.equal(typeof captured.engine.getTheme, 'function')
  assert.equal(captured.engine.getTheme().active.id, 'light')
  loader.dispose()
})

test('a sibling subpackage resolves its own client chunk and invalidates it with the owner', async () => {
  const { mod, sandbox } = loadBundleModule()
  let captured = null
  let chunkRuns = 0
  let engineRuns = 0
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-wallpaper-engine',
        chunk: 'client.render.js',
        factory: () => {
          chunkRuns += 1
          return { render: () => 'rendered' }
        },
      })
      sandbox.__ModuleLoader__.load({
        id: 'dsh-wallpaper-engine',
        factory: (require) => {
          engineRuns += 1
          const renderer = require('./client.render.js')
          return { apply() { captured = renderer } }
        },
      })
      sandbox.__ModuleLoader__.load({
        id: 'wallpaper',
        factory: (require) => {
          const engine = require('dsh-wallpaper-engine')
          return { apply() { engine.apply() } }
        },
      })
    },
  })
  const descriptor = { id: 'dsh:wallpaper', packageName: 'wallpaper', url: '/api/w/client.js', kind: 'dsh-client' }
  const install = await loader.loadDshClientPlugin(descriptor, {})
  install(makeFakeCtx('wallpaper'))
  assert.equal(captured.render(), 'rendered')
  assert.equal(chunkRuns, 1)
  assert.equal(engineRuns, 1)

  loader.invalidate('wallpaper')
  const installAgain = await loader.loadDshClientPlugin(descriptor, {})
  installAgain(makeFakeCtx('wallpaper'))
  assert.equal(captured.render(), 'rendered')
  assert.equal(chunkRuns, 2, 'invalidate evicts the sibling chunk factory too')
  assert.equal(engineRuns, 2)
  loader.dispose()
})

test("a sibling's package-local lazy chunk does not overwrite its sibling registrar", async () => {
  const { mod, sandbox } = loadBundleModule()
  const loads = []
  let sharedLib = null
  let beta = null
  const scriptLoader = async (url) => {
    loads.push(url)
    if (url === '/api/alpha/client.js') {
      sandbox.__ModuleLoader__.load({
        id: 'shared-lib',
        factory: (require) => ({ loadLazy: () => require.async('./client.lazy.js') }),
      })
      sandbox.__ModuleLoader__.load({
        id: 'alpha',
        factory: (require) => ({ apply() { sharedLib = require('shared-lib') } }),
      })
    } else if (url === '/api/alpha/client.lazy.js') {
      sandbox.__ModuleLoader__.load({
        id: 'shared-lib', chunk: 'client.lazy.js', factory: () => ({ lazy: true }),
      })
    } else if (url === '/api/beta/client.js') {
      sandbox.__ModuleLoader__.load({
        id: 'beta',
        factory: (require) => { beta = { loadShared: () => require.async('shared-lib') }; return { apply() {} } },
      })
    }
  }
  const loader = mod.createDshClientLoader({ targetGlobal: sandbox, scriptLoader })
  const alpha = {
    id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js',
    assetsBase: '/api/alpha/', kind: 'dsh-client',
  }
  const installAlpha = await loader.loadDshClientPlugin(alpha, {})
  installAlpha(makeFakeCtx('alpha'))
  const lazy = await sharedLib.loadLazy()
  assert.equal(lazy.lazy, true)
  const installBeta = await loader.loadDshClientPlugin({
    id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client',
  }, {})
  installBeta(makeFakeCtx('beta'))

  // invalidate evicts the owner and its sibling factories; the sibling registrar
  // must still point at the owner's bundle (not the chunk the sibling loaded).
  loader.invalidate('alpha')
  const entryLoadsBefore = loads.filter(url => url === '/api/alpha/client.js').length
  const lib = await beta.loadShared()
  assert.equal(typeof lib.loadLazy, 'function', 'the sibling is restored from the owner bundle')
  assert.equal(loads.filter(url => url === '/api/alpha/client.js').length, entryLoadsBefore + 1,
    'the owner bundle URL was replayed, not the chunk URL')
  assert.equal(loads.filter(url => url === '/api/alpha/client.lazy.js').length, 1,
    'the chunk URL was not used to restore the sibling entry')
  loader.dispose()
})

test('a lazy chunk loaded through another owner cannot hijack the sibling registrar', async () => {
  const { mod, sandbox } = loadBundleModule()
  const loads = []
  let sharedLib = null
  let beta = null
  let gamma = null
  const scriptLoader = async (url) => {
    loads.push(url)
    if (url === '/api/alpha/client.js' || url === '/api/alpha/client.v2.js') {
      sandbox.__ModuleLoader__.load({
        id: 'shared-lib',
        factory: (require) => ({ loadLazy: () => require.async('./client.lazy.js') }),
      })
      sandbox.__ModuleLoader__.load({
        id: 'alpha',
        factory: (require) => ({ apply() { sharedLib = require('shared-lib') } }),
      })
    } else if (url === '/api/alpha/client.lazy.js' || url === 'client.lazy.js') {
      sandbox.__ModuleLoader__.load({
        id: 'shared-lib', chunk: 'client.lazy.js', factory: () => ({ lazy: true }),
      })
    } else if (url === '/api/beta/client.js') {
      sandbox.__ModuleLoader__.load({
        id: 'beta',
        factory: (require) => { beta = { loadShared: () => require.async('shared-lib') }; return { apply() {} } },
      })
    } else if (url === '/api/gamma/client.js') {
      sandbox.__ModuleLoader__.load({
        id: 'gamma',
        factory: (require) => { gamma = { loadShared: () => require.async('shared-lib') }; return { apply() {} } },
      })
    }
  }
  const loader = mod.createDshClientLoader({ targetGlobal: sandbox, scriptLoader })
  const installAlpha = await loader.loadDshClientPlugin({
    id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js',
    assetsBase: '/api/alpha/', kind: 'dsh-client',
  }, {})
  installAlpha(makeFakeCtx('alpha'))
  const installBeta = await loader.loadDshClientPlugin({
    id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client',
  }, {})
  installBeta(makeFakeCtx('beta'))
  const installGamma = await loader.loadDshClientPlugin({
    id: 'dsh:gamma', packageName: 'gamma', url: '/api/gamma/client.js', kind: 'dsh-client',
  }, {})
  installGamma(makeFakeCtx('gamma'))

  // Beta's require.async materializes the shared sibling under beta's ownership and
  // its factory loads a package-local chunk while beta is the current owner.
  const fromBeta = await beta.loadShared()
  await fromBeta.loadLazy()
  assert.equal(loads.filter(url => url.endsWith('client.lazy.js')).length, 1)

  // forgetOwner(beta) must not drop alpha's still-mounted sibling registrar, and
  // setBundleUrl(alpha, v2) must still retarget it for the next replay.
  loader.forgetOwner('beta')
  loader.setBundleUrl('alpha', '/api/alpha/client.v2.js')
  loader.invalidate('alpha')
  const fromGamma = await gamma.loadShared()
  assert.equal(typeof fromGamma.loadLazy, 'function')
  assert.equal(loads.filter(url => url === '/api/alpha/client.v2.js').length, 1,
    'the replayed registrar URL is the owner bundle URL set through setBundleUrl')
  assert.equal(loads.filter(url => url.endsWith('client.lazy.js')).length, 1,
    'the chunk URL was never replayed as an entry bundle')
  loader.dispose()
})

test('syncExternalUiPlugins reloads a dsh-client plugin when its manifest dshInject changes', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  let factoryRuns = 0
  let injected = null
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'inject-late',
        factory: (require) => {
          factoryRuns += 1
          return {
            apply() {
              try { injected = require('@deepseek-ai/dsh-client-ui-theme') } catch { injected = null }
            },
          }
        },
      })
    },
  })
  let dshInject
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      uiPluginsDir: '/tmp/ui-plugins',
      plugins: [{
        id: 'dsh-inject-late',
        name: 'Inject Late',
        source: 'dsh-bundle',
        kind: 'dsh-client',
        packageName: 'inject-late',
        url: '/api/ui-plugins/files/inject-late/client.js',
        pages: [],
        inject: [],
        ...(dshInject === undefined ? {} : { dshInject }),
      }],
    }),
  })
  const settle = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(check(), 'the plugin did not reach the expected state')
  }

  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await settle(() => factoryRuns === 1 && runtime.getSnapshot().find(p => p.id === 'dsh-inject-late')?.status === 'active')
  assert.equal(injected, null, 'without a dshInject declaration the theme module is not available')

  dshInject = ['@deepseek-ai/dsh-client-ui-theme']
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await settle(() => factoryRuns === 2 && typeof injected?.useTheme === 'function')
  assert.equal(factoryRuns, 2, 'the changed dshInject re-materializes the plugin')
  assert.equal(typeof injected?.useTheme, 'function')

  mod.resetExternalUiPluginsForTest()
  dshLoader.dispose()
})

test('setFontSize rejects inherited prototype keys as unknown font roles without changing state', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  for (const [role, px] of [['constructor', -5], ['toString', 16], ['__proto__', 16]]) {
    assert.throws(() => bridge.service.setFontSize(role, px), /unknown font role/)
  }
  const fontSizes = bridge.service.getTheme().fontSizes
  assert.equal(fontSizes.text, 14)
  assert.equal(fontSizes.code, 11)
  assert.equal(fontSizes.terminal, 13)
  assert.deepEqual(Object.keys(fontSizes).sort(), ['code', 'terminal', 'text'])
  bridge.dispose()
})

test('register rejects non-string, empty and control-character theme token values before changing state', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('token-value')
  const before = bridge.service.getTheme().themes.map(theme => theme.id)
  const cases = [
    [{}, 'must be a string'],
    [undefined, 'must be a string'],
    [1n, 'must be a string'],
    ['', 'must not be empty'],
    ['   ', 'must not be empty'],
    ['x\u0000y', 'must not contain control characters'],
  ]
  for (const [value, message] of cases) {
    assert.throws(
      () => scope.register({ id: 'bad-value', colorScheme: 'light', tokens: { '--dsw-bad-value': value } }),
      (error) => error?.name === 'TypeError' && error.message.includes(message),
    )
  }
  assert.deepEqual(bridge.service.getTheme().themes.map(theme => theme.id), before)
  const dispose = scope.register({ id: 'good-value', colorScheme: 'light', tokens: { '--dsw-good-value': '#fff' } })
  assert.ok(bridge.service.getTheme().themes.some(theme => theme.id === 'good-value'))
  dispose()
  bridge.dispose()
})

test('overrideTokens rejects empty, whitespace-only and control-character theme token values before changing state', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('token-value')
  const before = bridge.service.getTheme()
  const cases = [
    ['', 'must not be empty'],
    ['   ', 'must not be empty'],
    ['x\u0000y', 'must not contain control characters'],
    ['x\u007fy', 'must not contain control characters'],
  ]
  for (const [value, message] of cases) {
    for (const side of ['light', 'dark']) {
      const pair = side === 'light' ? { light: value, dark: '#000' } : { light: '#fff', dark: value }
      assert.throws(
        () => scope.overrideTokens('bad-override', { '--dsw-bad-value': pair }),
        (error) => error?.name === 'TypeError' && error.message.includes(message),
      )
    }
  }
  assert.equal(bridge.service.getTheme(), before, 'a rejected override leaves the theme snapshot untouched')
  const dispose = scope.overrideTokens('good-override', { '--dsw-good-value': { light: 'rgb(1, 2, 3)', dark: 'var(--dsw-good)' } })
  const after = bridge.service.getTheme()
  assert.notEqual(after, before)
  assert.equal(after.active.tokens['--dsw-good-value'], 'rgb(1, 2, 3)', 'CSS values with spaces stay allowed')
  assert.throws(
    () => scope.overrideTokens('good-override', { '--dsw-good-value': { light: '', dark: '#000' } }),
    (error) => error?.name === 'TypeError' && error.message.includes('must not be empty'),
  )
  assert.equal(bridge.service.getTheme(), after, 'a rejected replacement keeps the previous override')
  dispose()
  bridge.dispose()
})

test('createDshBotCall classifies HTTP, invalid JSON, malformed envelope and gateway failures by delivery phase', async () => {
  const { mod } = loadBundleModule()
  const expectReject = async (response, check) => {
    const call = mod.createDshBotCall(async () => response)
    await assert.rejects(() => call.call('probe', {}), (error) => { check(error); return true })
  }

  mod.clearClientErrors()
  await expectReject({ ok: false, status: 503 }, (error) => {
    assert.equal(error.code, 'HTTP_503')
    assert.equal(error.status, 503)
    assert.equal(error.transport, true)
    assert.equal(error.phase, 'delivered-unknown')
  })
  assert.ok(mod.clientErrors().some(entry => entry.code === 'HTTP_503'))

  mod.clearClientErrors()
  await expectReject({ ok: false, status: 404 }, (error) => {
    assert.equal(error.code, 'HTTP_404')
    assert.equal(error.status, 404)
    assert.equal(error.transport, false)
    assert.equal(error.phase, 'not-delivered')
  })

  mod.clearClientErrors()
  await expectReject({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json') } }, (error) => {
    assert.equal(error.code, 'NETWORK')
    assert.equal(error.transport, true)
    assert.equal(error.phase, 'delivered-unknown')
    assert.match(error.message, /invalid JSON/)
  })
  assert.ok(mod.clientErrors().some(entry => entry.code === 'NETWORK'))

  for (const payload of [null, { ok: false }, { ok: false, error: {} }, { ok: false, error: 'nope' }, { ok: false, error: { code: '' } }]) {
    mod.clearClientErrors()
    await expectReject({ ok: true, status: 200, json: async () => payload }, (error) => {
      assert.equal(error.code, 'NETWORK')
      assert.equal(error.transport, true)
      assert.equal(error.phase, 'delivered-unknown')
      assert.match(error.message, /invalid response/)
    })
    assert.equal(mod.clientErrors().length, 1)
  }

  mod.clearClientErrors()
  await expectReject({ ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/refused', message: 'no thanks' } }) }, (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.equal(error.message, 'no thanks')
    assert.equal(error.phase, 'not-delivered')
    assert.equal(error.transport, undefined)
  })
  assert.equal(mod.clientErrors().length, 0, 'a structured refusal is not noted as a client error')

  mod.clearClientErrors()
  await expectReject({ ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'gateway/timeout', message: 'gateway timed out' } }) }, (error) => {
    assert.equal(error.code, 'gateway/timeout')
    assert.equal(error.transport, true)
    assert.equal(error.phase, 'delivered-unknown')
  })
  assert.equal(mod.clientErrors().length, 1)
})

test('createDshBotCall classifies a rejected fetch as a NETWORK transport failure and notes it', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.clearClientErrors()
  const cause = new TypeError('Failed to fetch')
  const call = mod.createDshBotCall(async () => { throw cause })
  await assert.rejects(() => call.call('probe', {}), (error) => {
    assert.equal(error.code, 'NETWORK')
    assert.equal(error.transport, true)
    assert.equal(error.phase, 'delivered-unknown')
    assert.equal(error.cause, cause)
    assert.match(error.message, /dsh-bridge: host request "probe" failed: network error: Failed to fetch/)
    return true
  })
  const noted = mod.clientErrors()
  assert.equal(noted.length, 1)
  assert.equal(noted[0].code, 'NETWORK')
  assert.match(noted[0].text, /probe: dsh-bridge: host request "probe" failed/)

  // A request that never left while navigator.onLine is false is not-delivered.
  sandbox.navigator.onLine = false
  try {
    const offlineCall = mod.createDshBotCall(async () => { throw new TypeError('Failed to fetch') })
    await assert.rejects(() => offlineCall.call('probe', {}), (error) => {
      assert.equal(error.code, 'NETWORK')
      assert.equal(error.phase, 'not-delivered')
      return true
    })
  } finally {
    delete sandbox.navigator.onLine
  }
})

test('createDshBotCall rethrows AbortError unchanged without noting it', async () => {
  const { mod } = loadBundleModule()
  mod.clearClientErrors()
  const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
  const call = mod.createDshBotCall(async () => { throw abort })
  await assert.rejects(() => call.call('probe', {}), (error) => error === abort)
  assert.equal(mod.clientErrors().length, 0)

  const call2 = mod.createDshBotCall(async () => ({ ok: true, status: 200, json: async () => { throw abort } }))
  await assert.rejects(() => call2.call('probe', {}), (error) => error === abort)
  assert.equal(mod.clientErrors().length, 0)
})

test('agents and subagents list/get call sites classify a rejected fetch as a NETWORK failure', async () => {
  const { mod, sandbox } = loadBundleModule()
  let capturedCtx = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    fetchImpl: async () => { throw new TypeError('Failed to fetch') },
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({ id: 'agent-offline', factory: () => ({ apply(ctx) { capturedCtx = ctx } }) })
    },
  })
  const install = await loader.loadDshClientPlugin({ id: 'dsh:agent-offline', packageName: 'agent-offline', url: '/api/a/client.js', kind: 'dsh-client' }, {})
  install(makeFakeCtx('agent-offline'))
  const check = (error) => {
    assert.equal(error.code, 'NETWORK')
    assert.equal(error.transport, true)
    assert.equal(error.phase, 'delivered-unknown')
    assert.match(error.message, /session-subagents/)
    return true
  }
  mod.clearClientErrors()
  await assert.rejects(() => capturedCtx.get('agents').list({ sessionId: 's1' }), check)
  assert.equal(mod.clientErrors().length, 1)
  mod.clearClientErrors()
  await assert.rejects(() => capturedCtx.get('subagents').list({ sessionId: 's1' }), check)
  assert.equal(mod.clientErrors().length, 1)
  mod.clearClientErrors()
  await assert.rejects(() => capturedCtx.get('agents').get('agent-1', { sessionId: 's1' }), check)
  assert.equal(mod.clientErrors().length, 1)
  loader.dispose()
})

test('createDshBotCall treats bot/session-corrupt as a refusal (not-delivered, not noted)', async () => {
  const { mod } = loadBundleModule()
  mod.clearClientErrors()
  const call = mod.createDshBotCall(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: false, error: { code: 'bot/session-corrupt', message: 'the Classic session state is corrupt' } }),
  }))
  await assert.rejects(() => call.call('probe', {}), (error) => {
    assert.equal(error.code, 'bot/session-corrupt')
    assert.equal(error.phase, 'not-delivered')
    assert.equal(error.transport, undefined)
    return true
  })
  assert.equal(mod.clientErrors().length, 0)
})

test('ctx.inject gives callbacks a scope with agents and subagents and keeps existing properties', async () => {
  const { mod, sandbox } = loadBundleModule()
  let capturedCtx = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, value: { sessionId: 's1', descendants: [{ id: 'agent-1' }] } }),
    }),
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({ id: 'inject-agents', factory: () => ({ apply(ctx) { capturedCtx = ctx } }) })
    },
  })
  const install = await loader.loadDshClientPlugin({ id: 'dsh:inject-agents', packageName: 'inject-agents', url: '/api/i/client.js', kind: 'dsh-client' }, {})
  install(makeFakeCtx('inject-agents'))

  let scope = null
  const handle = capturedCtx.inject(['agents'], (c) => { scope = c })
  assert.equal(scope.agents, capturedCtx.get('agents'))
  assert.equal(scope.subagents, capturedCtx.get('subagents'))
  assert.equal(scope.theme, capturedCtx.theme)
  assert.equal(scope.locale, capturedCtx.locale)
  assert.equal(typeof scope.agents.list, 'function')
  const value = await scope.agents.list({ sessionId: 's1' })
  assert.equal(value.descendants[0].id, 'agent-1')

  let subScope = null
  capturedCtx.inject(['subagents'], (c) => { subScope = c })
  assert.equal(typeof subScope.subagents.list, 'function')
  const subValue = await subScope.subagents.list({ sessionId: 's1' })
  assert.equal(subValue.descendants[0].id, 'agent-1')

  let unknownScope = null
  capturedCtx.inject(['not-a-real-dsh-service'], (c) => { unknownScope = c })
  assert.equal(unknownScope.theme, capturedCtx.theme, 'dependency names are informational; the whole scope is passed')
  handle.dispose()
  loader.dispose()
})

test('two owners sharing a sibling keep its factory after one invalidate until the last owner is invalidated', async () => {
  const { mod, sandbox } = loadBundleModule()
  let engineRuns = 0
  let chunkRuns = 0
  const captured = {}
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('alpha')) {
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', chunk: 'client.render.js', factory: () => { chunkRuns += 1; return { render: () => 'rendered' } } })
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: (require) => { engineRuns += 1; const renderChunk = require('./client.render.js'); return { render: () => renderChunk.render() } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => { const engine = require('dsh-shared-engine'); return { apply() { captured.alpha = engine } } } })
      }
      if (url.includes('beta')) {
        sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { const engine = require('dsh-shared-engine'); return { apply() { captured.beta = engine } } } })
      }
      if (url.includes('gamma')) {
        sandbox.__ModuleLoader__.load({ id: 'gamma', factory: (require) => { const engine = require('dsh-shared-engine'); return { apply() { captured.gamma = engine } } } })
      }
      if (url.includes('delta')) {
        sandbox.__ModuleLoader__.load({ id: 'delta', factory: (require) => { const engine = require('dsh-shared-engine'); return { apply() { captured.delta = engine } } } })
      }
    },
  })
  const installAlpha = await loader.loadDshClientPlugin({ id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }, {})
  installAlpha(makeFakeCtx('alpha'))
  assert.equal(engineRuns, 1)
  assert.equal(chunkRuns, 1)
  assert.equal(captured.alpha.render(), 'rendered')

  const installBeta = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  installBeta(makeFakeCtx('beta'))
  assert.equal(engineRuns, 2)
  assert.equal(chunkRuns, 2)
  assert.equal(captured.beta.render(), 'rendered')

  loader.invalidate('alpha')
  const installGamma = await loader.loadDshClientPlugin({ id: 'dsh:gamma', packageName: 'gamma', url: '/api/gamma/client.js', kind: 'dsh-client' }, {})
  installGamma(makeFakeCtx('gamma'))
  assert.equal(captured.gamma.render(), 'rendered', 'a shared sibling factory survives one owner invalidate while another owner still references it')
  assert.equal(engineRuns, 3)
  assert.equal(chunkRuns, 3)

  loader.invalidate('beta')
  loader.invalidate('gamma')
  await assert.rejects(
    async () => {
      const installDelta = await loader.loadDshClientPlugin({ id: 'dsh:delta', packageName: 'delta', url: '/api/delta/client.js', kind: 'dsh-client' }, {})
      installDelta(makeFakeCtx('delta'))
    },
    /dsh-shared-engine/,
  )
  loader.dispose()
})

test('require.async re-loads the owner bundle when another owner invalidated a shared sibling factory', async () => {
  const { mod, sandbox } = loadBundleModule()
  let engineRuns = 0
  let chunkRuns = 0
  let alphaRuns = 0
  let beta = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('alpha')) {
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', chunk: 'client.render.js', factory: () => { chunkRuns += 1; return { render: () => 'rendered' } } })
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: (require) => { engineRuns += 1; const renderChunk = require('./client.render.js'); return { render: () => renderChunk.render() } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => { alphaRuns += 1; return { apply() { require('dsh-shared-engine') } } } })
      }
      if (url.includes('beta')) {
        sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { beta = { loadShared: () => require.async('dsh-shared-engine') }; return { apply() {} } } })
      }
    },
  })
  const installAlpha = await loader.loadDshClientPlugin({ id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }, {})
  installAlpha(makeFakeCtx('alpha'))
  assert.equal(engineRuns, 1)
  assert.equal(chunkRuns, 1)

  const installBeta = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  installBeta(makeFakeCtx('beta'))
  assert.equal(engineRuns, 1, 'beta never required the sibling synchronously (its sibling cache is cold)')

  loader.invalidate('alpha')
  const engine = await beta.loadShared()
  assert.equal(engine.render(), 'rendered')
  assert.equal(engineRuns, 2, 'require.async re-ran the bundle that registered the evicted sibling')
  assert.equal(chunkRuns, 2)
  assert.equal(alphaRuns, 1, 'replaying the alpha bundle for the sibling does not resurrect its invalidated main module')
  loader.dispose()
})

test('invalidate during an in-flight script load drops the stale registration', async () => {
  const { mod, sandbox } = loadBundleModule()
  let release
  let loads = 0
  const applied = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      loads += 1
      if (loads === 1) {
        await new Promise((resolve) => { release = resolve })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push('old') } }) })
        return
      }
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push('new') } }) })
    },
  })
  const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const stale = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !release; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(release, 'the script load started')
  loader.invalidate('alpha')
  release()
  await assert.rejects(stale, /invalidated while loading/)

  const install = await loader.loadDshClientPlugin(descriptor, {})
  assert.equal(loads, 2, 'the dropped stale registration did not let the next load skip its script')
  install(makeFakeCtx('alpha'))
  assert.deepEqual(applied, ['new'])
  loader.dispose()
})

test('a stale script load cannot overwrite the factory registered by a newer load', async () => {
  const { mod, sandbox } = loadBundleModule()
  let release
  let loads = 0
  const applied = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      loads += 1
      if (loads === 1) {
        await new Promise((resolve) => { release = resolve })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push('old') } }) })
        return
      }
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push('new') } }) })
    },
  })
  const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const stale = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !release; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(release, 'the script load started')
  loader.invalidate('alpha')

  const install = await loader.loadDshClientPlugin(descriptor, {})
  assert.equal(loads, 2)
  install(makeFakeCtx('alpha'))
  assert.deepEqual(applied, ['new'])

  release()
  await assert.rejects(stale, /invalidated while loading/)
  install(makeFakeCtx('alpha'))
  assert.deepEqual(applied, ['new', 'new'], 'the stale bundle did not overwrite the newer factory')
  loader.dispose()
})

test('an older in-flight load released together with a newer load cannot overwrite the newer factory', async () => {
  const { mod, sandbox } = loadBundleModule()
  const releases = []
  let loads = 0
  const applied = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      loads += 1
      const current = loads
      await new Promise((resolve) => { releases[current] = resolve })
      sandbox.__ModuleLoader__.load({
        id: 'alpha',
        factory: () => ({ apply() { applied.push(current === 1 ? 'old' : 'new') } }),
      })
    },
  })
  const first = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js?v=0', kind: 'dsh-client' }
  const second = { ...first, url: '/api/alpha/client.js?v=1' }
  const stale = loader.loadDshClientPlugin(first, {})
  for (let i = 0; i < 100 && !releases[1]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[1], 'the first script load started')
  loader.invalidate('alpha')
  const install = loader.loadDshClientPlugin(second, {})
  for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[2], 'the newer script load started while the stale one was still in flight')
  // Release the newer script first, then the stale one, in the same tick.
  releases[2]()
  releases[1]()
  await assert.rejects(stale, /invalidated while loading/)
  const installFn = await install
  installFn(makeFakeCtx('alpha'))
  assert.equal(loads, 2)
  assert.deepEqual(applied, ['new'])
  loader.dispose()
})

test('concurrent loads attribute a shared sibling registrar to the owner whose bundle registered it', async () => {
  const { mod, sandbox } = loadBundleModule()
  let loads = 0
  let engineRuns = 0
  let alphaRuns = 0
  const gates = []
  let betaApi = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      loads += 1
      const current = loads
      if (current <= 2) await new Promise((resolve) => { gates[current] = resolve })
      if (url.includes('alpha')) {
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: () => { engineRuns += 1; return { render: () => 'rendered' } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => { alphaRuns += 1; return { apply() { require('dsh-shared-engine') } } } })
      }
      if (url.includes('beta')) {
        sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { betaApi = { loadShared: () => require.async('dsh-shared-engine') }; return { apply() {} } } })
      }
    },
  })
  const alphaLoad = loader.loadDshClientPlugin({ id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }, {})
  const betaLoad = loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  for (let i = 0; i < 100 && (!gates[1] || !gates[2]); i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(gates[1] && gates[2], 'both concurrent script loads started')
  gates[2]()
  gates[1]()
  const installAlpha = await alphaLoad
  const installBeta = await betaLoad
  installAlpha(makeFakeCtx('alpha'))
  installBeta(makeFakeCtx('beta'))
  assert.equal(loads, 2)
  assert.equal(engineRuns, 1)
  assert.equal(alphaRuns, 1)

  loader.invalidate('alpha')
  const engine = await betaApi.loadShared()
  assert.equal(engine.render(), 'rendered')
  assert.equal(loads, 3, 'only the bundle that registered the sibling was replayed')
  assert.equal(engineRuns, 2)
  loader.dispose()
})

test('syncExternalUiPlugins ignores a dshExternal-only manifest change', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  let factoryRuns = 0
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({ id: 'external-late', factory: () => { factoryRuns += 1; return { apply() {} } } })
    },
  })
  let dshExternal
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      uiPluginsDir: '/tmp/ui-plugins',
      plugins: [{
        id: 'dsh-external-late',
        name: 'External Late',
        source: 'dsh-bundle',
        kind: 'dsh-client',
        packageName: 'external-late',
        url: '/api/ui-plugins/files/external-late/client.js',
        pages: [],
        inject: [],
        ...(dshExternal === undefined ? {} : { dshExternal }),
      }],
    }),
  })
  const settle = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(check(), 'the plugin did not reach the expected state')
  }

  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await settle(() => factoryRuns === 1 && runtime.getSnapshot().find(p => p.id === 'dsh-external-late')?.status === 'active')

  dshExternal = ['@deepseek-ai/dsh-client-ui-theme']
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(factoryRuns, 1, 'a dshExternal-only manifest change is not a descriptor change')

  mod.resetExternalUiPluginsForTest()
  dshLoader.dispose()
})

test('theme token override layers are namespaced per owner so a shared source id cannot evict another plugin', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const alpha = bridge.scope('alpha')
  const beta = bridge.scope('beta')
  alpha.overrideTokens('mine', { '--dsw-alias-bg-base': { light: '#111', dark: '#222' } })
  beta.overrideTokens('mine', { '--dsw-alias-bg-base': { light: '#333', dark: '#444' } })
  assert.equal(bridge.service.getTheme().active.tokens['--dsw-alias-bg-base'], '#333', 'the later layer wins the composite')

  bridge.releaseOwner('beta')
  assert.equal(bridge.service.getTheme().active.tokens['--dsw-alias-bg-base'], '#111', 'releasing beta does not drop alpha layer with the same source id')

  const replaceAlpha = alpha.overrideTokens('mine', { '--dsw-alias-bg-base': { light: '#555', dark: '#666' } })
  assert.equal(bridge.service.getTheme().active.tokens['--dsw-alias-bg-base'], '#555')
  const disposeAlpha = alpha.overrideTokens('mine', { '--dsw-alias-bg-base': { light: '#777', dark: '#888' } })
  replaceAlpha()
  assert.equal(bridge.service.getTheme().active.tokens['--dsw-alias-bg-base'], '#777', 'an old disposer does not remove the newer layer from the same owner and source')
  disposeAlpha()
  assert.equal(bridge.service.getTheme().active.tokens['--dsw-alias-bg-base'], undefined, 'disposing the last alpha layer restores the baseline')
  bridge.dispose()
})

test('theme snapshots freeze the nested font size and font family maps', () => {
  const { mod } = loadBundleModule()
  const bridge = mod.createThemeBridge(null)
  const scope = bridge.scope('frozen-fonts')
  const snapshot = bridge.service.getTheme()
  assert.equal(Object.isFrozen(snapshot.fontSizes), true)
  assert.equal(Object.isFrozen(snapshot.fontFamilies), true)
  const before = snapshot.fontFamilies.text
  assert.throws(() => { snapshot.fontFamilies.text = 'Comic Sans' }, TypeError)
  assert.equal(snapshot.fontFamilies.text, before)
  assert.throws(() => { snapshot.fontSizes.text = 99 }, TypeError)

  scope.setFontFamily('text', 'Inter')
  const next = bridge.service.getTheme()
  assert.notEqual(next, snapshot)
  assert.equal(Object.isFrozen(next.fontFamilies), true)
  assert.equal(Object.isFrozen(next.fontSizes), true)
  assert.equal(next.fontFamilies.text, '"Inter"')
  bridge.dispose()
})

test('browser load context attributes same-URL script elements to their own load context', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  fakeDoc.baseURI = 'http://127.0.0.1:1234/'
  const releases = []
  let loads = 0
  const applied = []
  const scriptLoader = async (url, context) => {
    const current = ++loads
    await new Promise((resolve) => { releases[current] = resolve })
    fakeDoc.currentScript = { src: new URL(url, fakeDoc.baseURI).href, [SCRIPT_LOAD_CONTEXT_SYM]: context }
    try {
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push(current === 1 ? 'old' : 'new') } }) })
    } finally {
      fakeDoc.currentScript = null
    }
  }
  const loader = createBrowserLoaderWithoutAls(mod, sandbox, scriptLoader)
  const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const stale = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[1]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[1], 'the first script load started')
  loader.invalidate('alpha')
  const fresh = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[2], 'the newer script load started while the old one was still in flight')

  releases[2]()
  const install = await fresh
  install(makeFakeCtx('alpha'))
  assert.deepEqual(applied, ['new'], 'the new generation registration came from its own script element')

  releases[1]()
  await assert.rejects(stale, /invalidated while loading/)
  assert.deepEqual(applied, ['new'], 'the stale generation registration was still rejected')
  loader.dispose()
})

test('browser load context rejects a stale script element bound to its old load while the new generation is in flight', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  fakeDoc.baseURI = 'http://127.0.0.1:1234/'
  const releases = []
  let loads = 0
  const applied = []
  const scriptLoader = async (url, context) => {
    const current = ++loads
    await new Promise((resolve) => { releases[current] = resolve })
    fakeDoc.currentScript = { src: new URL(url, fakeDoc.baseURI).href, [SCRIPT_LOAD_CONTEXT_SYM]: context }
    try {
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push(current === 1 ? 'old' : 'new') } }) })
    } finally {
      fakeDoc.currentScript = null
    }
  }
  const loader = createBrowserLoaderWithoutAls(mod, sandbox, scriptLoader)
  const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const stale = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[1]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[1], 'the first script load started')
  loader.invalidate('alpha')
  const fresh = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[2], 'the newer script load is in flight')

  releases[1]()
  await assert.rejects(stale, /invalidated while loading/)
  assert.deepEqual(applied, [])
  let probeSettled = false
  const probe = loader.loadDshClientPlugin(descriptor, {})
  probe.then(() => { probeSettled = true }, () => { probeSettled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(probeSettled, false, 'the stale script did not write a factory for the owner')

  releases[2]()
  const install = await fresh
  install(makeFakeCtx('alpha'))
  assert.deepEqual(applied, ['new'])
  await probe
  loader.dispose()
})

test('browser load context keeps the new generation when same-tick script releases arrive in either order', async () => {
  for (const firstRelease of ['new', 'old']) {
    const { mod, sandbox, fakeDoc } = loadBundleModule()
    fakeDoc.baseURI = 'http://127.0.0.1:1234/'
    const releases = []
    let loads = 0
    const applied = []
    const scriptLoader = async (url, context) => {
      const current = ++loads
      await new Promise((resolve) => { releases[current] = resolve })
      fakeDoc.currentScript = { src: new URL(url, fakeDoc.baseURI).href, [SCRIPT_LOAD_CONTEXT_SYM]: context }
      try {
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push(current === 1 ? 'old' : 'new') } }) })
      } finally {
        fakeDoc.currentScript = null
      }
    }
    const loader = createBrowserLoaderWithoutAls(mod, sandbox, scriptLoader)
    const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
    const stale = loader.loadDshClientPlugin(descriptor, {})
    for (let i = 0; i < 100 && !releases[1]; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.ok(releases[1], 'the first script load started')
    loader.invalidate('alpha')
    const fresh = loader.loadDshClientPlugin(descriptor, {})
    for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.ok(releases[2], 'the newer script load started while the old one was still in flight')

    if (firstRelease === 'new') {
      releases[2]()
      releases[1]()
    } else {
      releases[1]()
      releases[2]()
    }
    const [install] = await Promise.all([fresh, assert.rejects(stale, /invalidated while loading/)])
    install(makeFakeCtx('alpha'))
    assert.deepEqual(applied, ['new'], `${firstRelease} first: only the new generation applies`)
    loader.dispose()
  }
})

test('browser load context refuses an unbound same-URL currentScript instead of guessing a generation', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  fakeDoc.baseURI = 'http://127.0.0.1:1234/'
  const releases = []
  let loads = 0
  const applied = []
  const scriptLoader = async (url) => {
    const current = ++loads
    await new Promise((resolve) => { releases[current] = resolve })
    fakeDoc.currentScript = { src: new URL(url, fakeDoc.baseURI).href }
    try {
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push('registered') } }) })
    } finally {
      fakeDoc.currentScript = null
    }
  }
  const loader = createBrowserLoaderWithoutAls(mod, sandbox, scriptLoader)
  const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const stale = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[1]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[1], 'the first script load started')
  loader.invalidate('alpha')
  const fresh = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[2], 'the newer script load started while the old one was still in flight')

  releases[2]()
  await assert.rejects(fresh, /loaded without registering "alpha"/)
  assert.deepEqual(applied, [])
  releases[1]()
  await assert.rejects(stale, /invalidated while loading/)
  loader.dispose()
})

test('browser load context accepts an unbound currentScript that matches exactly one pending load', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  fakeDoc.baseURI = 'http://127.0.0.1:1234/'
  const releases = []
  let loads = 0
  const applied = []
  const scriptLoader = async (url) => {
    const current = ++loads
    await new Promise((resolve) => { releases[current] = resolve })
    fakeDoc.currentScript = { src: new URL(url, fakeDoc.baseURI).href }
    try {
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() { applied.push(url.includes('second') ? 'second' : 'first') } }) })
    } finally {
      fakeDoc.currentScript = null
    }
  }
  const loader = createBrowserLoaderWithoutAls(mod, sandbox, scriptLoader)
  const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const first = loader.loadDshClientPlugin(descriptor, { url: '/api/alpha/client.js?first' })
  for (let i = 0; i < 100 && !releases[1]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[1], 'the first script load started')
  const second = loader.loadDshClientPlugin(descriptor, { url: '/api/alpha/client.js?second' })
  for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[2], 'the second script load started while the first one was still in flight')

  releases[2]()
  const install = await second
  install(makeFakeCtx('alpha'))
  assert.deepEqual(applied, ['second'])
  releases[1]()
  await first
  loader.dispose()
})

test('browser load context rejects an ambiguous registration when document.currentScript is unavailable', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  fakeDoc.baseURI = 'http://127.0.0.1:1234/'
  fakeDoc.currentScript = null
  const releases = []
  let loads = 0
  let loader = null
  const scriptLoader = async () => {
    loads += 1
    await new Promise((resolve) => { releases[loads] = resolve })
    sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() {} }) })
  }
  const savedProcess = sandbox.process
  sandbox.process = undefined
  try {
    loader = mod.createDshClientLoader({ targetGlobal: sandbox, scriptLoader })
  } finally {
    sandbox.process = savedProcess
  }
  const descriptor = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const stale = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[1]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[1], 'the first script load started')
  loader.invalidate('alpha')
  const fresh = loader.loadDshClientPlugin(descriptor, {})
  for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[2], 'the newer script load started while the old one was still in flight')

  releases[2]()
  await assert.rejects(fresh, /loaded without registering "alpha"/)
  releases[1]()
  await assert.rejects(stale, /invalidated while loading/)
  loader.dispose()
})

test('require.async reloads a sibling registrar through the owner bundle URL that is current after invalidate', async () => {
  const { mod, sandbox } = loadBundleModule()
  let gate
  const loads = []
  let beta = null
  let engineRuns = 0
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      loads.push(url)
      if (url === '/api/alpha/client.js') {
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: () => { engineRuns += 1; return { render: () => 'v1' } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() {} }) })
        return
      }
      if (url === '/api/alpha/client.js?v=1') {
        await new Promise((resolve) => { gate = resolve })
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: () => { engineRuns += 1; return { render: () => 'v2' } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() {} }) })
        return
      }
      if (url === '/api/beta/client.js') {
        sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { beta = { loadShared: () => require.async('dsh-shared-engine') }; return { apply() {} } } })
      }
    },
  })
  const alpha = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const installAlpha = await loader.loadDshClientPlugin(alpha, {})
  installAlpha(makeFakeCtx('alpha'))
  const installBeta = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  installBeta(makeFakeCtx('beta'))

  loader.invalidate('alpha')
  const reloading = loader.loadDshClientPlugin({ ...alpha, url: '/api/alpha/client.js?v=1' }, {})
  for (let i = 0; i < 100 && !gate; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(gate, 'the new-URL reload reached the script loader')
  const shared = beta.loadShared()
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(loads.filter(url => url === '/api/beta/client.js').length, 1, 'require.async did not replay the beta bundle')
  assert.equal(loads.filter(url => url === '/api/alpha/client.js').length, 1, 'the stale registrar URL was not loaded again')

  gate()
  const engine = await shared
  const installReload = await reloading
  assert.equal(engine.render(), 'v2')
  assert.equal(loads.filter(url => url === '/api/alpha/client.js?v=1').length, 1)
  assert.equal(engineRuns, 1)
  installReload(makeFakeCtx('alpha'))
  loader.dispose()
})

test("require.async of a sibling owned by another plugin does not re-run the caller's bundle", async () => {
  const { mod, sandbox } = loadBundleModule()
  let betaRuns = 0
  let betaLoads = 0
  let engineRuns = 0
  let beta = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('/api/alpha/')) {
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: () => { engineRuns += 1; return { render: () => 'rendered' } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() {} }) })
      } else if (url.includes('/api/beta/')) {
        betaLoads += 1
        sandbox.__ModuleLoader__.load({
          id: 'beta',
          factory: (require) => { betaRuns += 1; beta = { loadShared: () => require.async('dsh-shared-engine') }; return { apply() {} } },
        })
      }
    },
  })
  await loader.loadDshClientPlugin({ id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }, {})
  const installBeta = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  installBeta(makeFakeCtx('beta'))
  assert.equal(betaRuns, 1)

  loader.invalidate('alpha')
  const engine = await beta.loadShared()
  assert.equal(engine.render(), 'rendered')
  assert.equal(betaLoads, 1, "the caller's bundle script was not reloaded to restore another owner's sibling")
  assert.equal(betaRuns, 1, "the caller's bundle factory was not re-run")
  assert.equal(engineRuns, 1)
  loader.dispose()
})

test('a sibling recovery in flight stops when the calling owner is invalidated', async () => {
  const { mod, sandbox } = loadBundleModule()
  let release = null
  let gateArmed = false
  const loads = []
  let beta = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      loads.push(url)
      if (url.includes('/api/alpha/')) {
        if (gateArmed) await new Promise(resolve => { release = resolve })
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: () => ({ render: () => 'rendered' }) })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() {} }) })
      } else if (url.includes('/api/beta/')) {
        sandbox.__ModuleLoader__.load({
          id: 'beta',
          factory: (require) => { beta = { loadShared: () => require.async('dsh-shared-engine') }; return { apply() {} } },
        })
      }
    },
  })
  await loader.loadDshClientPlugin({ id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }, {})
  const installBeta = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  installBeta(makeFakeCtx('beta'))

  loader.invalidate('alpha')
  gateArmed = true
  const loadsBefore = loads.length
  const pending = beta.loadShared()
  for (let i = 0; i < 100 && !release; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(release, 'the sibling recovery load is in flight')
  loader.invalidate('beta')
  release()
  await assert.rejects(pending, /not available/)
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(loads.length, loadsBefore + 1, 'no further bundle load is started after the calling owner was invalidated')
  loader.dispose()
})

test('a restricted sibling recovery load in flight does not block a normal load of the same bundle URL', async () => {
  const { mod, sandbox } = loadBundleModule()
  const releases = []
  let alphaLoads = 0
  let betaApi = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('/api/alpha/client.js')) {
        alphaLoads += 1
        const current = alphaLoads
        if (current >= 2) await new Promise((resolve) => { releases[current] = resolve })
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: () => ({ render: () => 'rendered' }) })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => ({ apply() { require('dsh-shared-engine') } }) })
        return
      }
      if (url.includes('/api/beta/client.js')) {
        sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { betaApi = { loadShared: () => require.async('dsh-shared-engine') }; return { apply() {} } } })
      }
    },
  })
  const alpha = { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }
  const installAlpha = await loader.loadDshClientPlugin(alpha, {})
  installAlpha(makeFakeCtx('alpha'))
  const installBeta = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  installBeta(makeFakeCtx('beta'))
  loader.invalidate('alpha')

  const shared = betaApi.loadShared()
  for (let i = 0; i < 100 && !releases[2]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[2], 'the restricted recovery load started')
  assert.equal(alphaLoads, 2)
  const normal = loader.loadDshClientPlugin(alpha, {})
  for (let i = 0; i < 100 && !releases[3]; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(releases[3], 'the normal load started its own script load instead of reusing the restricted pending one')
  assert.equal(alphaLoads, 3)

  releases[3]()
  const installNormal = await normal
  releases[2]()
  const engine = await shared
  assert.equal(engine.render(), 'rendered')
  installNormal(makeFakeCtx('alpha'))
  loader.dispose()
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

test('unattributed seed replay survives invalidation of the in-flight load context', async () => {
  const { mod, sandbox } = loadBundleModule()
  let seedRegister = null
  let enteredResolve = null
  let releaseGate = null
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  let got = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-slots': async ({ register }) => {
        seedRegister = register
        return { useSlot: () => {} }
      },
      '@deepseek-ai/dsh-client-ui-primitives': async () => ({ Button: () => null }),
    },
    scriptLoader: async (url) => {
      if (url === '/api/alpha/client.js') {
        enteredResolve()
        await new Promise((resolve) => { releaseGate = resolve })
        seedRegister({ id: 'seed-kit', factory: () => ({ kit: true }) }, { unattributed: true })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() {} }) })
      }
      if (url === '/api/probe/client.js') {
        sandbox.__ModuleLoader__.load({
          id: 'probe',
          factory: (require) => {
            got = require('seed-kit')
            return { apply() {} }
          },
        })
      }
    },
  })
  const pending = loader.loadDshClientPlugin(
    { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' },
    {},
  )
  const rejection = assert.rejects(pending, /invalidated while loading/)
  await entered
  loader.invalidate('alpha')
  releaseGate()
  await rejection

  await loader.loadDshClientPlugin(
    { id: 'dsh:probe', packageName: 'probe', url: '/api/probe/client.js', kind: 'dsh-client', dshInject: ['seed-kit'] },
    {},
  )
  assert.equal(got?.kit, true, 'the unattributed seed registered during the invalidated load is still available')
  loader.dispose()
})

test('an unattributed registration in a single in-flight load context is not adopted by its owner', async () => {
  const { mod, sandbox } = loadBundleModule()
  let seedRegister = null
  let enteredResolve = null
  let releaseGate = null
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  let got = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-slots': async ({ register }) => {
        seedRegister = register
        return { useSlot: () => {} }
      },
      '@deepseek-ai/dsh-client-ui-primitives': async () => ({ Button: () => null }),
    },
    scriptLoader: async (url) => {
      if (url === '/api/alpha/client.js') {
        enteredResolve()
        await new Promise((resolve) => { releaseGate = resolve })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: () => ({ apply() {} }) })
      }
      if (url === '/api/probe/client.js') {
        sandbox.__ModuleLoader__.load({
          id: 'probe',
          factory: (require) => {
            got = require('seed-kit')
            return { apply() {} }
          },
        })
      }
    },
  })
  const pending = loader.loadDshClientPlugin(
    { id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' },
    {},
  )
  await entered
  // No AsyncLocalStorage store here: alpha is the single in-flight load context.
  seedRegister({ id: 'seed-kit', factory: () => ({ kit: true }) }, { unattributed: true })
  releaseGate()
  await pending
  loader.invalidate('alpha')
  await loader.loadDshClientPlugin(
    { id: 'dsh:probe', packageName: 'probe', url: '/api/probe/client.js', kind: 'dsh-client', dshInject: ['seed-kit'] },
    {},
  )
  assert.equal(got?.kit, true, 'the seed registered unattributed is not owned by the in-flight plugin')
  loader.dispose()
})

test('a theme injection that throws during factory evaluation releases the theme state it set', async () => {
  const { mod, sandbox } = loadBundleModule()
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'leaky-theme',
        factory: (require) => {
          const theme = require('@deepseek-ai/dsh-client-ui-theme')
          theme.setTheme('dark')
          theme.setFontSize('text', 16)
          theme.setFontFamily('text', 'Inter')
          throw new Error('boom')
        },
      })
    },
  })
  const base = loader.themeBridge.service.getTheme()
  await assert.rejects(
    loader.loadDshClientPlugin({ id: 'dsh:leaky-theme', packageName: 'leaky-theme', url: '/api/leaky/client.js', kind: 'dsh-client', dshInject: ['@deepseek-ai/dsh-client-ui-theme'] }, {}),
    /boom/,
  )
  const after = loader.themeBridge.service.getTheme()
  assert.equal(after.preference, base.preference)
  assert.equal(after.active.id, base.active.id)
  assert.deepEqual({ ...after.fontSizes }, { ...base.fontSizes })
  assert.deepEqual({ ...after.fontFamilies }, { ...base.fontFamilies })
  assert.equal(after.fontSizes.text, 14)
  loader.dispose()
})

test('a theme injection whose factory returns no plugin also releases the theme state it set', async () => {
  const { mod, sandbox } = loadBundleModule()
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'no-plugin-theme',
        factory: (require) => {
          const theme = require('@deepseek-ai/dsh-client-ui-theme')
          theme.setTheme('dark')
          return {}
        },
      })
    },
  })
  await assert.rejects(
    loader.loadDshClientPlugin({ id: 'dsh:no-plugin-theme', packageName: 'no-plugin-theme', url: '/api/no-plugin-theme/client.js', kind: 'dsh-client', dshInject: ['@deepseek-ai/dsh-client-ui-theme'] }, {}),
    /did not export an apply function/,
  )
  assert.equal(loader.themeBridge.service.getTheme().preference, 'system')
  loader.dispose()
})

test('invalidate releases theme state an owner set through the theme inject module', async () => {
  const { mod, sandbox } = loadBundleModule()
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'theme-owner',
        factory: (require) => {
          const theme = require('@deepseek-ai/dsh-client-ui-theme')
          theme.setTheme('dark')
          theme.setFontSize('text', 16)
          return { apply() {} }
        },
      })
    },
  })
  await loader.loadDshClientPlugin(
    { id: 'dsh:theme-owner', packageName: 'theme-owner', url: '/api/theme-owner/client.js', kind: 'dsh-client', dshInject: ['@deepseek-ai/dsh-client-ui-theme'] },
    {},
  )
  assert.equal(loader.themeBridge.service.getTheme().preference, 'dark')
  assert.equal(loader.themeBridge.service.getTheme().fontSizes.text, 16)
  loader.invalidate('theme-owner')
  const restored = loader.themeBridge.service.getTheme()
  assert.equal(restored.preference, 'system')
  assert.equal(restored.fontSizes.text, 14)
  loader.dispose()
})

test('syncExternalUiPlugins invalidates a removed dsh-client plugin so re-adding it runs a fresh factory', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  let factoryRuns = 0
  let injected = null
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'removed-readd',
        factory: (require) => {
          factoryRuns += 1
          return {
            apply() {
              try { injected = require('@deepseek-ai/dsh-client-ui-theme') } catch { injected = null }
            },
          }
        },
      })
    },
  })
  let present = true
  let dshInject
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      uiPluginsDir: '/tmp/ui-plugins',
      plugins: present ? [{
        id: 'dsh-removed-readd',
        name: 'Removed Readd',
        source: 'dsh-bundle',
        kind: 'dsh-client',
        packageName: 'removed-readd',
        url: '/api/ui-plugins/files/removed-readd/client.js',
        pages: [],
        inject: [],
        ...(dshInject === undefined ? {} : { dshInject }),
      }] : [],
    }),
  })
  const settle = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(check(), 'the plugin did not reach the expected state')
  }

  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await settle(() => factoryRuns === 1 && runtime.getSnapshot().find(p => p.id === 'dsh-removed-readd')?.status === 'active')
  assert.equal(injected, null)

  present = false
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })

  present = true
  dshInject = ['@deepseek-ai/dsh-client-ui-theme']
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await settle(() => factoryRuns === 2 && typeof injected?.useTheme === 'function')
  assert.equal(factoryRuns, 2, 're-adding a removed plugin must not reuse its old factory')
  assert.equal(typeof injected?.useTheme, 'function', 'the changed dshInject re-materializes the plugin')

  mod.resetExternalUiPluginsForTest()
  dshLoader.dispose()
})

test('syncExternalUiPlugins invalidates a dsh-client plugin on a targeted retry that no longer matches', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  let factoryRuns = 0
  let injected = null
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'removed-readd',
        factory: (require) => {
          factoryRuns += 1
          return {
            apply() {
              try { injected = require('@deepseek-ai/dsh-client-ui-theme') } catch { injected = null }
            },
          }
        },
      })
    },
  })
  let present = true
  let dshInject
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      uiPluginsDir: '/tmp/ui-plugins',
      plugins: present ? [{
        id: 'dsh-removed-readd',
        name: 'Removed Readd',
        source: 'dsh-bundle',
        kind: 'dsh-client',
        packageName: 'removed-readd',
        url: '/api/ui-plugins/files/removed-readd/client.js',
        pages: [],
        inject: [],
        ...(dshInject === undefined ? {} : { dshInject }),
      }] : [],
    }),
  })
  const settle = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(check(), 'the plugin did not reach the expected state')
  }

  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await settle(() => factoryRuns === 1 && runtime.getSnapshot().find(p => p.id === 'dsh-removed-readd')?.status === 'active')

  present = false
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader, onlyId: 'dsh-removed-readd' })

  present = true
  dshInject = ['@deepseek-ai/dsh-client-ui-theme']
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  await settle(() => factoryRuns === 2 && typeof injected?.useTheme === 'function')
  assert.equal(factoryRuns, 2, 'a targeted retry that no longer matches must invalidate the removed plugin')

  mod.resetExternalUiPluginsForTest()
  dshLoader.dispose()
})

test('a dsh-client whose manifest entry loses its url or turns non-dsh-client retires its bridge owner', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  let alphaFactories = 0
  let alphaLoads = 0
  let helperRuns = 0
  let beta = null
  const settle = async () => {
    for (let i = 0; i < 60; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  }
  const bridge = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('alpha')) {
        alphaLoads += 1
        sandbox.__ModuleLoader__.load({ id: 'alpha-helper', factory: () => { helperRuns += 1; return { helper: true } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => { alphaFactories += 1; require('alpha-helper'); return { apply() {} } } })
      }
      if (url.includes('beta')) {
        sandbox.__ModuleLoader__.load({
          id: 'beta',
          factory: (require) => { beta = { loadHelper: () => require.async('alpha-helper') }; return { apply() {} } },
        })
      }
    },
  })
  const alphaDescriptor = {
    id: 'dsh:alpha', name: 'Alpha', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'alpha', url: '/api/alpha/client.js', pages: [], inject: [],
  }
  const betaDescriptor = {
    id: 'dsh:beta', name: 'Beta', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'beta', url: '/api/beta/client.js', pages: [], inject: [],
  }
  let plugins = [alphaDescriptor, betaDescriptor]
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ plugins }) })
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  assert.equal(alphaFactories, 1)
  assert.equal(beta?.loadHelper instanceof Function, true)

  // Manifest sync in place: the entry keeps its id and packageName but becomes a plain ESM plugin.
  plugins = [{ ...alphaDescriptor, kind: 'esm', url: '/api/alpha/entry.js' }, betaDescriptor]
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  const loadsAtRetire = alphaLoads
  // The old owner was forgotten on replacement: require.async must not replay alpha's
  // retired bundle URL to resurrect the sibling helper.
  assert.equal(alphaLoads, loadsAtRetire, 'the retired owner bundle URL was not requested again')
  assert.equal(alphaFactories, 1, 'the retired owner factory did not run again')
  assert.equal(helperRuns, 1, 'the retired owner sibling did not re-materialize')
  mod.resetExternalUiPluginsForTest()
  bridge.dispose()
})

test('a dsh-client whose manifest entry is stripped by app/engine sanitization also retires its bridge owner', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  let factories = 0
  let helperRuns = 0
  let beta = null
  const settle = async () => {
    for (let i = 0; i < 60; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  }
  const bridge = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('alpha')) {
        sandbox.__ModuleLoader__.load({ id: 'alpha-helper', factory: () => { helperRuns += 1; return { helper: true } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => { factories += 1; require('alpha-helper'); return { apply() {} } } })
      }
      if (url.includes('beta')) {
        sandbox.__ModuleLoader__.load({
          id: 'beta',
          factory: (require) => { beta = { loadHelper: () => require.async('alpha-helper') }; return { apply() {} } },
        })
      }
    },
  })
  const alpha = {
    id: 'dsh:alpha', name: 'Alpha', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'alpha', url: '/api/alpha/client.js', pages: [], inject: [],
  }
  const betaDescriptor = {
    id: 'dsh:beta', name: 'Beta', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'beta', url: '/api/beta/client.js', pages: [], inject: [],
  }
  let plugins = [alpha, betaDescriptor]
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ plugins }) })
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  assert.equal(factories, 1)

  // The host's stripExecutableFields removes the bundle url but keeps the entry id.
  plugins = [{ ...alpha, url: undefined }, betaDescriptor]
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  await assert.rejects(beta.loadHelper(), /alpha-helper/)
  assert.equal(factories, 1)
  assert.equal(helperRuns, 1)
  // A later manifest removal must not resurrect anything either.
  plugins = [betaDescriptor]
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  assert.equal(factories, 1)
  mod.resetExternalUiPluginsForTest()
  bridge.dispose()
})

test('a dsh-client whose manifest packageName changes retires the old owner and loads the new one', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const applied = []
  let loads = 0
  let oldPkgLoads = 0
  let beta = null
  const settle = async () => {
    for (let i = 0; i < 60; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  }
  const bridge = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      loads += 1
      if (url.includes('old-pkg')) {
        oldPkgLoads += 1
        sandbox.__ModuleLoader__.load({ id: 'old-helper', factory: () => ({ helper: true }) })
        sandbox.__ModuleLoader__.load({ id: 'old-pkg', factory: (require) => { require('old-helper'); return { apply() { applied.push('old') } } } })
      } else if (url.includes('new-pkg')) {
        sandbox.__ModuleLoader__.load({ id: 'new-pkg', factory: () => ({ apply() { applied.push('new') } }) })
      } else if (url.includes('beta')) {
        sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { beta = { loadOldHelper: () => require.async('old-helper') }; return { apply() {} } } })
      }
    },
  })
  let plugins = [{
    id: 'dsh:renamed', name: 'Renamed', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'old-pkg', url: '/api/old-pkg/client.js', pages: [], inject: [],
  }, {
    id: 'dsh:beta', name: 'Beta', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'beta', url: '/api/beta/client.js', pages: [], inject: [],
  }]
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ plugins }) })
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  assert.deepEqual(applied, ['old'])

  plugins = [{
    id: 'dsh:renamed', name: 'Renamed', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'new-pkg', url: '/api/new-pkg/client.js', pages: [], inject: [],
  }, plugins[1]]
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  assert.deepEqual(applied, ['old', 'new'], 'the new owner loaded and applied')

  // The old owner is fully forgotten: its sibling registrar is gone, so require.async
  // from another owner must not replay the old package bundle URL.
  const loadsBefore = oldPkgLoads
  await assert.rejects(beta.loadOldHelper(), /old-helper/)
  assert.equal(oldPkgLoads, loadsBefore, 'the old owner bundle was not requested again')
  // A direct reload of the old owner also runs its bundle anew (no cached factory).
  const again = await bridge.loadDshClientPlugin({
    id: 'dsh:old', packageName: 'old-pkg', kind: 'dsh-client', url: '/api/old-pkg/client.js',
  }, {})
  assert.ok(oldPkgLoads > loadsBefore, 'the old owner bundle is requested again after retirement')
  again(makeFakeCtx('old-pkg'))
  assert.deepEqual(applied, ['old', 'new', 'old'])
  mod.resetExternalUiPluginsForTest()
  bridge.dispose()
})

test('a normal hot reload of the same dsh-client does not forget its owner and still loads the new bundle', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  let factoryRuns = 0
  let helperRuns = 0
  let loads = 0
  const settle = async () => {
    for (let i = 0; i < 60; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  }
  const bridge = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      loads += 1
      sandbox.__ModuleLoader__.load({ id: 'hot-helper', factory: () => { helperRuns += 1; return { helper: true } } })
      sandbox.__ModuleLoader__.load({ id: 'hot', factory: (require) => { factoryRuns += 1; require('hot-helper'); return { apply() {} } } })
    },
  })
  const descriptor = {
    id: 'dsh:hot', name: 'Hot', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'hot', url: '/api/hot/client.js', pages: [], inject: [],
  }
  let plugins = [descriptor]
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ plugins }) })
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  assert.equal(factoryRuns, 1)
  assert.equal(helperRuns, 1)

  // Same owner, same kind, new bundle URL: a hot reload, not a removal.
  plugins = [{ ...descriptor, url: '/api/hot/client.v2.js' }]
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: bridge })
  await settle()
  assert.equal(loads, 2, 'the hot reload requested the new bundle')
  assert.equal(factoryRuns, 2, 'the hot reload ran the new bundle factory')
  assert.equal(helperRuns, 2, 'the hot reload reconstructed the owner sibling')
  assert.equal(runtime.getSnapshot().find(p => p.id === 'dsh:hot')?.status, 'active')

  // The hot reload kept the owner's registrar: invalidating only the owner and
  // replaying the sibling still resolves through the owner's current bundle URL.
  bridge.invalidate('hot')
  const install = await bridge.loadDshClientPlugin({ ...descriptor, url: '/api/hot/client.v3.js' }, {})
  install(makeFakeCtx('hot'))
  assert.equal(loads, 3)
  assert.equal(factoryRuns, 3)
  mod.resetExternalUiPluginsForTest()
  bridge.dispose()
})

test('a hot reload to a new bundle URL resolves a sibling require.async to the new bundle, never the retired URL', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const loads = []
  let blocked = false
  let releaseV2 = null
  let beta = null
  const scriptLoader = async (url) => {
    loads.push(url)
    if (url === '/api/alpha/client.js') {
      sandbox.__ModuleLoader__.load({ id: 'alpha-helper', factory: () => ({ helper: 'v1' }) })
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => { require('alpha-helper'); return { apply() {} } } })
    } else if (url === '/api/alpha/client.v2.js') {
      sandbox.__ModuleLoader__.load({ id: 'alpha-helper', factory: () => ({ helper: 'v2' }) })
      sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => { require('alpha-helper'); return { apply() {} } } })
    } else if (url === '/api/beta/client.js') {
      sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { beta = { loadShared: () => require.async('alpha-helper') }; return { apply() {} } } })
    }
  }
  const loader = mod.createDshClientLoader({ targetGlobal: sandbox, scriptLoader })
  // The production module namespace exposes exactly these owner functions; also
  // hold the next generation's load before it reaches the bridge, so the
  // require.async below lands in the gap between dispose and the new load.
  const namespace = Object.freeze({
    loadDshClientPlugin: async (desc, options) => {
      if (String(options?.url).includes('client.v2.js') && !blocked) {
        blocked = true
        await new Promise((resolve) => { releaseV2 = resolve })
      }
      return loader.loadDshClientPlugin(desc, options)
    },
    invalidateDshClientPlugin: (owner) => loader.invalidateDshClientPlugin(owner),
    forgetDshClientPlugin: (owner) => loader.forgetDshClientPlugin(owner),
    setDshClientBundleUrl: (owner, url) => loader.setDshClientBundleUrl(owner, url),
  })
  const alpha = {
    id: 'dsh:alpha', name: 'Alpha', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'alpha', url: '/api/alpha/client.js', pages: [], inject: [],
  }
  const betaDescriptor = {
    id: 'dsh:beta', name: 'Beta', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'beta', url: '/api/beta/client.js', pages: [], inject: [],
  }
  let plugins = [alpha, betaDescriptor]
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ plugins }) })
  const settle = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(check(), 'expected state not reached')
  }
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: namespace })
  await settle(() => runtime.getSnapshot().find(p => p.id === 'dsh:alpha')?.status === 'active'
    && runtime.getSnapshot().find(p => p.id === 'dsh:beta')?.status === 'active' && beta)
  assert.deepEqual(loads, ['/api/alpha/client.js', '/api/beta/client.js'])
  const v1Loads = () => loads.filter(url => url === '/api/alpha/client.js').length

  // Manifest replaces the bundle URL: the hot reload's next load is held before
  // it starts, so alpha's new generation has not written its URL yet.
  plugins = [{ ...alpha, url: '/api/alpha/client.v2.js' }, betaDescriptor]
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: namespace })
  await settle(() => blocked)
  assert.ok(!loads.includes('/api/alpha/client.v2.js'), 'the new bundle load has not started yet')

  // Another owner's require.async in that gap must repaint the sibling from the
  // new bundle URL, not the retired v1 bundle the sibling registrar used to name.
  const helper = await beta.loadShared()
  assert.equal(helper.helper, 'v2')
  assert.equal(v1Loads(), 1, 'the retired bundle URL was not requested again')
  assert.ok(loads.includes('/api/alpha/client.v2.js'))

  releaseV2()
  await settle(() => runtime.getSnapshot().find(p => p.id === 'dsh:alpha')?.status === 'active')
  mod.resetExternalUiPluginsForTest()
  loader.dispose()
})

test('ui-plugin-loader cleans owners through the same owner API the production module namespace exports', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const loads = []
  let beta = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      loads.push(url)
      if (url === '/api/ns-alpha/client.js') {
        sandbox.__ModuleLoader__.load({ id: 'ns-helper', factory: () => ({ helper: true }) })
        sandbox.__ModuleLoader__.load({ id: 'ns-alpha', factory: (require) => { require('ns-helper'); return { apply() {} } } })
      } else if (url === '/api/ns-beta/client.js') {
        sandbox.__ModuleLoader__.load({ id: 'ns-beta', factory: (require) => { beta = { loadShared: () => require.async('ns-helper') }; return { apply() {} } } })
      }
    },
  })
  // Only the module-namespace names: no instance-level invalidate()/forgetOwner().
  const namespace = Object.freeze({
    loadDshClientPlugin: (desc, options) => loader.loadDshClientPlugin(desc, options),
    invalidateDshClientPlugin: (owner) => loader.invalidateDshClientPlugin(owner),
    forgetDshClientPlugin: (owner) => loader.forgetDshClientPlugin(owner),
    setDshClientBundleUrl: (owner, url) => loader.setDshClientBundleUrl(owner, url),
  })
  const alpha = {
    id: 'dsh:ns-alpha', name: 'NS Alpha', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'ns-alpha', url: '/api/ns-alpha/client.js', pages: [], inject: [],
  }
  const betaDescriptor = {
    id: 'dsh:ns-beta', name: 'NS Beta', source: 'dsh-bundle', kind: 'dsh-client',
    packageName: 'ns-beta', url: '/api/ns-beta/client.js', pages: [], inject: [],
  }
  let plugins = [alpha, betaDescriptor]
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ plugins }) })
  const settle = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(check(), 'expected state not reached')
  }
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: namespace })
  await settle(() => runtime.getSnapshot().find(p => p.id === 'dsh:ns-beta')?.status === 'active' && beta)

  // Removal must reach the bridge's forget function through the namespace shape:
  // the removed owner's sibling registrar is dropped so require.async rejects
  // instead of replaying the removed bundle URL.
  plugins = [betaDescriptor]
  await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader: namespace })
  const alphaLoads = loads.filter(url => url === '/api/ns-alpha/client.js').length
  await assert.rejects(beta.loadShared(), /ns-helper/)
  assert.equal(loads.filter(url => url === '/api/ns-alpha/client.js').length, alphaLoads, 'the removed bundle URL was not requested again')
  mod.resetExternalUiPluginsForTest()
  loader.dispose()
})

test('createDshClientLoader.dispose detaches its global loader listener', () => {
  const { mod, sandbox } = loadBundleModule()
  const first = mod.createDshClientLoader({ targetGlobal: sandbox, scriptLoader: async () => {} })
  first.installGlobalLoader()
  first.dispose()
  assert.doesNotThrow(
    () => sandbox.__ModuleLoader__.load({ id: 'leaked-after-dispose' }),
    'a disposed loader must not keep receiving global module registrations',
  )
  const second = mod.createDshClientLoader({ targetGlobal: sandbox, scriptLoader: async () => {} })
  second.installGlobalLoader()
  assert.doesNotThrow(() => sandbox.__ModuleLoader__.load({ id: 'second-live', factory: () => ({ apply() {} }) }))
  second.dispose()
})

test("forgetOwner drops a removed owner's sibling registrar so require.async does not reload the old bundle", async () => {
  const { mod, sandbox } = loadBundleModule()
  let engineRuns = 0
  let alphaLoads = 0
  let beta = null
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url.includes('alpha')) {
        alphaLoads += 1
        sandbox.__ModuleLoader__.load({ id: 'dsh-shared-engine', factory: () => { engineRuns += 1; return { render: () => 'rendered' } } })
        sandbox.__ModuleLoader__.load({ id: 'alpha', factory: (require) => ({ apply() { require('dsh-shared-engine') } }) })
      }
      if (url.includes('beta')) {
        sandbox.__ModuleLoader__.load({ id: 'beta', factory: (require) => { beta = { loadShared: () => require.async('dsh-shared-engine') }; return { apply() {} } } })
      }
    },
  })
  const installAlpha = await loader.loadDshClientPlugin({ id: 'dsh:alpha', packageName: 'alpha', url: '/api/alpha/client.js', kind: 'dsh-client' }, {})
  installAlpha(makeFakeCtx('alpha'))
  assert.equal(engineRuns, 1)
  const installBeta = await loader.loadDshClientPlugin({ id: 'dsh:beta', packageName: 'beta', url: '/api/beta/client.js', kind: 'dsh-client' }, {})
  installBeta(makeFakeCtx('beta'))

  loader.invalidate('alpha')
  loader.forgetOwner('alpha')
  const loadsBefore = alphaLoads
  await assert.rejects(beta.loadShared(), /dsh-shared-engine/)
  assert.equal(alphaLoads, loadsBefore, 'forgetOwner stops require.async from re-requesting the removed bundle')
  loader.dispose()
})
