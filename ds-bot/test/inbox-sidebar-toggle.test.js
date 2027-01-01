import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

async function loadBundle() {
  const code = await loadClientBundle(
    "export { SHELL_CSS } from './src/client/styles.js'\nexport { INBOX_CSS } from './src/client/inbox.js'\nexport { TeamSidebar, holdShellShortcuts } from './src/client/sidebar.js'\nexport { hasBlockingModal } from './src/client/session-history.js'",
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
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://127.0.0.1/' })
  const noop = () => {}
  const listens = { addEventListener: noop, removeEventListener: noop }
  dom.window.matchMedia = () => ({ matches: false, ...listens })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    CSS: globalThis.CSS,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.localStorage = dom.window.localStorage
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = noop
  globalThis.CSS = { escape: v => v }
  t.after(() => {
    Object.assign(globalThis, prev)
    dom.window.close()
  })

  const { harness, TeamSidebar } = await loadBundle()
  let toggled = 0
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
      toggleLeftHidden: () => { toggled += 1 },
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
  visibleChildren[0].props.onClick()
  assert.equal(toggled, 1)
  harness.unmount()
})

test('non-titlebar expand toggle lifts z-index only over non-modal .bt-pane overlays and shortcut respects nested/blocking modals', async (t) => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div class="bt-pane bt-ib-pane"><div class="bt-ib-page" aria-modal="true"></div></div></body></html>', { url: 'http://127.0.0.1/' })
  const noop = () => {}
  const listens = { addEventListener: noop, removeEventListener: noop }
  dom.window.matchMedia = () => ({ matches: false, ...listens })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    localStorage: globalThis.localStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    CSS: globalThis.CSS,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.Element = dom.window.Element
  globalThis.localStorage = dom.window.localStorage
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = noop
  globalThis.CSS = { escape: v => v }
  t.after(() => {
    Object.assign(globalThis, prev)
    dom.window.close()
  })

  const { harness, SHELL_CSS, TeamSidebar, holdShellShortcuts, hasBlockingModal } = await loadBundle()
  assert.match(
    SHELL_CSS,
    /html:not\(\[data-windows-titlebar\]\) body:has\(>\.bt-pane\):not\(:has\(>\.bt-pane:not\(\[data-leaving\]\) :is\(\[aria-modal="true"\],\[role="alertdialog"\]\):not\(\.bt-ib-page\):not\(\[data-leaving\]\)\)\)>\.bt-title-toggle\[data-left=hidden\]\{z-index:calc\(var\(--bt-z-pane\) \+ 1\)\}/,
    'non-titlebar mode must raise expand toggle above non-modal .bt-pane overlays without covering blocking modal panes',
  )

  const doc = dom.window.document
  const ibPane = doc.querySelector('.bt-ib-pane')
  assert.equal(hasBlockingModal(doc), false, 'Inbox-only .bt-ib-page aria-modal must not block sidebar shortcut')

  // Unportaled modal nested inside .bt-ib-pane MUST still block.
  const nestedModal = doc.createElement('div')
  nestedModal.setAttribute('aria-modal', 'true')
  ibPane.appendChild(nestedModal)
  assert.equal(hasBlockingModal(doc), true, 'unportaled aria-modal nested inside .bt-ib-pane must block')
  nestedModal.setAttribute('data-leaving', 'true')
  assert.equal(hasBlockingModal(doc), false, 'leaving modal must not block')
  nestedModal.remove()

  // Unportaled alertdialog nested inside .bt-ib-pane MUST still block.
  const nestedAlert = doc.createElement('div')
  nestedAlert.setAttribute('role', 'alertdialog')
  ibPane.appendChild(nestedAlert)
  assert.equal(hasBlockingModal(doc), true, 'unportaled role=alertdialog nested inside .bt-ib-pane must block')
  nestedAlert.remove()

  // Exercise TeamSidebar's actual capture keydown handler via holdShellShortcuts.
  const releaseShortcuts = holdShellShortcuts({
    catalog: {
      getSnapshot: () => [{ id: 'sidebar.left.toggle', binding: { code: 'KeyB', modifiers: ['control'] } }],
    },
  })
  t.after(releaseShortcuts)

  let toggled = 0
  const empty = sel => sel({})
  harness.render(harness.React.createElement(TeamSidebar, {
    wide: true,
    useRoster: sel => sel({ ready: true, bots: [], byId: {}, rooms: [], roomsById: {}, sections: [], prefs: {} }),
    useUi: sel => sel({ unread: {}, leftDrawer: false, details: null, view: 'details', panelYield: false, inbox: true }),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSidebarPref: sel => sel('hidden'),
    useSidebarWidth: sel => sel(280),
    useLayout: sel => sel({ width: 0, viewport: 1440 }),
    useActivity: empty,
    useWork: empty,
    useComputer: empty,
    useSessionStatus: sel => sel(new Map()),
    useBotCompletions: empty,
    useBrowserHolds: empty,
    useRegistry: empty,
    useUpdate: sel => sel(null),
    actions: {
      toggleLeftHidden: () => { toggled += 1 },
      openPalette: noop,
      openNewChat: noop,
      openInbox: noop,
      closeInbox: noop,
      openSession: noop,
    },
  }))

  try {
    const pressToggle = () => {
      const ev = new dom.window.KeyboardEvent('keydown', { code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true })
      doc.body.dispatchEvent(ev)
      return ev
    }

    // Over Inbox alone, shortcut toggles the sidebar.
    const evInbox = pressToggle()
    assert.equal(evInbox.defaultPrevented, true)
    assert.equal(toggled, 1)

    // With an unportaled dialog inside .bt-ib-pane, shortcut is blocked.
    const nestedConfirm = doc.createElement('div')
    nestedConfirm.setAttribute('aria-modal', 'true')
    ibPane.appendChild(nestedConfirm)
    const evNested = pressToggle()
    assert.equal(evNested.defaultPrevented, false)
    assert.equal(toggled, 1)
    nestedConfirm.remove()

    // With a standalone blocking modal, shortcut is blocked.
    const otherModal = doc.createElement('div')
    otherModal.setAttribute('aria-modal', 'true')
    doc.body.appendChild(otherModal)
    assert.equal(hasBlockingModal(doc), true, 'other active modal dialogs must still block sidebar shortcut')
    const evOther = pressToggle()
    assert.equal(evOther.defaultPrevented, false)
    assert.equal(toggled, 1)
    otherModal.setAttribute('data-leaving', 'true')
    const evLeaving = pressToggle()
    assert.equal(evLeaving.defaultPrevented, true)
    assert.equal(toggled, 2)
    otherModal.remove()
  } finally {
    harness.unmount()
  }
})

