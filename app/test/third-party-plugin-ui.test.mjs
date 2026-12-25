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
  export { createRetryablePreparer } from './ui/src/dsh-services-preparer.js'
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
    SIDEBAR_PINNED_SLOT,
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
  export { beginEngineSettingsList, engineCaches, publishEngineSettings, syncEngineSettingsView, updateEngineSettingsNamespace } from './ui/src/engine-settings/state.js'
  export {
    MAX_SIDEBAR_PINNED_ENTRIES,
    SidebarFooterActions,
    SidebarMainPanel,
    SidebarSlotRows,
    useSidebarPanel,
  } from './ui/src/sidebar-slots.js'
  export { PinnedPluginRow, SidebarPinnedRows } from './ui/src/pinned-plugin-rows.js'
  export {
    EMPTY_BOT_ROSTER,
    StackedBotAvatar,
    botAvatarService,
    createBotRosterService,
    projectBotRoster,
  } from './ui/src/bot-appearance.js'
  export {
    createDshCompatServices,
    createDshConfigFormsService,
    createDshConversationService,
    createDshWorkspaceService,
  } from './ui/src/dsh-compat-services.js'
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
    setInterval,
    clearInterval,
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

test('dsh.client inject waits for late services and reruns with scoped cleanup', async () => {
  const { mod, sandbox } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const events = []
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'late-inject-test',
      factory: () => ({
        apply(ctx) {
          events.push('apply')
          ctx.inject(['acme.service'], (scope) => {
            const service = scope['acme.service']
            assert.equal(scope.get('acme.service'), service)
            assert.equal(scope.has('acme.service'), true)
            assert.equal('acme.service' in scope, true)
            events.push(`start:${service.name}`)
            scope.effect(() => {
              events.push(`effect:${service.name}`)
              return () => events.push(`effect-cleanup:${service.name}`)
            })
            return () => events.push(`cleanup:${service.name}`)
          })
          ctx.effect(() => () => events.push('plugin-cleanup'))
        },
      }),
    }),
  })
  const apply = await dshLoader.loadDshClientPlugin({ packageName: 'late-inject-test', url: '/test.js' }, { runtime })
  const unload = runtime.use({ id: 'late-inject-test', apply })
  const takeEvents = () => events.splice(0)
  const a = { name: 'A' }
  const b = { name: 'B' }
  const c = { name: 'C' }
  const d = { name: 'D' }
  try {
    assert.deepEqual(takeEvents(), ['apply'], 'a missing dependency must defer the callback without throwing')

    const releaseA = runtime.provide('acme.service', a)
    assert.deepEqual(takeEvents(), ['start:A', 'effect:A'])

    const releaseB = runtime.provide('acme.service', b)
    assert.deepEqual(takeEvents(), [
      'cleanup:A', 'effect-cleanup:A',
      'start:B', 'effect:B',
    ], 'a newly provided implementation must replace the active dependency run')

    releaseB()
    assert.deepEqual(takeEvents(), [
      'cleanup:B', 'effect-cleanup:B',
      'start:A', 'effect:A',
    ], 'disposing the override must restore and rerun against the previous provider')

    releaseA()
    assert.deepEqual(takeEvents(), ['cleanup:A', 'effect-cleanup:A'])
    assert.deepEqual(takeEvents(), [])

    const releaseC = runtime.provide('acme.service', c)
    assert.deepEqual(takeEvents(), ['start:C', 'effect:C'])
    unload()
    assert.deepEqual(takeEvents(), ['plugin-cleanup', 'cleanup:C', 'effect-cleanup:C'])
    releaseC()
    runtime.provide('acme.service', d)
    assert.deepEqual(takeEvents(), [], 'an unloaded consumer must not rerun for later providers')
  } finally {
    unload()
  }
})

test('dsh.client ctx.provide activates waiting consumers and provider unload tears them down', async () => {
  const { mod, sandbox } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const events = []
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      if (url === '/late-consumer.js') {
        await sandbox.__ModuleLoader__.load({
          id: 'late-consumer',
          factory: () => ({
            apply(ctx) {
              ctx.inject(['acme.late'], (scope) => {
                const service = scope['acme.late']
                events.push(`consumer:start:${service.name}`)
                return () => events.push(`consumer:cleanup:${service.name}`)
              })
            },
          }),
        })
      } else if (url === '/late-provider.js') {
        await sandbox.__ModuleLoader__.load({
          id: 'late-provider',
          factory: () => ({
            apply(ctx) {
              events.push('provider:apply')
              ctx.provide('acme.late', { name: 'A' })
              ctx.effect(() => () => events.push('provider:effect-cleanup'))
            },
          }),
        })
      } else {
        throw new Error(`unexpected plugin URL ${url}`)
      }
    },
  })
  try {
    const consumerApply = await dshLoader.loadDshClientPlugin({ packageName: 'late-consumer', url: '/late-consumer.js' }, { runtime })
    const unloadConsumer = runtime.use({ id: 'late-consumer', apply: consumerApply })
    assert.deepEqual(events, [])

    const providerApply = await dshLoader.loadDshClientPlugin({ packageName: 'late-provider', url: '/late-provider.js' }, { runtime })
    const unloadProvider = runtime.use({ id: 'late-provider', apply: providerApply })
    assert.deepEqual(events, ['provider:apply', 'consumer:start:A'])
    events.length = 0

    unloadProvider()
    assert.deepEqual(events, ['provider:effect-cleanup', 'consumer:cleanup:A'])
    events.length = 0

    runtime.use({ id: 'late-provider-again', apply: providerApply })
    assert.deepEqual(events, ['provider:apply', 'consumer:start:A'])
    unloadConsumer()
    assert.deepEqual(events, ['provider:apply', 'consumer:start:A', 'consumer:cleanup:A'])
  } finally {
    mod.resetExternalUiPluginsForTest()
    runtime.dispose()
  }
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
    const sessionBinding = services.sessions.binding('part')
    assert.equal(sessionBinding.sessionId, 'part')
    assert.equal(services.sessions.binding('part'), sessionBinding)
    assert.equal(services.sessions.binding('constructor'), undefined)
    assert.equal(services.sessions.binding('missing'), undefined)
    assert.equal(services.uiConversation.binding(sessionBinding), services.uiConversation.binding(services.sessions.binding('part')),
      'the native sessions.binding(id) -> uiConversation.binding(binding) chain resolves to one stable binding')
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

test('DSH services preparer deduplicates concurrent work and forgets each rejected attempt', async () => {
  const { mod } = loadBundleModule()
  let calls = 0
  let rejectFirst
  const firstAttempt = new Promise((_resolve, reject) => { rejectFirst = reject })
  const prepare = mod.createRetryablePreparer(() => {
    calls += 1
    if (calls === 1) return firstAttempt
    if (calls === 2) throw new Error('services initializer failed')
    return Promise.resolve(`ready-${calls}`)
  })

  const first = prepare()
  assert.equal(prepare(), first, 'an in-flight import must be shared by concurrent callers')
  rejectFirst(new Error('chunk fetch failed'))
  await assert.rejects(first, /chunk fetch failed/)
  assert.equal(calls, 1)

  const second = prepare()
  assert.notEqual(second, first)
  await assert.rejects(second, /services initializer failed/)
  assert.equal(calls, 2, 'a transient chunk failure must be retried on the next plugin sync')

  const third = prepare()
  assert.equal(prepare(), third, 'successful initialization stays cached')
  assert.equal(await third, 'ready-3')
  assert.equal(prepare(), third)
  assert.equal(calls, 3)
})

