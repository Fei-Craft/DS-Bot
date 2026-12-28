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
  } from './ui/src/dsh-client-bridge.js'
  export { leaveSafeAppearance, watchSafeAppearance } from '../ds-bot/src/client/appearance.js'
  export { registerTheme } from '../ds-bot/src/client/themes.js'
  export { BUILT_IN_THEMES } from '../ds-bot/src/shared/theme-palette.js'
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
  const observerListeners = new Set()
  const notifyAttr = (target, attr) => {
    for (const observer of observerListeners) observer._record(target, attr)
  }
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
    return el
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
  const bodyAttrs = new Map()
  const body = {
    hasAttribute: k => bodyAttrs.has(k),
    getAttribute: k => (bodyAttrs.has(k) ? bodyAttrs.get(k) : null),
    setAttribute: (k, v) => {
      bodyAttrs.set(k, String(v))
      notifyAttr(body, k)
    },
    removeAttribute: (k) => {
      if (!bodyAttrs.delete(k)) return
      notifyAttr(body, k)
    },
  }
  const docElAttrs = new Map()
  const documentElement = {
    hasAttribute: k => docElAttrs.has(k),
    getAttribute: k => (docElAttrs.has(k) ? docElAttrs.get(k) : null),
    setAttribute: (k, v) => {
      docElAttrs.set(k, String(v))
      notifyAttr(documentElement, k)
    },
    removeAttribute: (k) => {
      if (!docElAttrs.delete(k)) return
      notifyAttr(documentElement, k)
    },
    dataset: {
      get dsThemeSource() { return docElAttrs.get('data-ds-theme-source') },
      set dsThemeSource(v) {
        if (v === undefined) documentElement.removeAttribute('data-ds-theme-source')
        else documentElement.setAttribute('data-ds-theme-source', String(v))
      },
    },
  }
  class FakeMutationObserver {
    constructor(callback) {
      this._callback = callback
      this._targets = new Map()
      this._pending = []
      this.disconnected = false
    }
    observe(target, options = {}) {
      this.disconnected = false
      const filter = Array.isArray(options.attributeFilter) ? new Set(options.attributeFilter) : null
      this._targets.set(target, filter)
      observerListeners.add(this)
    }
    disconnect() {
      this.disconnected = true
      this._targets.clear()
      this._pending = []
      observerListeners.delete(this)
    }
    _record(target, attr) {
      if (!this._targets.has(target)) return
      const filter = this._targets.get(target)
      if (filter && !filter.has(attr)) return
      this._pending.push({ type: 'attributes', target, attributeName: attr })
    }
    _flush() {
      if (this._pending.length === 0) return
      const records = this._pending.splice(0)
      this._callback(records, this)
    }
  }
  return {
    head,
    body,
    documentElement,
    styles,
    FakeMutationObserver,
    activeObservers: observerListeners,
    flushMutations: () => {
      for (const observer of Array.from(observerListeners)) observer._flush()
    },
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

function loadBundleModule({ withMutationObserver = false } = {}) {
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
    ...(withMutationObserver ? { MutationObserver: fakeDoc.FakeMutationObserver } : {}),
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

test('dsh-client-bridge exposes stable ctx.theme.getTheme() snapshot and emits theme/change on DOM theme switches', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule({ withMutationObserver: true })
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  let capturedCtx = null
  const themeEvents = []
  const modeEvents = []

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dshmarket',
        factory: (req) => {
          const React = req('react')
          return {
            apply(ctx) {
              capturedCtx = ctx
              ctx.on('theme/change', snap => themeEvents.push(snap))
              ctx.theme.subscribe(() => modeEvents.push(ctx.theme.getSnapshot()))
              ctx.slots.register({
                name: 'main',
                key: 'dshmarket',
                inject: () => ({
                  hooks: {
                    theme: {
                      getSnapshot: () => ctx.theme.getTheme(),
                      subscribe: listener => ctx.on('theme/change', listener),
                    },
                  },
                }),
                component: ({ useTheme }) => {
                  const full = useTheme()
                  const scheme = useTheme(s => s.active.colorScheme)
                  return React.createElement('div', {
                    'data-market-scheme': scheme,
                    'data-market-pref': full.preference,
                    'data-market-rev': String(full.revision),
                  }, `${full.active.id}:${full.preference}`)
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

  assert.ok(capturedCtx, 'dshmarket plugin mounted')
  assert.equal(capturedCtx.get('theme'), capturedCtx.theme, 'ctx.get("theme") returns the same theme service')
  const { getTheme } = capturedCtx.theme
  const initial = getTheme()
  assert.equal(Object.is(initial, capturedCtx.theme.getTheme()), true, 'getTheme() must keep a stable reference between mutations')
  assert.equal(Object.isFrozen(initial), true)
  assert.equal(Object.isFrozen(initial.active), true)
  assert.equal(Object.isFrozen(initial.active.tokens), true)
  assert.equal(Object.isFrozen(initial.themes), true)
  assert.equal(Object.isFrozen(initial.fontSizes), true)
  assert.equal(Object.isFrozen(initial.fontFamilies), true)
  assert.deepEqual(structuredClone(initial), {
    preference: 'light',
    fontSizes: { text: 14, code: 11, terminal: 13 },
    fontFamilies: { text: '', code: '', terminal: '' },
    active: { id: 'light', colorScheme: 'light', tokens: {} },
    themes: [
      { id: 'light', colorScheme: 'light', tokens: {} },
      { id: 'dark', colorScheme: 'dark', tokens: {} },
    ],
    revision: 0,
  })
  assert.equal(capturedCtx.theme.mode.getSnapshot(), 'light')

  const panelEntry = slots.list(mod.MAIN_PANEL_SLOT).find(e => e.key === 'dshmarket')
  assert.ok(panelEntry)
  const renderPanel = () => mod.renderToStaticMarkup(h(mod.SidebarMainPanel, {
    entry: panelEntry,
    onClose: () => {},
    registry: slots,
  }))
  assert.match(renderPanel(), /data-market-scheme="light"/)
  assert.match(renderPanel(), /data-market-pref="light"/)
  assert.match(renderPanel(), /data-market-rev="0"/)

  // Batched DOM switch (mirrors app/ui/src/mode.js paintMode('dark')): single revision & single event.
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  fakeDoc.documentElement.dataset.dsThemeSource = 'dark'
  fakeDoc.flushMutations()

  assert.equal(themeEvents.length, 1)
  assert.equal(modeEvents.length, 1)
  assert.equal(modeEvents[0], 'dark')
  assert.equal(capturedCtx.theme.mode.getSnapshot(), 'dark')
  const darkSnap = capturedCtx.theme.getTheme()
  assert.equal(Object.is(darkSnap, themeEvents[0]), true)
  assert.equal(darkSnap.revision, 1)
  assert.equal(darkSnap.preference, 'dark')
  assert.equal(darkSnap.active.id, 'dark')
  assert.equal(darkSnap.active.colorScheme, 'dark')
  assert.match(renderPanel(), /data-market-scheme="dark"/)
  assert.match(renderPanel(), /data-market-pref="dark"/)
  assert.match(renderPanel(), /data-market-rev="1"/)

  // Preference change without effective colorScheme change ('dark' -> 'system' while OS stays dark).
  fakeDoc.documentElement.dataset.dsThemeSource = 'system'
  fakeDoc.flushMutations()

  assert.equal(themeEvents.length, 2)
  assert.equal(modeEvents.length, 1, 'mode observable does not fire when effective scheme is unchanged')
  const systemDark = capturedCtx.theme.getTheme()
  assert.equal(systemDark.revision, 2)
  assert.equal(systemDark.preference, 'system')
  assert.equal(systemDark.active.colorScheme, 'dark')

  // Reading getTheme() before MutationObserver fires must return fresh state WITHOUT swallowing the pending notification.
  fakeDoc.body.removeAttribute('data-ds-dark-theme')
  const eagerSystemLight = capturedCtx.theme.getTheme()
  assert.equal(eagerSystemLight.revision, 3)
  assert.equal(eagerSystemLight.preference, 'system')
  assert.equal(eagerSystemLight.active.colorScheme, 'light')
  assert.equal(Object.is(eagerSystemLight, capturedCtx.theme.getTheme()), true)
  assert.equal(themeEvents.length, 2, 'getTheme() itself does not emit synchronously')

  fakeDoc.flushMutations()
  assert.equal(themeEvents.length, 3, 'pending MutationObserver still delivers theme/change once')
  assert.equal(Object.is(themeEvents[2], eagerSystemLight), true)
  assert.deepEqual(modeEvents, ['dark', 'light'])
  assert.match(renderPanel(), /data-market-scheme="light"/)
  assert.match(renderPanel(), /data-market-pref="system"/)
  assert.match(renderPanel(), /data-market-rev="3"/)

  // Unloading the plugin disconnects the observer and stops further notifications.
  assert.equal(fakeDoc.activeObservers.size, 1)
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ plugins: [] }),
    }),
  })
  assert.equal(fakeDoc.activeObservers.size, 0, 'theme MutationObserver disconnected on plugin unload')
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  fakeDoc.documentElement.dataset.dsThemeSource = 'dark'
  fakeDoc.flushMutations()
  assert.equal(themeEvents.length, 3, 'no theme/change emitted after dispose')
  assert.equal(capturedCtx.theme.getTheme().revision, 3, 'disposed theme bridge freezes at last snapshot')

  mod.resetExternalUiPluginsForTest()
})

test('ctx.theme getters stay consistent and referentially stable without MutationObserver', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule({ withMutationObserver: false })
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  let capturedCtx = null
  const modeEvents = []
  const themeEvents = []
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-theme-probe',
        factory: () => ({
          apply(ctx) {
            capturedCtx = ctx
            ctx.theme.subscribe(() => modeEvents.push(ctx.theme.getSnapshot()))
            ctx.theme.mode.subscribe(() => modeEvents.push(ctx.theme.mode.getSnapshot()))
            ctx.on('theme/change', snap => themeEvents.push(snap))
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
          id: 'dsh:dsh-theme-probe',
          name: 'Theme Probe',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-theme-probe',
          url: '/api/ui-plugins/files/dsh%3Adsh-theme-probe/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-theme-probe/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  const capturedTheme = capturedCtx.theme
  const snap0 = capturedTheme.getTheme()
  assert.equal(snap0.active.colorScheme, 'light')
  assert.equal(snap0.preference, 'light')
  assert.equal(capturedTheme.getSnapshot(), 'light')
  assert.equal(capturedTheme.mode.getSnapshot(), 'light')
  assert.equal(Object.is(snap0, capturedTheme.getTheme()), true)

  // Reading getSnapshot()/mode.getSnapshot() before getTheme() reflects the DOM update
  // without invoking push listeners, and invalid data-ds-theme-source falls back to colorScheme.
  fakeDoc.documentElement.setAttribute('data-ds-theme-source', 'bogus')
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  assert.equal(capturedTheme.getSnapshot(), 'dark')
  assert.equal(capturedTheme.mode.getSnapshot(), 'dark')
  const snap1 = capturedTheme.getTheme()
  assert.equal(snap1.active.colorScheme, 'dark')
  assert.equal(snap1.preference, 'dark')
  assert.equal(snap1.revision, 1)
  assert.equal(Object.is(snap1, capturedTheme.getTheme()), true)
  assert.deepEqual(modeEvents, [], 'subscribe callbacks require MutationObserver and do not fire during getters')
  assert.deepEqual(themeEvents, [], 'theme/change requires MutationObserver and does not fire during getters')

  // Reading getTheme() before mode getters keeps all polling getters in sync.
  fakeDoc.body.removeAttribute('data-ds-dark-theme')
  fakeDoc.documentElement.setAttribute('data-ds-theme-source', 'system')
  const snap2 = capturedTheme.getTheme()
  assert.equal(snap2.active.colorScheme, 'light')
  assert.equal(snap2.preference, 'system')
  assert.equal(snap2.revision, 2)
  assert.equal(capturedTheme.getSnapshot(), 'light')
  assert.equal(capturedTheme.mode.getSnapshot(), 'light')
  assert.deepEqual(modeEvents, [])
  assert.deepEqual(themeEvents, [])

  // Disposal freezes getTheme(), getSnapshot(), and mode.getSnapshot() together.
  runtime.dispose()
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  fakeDoc.documentElement.setAttribute('data-ds-theme-source', 'dark')
  assert.equal(Object.is(capturedTheme.getTheme(), snap2), true)
  assert.equal(capturedTheme.getSnapshot(), 'light')
  assert.equal(capturedTheme.mode.getSnapshot(), 'light')
  assert.deepEqual(modeEvents, [])
  assert.deepEqual(themeEvents, [])

  mod.resetExternalUiPluginsForTest()
})

test('re-entrant mode listener DOM switch + eager getTheme() preserves batch order and mid-dispatch disposal cancels remaining listeners', async () => {
  const runTwoFlushScenario = async (readEagerly) => {
    const { mod, sandbox, fakeDoc } = loadBundleModule({ withMutationObserver: true })
    const slots = mod.createSlotRegistry()
    const runtime = mod.createPluginRuntime({ slots })
    let capturedCtx = null
    const log = []

    const paint = (mode) => {
      if (mode === 'dark') fakeDoc.body.setAttribute('data-ds-dark-theme', '')
      else fakeDoc.body.removeAttribute('data-ds-dark-theme')
      fakeDoc.documentElement.dataset.dsThemeSource = mode
    }

    const dshLoader = mod.createDshClientLoader({
      targetGlobal: sandbox,
      scriptLoader: async () => {
        sandbox.__ModuleLoader__.load({
          id: 'dsh-reentrant-probe',
          factory: () => ({
            apply(ctx) {
              capturedCtx = ctx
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
            id: 'dsh:dsh-reentrant-probe',
            name: 'Reentrant Probe',
            source: 'dsh-bundle',
            kind: 'dsh-client',
            packageName: 'dsh-reentrant-probe',
            url: '/api/ui-plugins/files/dsh%3Adsh-reentrant-probe/client.js',
            assetsBase: '/api/ui-plugins/files/dsh%3Adsh-reentrant-probe/',
          }],
        }),
      }),
    })
    await new Promise(resolve => setTimeout(resolve, 25))

    capturedCtx.theme.mode.subscribe(() => {
      const mode = capturedCtx.theme.getSnapshot()
      log.push(`mode:${mode}`)
      if (mode === 'dark') {
        paint('light')
        if (readEagerly) capturedCtx.theme.getTheme()
      }
    })
    capturedCtx.on('theme/change', (snap) => {
      log.push(`theme:${snap.revision}:${snap.active.id}:${capturedCtx.theme.getSnapshot()}`)
    })

    paint('dark')
    fakeDoc.flushMutations()
    fakeDoc.flushMutations()
    mod.resetExternalUiPluginsForTest()
    return log
  }

  const withoutEagerRead = await runTwoFlushScenario(false)
  const withEagerRead = await runTwoFlushScenario(true)
  assert.deepEqual(withoutEagerRead, [
    'mode:dark',
    'theme:1:dark:dark',
    'mode:light',
    'theme:2:light:light',
  ])
  assert.deepEqual(withEagerRead, withoutEagerRead)

  // Mid-dispatch disposal cancels remaining listeners on both mode and theme/change,
  // and post-dispose ctx.on() registrations never attach to the retired event bus.
  for (const disposeFrom of ['mode', 'theme']) {
    const { mod, sandbox, fakeDoc } = loadBundleModule({ withMutationObserver: true })
    const slots = mod.createSlotRegistry()
    const runtime = mod.createPluginRuntime({ slots })
    let capturedCtx = null
    const calls = []

    const dshLoader = mod.createDshClientLoader({
      targetGlobal: sandbox,
      scriptLoader: async () => {
        sandbox.__ModuleLoader__.load({
          id: 'dsh-dispose-probe',
          factory: () => ({
            apply(ctx) {
              capturedCtx = ctx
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
            id: 'dsh:dsh-dispose-probe',
            name: 'Dispose Probe',
            source: 'dsh-bundle',
            kind: 'dsh-client',
            packageName: 'dsh-dispose-probe',
            url: '/api/ui-plugins/files/dsh%3Adsh-dispose-probe/client.js',
            assetsBase: '/api/ui-plugins/files/dsh%3Adsh-dispose-probe/',
          }],
        }),
      }),
    })
    await new Promise(resolve => setTimeout(resolve, 25))

    capturedCtx.theme.subscribe(() => {
      calls.push('mode-1')
      if (disposeFrom === 'mode') runtime.dispose()
    })
    capturedCtx.theme.subscribe(() => {
      calls.push('mode-2')
    })
    capturedCtx.on('theme/change', () => {
      calls.push('theme-1')
      if (disposeFrom === 'theme') runtime.dispose()
    })
    capturedCtx.on('theme/change', () => {
      calls.push('theme-2')
    })

    fakeDoc.body.setAttribute('data-ds-dark-theme', '')
    fakeDoc.documentElement.dataset.dsThemeSource = 'dark'
    fakeDoc.flushMutations()

    if (disposeFrom === 'mode') {
      assert.deepEqual(calls, ['mode-1'], 'disposing from mode listener 1 cancels mode listener 2 and theme/change')
    } else {
      assert.deepEqual(calls, ['mode-1', 'mode-2', 'theme-1'], 'disposing from theme listener 1 cancels theme listener 2')
    }

    let staleCalled = 0
    const off = capturedCtx.on('theme/change', () => { staleCalled += 1 })
    off()
    capturedCtx.emit('theme/change', capturedCtx.theme.getTheme())
    assert.equal(staleCalled, 0, 'ctx.on() after dispose does not retain listeners')

    let staleStillNotCalled = 0
    capturedCtx.on('theme/change', () => { staleStillNotCalled += 1 })
    capturedCtx.emit('theme/change', capturedCtx.theme.getTheme())
    assert.equal(staleStillNotCalled, 0, 'ctx.on() on disposed context ignores registration even without calling disposer')

    mod.resetExternalUiPluginsForTest()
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

test('hostPrefs from dsh-session-services drives ThemeSnapshot fonts, themes, accents, backgrounds, safe mode, token CSS, and disposal', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule({ withMutationObserver: true })
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  const shown = mod.createSource('s1')
  const sessions = mod.createSource({ ids: [], byId: {} })
  const status = mod.createSource(new Map())
  const baseRoster = { ready: true, bots: [], rooms: [], agents: [], byId: {}, roomsById: {} }
  const roster = mod.createSource({ ...baseRoster, prefs: {} })
  const services = mod.createDshSessionServices({ shown, sessions, status, roster })
  runtime.provide('hostPrefs', services.hostPrefs)

  let capturedCtx = null
  const themeEvents = []
  const modeEvents = []

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-terminal-theme-probe',
        factory: () => ({
          apply(ctx) {
            capturedCtx = ctx
            ctx.on('theme/change', snap => themeEvents.push(snap))
            ctx.theme.subscribe(() => modeEvents.push(ctx.theme.getSnapshot()))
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
          id: 'dsh:dsh-terminal-theme-probe',
          name: 'Terminal Theme Probe',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-terminal-theme-probe',
          url: '/api/ui-plugins/files/dsh%3Adsh-terminal-theme-probe/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-terminal-theme-probe/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  // DSH_TOKEN_BRIDGE_CSS scales typography tokens dynamically from --bt-content-fs / --bt-fs.
  const bridgeStyle = fakeDoc.styles.find(el => el.hasAttribute('data-dsb-dsh-tokens'))
  assert.ok(bridgeStyle)
  assert.match(bridgeStyle.textContent, /--dsw-font-markdown-base:\s*var\(--bt-content-fs,\s*14px\)/)
  assert.match(bridgeStyle.textContent, /--dsw-font-markdown-code:\s*calc\(13px \* var\(--bt-fs,\s*1\)\)/)
  assert.match(bridgeStyle.textContent, /--dsw-font-markdown-code-block:\s*calc\(13px \* var\(--bt-fs,\s*1\)\)/)
  assert.match(bridgeStyle.textContent, /--dsw-font-xs-13:\s*calc\(13px \* var\(--bt-fs,\s*1\)\)/)

  const setPrefs = (prefs) => {
    roster.set(prev => ({ ...prev, prefs }))
  }

  // Initial hostPrefs hydrates active theme id, resolved tokens, and defaults.
  const initialSnap = capturedCtx.theme.getTheme()
  assert.equal(initialSnap.revision, 0)
  assert.equal(initialSnap.active.id, 'deepseek')
  assert.equal(initialSnap.active.colorScheme, 'light')
  assert.equal(initialSnap.active.tokens['--dsw-alias-bg-base'], mod.BUILT_IN_THEMES.deepseek.light.bg)
  assert.equal(initialSnap.active.tokens['--dsw-specific-sidebar-fill'], mod.BUILT_IN_THEMES.deepseek.light.sidebar)
  assert.deepEqual(structuredClone(initialSnap.fontSizes), { text: 14, code: 11, terminal: 13 })
  assert.deepEqual(structuredClone(initialSnap.fontFamilies), { text: '', code: '', terminal: '' })
  assert.equal(initialSnap.themes.some(t => t.id === 'paper'), true)

  // Unrelated roster update with structurally shared prefs keeps exact snapshot identity and emits 0 events.
  roster.set(prev => ({ ...prev, bots: [] }))
  assert.equal(Object.is(capturedCtx.theme.getTheme(), initialSnap), true)
  assert.equal(themeEvents.length, 0)

  // Equivalent fresh prefs object (plus prototype-key theme guard) keeps exact identity and emits 0 events.
  setPrefs({ theme: 'toString', appearance: { density: 'compact' } })
  const snapEq = capturedCtx.theme.getTheme()
  assert.equal(Object.is(snapEq, initialSnap), true)
  assert.equal(Object.is(snapEq.fontSizes, initialSnap.fontSizes), true)
  assert.equal(Object.is(snapEq.fontFamilies, initialSnap.fontFamilies), true)
  assert.equal(Object.is(snapEq.active, initialSnap.active), true)
  assert.equal(Object.is(snapEq.active.tokens, initialSnap.active.tokens), true)
  assert.equal(Object.is(snapEq.themes, initialSnap.themes), true)
  assert.equal(themeEvents.length, 0)

  // Changing fontSize updates text/code/terminal without triggering mode listeners.
  setPrefs({ appearance: { fontSize: 18 } })
  const snap1 = capturedCtx.theme.getTheme()
  assert.equal(snap1.revision, 1)
  assert.deepEqual(structuredClone(snap1.fontSizes), { text: 18, code: 14, terminal: 17 })
  assert.equal(themeEvents.length, 1)
  assert.equal(modeEvents.length, 0)

  // Changing uiFont and codeFont normalizes CSS font stacks; clearing restores ''.
  setPrefs({ appearance: { fontSize: 18, uiFont: 'Inter, sans-serif', codeFont: 'JetBrains Mono, Menlo, monospace' } })
  const snap2 = capturedCtx.theme.getTheme()
  assert.equal(snap2.revision, 2)
  assert.deepEqual(structuredClone(snap2.fontFamilies), {
    text: '"Inter",sans-serif',
    code: '"JetBrains Mono","Menlo",monospace',
    terminal: '"JetBrains Mono","Menlo",monospace',
  })
  assert.equal(modeEvents.length, 0)

  setPrefs({ appearance: { fontSize: 14, uiFont: '', codeFont: '' } })
  const snap3 = capturedCtx.theme.getTheme()
  assert.equal(snap3.revision, 3)
  assert.deepEqual(structuredClone(snap3.fontSizes), { text: 14, code: 11, terminal: 13 })
  assert.deepEqual(structuredClone(snap3.fontFamilies), { text: '', code: '', terminal: '' })
  assert.equal(modeEvents.length, 0)

  // Switching DS Bot themes (deepseek -> paper -> my-solar) and accent updates active + tokens.
  setPrefs({ theme: 'paper', accent: '#e05a2b' })
  const snap4 = capturedCtx.theme.getTheme()
  assert.equal(snap4.revision, 4)
  assert.equal(snap4.active.id, 'paper')
  assert.equal(snap4.active.tokens['--dsw-alias-bg-base'], mod.BUILT_IN_THEMES.paper.light.bg)
  assert.equal(snap4.active.tokens['--dsw-specific-sidebar-fill'], mod.BUILT_IN_THEMES.paper.light.sidebar)
  assert.equal(snap4.active.tokens['--dsw-alias-brand-primary'], '#e05a2b')
  assert.equal(modeEvents.length, 0)

  const mySolar = {
    label: 'Solar',
    light: { bg: '#fdf6e3', sidebar: '#eee8d5', bubble: '#e4ddc8', card: '#fffdf5', text: '#2a2a24', user: '#268bd2', userText: '#ffffff', accent: '#cb4b16' },
    dark: { bg: '#002b36', sidebar: '#073642', bubble: '#0c4352', card: '#06313c', text: '#eee8d5', user: '#268bd2', userText: '#ffffff', accent: '#cb4b16' },
  }
  setPrefs({ theme: 'my-solar', themes: { 'my-solar': mySolar }, accent: '#EC2F6B' })
  const snap5 = capturedCtx.theme.getTheme()
  assert.equal(snap5.revision, 5)
  assert.equal(snap5.active.id, 'my-solar')
  assert.equal(snap5.active.tokens['--dsw-alias-bg-base'], '#fdf6e3')
  assert.equal(snap5.active.tokens['--dsw-specific-sidebar-fill'], '#eee8d5')
  assert.equal(snap5.active.tokens['--dsw-alias-brand-primary'], '#EC2F6B')
  assert.equal(snap5.themes.some(t => t.id === 'my-solar'), true)
  assert.equal(modeEvents.length, 0)

  // Plugin-registered custom themes via registerTheme() push immediately into ThemeSnapshot.
  const unregisterOcean = mod.registerTheme('ocean', {
    label: 'Ocean',
    light: { bg: '#eef6fa', sidebar: '#ddebf2', bubble: '#d0e3ed', card: '#f8fcfe', text: '#102430', user: '#0e7490', userText: '#ffffff', accent: '#0284c7' },
    dark: { bg: '#081b26', sidebar: '#0d2635', bubble: '#14364a', card: '#102c3d', text: '#e2f1f8', user: '#0e7490', userText: '#ffffff', accent: '#38bdf8' },
  })
  const snap6 = capturedCtx.theme.getTheme()
  assert.equal(snap6.revision, 6)
  assert.equal(snap6.themes.some(t => t.id === 'ocean'), true)
  unregisterOcean()
  const snap7 = capturedCtx.theme.getTheme()
  assert.equal(snap7.revision, 7)
  assert.equal(snap7.themes.some(t => t.id === 'ocean'), false)

  // Flipping DOM to dark mode re-resolves active tokens and applies darkAccent() for preset rose (#EC2F6B -> #FF5A7A).
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  fakeDoc.documentElement.dataset.dsThemeSource = 'dark'
  fakeDoc.flushMutations()
  const snap8 = capturedCtx.theme.getTheme()
  assert.equal(snap8.revision, 8)
  assert.equal(snap8.active.id, 'my-solar')
  assert.equal(snap8.active.colorScheme, 'dark')
  assert.equal(snap8.active.tokens['--dsw-alias-bg-base'], '#002b36')
  assert.equal(snap8.active.tokens['--dsw-specific-sidebar-fill'], '#073642')
  assert.equal(snap8.active.tokens['--dsw-alias-brand-primary'], '#FF5A7A')
  assert.deepEqual(modeEvents, ['dark'])

  // Active background produces translucent surfaceVars tokens; safe appearance restores solid hexes.
  fakeDoc.body.removeAttribute('data-ds-dark-theme')
  fakeDoc.documentElement.dataset.dsThemeSource = 'light'
  fakeDoc.flushMutations()
  setPrefs({ appearance: { background: { kind: 'color', color: '#112233' } } })
  const bgSnap = capturedCtx.theme.getTheme()
  assert.equal(bgSnap.active.tokens['--dsw-alias-bg-base'], 'rgba(252,252,252,0.94)')
  assert.equal(bgSnap.active.tokens['--dsw-alias-bg-layer-1'], 'rgba(247,247,247,0.4)')
  assert.equal(bgSnap.active.tokens['--dsw-specific-sidebar-fill'], 'rgba(247,247,247,0.4)')
  assert.equal(bgSnap.active.tokens['--dsw-alias-bg-layer-2'], 'rgba(255,255,255,0.94)')

  const listeners = new Map()
  const fakeWin = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  }
  // Fire only the 600ms Shift-hold timer immediately; firing the 3600ms expiry timer would detach listeners first.
  const stopSafeWatch = mod.watchSafeAppearance(fakeWin, () => 0, (fn, ms) => (ms === 600 ? (fn(), 1) : 2), () => {})
  listeners.get('keydown')?.({ type: 'keydown', key: 'Shift', metaKey: false, ctrlKey: false, altKey: false })
  stopSafeWatch()
  const safeSnap = capturedCtx.theme.getTheme()
  assert.equal(safeSnap.active.tokens['--dsw-alias-bg-base'], mod.BUILT_IN_THEMES.deepseek.light.bg)
  assert.equal(safeSnap.active.tokens['--dsw-specific-sidebar-fill'], mod.BUILT_IN_THEMES.deepseek.light.sidebar)
  mod.leaveSafeAppearance()

  // Disposal unsubscribes from hostPrefs, registry, and safeAppearance and freezes the snapshot.
  const snapBeforeDispose = capturedCtx.theme.getTheme()
  const eventsBeforeDispose = themeEvents.length
  runtime.dispose()
  setPrefs({ theme: 'paper', accent: '#112233', appearance: { fontSize: 20 } })
  const unregisterAfter = mod.registerTheme('late', {
    label: 'Late',
    light: mySolar.light,
    dark: mySolar.dark,
  })
  unregisterAfter()
  assert.equal(themeEvents.length, eventsBeforeDispose)
  assert.equal(Object.is(capturedCtx.theme.getTheme(), snapBeforeDispose), true)

  mod.resetExternalUiPluginsForTest()
})

test('re-entrant hostPrefs publish delivers monotonic revisions and eager getTheme() + dispose() freezes all getters together', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule({ withMutationObserver: true })
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const hostPrefs = mod.createSource({ theme: 'deepseek', accent: '#4D6BFE' })
  runtime.provide('hostPrefs', hostPrefs)

  let capturedCtx = null
  const seenT1 = []
  const seenT2 = []

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-reentrant-hostprefs-probe',
        factory: () => ({
          apply(ctx) {
            capturedCtx = ctx
            ctx.on('theme/change', (snap) => {
              seenT1.push(snap.revision)
              if (snap.revision === 1) {
                hostPrefs.set({ theme: 'paper', accent: '#e05a2b' })
              }
            })
            ctx.on('theme/change', (snap) => {
              seenT2.push(snap.revision)
            })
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
          id: 'dsh:dsh-reentrant-hostprefs-probe',
          name: 'Reentrant HostPrefs Probe',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-reentrant-hostprefs-probe',
          url: '/api/ui-plugins/files/dsh%3Adsh-reentrant-hostprefs-probe/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-reentrant-hostprefs-probe/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  hostPrefs.set({ theme: 'mono', accent: '#0d0d0d' })
  assert.deepEqual(seenT1, [1, 2], 'T1 receives strictly monotonic revisions')
  assert.deepEqual(seenT2, [1, 2], 'T2 receives strictly monotonic revisions (never [2, 1])')
  assert.equal(capturedCtx.theme.getTheme().active.id, 'paper')

  // DOM flip -> eager getTheme() before MO flush -> immediate dispose() aligns all frozen getters.
  let modeCallbacks = 0
  capturedCtx.theme.subscribe(() => { modeCallbacks += 1 })
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  fakeDoc.documentElement.dataset.dsThemeSource = 'dark'
  assert.equal(capturedCtx.theme.getTheme().active.colorScheme, 'dark')
  runtime.dispose()
  assert.equal(modeCallbacks, 0, 'silent mode sync on dispose must not fire listeners')
  assert.equal(capturedCtx.theme.getTheme().active.colorScheme, 'dark')
  assert.equal(capturedCtx.theme.getSnapshot(), 'dark')
  assert.equal(capturedCtx.theme.mode.getSnapshot(), 'dark')

  mod.resetExternalUiPluginsForTest()
})

test('hostPrefs still pushes theme/change updates when MutationObserver is unavailable', async () => {
  const { mod, sandbox } = loadBundleModule({ withMutationObserver: false })
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const hostPrefs = mod.createSource({})
  runtime.provide('hostPrefs', hostPrefs)

  let capturedCtx = null
  const themeEvents = []
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-bus-no-mo-probe',
        factory: () => ({
          apply(ctx) {
            capturedCtx = ctx
            ctx.on('theme/change', snap => themeEvents.push(snap))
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
          id: 'dsh:dsh-bus-no-mo-probe',
          name: 'Bus No MO Probe',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-bus-no-mo-probe',
          url: '/api/ui-plugins/files/dsh%3Adsh-bus-no-mo-probe/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-bus-no-mo-probe/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  hostPrefs.set({
    theme: 'paper',
    accent: '#d97757',
    appearance: { fontSize: 16, codeFont: 'Fira Code, monospace' },
  })
  assert.equal(themeEvents.length, 1)
  assert.equal(capturedCtx.theme.getTheme().active.id, 'paper')
  assert.equal(capturedCtx.theme.getTheme().fontSizes.text, 16)
  assert.equal(capturedCtx.theme.getTheme().fontFamilies.terminal, '"Fira Code",monospace')

  runtime.dispose()
  hostPrefs.set({ theme: 'mono', appearance: { fontSize: 20 } })
  assert.equal(themeEvents.length, 1)
  assert.equal(capturedCtx.theme.getTheme().active.id, 'paper')

  mod.resetExternalUiPluginsForTest()
})
