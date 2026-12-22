import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function loadBundle() {
  const code = await loadClientBundle(
    "export { SHELL_CSS } from './src/client/styles.js'\nexport { TeamSidebar } from './src/client/sidebar.js'",
  )
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(
    mod,
    mod.exports,
    id => (id === 'react-dom' ? { createPortal: el => el } : harness.React),
  )
  return { harness, ...mod.exports }
}

const findFirst = (tree, match) => {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const hit = findFirst(child, match)
      if (hit) return hit
    }
    return null
  }
  if (!tree || typeof tree !== 'object') return null
  if (match(tree)) return tree
  return findFirst(tree.children ?? [], match)
}
const hasClass = (node, name) => String(node?.props?.className ?? '').split(/\s+/).includes(name)

test('TeamSidebar places the collapse button at the far left of .bt-side-top before the brand', async (t) => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }
  const noop = () => {}
  const listens = { addEventListener: noop, removeEventListener: noop }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = noop
  globalThis.localStorage = { getItem: () => null, setItem: noop, removeItem: noop }
  globalThis.window = { ...listens, innerWidth: 1440, matchMedia: () => ({ matches: false, ...listens }) }
  globalThis.document = {
    ...listens,
    body: { dataset: {}, hasAttribute: () => false },
    documentElement: { hasAttribute: () => false, style: { setProperty: noop, removeProperty: noop } },
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  t.after(() => Object.assign(globalThis, prev))

  const { harness, TeamSidebar } = await loadBundle()
  const empty = sel => sel({})
  const tree = harness.render(harness.React.createElement(TeamSidebar, {
    wide: true,
    useRoster: sel => sel({ ready: true, bots: [], byId: {}, rooms: [], roomsById: {}, sections: [], prefs: {} }),
    useUi: sel => sel({ unread: {}, leftDrawer: false, details: null, view: 'details', panelYield: false, inbox: false }),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSidebarPref: sel => sel('open'),
    useSidebarWidth: sel => sel(280),
    useLayout: sel => sel({ width: 280, viewport: 1440 }),
    useActivity: empty,
    useWork: empty,
    useComputer: empty,
    useSessionStatus: sel => sel(new Map()),
    useBotCompletions: empty,
    useBrowserHolds: empty,
    useRegistry: empty,
    useUpdate: sel => sel(null),
    actions: {
      toggleLeftHidden: noop,
      openPalette: noop,
      openNewChat: noop,
      openInbox: noop,
      closeInbox: noop,
      openSession: noop,
    },
  }))

  const topRow = findFirst(tree, node => hasClass(node, 'bt-side-top'))
  assert.ok(topRow, 'expected .bt-side-top header row')
  const visibleChildren = (topRow.children ?? []).filter(c => c && typeof c === 'object')
  assert.ok(visibleChildren.length >= 2)
  assert.ok(hasClass(visibleChildren[0], 'bt-side-collapse'), 'collapse button must be first (far left) in .bt-side-top')
  assert.ok(hasClass(visibleChildren[1], 'bt-brand'), 'brand title follows directly after collapse button')
  harness.unmount()
})

test('SHELL_CSS keeps collapsed sidebar toggle clickable over Inbox aligned strictly to --bt-chrome-top', async () => {
  const { SHELL_CSS: css } = await loadBundle()
  assert.match(css, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body:has\(>\.bt-title-toggle\[data-left=hidden\]\)>\.bt-pane::before\{left:calc\(40px \+ var\(--bt-caption-start,0px\)\)\}/)
  assert.match(css, /html\[data-windows-titlebar\] body:has\(>\.bt-pane\)>\.bt-title-toggle\[data-left=hidden\]\{z-index:calc\(var\(--bt-z-pane\) \+ 1\)\}/)
  assert.match(css, /html:not\(\[data-windows-titlebar\]\) body:has\(>\.bt-ib-pane\)>\.bt-title-toggle\[data-left=hidden\]\{left:16px;top:calc\(var\(--bt-chrome-top,0px\) \+ 16px\);width:30px;height:30px;z-index:calc\(var\(--bt-z-pane\) \+ 1\);border:0;background:transparent;color:var\(--bt-ink-2\)\}/)
  assert.doesNotMatch(css, /bt-ib-pane\)>\.bt-title-toggle\[data-left=hidden\]\{[^}]*--bt-top-clearance/)
  assert.match(css, /html:not\(\[data-windows-titlebar\]\) body:has\(>\.bt-title-toggle\[data-left=hidden\]\)>\.bt-ib-pane \.bt-ib-top\{padding-left:54px\}/)
})