test('third-party dsh.client plugin registers a native pinned sidebar item beneath the Main Bot', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const rawRoster = {
    ready: true, mainBotId: 'mesh', mainBotIds: ['mesh'],
    bots: [
      { id: 'mesh', name: 'Mesh', role: 'Engineering delivery', pinned: true, color: 'deepseek', avatar: { shape: 'whale' } },
      { id: 'other', name: 'Other', color: 'green', avatar: { shape: 'star', image: 'data:image/png;base64,AAAA' } },
    ],
  }
  rawRoster.byId = { mesh: rawRoster.bots[0], 'mesh-part': rawRoster.bots[0], other: rawRoster.bots[1] }
  const roster = mod.createBotRosterService(mod.createSource(rawRoster))
  runtime.provide('roster', roster)
  runtime.provide('botAvatar', mod.botAvatarService)
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'supermesh-compat',
      factory: (req) => {
        const React = req('react')
        return {
          apply(ctx) {
            const icon = ({ size }) => React.createElement('svg', { 'data-plugin-icon': 'supermesh', width: size, height: size })
            ctx.slots.register({
              name: 'sidebar.pinned',
              id: 'supermesh',
              options: { label: 'Supermesh', preview: '默认动态', icon },
              component: ({ PinnedRow, id, label, icon: iconProp, bot, active, wide, onSelect, roster: rosterSnap }) => React.createElement(PinnedRow, {
                id,
                label,
                preview: rosterSnap?.ready ? '2 个项目有更新' : '连接中…',
                icon: iconProp,
                bot: bot ?? rosterSnap?.byId?.[rosterSnap.mainBotId],
                active,
                wide,
                onSelect,
              }),
            })
            ctx.slots.register({
              name: 'main',
              key: 'supermesh',
              component: () => React.createElement('div', { 'data-supermesh-panel': '1' }, 'Supermesh dashboard'),
            })
          },
        }
      },
    }),
  })
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:supermesh-compat',
          name: 'Supermesh',
          kind: 'dsh-client',
          packageName: 'supermesh-compat',
          url: '/api/ui-plugins/files/supermesh-compat/client.js',
          assetsBase: '/api/ui-plugins/files/supermesh-compat/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 30))

  const snapshot = roster.getSnapshot()
  assert.equal(snapshot.mainBotId, 'mesh')
  assert.equal(snapshot.byId.mesh.avatar.shape, 'whale')
  assert.equal(snapshot.byId.mesh.avatar.color, 'deepseek')
  assert.equal(slots.list(mod.SIDEBAR_PINNED_SLOT).length, 1)
  assert.equal(slots.list(mod.SIDEBAR_ENTRY_SLOT).length, 0)

  const renderRows = props => mod.renderToStaticMarkup(h(mod.SidebarPinnedRows, {
    registry: slots, wide: true, roster: snapshot, onSelectPanel: () => {}, ...props,
  }))
  const html = renderRows({ activePanel: null })
  assert.match(html, /class="bt-row dsb-pinned-plugin-row"/)
  assert.match(html, /data-plugin-pinned-id="supermesh"/)
  assert.match(html, /bt-row-title">Supermesh</)
  assert.match(html, /class="bt-pin"/)
  assert.match(html, /bt-row-preview">2 个项目有更新</)
  assert.match(html, /class="dsb-pinned-avatar"/)
  assert.match(html, /data-shape="whale"/)
  assert.match(html, /data-plugin-icon="supermesh"/)
  assert.doesNotMatch(html, /aria-current="page"/)
  assert.match(renderRows({ activePanel: 'supermesh' }), /aria-current="page"/)

  // Rail mode keeps the avatar and drops the text body, like native chat rows.
  const railHtml = mod.renderToStaticMarkup(h(mod.SidebarPinnedRows, {
    registry: slots, wide: false, roster: snapshot, activePanel: null, onSelectPanel: () => {},
  }))
  assert.match(railHtml, /data-shape="whale"/)
  assert.doesNotMatch(railHtml, /bt-row-body/)

  const clicked = []
  const row = mod.PinnedPluginRow({
    id: 'supermesh',
    label: 'Supermesh',
    preview: '2 个项目有更新',
    icon: h('i', { 'data-icon': '1' }),
    bot: snapshot.byId.mesh,
    onSelect: () => clicked.push('row'),
  })
  assert.equal(row.type, 'button')
  assert.equal(row.props.className, 'bt-row dsb-pinned-plugin-row')
  row.props.onClick({})
  assert.deepEqual(clicked, ['row'])

  const mainEntry = slots.list(mod.MAIN_PANEL_SLOT).find(entry => entry.key === 'supermesh')
  assert.ok(mainEntry)
  const panelHtml = mod.renderToStaticMarkup(h(mod.SidebarMainPanel, {
    entry: mainEntry,
    onClose: () => {},
    registry: slots,
  }))
  assert.match(panelHtml, /dsb-sidebar-plugin-panel-title">Supermesh</)
  assert.match(panelHtml, /data-supermesh-panel="1"/)

  // Existing official sidebar slots stay untouched and separate from the new slot.
  const legacyHtml = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: slots, wide: true, activePanel: null, onSelectPanel: () => {},
  }))
  assert.doesNotMatch(legacyHtml, /data-plugin-pinned-id/)
  mod.resetExternalUiPluginsForTest()
})

test('pinned sidebar entries respect order/limit and render Bot photos or icon-only avatars', () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const rawRoster = {
    ready: true, mainBotId: 'mesh', mainBotIds: ['mesh'],
    bots: [
      { id: 'mesh', name: 'Mesh', color: 'deepseek', avatar: { shape: 'whale' } },
      { id: 'other', name: 'Other', color: 'green', avatar: { shape: 'star', image: 'data:image/png;base64,AAAA' } },
    ],
  }
  rawRoster.byId = { mesh: rawRoster.bots[0], other: rawRoster.bots[1] }
  const snapshot = mod.projectBotRoster(rawRoster)
  const icon = ({ size }) => h('svg', { 'data-pin-icon': '1', width: size, height: size })
  for (let index = 0; index < 5; index += 1) {
    slots.register({
      name: mod.SIDEBAR_PINNED_SLOT,
      id: `pin-${index}`,
      options: {
        label: `Pinned ${index}`,
        preview: `activity ${index}`,
        priority: index,
        icon,
        ...(index === 0 ? { botId: 'other' } : {}),
        ...(index === 1 ? { bot: null } : {}),
      },
      component: ({ PinnedRow, ...props }) => h(PinnedRow, props),
    })
  }
  assert.equal(mod.MAX_SIDEBAR_PINNED_ENTRIES, 3)
  const html = mod.renderToStaticMarkup(h(mod.SidebarPinnedRows, {
    registry: slots, wide: true, roster: snapshot, activePanel: null, onSelectPanel: () => {},
  }))
  assert.match(html, /data-plugin-pinned-id="pin-0"/)
  assert.match(html, /data-plugin-pinned-id="pin-1"/)
  assert.match(html, /data-plugin-pinned-id="pin-2"/)
  assert.doesNotMatch(html, /data-plugin-pinned-id="pin-3"/)
  assert.doesNotMatch(html, /data-plugin-pinned-id="pin-4"/)
  // pin-0 selects the uploaded-photo Bot; pin-1 opts out of the Bot layer entirely.
  assert.match(html, /bt-mark-img"[^>]*src="data:image\/png;base64,AAAA"/)
  assert.match(html, /dsb-pinned-avatar dsb-pinned-avatar-solo/)
  const capped = mod.renderToStaticMarkup(h(mod.SidebarPinnedRows, {
    registry: slots, wide: true, roster: snapshot, activePanel: null, onSelectPanel: () => {}, limit: 1,
  }))
  assert.match(capped, /data-plugin-pinned-id="pin-0"/)
  assert.doesNotMatch(capped, /data-plugin-pinned-id="pin-1"/)
})

