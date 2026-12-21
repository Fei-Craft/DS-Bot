// The team window draws no panel while that panel stands in its own window, and draws it
// again once the window is gone: a second copy here would take the Bot browser view back
// from the window that shows it. The layout math is stubbed; what is under test is the
// gate on the window's own state.
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const repoDir = fileURLToPath(new URL('../..', import.meta.url))
const appDir = fileURLToPath(new URL('..', import.meta.url))

const STUBS = {
  'frame-layout.js': 'export const FALLBACK_SIDEBAR_WIDTH = 280; export const sideAppFrame = ({ panel }) => ({ left: "open", panel: panel ? "shown" : "none", column: 280, room: 1160 })',
  'side-app-mode.js': 'export const PHONE_WIDTH = 768; export const WORKBENCH_CHAT = { min: 420, initial: 440, max: 640 }; export const WORKBENCH_CHAT_KEY = "ds-bot:workbench-chat"; export const drawnMode = mode => mode; export const readGeometry = (_key, fallback) => fallback; export const sideAppModeOf = prefs => prefs?.sideAppLayout ?? "sidebar"',
  'motion.js': 'export const reducedMotion = () => true; export const useLinger = value => [value, false]',
  'opening-model.js': 'export const openingModel = () => null',
  'overlay-boundary.js': 'export const OverlayBoundary = ({ children }) => children',
  'overlay-hooks.js': 'export const settingsOwnsKeyboard = () => true',
  'settings-entry-lazy.js': 'export const SettingsDialog = () => null; export const preloadSettingsDialog = () => {}',
  'retryable-lazy.js': `
    import { createElement as h, lazy, Suspense } from 'react'
    export const createChunkLoader = fn => fn
    export const scheduleIdlePreload = () => () => {}
    export function createRetryableLazy(loadModule, pickExport) {
      const Inner = lazy(() => Promise.resolve().then(() => loadModule(0)).then(mod => ({ default: pickExport(mod) })))
      const View = props => h(Suspense, { fallback: null }, h(Inner, props))
      View.preload = () => Promise.resolve()
      View.reset = () => {}
      return View
    }`,
  // The panel itself, marked so a test can count what this window drew.
  'browser-pane.js': 'export const BotPanel = ({ fixedColumn }) => React.createElement("div", { className: "bt-panel", "data-column": fixedColumn })',
  'notification-watcher.js': 'export const NotificationWatcher = () => null',
  'side-app-opens.js': 'export const SideAppOpens = () => null',
  'new-chat.js': 'export const NewChat = () => null',
  'inbox.js': 'export const InboxPane = () => null',
  'palette.js': 'export const CommandPalette = () => null',
  'group-search.js': 'export const GroupSearch = () => null',
  'exchange.js': 'export const ExchangeDialog = () => null',
  'group-activity.js': 'export const GroupActivityDialog = () => null',
  'voice.js': 'export const VoiceMode = () => null',
  'context-menu.js': 'export const ContextMenu = () => null',
  'memory-panel.js': 'export const MemoryDialog = () => null',
  'privacy-page.js': 'export const TelemetryNotice = () => null',
  'release-notes-dialog.js': 'export const ReleaseNotesDialog = () => null',
  'opening.js': 'export const OpeningCover = () => null',
}

async function loadOverlays() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { Overlays } from './app/ui/src/overlays-lazy.js'
        export { setSideAppWindowOpen, sideAppWindowOpen } from './app/ui/src/side-app-window-state.js'
      `,
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'side-app-overlays-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /\.js$/ }, (args) => {
          if (!args.path.startsWith('.')) return null
          const file = path.resolve(args.resolveDir, args.path).replaceAll('\\', '/')
          const name = file.split('/').pop()
          if (!STUBS[name]) return null
          const own = file.includes('/ds-bot/src/client/')
            || file.endsWith('/app/ui/src/settings-entry-lazy.js')
            || file.endsWith('/app/ui/src/retryable-lazy.js')
          return own ? { path: name, namespace: 'side-app-stub' } : null
        })
        bundler.onLoad({ filter: /.*/, namespace: 'side-app-stub' }, args => ({ contents: `import React from 'react'\n${STUBS[args.path]}`, loader: 'js' }))
      },
    }],
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}))
  return mod.exports
}

const select = value => () => value

function props() {
  return {
    useRoster: select({ ready: true, byId: { b1: { id: 'b1' } }, roomsById: {}, prefs: { sideAppLayout: 'window' } }),
    useUi: select({ details: 'b1', view: 'details' }),
    useSessions: select({ byId: {}, ids: [] }),
    useSessionStatus: select(new Map()),
    useActivity: select({}),
    useWork: select({}),
    useComputer: select({}),
    useRegistry: select(0),
    useBrowserPages: select({}),
    useBrowserTabs: select({}),
    useBrowserHolds: select({}),
    useBotCompletions: select({}),
    useUpdate: select(null),
    useFrame: select({ viewport: 1440, sidebarWidth: 280, collapsedWidth: 0 }),
    useSidebarPref: select('open'),
    useSettingsShellHeld: select(false),
    actions: { closePanel() {} },
    workspace: { tabs: [], active: null, menuItems: [] },
  }
}

test('the team window draws the panel only while it is not in its own window', async () => {
  const { Overlays, setSideAppWindowOpen, sideAppWindowOpen } = await loadOverlays()
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  // The panel is drawn into the document, not into the container.
  const panels = () => document.querySelectorAll('.bt-panel').length
  try {
    await React.act(async () => { root.render(React.createElement(Overlays, props())) })
    assert.equal(panels(), 1, 'a panel whose window does not exist is drawn here')
    assert.equal(sideAppWindowOpen(), false)

    // The panel moves into its own window.
    await React.act(async () => { setSideAppWindowOpen(true) })
    assert.equal(sideAppWindowOpen(), true)
    // Its exit lingers for a moment, then leaves for good.
    await React.act(async () => { await new Promise(done => setTimeout(done, 10)) })
    assert.equal(panels(), 0, 'this window draws no second copy')

    // That window is gone: the panel is drawn here again. Nothing about the user's
    // saved layout changed, so the same layout brings it back as it was.
    await React.act(async () => { setSideAppWindowOpen(false) })
    assert.equal(sideAppWindowOpen(), false)
    assert.equal(panels(), 1, 'the team window takes the panel back')
  } finally {
    await React.act(async () => { root.unmount() })
    setSideAppWindowOpen(false)
  }
})

test('the Classic overlay gets its inset from the docked grid column only', async () => {
  const { Overlays } = await loadOverlays()
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const column = () => document.querySelector('.bt-panel').getAttribute('data-column')
  const render = overrides => React.act(async () => { root.render(React.createElement(Overlays, { ...props(), ...overrides })) })
  try {
    await render({ classic: true })
    assert.equal(column(), '280')
    await render({ classic: true, useSidebarPref: select('hidden') })
    assert.equal(column(), '0')
    await render({ classic: true, useFrame: select({ viewport: 680, sidebarWidth: 280 }) })
    assert.equal(column(), '0', 'the floating Classic drawer takes no grid space')
    await render({ classic: false })
    assert.equal(column(), null, 'Team Sidebar owns its own inset')
  } finally {
    await React.act(async () => { root.unmount() })
  }
})