test('SHELL_CSS keeps collapsed sidebar toggle clickable over Inbox aligned strictly to --bt-chrome-top', async () => {
  const { SHELL_CSS: css, INBOX_CSS: inboxCss } = await loadBundle()
  assert.match(css, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body:has\(>\.bt-title-toggle\[data-left=hidden\]\)>\.bt-pane::before\{left:calc\(40px \+ var\(--bt-caption-start,0px\)\)\}/)
  assert.match(css, /html\[data-windows-titlebar\] body:has\(>\.bt-pane\)>\.bt-title-toggle\[data-left=hidden\]\{z-index:calc\(var\(--bt-z-pane\) \+ 1\)\}/)
  assert.match(css, /html:not\(\[data-windows-titlebar\]\) body:has\(>\.bt-ib-pane\)>\.bt-title-toggle\[data-left=hidden\]\{left:16px;top:calc\(var\(--bt-chrome-top,0px\) \+ 16px\);width:30px;height:30px;border:0;background:transparent;color:var\(--bt-ink-2\)\}/)
  assert.doesNotMatch(css, /bt-ib-pane\)>\.bt-title-toggle\[data-left=hidden\]\{[^}]*z-index/)
  const nonTitlebarLiftRules = css.match(/html:not\(\[data-windows-titlebar\]\)[^\n]*\.bt-title-toggle[^\n]*z-index:calc\(var\(--bt-z-pane\) \+ 1\)/g) ?? []
  assert.equal(nonTitlebarLiftRules.length, 1, 'blocking-modal-aware .bt-pane rule must be the sole non-titlebar toggle z-index lift rule')
  assert.doesNotMatch(css, /bt-ib-pane\)>\.bt-title-toggle\[data-left=hidden\]\{[^}]*--bt-top-clearance/)
  assert.match(css, /html:not\(\[data-windows-titlebar\]\) body:has\(>\.bt-title-toggle\[data-left=hidden\]\)>\.bt-ib-pane \.bt-ib-top\{padding-left:54px\}/)
  assert.doesNotMatch(inboxCss, /\.bt-ib-top\{[^}]*border-bottom/)
})