test('Bot roster projection is read-only, resolves part ids, and dedupes unrelated updates', async () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const mesh = { id: 'mesh', sessionId: 'mesh-part', parts: ['mesh', 'mesh-part'], name: 'Mesh', role: 'Engineering delivery', pinned: true, color: 'deepseek', workDir: '/private/work', instructions: 'private prompt', avatar: { shape: 'whale' } }
  const other = { id: 'other', sessionId: 'other-part', name: 'Other', color: 'green', avatar: { shape: 'star', image: 'data:image/png;base64,AAAA' } }
  const raw = { ready: true, mainBotId: 'mesh', mainBotIds: ['mesh'], bots: [mesh, other], byId: { mesh, 'mesh-part': mesh, other, 'other-part': other } }
  const rosterSource = mod.createSource(raw)
  const opened = []
  const services = mod.createDshSessionServices({
    shown: mod.createSource(null),
    sessions: mod.createSource({ ids: ['session-9'], byId: { 'session-9': { id: 'session-9' } } }),
    status: mod.createSource(new Map()),
    roster: rosterSource,
    fetchImpl: async () => { throw new Error('settings RPC must stay lazy') },
    openSession: id => opened.push(id),
  })
  const snapshot = services.roster.getSnapshot()
  assert.equal(snapshot.ready, true)
  assert.equal(snapshot.mainBotId, 'mesh')
  assert.equal(snapshot.bots.length, 2)
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.bots), true)
  assert.equal(Object.isFrozen(snapshot.byId.mesh.avatar), true)
  assert.equal(snapshot.byId.mesh.avatar.shape, 'whale')
  assert.equal(snapshot.byId.mesh.avatar.color, 'deepseek')
  assert.equal(snapshot.byId.other.avatar.shape, 'star')
  assert.equal(snapshot.byId.other.avatar.color, 'green')
  assert.equal(snapshot.byId.other.avatar.image, 'data:image/png;base64,AAAA')
  assert.equal(snapshot.byId.mesh.main, true)
  assert.equal(snapshot.byId.mesh.pinned, true)
  assert.equal(Object.hasOwn(snapshot.byId.mesh, 'workDir'), false)
  assert.equal(Object.hasOwn(snapshot.byId.mesh, 'instructions'), false)
  assert.equal(Object.hasOwn(snapshot.byId.mesh, 'sessionId'), false)
  assert.equal(services.roster.get('mesh-part'), snapshot.byId.mesh)
  assert.equal(services.roster.get('other-part'), snapshot.byId.other)
  assert.equal(services.roster.get('missing'), undefined)

  let updates = 0
  const stop = services.roster.subscribe(() => { updates += 1 })
  try {
    rosterSource.set({ ...raw, revision: 99 })
    assert.equal(updates, 0, 'unrelated roster changes keep the snapshot and skip listeners')
    const recolored = { ...mesh, color: 'blue' }
    rosterSource.set({ ...raw, bots: [recolored, other], byId: { mesh: recolored, 'mesh-part': recolored, other, 'other-part': other } })
    assert.equal(updates, 1)
    assert.equal(services.roster.getSnapshot().byId.mesh.avatar.color, 'blue')
  } finally {
    stop()
  }

  const avatarHtml = mod.renderToStaticMarkup(h(mod.botAvatarService.BotAvatar, { bot: snapshot.byId.mesh, size: 36 }))
  assert.equal(services.botAvatar, mod.botAvatarService)
  assert.match(avatarHtml, /data-shape="whale"/)
  const stackedHtml = mod.renderToStaticMarkup(h(mod.botAvatarService.StackedAvatar, {
    bot: snapshot.byId.other,
    icon: h('span', { 'data-overlay': '1' }, 'S'),
    size: 36,
  }))
  assert.match(stackedHtml, /dsb-pinned-avatar/)
  assert.match(stackedHtml, /bt-mark-img/)
  assert.match(stackedHtml, /data-overlay="1"/)

  services.uiWorkspace.openSession({ sessionId: 'session-9' })
  assert.deepEqual(opened, ['session-9'])
  assert.throws(
    () => services.uiWorkspace.openSession({ sessionId: 'ghost-session' }),
    error => error.code === 'DSBOT_UNKNOWN_SESSION',
  )
  assert.throws(
    () => services.uiWorkspace.openSession({ parentSessionId: 'session-9', childSessionId: 'child-9' }),
    error => error.code === 'DSBOT_UNSUPPORTED',
  )
  assert.deepEqual(opened, ['session-9'])
  await assert.rejects(() => services.uiWorkspace.pickDirectory(), error => error.code === 'DSBOT_UNSUPPORTED')
  let cleaned = 0
  const disposeAccess = services.uiWorkspace.whenAccess('workspace-1', 'read', () => () => { cleaned += 1 })
  disposeAccess()
  assert.equal(cleaned, 1)
  await assert.rejects(
    () => services.uiWorkspace.forkSession('session-9'),
    error => error.code === 'DSBOT_UNSUPPORTED' && /uiWorkspace\.forkSession/.test(error.message),
  )
  assert.equal(typeof services.uiConversation.binding, 'function')
  assert.equal(typeof services.configForms.describe, 'function')
})

test('dsh.client bridge exposes uiConversation, uiWorkspace and configForms wired to DS Bot host engine settings', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const calls = []
  const namespaces = new Map([
    ['ui-chat', { ns: 'ui-chat', revision: 3, value: { enterToSend: true }, base: { enterToSend: false }, user: { enterToSend: true }, writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [] }],
    ['ui-settings', { ns: 'ui-settings', revision: 1, value: { enabled: false }, base: { enabled: false }, user: {}, writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [] }],
  ])
  let failNextWrite = false
  const callImpl = async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'engine-settings-list') {
      return { available: true, writable: true, documentPath: 'C:/t114-demo/settings.json', namespaces: Array.from(namespaces.values()) }
    }
    if (endpoint === 'engine-settings-mutate') {
      const current = payload && namespaces.get(payload.ns)
      if (!current) throw Object.assign(new Error('unknown namespace'), { code: 'bot/not-found' })
      if (failNextWrite) {
        failNextWrite = false
        throw Object.assign(new Error('stale revision'), { code: 'bot/stale' })
      }
      const value = JSON.parse(JSON.stringify(current.value ?? {}))
      for (const op of payload.ops ?? []) {
        const field = op.path?.[0]
        if (op.op === 'set') value[field] = op.value
        else if (op.op === 'unset') delete value[field]
      }
      const next = { ...current, revision: current.revision + 1, value, user: value }
      namespaces.set(payload.ns, next)
      return next
    }
    throw new Error(`unexpected host endpoint ${endpoint}`)
  }
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({}) })
  const opened = []
  const conversationService = mod.createDshConversationService()
  runtime.provide('uiConversation', conversationService)
  class WorkspaceHost {
    constructor(inner) { this.inner = inner }
    openSession(id) { return this.inner.openSession(id) }
    forkSession(id) { return this.inner.forkSession(id) }
    whenAccess(...args) { return this.inner.whenAccess(...args) }
  }
  runtime.provide('uiWorkspace', new WorkspaceHost(mod.createDshWorkspaceService({ openSession: id => opened.push(id) })))
  const throwingSession = {}
  Object.defineProperty(throwingSession, 'explode', { get() { throw new Error('must stay contained') } })
  runtime.provide('uiSession', throwingSession)
  const configForms = mod.createDshConfigFormsService({ call: callImpl })
  runtime.provide('configForms', configForms)
  let servedNames = null
  let servedDisposed = false
  const forms = []
  let lateScope
  let manualStops
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    fetchImpl,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'needs-core',
      factory: (req) => {
        const React = req('react')
        return {
          apply(ctx) {
            ctx.inject(['uiConversation', 'uiWorkspace', 'configForms'], (scope) => {
              lateScope = scope
              for (const name of ['uiConversation', 'uiWorkspace', 'configForms', 'configForms.developerTools', 'uiConversation.views']) {
                if (scope.get(name) === undefined) throw new Error(`missing ${name}`)
                assert.equal(scope.has(name), true)
              }
              for (const unsafe of ['configForms.__proto__', 'configForms.constructor', 'uiConversation.views.register.prototype', 'uiSession.explode']) {
                assert.equal(scope.get(unsafe), undefined)
                assert.equal(scope.has(unsafe), false)
              }
              assert.notEqual(scope.configForms, runtime.get('configForms'))
              assert.notEqual(scope.uiWorkspace, runtime.get('uiWorkspace'))
              scope.uiConversation.views.register({ target: 'plugin-target', create: () => ({}) })
              manualStops = {
                view: scope.uiConversation.views.register({ target: 'manual-view', create: () => ({}) }),
                event: scope.uiConversation.events.subscribe(() => {}),
                served: scope.configForms.whileServed(['ui-chat'], () => () => {}),
                access: scope.uiWorkspace.whenAccess('workspace-1', 'read', () => () => {}),
                describe: scope.configForms.describe().subscribe(() => {}),
                developer: scope.configForms.developerTools.enabled.subscribe(() => {}),
              }
              const binding = scope.uiConversation.binding('session-a')
              binding.activate('plugin-target')
              const chat = binding.target('chat')
              const form = scope.configForms.get('ui-chat')
              forms.push(form)
              scope.uiWorkspace.openSession('session-9')
              scope.configForms.whileServed(['ui-chat'], served => {
                servedNames = Array.from(served)
                return () => { servedDisposed = true }
              })
              scope.slots.register({
                name: 'shell.overlay',
                id: 'needs-core',
                component: () => {
                  const snap = form.getSnapshot()
                  return React.createElement('div', {
                    'data-compat-view': scope.uiConversation.views.entries().length,
                    'data-compat-active': String(binding.snapshot.getSnapshot().activeTargets.has('plugin-target')),
                    'data-chat': String(chat.getSnapshot()),
                    'data-form-status': snap.status,
                    'data-enter': String(snap.value?.enterToSend ?? 'none'),
                    'data-dev': String(scope.configForms.developerTools.enabled.getSnapshot()),
                  }, 'bridge-ready')
                },
              })
            })
          },
        }
      },
    }),
  })
  const waitFor = async (predicate) => {
    for (let index = 0; index < 200; index += 1) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('timed out waiting for bridge state')
  }
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:needs-core',
          name: 'Needs Core',
          kind: 'dsh-client',
          packageName: 'needs-core',
          url: '/api/ui-plugins/files/needs-core/client.js',
          assetsBase: '/api/ui-plugins/files/needs-core/',
        }],
      }),
    }),
  })
  await waitFor(() => forms[0]?.getSnapshot().status === 'ready')
  assert.deepEqual(opened, ['session-9'])
  assert.equal(calls[0].endpoint, 'engine-settings-list')
  assert.equal(calls[0].payload, undefined)
  assert.deepEqual(servedNames.sort(), ['ui-chat', 'ui-settings'])
  assert.equal(forms[0].getSnapshot().value.enterToSend, true)
  const overlayHtml = mod.renderToStaticMarkup(h(mod.ShellOverlayHost, { registry: slots }))
  assert.match(overlayHtml, /data-compat-view="2"/)
  assert.match(overlayHtml, /data-compat-active="true"/)
  assert.match(overlayHtml, /data-chat="undefined"/)
  assert.match(overlayHtml, /data-form-status="ready"/)
  assert.match(overlayHtml, /data-enter="true"/)
  assert.match(overlayHtml, /data-dev="false"/)
  for (const [name, stop] of Object.entries(manualStops)) {
    assert.equal(typeof stop, 'function', `${name} cleanup is callable while active`)
    stop()
  }
  assert.equal(conversationService.views.get('manual-view'), undefined)

  assert.equal(await forms[0].set('enterToSend', false), true)
  const mutateCall = calls.find(call => call.endpoint === 'engine-settings-mutate')
  assert.deepEqual(JSON.parse(JSON.stringify(mutateCall.payload)), {
    ns: 'ui-chat', ops: [{ op: 'set', path: ['enterToSend'], value: false }], expectedRevision: 3,
  })
  assert.equal(forms[0].getSnapshot().value.enterToSend, false)
  assert.equal(forms[0].getSnapshot().revision, 4)

  failNextWrite = true
  const before = calls.filter(call => call.endpoint === 'engine-settings-list').length
  assert.equal(await forms[0].set('enterToSend', true), false)
  assert.equal(calls.filter(call => call.endpoint === 'engine-settings-list').length, before + 2,
    'host-backed writes refresh before submitting and reload again after a stale refusal')
  assert.equal(forms[0].getSnapshot().value.enterToSend, false)

  failNextWrite = true
  assert.equal(await forms[0].set('enterToSend', true), false)
  assert.equal(forms[0].getSnapshot().value.enterToSend, false)

  assert.equal(await forms[0].unset('enterToSend'), true)
  assert.equal(Object.hasOwn(forms[0].getSnapshot().value, 'enterToSend'), false)
  await assert.rejects(
    () => runtime.get('uiWorkspace').forkSession('session-9'),
    error => error.code === 'DSBOT_UNSUPPORTED',
  )

  const dev = runtime.get('configForms').developerTools
  await dev.setEnabled(true)
  await waitFor(() => dev.enabled.getSnapshot() === true)
  await runtime.get('configForms').get('ui-settings').set('enabled', false)
  await waitFor(() => dev.enabled.getSnapshot() === false)

  // The bound form cache is per plugin and drops a form after manual disposal.
  assert.equal(lateScope.configForms.get('ui-chat'), forms[0])
  await forms[0].dispose()
  const freshForm = lateScope.configForms.get('ui-chat')
  assert.notEqual(freshForm, forms[0])
  assert.equal(freshForm.getSnapshot().status, 'ready')

  mod.resetExternalUiPluginsForTest()
  assert.equal(servedDisposed, true)
  assert.equal(conversationService.views.get('plugin-target'), undefined)
  assert.equal(forms[0].getSnapshot().status, 'ready')
  // Late callbacks from an unloaded plugin cannot mutate shared registries or create live forms.
  const lateStop = lateScope.uiConversation.views.register({ target: 'late-view', create: () => ({}) })
  assert.equal(typeof lateStop, 'function')
  lateStop()
  assert.equal(conversationService.views.get('late-view'), undefined)
  const lateForm = lateScope.configForms.get('ui-chat')
  assert.equal(lateForm.getSnapshot().status, 'unavailable')
  assert.equal(lateForm.getSnapshot(), lateForm.getSnapshot(), 'inert form snapshot identity is stable')
  assert.equal(typeof lateScope.configForms.describe().subscribe(() => {}), 'function')
  assert.equal(await lateForm.set('enterToSend', true), false)
  lateScope.uiWorkspace.openSession('session-late')
  assert.deepEqual(opened, ['session-9'])
  await freshForm.dispose()
  await forms[0].dispose()
})

