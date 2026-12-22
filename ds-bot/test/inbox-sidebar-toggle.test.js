import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function loadInbox() {
  const code = await loadClientBundle("export { InboxPane, INBOX_CSS } from './src/client/inbox.js'\nexport { SHELL_CSS } from './src/client/styles.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(
    mod,
    mod.exports,
    id => (id === 'react-dom' ? { createPortal: el => el } : harness.React),
  )
  return { harness, ...mod.exports }
}

function withDom(t, { titlebar = false } = {}) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }
  const noop = () => {}
  const listens = { addEventListener: noop, removeEventListener: noop }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = noop
  globalThis.window = { ...listens, matchMedia: () => ({ matches: false, ...listens }) }
  globalThis.document = {
    ...listens,
    body: { dataset: {}, hasAttribute: () => false },
    documentElement: { hasAttribute: name => Boolean(titlebar && name === 'data-windows-titlebar') },
    activeElement: null,
    querySelector: () => null,
    hasFocus: () => true,
  }
  t.after(() => Object.assign(globalThis, prev))
}

const all = (tree, match, out = []) => {
  if (Array.isArray(tree)) { for (const child of tree) all(child, match, out); return out }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  all(tree.children ?? [], match, out)
  return out
}
const hasClass = (node, name) => String(node.props?.className ?? '').split(/\s+/).includes(name)

function makeProps({ sidebarHidden = false, onToggle = () => {} } = {}) {
  const emptyHook = sel => sel({})
  const emptyListHook = sel => sel([])
  return {
    paneLeft: sidebarHidden ? 0 : 280,
    sidebarHidden,
    modal: true,
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, questions: {}, views: {}, prefs: {} },
    actions: {
      closeInbox() {},
      openSession() {},
      toggleLeftHidden: onToggle,
    },
    useSessions: emptyListHook,
    useWork: emptyHook,
    useComputer: emptyHook,
    useSessionStatus: emptyHook,
    useBotCompletions: emptyHook,
    useBrowserHolds: emptyHook,
    useBrowserTabs: emptyHook,
    useBrowserPages: emptyHook,
  }
}

test('InboxPane renders a borderless header expand button when sidebar is hidden in non-titlebar mode', async (t) => {
  withDom(t, { titlebar: false })
  const { harness, InboxPane } = await loadInbox()
  let toggled = 0

  const treeHidden = harness.render(harness.React.createElement(InboxPane, makeProps({ sidebarHidden: true, onToggle: () => { toggled += 1 } })))
  const expandBtns = all(treeHidden, node => node.type === 'button' && hasClass(node, 'bt-icon-btn') && hasClass(node, 'bt-ib-expand'))
  assert.equal(expandBtns.length, 1, 'expected one borderless .bt-icon-btn.bt-ib-expand button in Inbox header')
  assert.equal(expandBtns[0].props['aria-label'], 'Expand sidebar')

  const titleGroups = all(treeHidden, node => hasClass(node, 'bt-ib-title-group'))
  assert.equal(titleGroups.length, 1)
  assert.equal(all(titleGroups[0], node => hasClass(node, 'bt-ib-expand')).length, 1, 'expand button pairs directly with Inbox title')

  expandBtns[0].props.onClick()
  assert.equal(toggled, 1, 'clicking expand button calls actions.toggleLeftHidden')

  const treeVisible = harness.render(harness.React.createElement(InboxPane, makeProps({ sidebarHidden: false })))
  assert.equal(all(treeVisible, node => hasClass(node, 'bt-ib-expand')).length, 0, 'expand button hides when sidebar is open/rail')
  harness.unmount()
})

test('InboxPane omits duplicate header expand button under desktop titlebar while SHELL_CSS keeps titlebar toggle clickable', async (t) => {
  withDom(t, { titlebar: true })
  const { harness, InboxPane, INBOX_CSS, SHELL_CSS } = await loadInbox()

  const tree = harness.render(harness.React.createElement(InboxPane, makeProps({ sidebarHidden: true })))
  assert.equal(all(tree, node => hasClass(node, 'bt-ib-expand')).length, 0, 'desktop titlebar already owns the sidebar toggle')
  harness.unmount()

  assert.match(SHELL_CSS, /html\[data-windows-titlebar\] body:has\(>\.bt-pane\)>\.bt-title-toggle\[data-left=hidden\]\{z-index:calc\(var\(--bt-z-pane\) \+ 1\)\}/)
  assert.match(SHELL_CSS, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body:has\(>\.bt-title-toggle\[data-left=hidden\]\)>\.bt-pane::before\{left:calc\(40px \+ var\(--bt-caption-start,0px\)\)\}/)
  assert.doesNotMatch(SHELL_CSS, /(?:^|\n)body:has\(>\.bt-pane\)>\.bt-title-toggle/)
  assert.match(INBOX_CSS, /\.bt-ib-title-group\{/)
  assert.match(INBOX_CSS, /\.bt-ib-expand\{/)
})

test('both ds-bot overlays and desktop app overlays-lazy forward sidebarHidden to InboxPane', () => {
  const dsBotOverlays = readFileSync(resolve(import.meta.dirname, '../src/client/overlays.js'), 'utf8')
  const appOverlays = readFileSync(resolve(import.meta.dirname, '../../app/ui/src/overlays-lazy.js'), 'utf8')
  assert.match(dsBotOverlays, /InboxPane,\s*\{\s*paneLeft:\s*layout\.column,\s*sidebarHidden:\s*layout\.left === 'hidden'/)
  assert.match(appOverlays, /LazyInboxPane,\s*\{\s*paneLeft:\s*layout\.column,\s*sidebarHidden:\s*layout\.left === 'hidden'/)
})