test('DSH compat services cache observables and normalize workspace targets and user-text rules', async () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const opened = []
  const workspace = mod.createDshWorkspaceService({ openSession: id => opened.push(id) })
  assert.throws(
    () => workspace.openSession({ parentSessionId: 'parent-1', childSessionId: 'child-7' }),
    error => error.code === 'DSBOT_UNSUPPORTED',
  )
  workspace.openSession({ sessionId: 'child-7' })
  assert.deepEqual(opened, ['child-7'])
  let cleaned = 0
  const disposeAccess = workspace.whenAccess('workspace-1', 'read', () => () => { cleaned += 1 })
  disposeAccess()
  disposeAccess()
  assert.equal(cleaned, 1)
  await assert.rejects(() => workspace.startSession(), error => error.code === 'DSBOT_UNSUPPORTED')
  const validatedOpened = []
  const validated = mod.createDshWorkspaceService({
    openSession: id => validatedOpened.push(id),
    sessions: mod.createSource({ ids: [], byId: {} }),
    roster: mod.createSource({ ready: true, byId: {}, roomsById: {}, agentsById: {}, agentOf: {} }),
  })
  for (const inherited of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => validated.openSession(inherited), error => error.code === 'DSBOT_UNKNOWN_SESSION', inherited)
  }
  assert.deepEqual(validatedOpened, [], 'prototype keys never become ghost sessions')

  const conversation = mod.createDshConversationService()
  const ids = conversation.interactions.getSnapshot()
  assert.equal(conversation.interactions.getSnapshot(), ids)
  const routes = conversation.events.forEvent('one')
  assert.notEqual(conversation.events.forEvent('two'), routes)
  assert.equal(routes.size, 0)
  routes.add('polluted')
  assert.equal(conversation.events.forEvent('three').size, 0, 'event route sets must not be shared mutable state')
  const stopInteraction = conversation.interactions.register({ id: 'mention' })
  assert.deepEqual(Array.from(conversation.interactions.getSnapshot()), ['mention'])
  stopInteraction()

  const stopRule = conversation.userText.register({
    id: 'bot-ref',
    order: 5,
    match(text, from) {
      const start = text.indexOf('@bot', from)
      return start < 0 ? undefined : { id: 'bot-ref', start, end: start + 4, data: { ref: 'bot' } }
    },
  })
  const evaluate = conversation.userText.createEvaluator()
  const nodes = evaluate({ text: 'hi @bot!', facts: {} })
  assert.deepEqual(JSON.parse(JSON.stringify(nodes.map(node => [node.id, node.start, node.end]))), [['text', 0, 3], ['bot-ref', 3, 7], ['text', 7, 8]])
  stopRule()
  assert.deepEqual(JSON.parse(JSON.stringify(conversation.userText.createEvaluator()({ text: 'hi @bot!', facts: {} }).map(node => node.id))), ['text'])

  const offline = mod.createDshConfigFormsService({ call: async () => { throw new Error('settings offline') } })
  const face = offline.describe()
  await face.ensure()
  assert.match(face.getSnapshot().error, /settings offline/)
  const failedForm = offline.get('ui-chat')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(failedForm.getSnapshot().status, 'unavailable')
  assert.match(failedForm.getSnapshot().error, /settings offline/)
  assert.equal(face.acceptView, undefined, 'describe faces expose no shared-mirror write API')

  const snapshot = mod.projectBotRoster({
    ready: true, mainBotId: 'mesh',
    bots: [{ id: 'mesh', name: 'Mesh', color: 'deepseek', avatar: { shape: 'whale' } }],
  })
  const labelled = mod.renderToStaticMarkup(h(mod.StackedBotAvatar, { bot: snapshot.byId.mesh, label: 'Mesh', size: 36 }))
  assert.match(labelled, /role="img" aria-label="Mesh"/)
  const decorative = mod.renderToStaticMarkup(h(mod.StackedBotAvatar, { bot: snapshot.byId.mesh, size: 36 }))
  assert.match(decorative, /aria-hidden="true"/)
})

test('configForms stays coherent with Engine settings writes and refuses secret-dropping mutations', async () => {
  const { mod } = loadBundleModule()
  const clone = value => JSON.parse(JSON.stringify(value))
  const namespaces = new Map([
    ['ui-chat', { ns: 'ui-chat', revision: 3, value: { enterToSend: true }, base: { enterToSend: false }, user: { enterToSend: true }, writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [] }],
    ['svc', { ns: 'svc', revision: 1, value: { label: 'x', key: {} }, base: {}, user: { label: 'x' }, writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [{ path: ['key', 'apiKey'], set: true }] }],
  ])
  const calls = []
  const callImpl = async (endpoint, payload) => {
    calls.push({ endpoint, payload: payload === undefined ? undefined : clone(payload) })
    if (endpoint === 'engine-settings-list') {
      return { available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces: Array.from(namespaces.values()).map(clone) }
    }
    if (endpoint === 'engine-settings-mutate') {
      const current = namespaces.get(payload.ns)
      if (!current) throw Object.assign(new Error('unknown namespace'), { code: 'bot/not-found' })
      if (payload.expectedRevision !== current.revision) throw Object.assign(new Error('stale revision'), { code: 'bot/stale' })
      const value = clone(current.value ?? {})
      for (const op of payload.ops ?? []) {
        const field = op.path?.[0]
        if (op.op === 'set') value[field] = op.value
        else if (op.op === 'unset') delete value[field]
      }
      const next = { ...current, revision: current.revision + 1, value, user: value }
      namespaces.set(payload.ns, next)
      return clone(next)
    }
    throw new Error(`unexpected host endpoint ${endpoint}`)
  }
  mod.publishEngineSettings({ available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces: Array.from(namespaces.values()).map(clone) })
  const service = mod.createDshConfigFormsService({ call: callImpl })
  assert.equal(service.developerTools.enabled.getSnapshot(), undefined, 'unloaded developer preference is unknown, not false')
  const chat = service.get('ui-chat')
  const svc = service.get('svc')
  const waitFor = async (predicate) => {
    for (let index = 0; index < 200; index += 1) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('timed out waiting for form state')
  }
  await waitFor(() => chat.getSnapshot().status === 'ready' && svc.getSnapshot().status === 'ready')
  assert.equal(service.developerTools.enabled.getSnapshot(), undefined, 'missing ui-settings namespace keeps developer preference unavailable')
  const describeFace = service.describe()
  assert.equal(describeFace.acceptView, undefined)

  // Engine settings UI updates the shared cache; an already mounted plugin form follows it.
  const external = { ...namespaces.get('ui-chat'), revision: 4, value: { enterToSend: false }, user: { enterToSend: false } }
  namespaces.set('ui-chat', external)
  mod.updateEngineSettingsNamespace(clone(external))
  assert.equal(chat.getSnapshot().value.enterToSend, false)
  assert.equal(chat.getSnapshot().revision, 4)

  // A plugin write updates the shared cache and mounted Engine settings state.
  assert.equal(await chat.set('enterToSend', true), true)
  assert.equal(mod.engineCaches.settings.namespaces.find(entry => entry.ns === 'ui-chat').value.enterToSend, true)
  assert.equal(mod.engineCaches.settings.namespaces.find(entry => entry.ns === 'ui-chat').revision, 5)

  // A redacted nested secret may not be silently removed by writing back a partial object.
  const beforeSecret = calls.filter(call => call.endpoint === 'engine-settings-mutate').length
  assert.equal(await svc.set('key', {}), false)
  assert.equal(await svc.set('key', { apiKey: 'redacted-placeholder' }), true)
  assert.equal(calls.filter(call => call.endpoint === 'engine-settings-mutate').length, beforeSecret + 1)
  assert.equal(await svc.unset('key'), false, 'unsetting the parent field may not delete a saved child secret')
  assert.equal(await svc.mutate([{ op: 'unset', path: ['key', 'apiKey'] }]), false, 'unsetting the secret path itself is refused')
  assert.equal(await svc.mutate([{ op: 'set', path: ['label'], value: 'y' }, { op: 'unset', path: ['key'] }]), false)
  assert.equal(calls.filter(call => call.endpoint === 'engine-settings-mutate').length, beforeSecret + 1,
    'secret-dropping batches are rejected before reaching the host')

  // Structured clone failures become rejected Promises instead of synchronous throws.
  const bigintAttempt = svc.set('limit', 1n)
  assert.equal(typeof bigintAttempt.then, 'function')
  await assert.rejects(bigintAttempt, /BigInt/)
  const circular = {}
  circular.self = circular
  await assert.rejects(svc.set('circular', circular), /circular/i)

  // Callbacks without a cleanup function are still registered exactly once.
  let registrations = 0
  const stopServed = service.whileServed(['ui-chat'], () => { registrations += 1 })
  assert.equal(registrations, 1)
  assert.equal(await chat.set('enterToSend', false), true)
  assert.equal(registrations, 1)
  stopServed()
  stopServed()

  await chat.dispose()
  assert.equal(await chat.set('limit', 1n), false, 'disposed forms refuse before cloning')
  await svc.dispose()
})

test('configForms retries failed initial loads, recovers after internal write failures and accepts disposed in-flight writes', async () => {
  const { mod } = loadBundleModule()
  const clone = value => JSON.parse(JSON.stringify(value))
  const namespace = { ns: 'ui-chat', revision: 1, value: { enterToSend: true }, base: {}, user: { enterToSend: true }, writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [] }
  let listAttempts = 0
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const retrying = mod.createDshConfigFormsService({
    call: async (endpoint) => {
      if (endpoint === 'engine-settings-list') {
        listAttempts += 1
        if (listAttempts === 1) throw Object.assign(new Error('offline at startup'), { code: 'NETWORK' })
        return { available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces: [clone(namespace)] }
      }
      throw new Error(`unexpected ${endpoint}`)
    },
  })
  const recovering = retrying.get('ui-chat')
  await delay(0)
  assert.equal(recovering.getSnapshot().status, 'unavailable')
  assert.match(recovering.getSnapshot().error, /offline at startup/)
  await delay(1150)
  for (let index = 0; index < 100 && recovering.getSnapshot().status !== 'ready'; index += 1) await delay(10)
  assert.equal(recovering.getSnapshot().status, 'ready')
  assert.equal(recovering.getSnapshot().value.enterToSend, true)
  await recovering.dispose()

  let networkFailure = true
  let releaseWrite
  let hostRevision = 1
  let hostValue = { enterToSend: true }
  const service = mod.createDshConfigFormsService({
    call: async (endpoint, payload) => {
      if (endpoint === 'engine-settings-list') {
        return { available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces: [{ ...namespace, revision: hostRevision, value: clone(hostValue) }] }
      }
      if (endpoint === 'engine-settings-mutate') {
        if (payload.ops?.[0]?.value === 'network') {
          networkFailure = false
          hostRevision += 1
          hostValue = { enterToSend: false }
          throw new Error('network dropped after commit')
        }
        if (payload.ops?.[0]?.value === 'wait') {
          await new Promise(resolve => { releaseWrite = resolve })
        }
        hostRevision += 1
        hostValue = { ...hostValue, ...Object.fromEntries((payload.ops ?? []).filter(op => op.op === 'set').map(op => [op.path[0], op.value])) }
        return { ...namespace, revision: hostRevision, value: clone(hostValue), user: clone(hostValue) }
      }
      throw new Error(`unexpected ${endpoint}`)
    },
  })
  const form = service.get('ui-chat')
  for (let index = 0; index < 100 && form.getSnapshot().status !== 'ready'; index += 1) await delay(10)
  // The host committed the first write before the transport failed. Rejection still recovers the revision.
  assert.equal(networkFailure, true)
  await assert.rejects(() => form.set('enterToSend', 'network'), /network dropped/)
  assert.equal(form.getSnapshot().value.enterToSend, false)
  assert.equal(form.getSnapshot().revision, 2)
  // Disposing while a write is in flight must not drop the host's accepted view.
  const pending = form.set('enterToSend', 'wait')
  for (let index = 0; index < 100 && releaseWrite === undefined; index += 1) await delay(5)
  assert.equal(typeof releaseWrite, 'function')
  const disposing = form.dispose()
  releaseWrite()
  assert.equal(await pending, true)
  await disposing
  assert.equal(service.describe().getSnapshot().view.namespaces.find(entry => entry.ns === 'ui-chat').revision, 3)
})

test('conversation bindings follow view lifetime and resolve attachment and workspace images through the host', async () => {
  const { mod } = loadBundleModule()
  const imageCalls = []
  let workspaceBytes = 'QkJC'
  let workspaceRev = 'rev-1'
  const conversation = mod.createDshConversationService({
    call: async (endpoint, payload) => {
      imageCalls.push({ endpoint, payload: JSON.parse(JSON.stringify(payload)) })
      if (endpoint === 'image') return { mime: 'image/png', data: 'QUFB' }
      if (endpoint === 'markdown-image') {
        if (payload.knownRev === workspaceRev) return { mime: 'image/jpeg', unchanged: true, rev: workspaceRev }
        return { mime: 'image/jpeg', bytes: workspaceBytes, rev: workspaceRev }
      }
      throw new Error(`unexpected ${endpoint}`)
    },
  })
  const empty = Object.freeze({ title: 'Empty dashboard' })
  const disposeView = conversation.views.register({ target: 'dash', create: () => ({ empty }) })
  const sourceA = { sessionId: 's1', ctx: {} }
  const sourceB = { sessionId: 's1', ctx: {} }
  const bindingA = conversation.binding(sourceA)
  assert.equal(conversation.binding(sourceA), bindingA)
  assert.notEqual(conversation.binding(sourceB), bindingA, 'distinct Session bindings must not collide by session id')
  bindingA.activate('dash')
  assert.equal(bindingA.snapshot.getSnapshot().activeTargets.has('dash'), true)
  assert.equal(bindingA.snapshot.getSnapshot().views.get('dash'), empty)
  assert.equal(conversation.binding(sourceB).snapshot.getSnapshot().activeTargets.has('dash'), false)
  disposeView()
  assert.equal(bindingA.snapshot.getSnapshot().activeTargets.has('dash'), false, 'unregistered views leave activeTargets')
  assert.equal(bindingA.snapshot.getSnapshot().views.get('dash'), undefined)
  const hotBinding = conversation.binding('lru-hot')
  let evictedBinding
  for (let index = 0; index < 63; index += 1) {
    const created = conversation.binding(`lru-${index}`)
    if (index === 0) evictedBinding = created
  }
  assert.equal(conversation.binding('lru-hot'), hotBinding, 'recently used binding survives cache churn')
  conversation.binding('lru-extra')
  assert.equal(conversation.binding('lru-hot'), hotBinding, 'touching a binding refreshes its LRU position')
  assert.notEqual(conversation.binding('lru-0'), evictedBinding, 'dormant bindings are bounded and can be recreated')
  const disposePinnedView = conversation.views.register({ target: 'pinned-view', create: () => ({ empty }) })
  const pinnedString = conversation.binding('lru-pinned')
  pinnedString.activate('pinned-view')
  bindingA.activate('pinned-view')
  const subscribedBinding = conversation.binding('lru-subscribed')
  const offSubscribed = subscribedBinding.snapshot.subscribe(() => {})
  for (let index = 0; index < 100; index += 1) conversation.binding(`lru-churn-${index}`)
  assert.equal(conversation.binding('lru-pinned'), pinnedString, 'active string bindings survive cache churn')
  assert.equal(pinnedString.snapshot.getSnapshot().activeTargets.has('pinned-view'), true)
  assert.equal(conversation.binding('lru-subscribed'), subscribedBinding, 'subscribed string bindings survive cache churn')
  assert.equal(conversation.binding(sourceA), bindingA, 'object bindings remain identity-stable while their source lives')
  assert.equal(bindingA.snapshot.getSnapshot().activeTargets.has('pinned-view'), true)
  disposePinnedView()
  for (const binding of [pinnedString, bindingA]) {
    assert.equal(binding.snapshot.getSnapshot().activeTargets.has('pinned-view'), false, 'view removal clears state on every live binding')
  }
  offSubscribed()

  const attachment = { attachmentId: 'att-1', mediaType: 'image/png' }
  const first = conversation.imageUrl('s1', attachment)
  assert.equal(conversation.imageUrl('s1', attachment), first, 'concurrent attachment reads share one request')
  assert.equal(await first, 'data:image/png;base64,QUFB')
  assert.equal(conversation.peekImageUrl('s1', attachment), 'data:image/png;base64,QUFB')
  assert.equal(conversation.peekImageUrl('other', attachment), undefined)
  assert.deepEqual(imageCalls[0], { endpoint: 'image', payload: { sessionId: 's1', attachmentId: 'att-1', preview: true } })
  const pathRef = { path: 'assets/pic.jpg', botId: 'mesh' }
  assert.equal(await conversation.imageUrl('s1', pathRef), 'data:image/jpeg;base64,QkJC')
  assert.deepEqual(imageCalls[1], { endpoint: 'markdown-image', payload: { sessionId: 's1', path: 'assets/pic.jpg', botId: 'mesh' } })
  assert.equal(conversation.peekImageUrl('s1', pathRef), 'data:image/jpeg;base64,QkJC')
  workspaceBytes = 'RkZG'
  workspaceRev = 'rev-2'
  assert.equal(await conversation.imageUrl('s1', pathRef), 'data:image/jpeg;base64,RkZG', 'overwritten workspace images are revalidated by rev')
  assert.deepEqual(imageCalls[2], {
    endpoint: 'markdown-image',
    payload: { sessionId: 's1', path: 'assets/pic.jpg', botId: 'mesh', knownRev: 'rev-1' },
  })
  assert.equal(await conversation.imageUrl('s1', pathRef), 'data:image/jpeg;base64,RkZG')
  assert.deepEqual(imageCalls[3].payload.knownRev, 'rev-2')
  for (let index = 0; index < 40; index += 1) {
    assert.equal(await conversation.imageUrl('s1', { attachmentId: `churn-${index}` }), 'data:image/png;base64,QUFB')
  }
  assert.equal(conversation.peekImageUrl('s1', { attachmentId: 'churn-0' }), undefined, 'old attachment data URLs are evicted')
  assert.equal(conversation.peekImageUrl('s1', { attachmentId: 'churn-39' }), 'data:image/png;base64,QUFB')
  const callsBeforeRefetch = imageCalls.length
  await conversation.imageUrl('s1', { attachmentId: 'churn-0' })
  assert.equal(imageCalls.length, callsBeforeRefetch + 1, 'evicted images are fetched again rather than pinned forever')
  assert.equal(await conversation.imageUrl('s1', { url: 'blob:preview' }), 'blob:preview')
  await assert.rejects(() => conversation.imageUrl('s1', { unknown: 'shape' }), error => error.code === 'DSBOT_UNSUPPORTED')
  const failing = mod.createDshConversationService({ call: async () => ({}) })
  await assert.rejects(() => failing.imageUrl('s1', { attachmentId: 'missing' }), error => error.code === 'DSBOT_IMAGE_UNAVAILABLE')
})

test('pinned rows route by slot key, preserve memo icons, resolve raw aliases and keep projected rosters idempotent', () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const MemoIcon = mod.React.memo(function MemoIcon({ size }) {
    return h('svg', { 'data-memo-icon': '1', width: size, height: size })
  })
  const rawRoster = {
    ready: true, mainBotIds: ['mesh'], mainBotId: 'mesh',
    bots: [
      { id: 'mesh', name: 'Mesh', role: 'Engineering delivery', color: 'deepseek', avatar: { shape: 'whale' } },
      { id: 'other', name: 'Other', color: 'green', avatar: { shape: 'star', image: 'data:image/png;base64,AAAA' } },
    ],
  }
  rawRoster.byId = { mesh: rawRoster.bots[0], 'mesh-part': rawRoster.bots[0], other: rawRoster.bots[1], 'other-part': rawRoster.bots[1] }
  const projected = mod.projectBotRoster(rawRoster)
  const reprojected = mod.projectBotRoster(projected)
  assert.equal(reprojected.mainBotId, 'mesh')
  assert.equal(reprojected.byId.mesh.main, true)
  assert.equal(reprojected.byId.mesh.avatar.shape, 'whale')

  let selected = null
  slots.register({
    name: mod.SIDEBAR_PINNED_SLOT,
    id: 'hub-row', key: 'hub',
    options: { label: 'Hub', preview: 'Live', icon: MemoIcon, botId: 'other-part' },
    component: props => h(props.PinnedRow, props),
  })
  slots.register({
    name: mod.SIDEBAR_PINNED_SLOT,
    id: 'missing-bot', key: 'missing-bot',
    options: { label: 'Missing', icon: MemoIcon, botId: 'does-not-exist' },
    component: props => h(props.PinnedRow, props),
  })
  for (const key of ['constructor', 'toString', '__proto__']) {
    slots.register({
      name: mod.SIDEBAR_PINNED_SLOT,
      id: `proto-${key}`, key: `proto-${key}`,
      options: { label: key, icon: MemoIcon, botId: key },
      component: props => h('span', { 'data-proto-bot': props.bot === undefined ? 'undefined' : typeof props.bot }),
    })
  }
  const html = mod.renderToStaticMarkup(h(mod.SidebarPinnedRows, {
    registry: slots, wide: true, roster: rawRoster, activePanel: 'hub', onSelectPanel: id => { selected = id }, limit: 10,
  }))
  assert.match(html, /data-plugin-pinned-id="hub-row"/)
  assert.match(html, /data-memo-icon="1"/)
  assert.match(html, /aria-current="page"/)
  assert.match(html, /bt-mark-img"[^>]*src="data:image\/png;base64,AAAA"/)
  assert.match(html, /data-plugin-pinned-id="missing-bot"/)
  assert.equal((html.match(/data-shape=/g) ?? []).length, 1, 'an unresolved explicit botId does not fall back to the Main Bot')
  assert.equal((html.match(/data-proto-bot="undefined"/g) ?? []).length, 3, 'prototype keys never resolve to inherited members')
  const entry = slots.list(mod.SIDEBAR_PINNED_SLOT).find(item => item.id === 'hub-row')
  assert.ok(entry)
  const row = mod.PinnedPluginRow({
    id: 'hub-row', label: 'Hub', preview: 'Live', icon: MemoIcon,
    bot: projected.byId.other, active: true, onSelect: () => { selected = 'hub' },
  })
  assert.equal(row.props['aria-current'], 'page')
  row.props.onClick({})
  assert.equal(selected, 'hub')
})

test('host-backed configForms refreshes external host mutations and rejects stale settings snapshots', async () => {
  const { mod } = loadBundleModule()
  const clone = value => JSON.parse(JSON.stringify(value))
  const nsName = 'session-log-deepseek'
  let current = {
    ns: nsName, revision: 1, value: { enabled: true }, base: { enabled: false }, user: { enabled: true },
    writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [],
  }
  const calls = []
  const callImpl = async (endpoint, payload) => {
    calls.push({ endpoint, payload: payload === undefined ? undefined : clone(payload) })
    if (endpoint === 'engine-settings-list') {
      return { available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces: [clone(current)] }
    }
    if (endpoint === 'engine-settings-mutate') {
      if (payload.expectedRevision !== current.revision) throw Object.assign(new Error('stale revision'), { code: 'bot/stale' })
      const value = clone(current.value)
      for (const op of payload.ops ?? []) {
        if (op.op === 'set') value[op.path[0]] = op.value
        else if (op.op === 'unset') delete value[op.path[0]]
      }
      current = { ...current, revision: current.revision + 1, value, user: value }
      return clone(current)
    }
    throw new Error(`unexpected host endpoint ${endpoint}`)
  }
  const initial = {
    available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces: [clone(current)],
  }
  mod.publishEngineSettings(initial)
  const service = mod.createDshConfigFormsService({ call: callImpl, refreshMs: 20 })
  const form = service.get(nsName)
  const waitFor = async (predicate) => {
    for (let index = 0; index < 300; index += 1) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('timed out waiting for refreshed config form')
  }
  await waitFor(() => form.getSnapshot().status === 'ready')
  assert.equal(form.getSnapshot().revision, 1)

  // A host-side mutation outside the Engine page (Privacy toggle etc.) bypasses engineCaches.
  current = { ...clone(current), revision: 2, value: { enabled: false }, user: { enabled: false } }
  await waitFor(() => form.getSnapshot().revision === 2 && form.getSnapshot().value.enabled === false)
  assert.equal(mod.engineCaches.settings.namespaces.find(entry => entry.ns === nsName).revision, 2,
    'automatic revalidation republishes the fresh host view to the shared cache')

  // A delayed list response or namespace update from revision 1 must not roll the shared cache back.
  mod.publishEngineSettings(initial)
  mod.updateEngineSettingsNamespace(clone(initial.namespaces[0]))
  assert.equal(mod.engineCaches.settings.namespaces.find(entry => entry.ns === nsName).revision, 2)
  assert.equal(form.getSnapshot().revision, 2)
  assert.equal(form.getSnapshot().value.enabled, false)

  // The first write uses the refreshed revision and updates both the form and shared cache.
  assert.equal(await form.set('enabled', true), true)
  const mutate = calls.filter(call => call.endpoint === 'engine-settings-mutate').at(-1)
  assert.equal(mutate.payload.expectedRevision, 2)
  assert.equal(form.getSnapshot().revision, 3)
  assert.equal(form.getSnapshot().value.enabled, true)
  const cached = mod.engineCaches.settings.namespaces.find(entry => entry.ns === nsName)
  assert.equal(cached.revision, 3)
  assert.equal(cached.value.enabled, true)

  mod.publishEngineSettings(initial)
  assert.equal(mod.engineCaches.settings.namespaces.find(entry => entry.ns === nsName).revision, 3,
    'an older full-list snapshot cannot overwrite a newer namespace revision')
  assert.equal(form.getSnapshot().value.enabled, true)
  await form.dispose()
})

test('configForms waits for namespace secret metadata before allowing parent-field writes', async () => {
  const { mod } = loadBundleModule()
  const clone = value => JSON.parse(JSON.stringify(value))
  let releaseList
  const listGate = new Promise(resolve => { releaseList = resolve })
  const calls = []
  const nsName = 'mesh'
  let current = {
    ns: nsName, revision: 1, value: { label: 'mesh', key: { apiKey: 'redacted-placeholder' } },
    base: {}, user: { label: 'mesh' }, writable: true, schema: {}, autoGenerate: true, applies: 'live',
    secrets: [{ path: ['key', 'apiKey'], set: true }],
  }
  const callImpl = async (endpoint, payload) => {
    calls.push({ endpoint, payload: payload === undefined ? undefined : clone(payload) })
    if (endpoint === 'engine-settings-list') {
      await listGate
      return { available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces: [clone(current)] }
    }
    if (endpoint === 'engine-settings-mutate') {
      if (payload.expectedRevision !== current.revision) throw Object.assign(new Error('stale revision'), { code: 'bot/stale' })
      const value = clone(current.value)
      for (const op of payload.ops ?? []) {
        if (op.op === 'set') value[op.path[0]] = op.value
        else if (op.op === 'unset') delete value[op.path[0]]
      }
      current = { ...current, revision: current.revision + 1, value, user: value }
      return clone(current)
    }
    throw new Error(`unexpected host endpoint ${endpoint}`)
  }
  const service = mod.createDshConfigFormsService({ call: callImpl, refreshMs: 60000 })
  const form = service.get(nsName)
  // The form is still loading (no secrets in its snapshot yet); the write must wait and re-check.
  const early = form.set('key', {})
  releaseList()
  assert.equal(await early, false, 'parent set before metadata loads is refused once ensure reveals the secret')
  assert.equal(calls.filter(call => call.endpoint === 'engine-settings-mutate').length, 0)
  for (let index = 0; index < 100 && form.getSnapshot().status !== 'ready'; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(form.getSnapshot().status, 'ready')
  assert.equal(form.getSnapshot().secrets.length, 1)
  assert.equal(await form.set('label', 'renamed'), true, 'non-secret writes still succeed once metadata is loaded')
  assert.equal(current.value.label, 'renamed')
  assert.equal(current.value.key.apiKey, 'redacted-placeholder')
  await form.dispose()
})

test('engine settings cache rejects stale list responses and removes freshly missing namespaces', () => {
  const { mod } = loadBundleModule()
  const view = (ns, revision, value = ns) => ({
    ns, revision, value: { name: value }, base: {}, user: { name: value }, writable: true,
    schema: {}, autoGenerate: true, applies: 'live', secrets: [],
  })
  const snapshot = (namespaces) => ({ available: true, writable: true, documentPath: 'C:/t114-demo/settings.yml', namespaces })

  mod.publishEngineSettings(snapshot([view('a', 1), view('b', 1)]))
  const freshToken = mod.beginEngineSettingsList()
  const fresh = mod.publishEngineSettings(snapshot([view('a', 2)]), freshToken)
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.namespaces.map(row => row.ns))), ['a'])
  assert.equal(mod.engineCaches.settings.namespaces.some(row => row.ns === 'b'), false,
    'a fresh full list removes a namespace the host no longer serves')

  mod.publishEngineSettings(snapshot([view('a', 2), view('b', 1)]))
  const olderToken = mod.beginEngineSettingsList()
  const newerToken = mod.beginEngineSettingsList()
  mod.publishEngineSettings(snapshot([view('a', 3)]), newerToken)
  const stale = mod.publishEngineSettings(snapshot([view('a', 2), view('b', 1)]), olderToken)
  assert.deepEqual(JSON.parse(JSON.stringify(stale.namespaces.map(row => row.ns))), ['a'])
  assert.equal(stale.namespaces[0].revision, 3, 'an older list response cannot resurrect removed namespaces or roll back revision')

  mod.publishEngineSettings(snapshot([view('a', 3), view('b', 1)]))
  const racedToken = mod.beginEngineSettingsList()
  mod.updateEngineSettingsNamespace(view('b', 2))
  const raced = mod.publishEngineSettings(snapshot([view('a', 4)]), racedToken)
  assert.deepEqual(JSON.parse(JSON.stringify(raced.namespaces.map(row => row.ns).sort())), ['a', 'b'],
    'a namespace updated after the list request began survives the stale omission')
  assert.equal(raced.namespaces.find(row => row.ns === 'b').revision, 2)
  assert.equal(raced.namespaces.find(row => row.ns === 'a').revision, 4)
})

test('host-backed configForms settles without reread loops and syncs document availability', async () => {
  const { mod } = loadBundleModule()
  const clone = value => JSON.parse(JSON.stringify(value))
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const waitFor = async (predicate) => {
    for (let index = 0; index < 300; index += 1) {
      if (predicate()) return
      await delay(5)
    }
    throw new Error('timed out waiting for settings state')
  }
  const view = (ns, revision, value) => ({
    ns, revision, value, base: {}, user: value, writable: true, schema: {}, autoGenerate: true,
    applies: 'live', secrets: [],
  })
  const chatView = view('ui-chat', 1, { enterToSend: true })
  const removedView = view('removed', 1, { stale: true })
  mod.publishEngineSettings({
    available: true, writable: true, documentPath: 'C:/stale/settings.yml', namespaces: [clone(chatView), clone(removedView)],
  })
  let listCalls = 0
  const service = mod.createDshConfigFormsService({
    refreshMs: 60000,
    call: async (endpoint) => {
      if (endpoint !== 'engine-settings-list') throw new Error(`unexpected ${endpoint}`)
      listCalls += 1
      return { available: true, writable: true, namespaces: [clone(chatView)] }
    },
  })
  const chat = service.get('ui-chat')
  const removed = service.get('removed')
  await waitFor(() => chat.getSnapshot().status === 'ready' && removed.getSnapshot().status === 'unavailable')
  assert.equal(listCalls, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(mod.engineCaches.settings.namespaces.map(row => row.ns))), ['ui-chat'])
  assert.equal(Object.hasOwn(mod.engineCaches.settings, 'documentPath'), false, 'stale documentPath is cleared when host has no document')
  assert.equal(mod.engineCaches.settings.hasDocument, false)
  let served = 0
  const stopRemoved = service.whileServed(['removed'], () => { served += 1 })
  const stopChat = service.whileServed(['ui-chat'], () => { served += 1 })
  assert.equal(served, 1, 'removed namespace is no longer served to whileServed watchers')
  await delay(30)
  assert.equal(listCalls, 1, 'cache and mirror converge after one describe instead of rereading in a loop')
  stopRemoved(); stopChat()
  await chat.dispose(); await removed.dispose()

  mod.publishEngineSettings({
    available: true, writable: true, documentPath: 'C:/t114/settings.yml', namespaces: [clone(chatView)],
  })
  let unavailableCalls = 0
  const unavailable = mod.createDshConfigFormsService({
    refreshMs: 60000,
    call: async (endpoint) => {
      if (endpoint !== 'engine-settings-list') throw new Error(`unexpected ${endpoint}`)
      unavailableCalls += 1
      return { available: false, writable: false, namespaces: [] }
    },
  })
  const gone = unavailable.get('ui-chat')
  await waitFor(() => gone.getSnapshot().status === 'unavailable')
  await delay(30)
  assert.equal(unavailableCalls, 1, 'available:false converged without an engine-settings-list feedback loop')
  assert.equal(mod.engineCaches.settings.namespaces.length, 0)
  assert.equal(mod.engineCaches.settings.hasDocument, false)
  assert.equal(Object.hasOwn(mod.engineCaches.settings, 'documentPath'), false)
  await gone.dispose()
})

test('configForms concurrent writes ignore a stale pending revision after host refresh', async () => {
  const { mod } = loadBundleModule()
  const clone = value => JSON.parse(JSON.stringify(value))
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const ns = 'ui-chat'
  let host = { ns, revision: 1, value: { enabled: true, limit: 1 }, base: {}, user: { enabled: true, limit: 1 }, writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [] }
  let releaseFirst
  let firstCommitted
  const firstGate = new Promise(resolve => { firstCommitted = resolve })
  let writes = 0
  const callImpl = async (endpoint, payload) => {
    if (endpoint === 'engine-settings-list') {
      return { available: true, writable: true, documentPath: 'C:/t114/settings.yml', namespaces: [clone(host)] }
    }
    if (endpoint !== 'engine-settings-mutate') throw new Error(`unexpected ${endpoint}`)
    if (payload.expectedRevision !== host.revision) throw Object.assign(new Error('stale revision'), { code: 'bot/stale' })
    writes += 1
    const value = clone(host.value)
    for (const op of payload.ops ?? []) {
      if (op.op === 'set') value[op.path[0]] = op.value
      else if (op.op === 'unset') delete value[op.path[0]]
    }
    host = { ...host, revision: host.revision + 1, value, user: value }
    const response = clone(host)
    if (writes === 1) {
      firstCommitted()
      await new Promise(resolve => { releaseFirst = resolve })
    }
    return response
  }
  const service = mod.createDshConfigFormsService({ call: callImpl, refreshMs: 60000 })
  const form = service.get(ns)
  for (let index = 0; index < 200 && form.getSnapshot().status !== 'ready'; index += 1) await delay(5)
  assert.equal(form.getSnapshot().revision, 1)
  const first = form.set('enabled', false)
  await firstGate
  const second = form.set('limit', 5)
  // External settings change lands after the second write was queued but before the first response arrives.
  host = { ...host, revision: 3, value: { enabled: false, limit: 77, external: true }, user: { enabled: false, limit: 77, external: true } }
  releaseFirst()
  assert.equal(await first, true)
  assert.equal(await second, true, 'second write uses the freshly refreshed revision, not the stale pending one')
  assert.equal(host.revision, 4)
  assert.deepEqual(JSON.parse(JSON.stringify(host.value)), { enabled: false, limit: 5, external: true })
  assert.equal(form.getSnapshot().revision, 4)
  assert.equal(form.getSnapshot().value.limit, 5)
  await form.dispose()
})

test('bridge-bound developerTools stops refreshing settings after the plugin unloads', async () => {
  const { mod, sandbox } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  let listCalls = 0
  const service = mod.createDshConfigFormsService({
    refreshMs: 20,
    call: async (endpoint) => {
      if (endpoint === 'engine-settings-list') {
        listCalls += 1
        return {
          available: true, writable: true, documentPath: 'C:/t114/settings.yml',
          namespaces: [{ ns: 'ui-settings', revision: 1, value: { enabled: false }, base: {}, user: {}, writable: true, schema: {}, autoGenerate: true, applies: 'live', secrets: [] }],
        }
      }
      throw new Error(`unexpected ${endpoint}`)
    },
  })
  runtime.provide('configForms', service)
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'developer-tools-leak',
      factory: () => ({
        apply(ctx) {
          ctx.inject(['configForms'], (scope) => {
            scope.configForms.developerTools.enabled.getSnapshot()
            scope.configForms.developerTools.enabled.subscribe(() => {})
          })
        },
      }),
    }),
  })
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:developer-tools-leak', name: 'Developer tools leak', kind: 'dsh-client', packageName: 'developer-tools-leak',
          url: '/api/ui-plugins/files/developer-tools-leak/client.js', assetsBase: '/api/ui-plugins/files/developer-tools-leak/',
        }],
      }),
    }),
  })
  await delay(70)
  assert.ok(listCalls > 0, 'bound developerTools form loaded the namespace')
  mod.resetExternalUiPluginsForTest()
  await delay(30)
  const afterUnload = listCalls
  await delay(120)
  assert.equal(listCalls, afterUnload, 'no periodic refresh remains after the plugin fiber disposes its developerTools form')
})
