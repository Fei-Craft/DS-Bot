import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { BUILT_IN_THEMES } from '../src/shared/theme-palette.js'
import { contrast } from '../src/shared/appearance.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { StatusIndicator, CONTROLS_CSS, STATUS_INDICATOR_CSS } from './src/client/ui/controls.js'",
      "export { StatusIndicator as IndexedStatusIndicator, UI_CSS } from './src/client/ui/index.js'",
      "export { DeepViewRow } from './src/client/ui/deep-view-row.js'",
      "export { TeamSidebar } from './src/client/sidebar.js'",
      "export { SettingsPages } from './src/client/settings.js'",
      "export { SHELL_CSS, botOwnCss } from './src/client/styles.js'",
      "export { appearanceCss } from './src/client/appearance.js'",
      "export { themeVars } from './src/client/themes.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const react = {
  Component: class { constructor(props) { this.props = props } },
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  useEffect() {},
  useLayoutEffect() {},
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
  document: { body: {}, documentElement: { hasAttribute: () => false }, querySelector: () => null },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  require: name => (name === 'react'
    ? react
    : name === 'react-dom'
      ? { createPortal: child => child }
      : new Proxy({}, { get: () => () => null })),
})

const { StatusIndicator, IndexedStatusIndicator, CONTROLS_CSS, STATUS_INDICATOR_CSS, UI_CSS, DeepViewRow, TeamSidebar, SettingsPages, SHELL_CSS, botOwnCss, appearanceCss, themeVars } = mod.exports

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    if (node.type.prototype?.render) {
      const inst = new node.type(node.props ?? {})
      inst.props = node.props ?? {}
      return expand(inst.render())
    }
    return expand(node.type(node.props ?? {}))
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}

const classes = node => String(node?.props?.className ?? '').split(/\s+/).filter(Boolean)

const serializeSvg = (node) => {
  if (!node || typeof node !== 'object') return ''
  const { children = [], ...attrs } = node.props ?? {}
  const keys = Object.keys(attrs).sort().map(k => `${k}=${JSON.stringify(attrs[k])}`).join(' ')
  return `<${String(node.type)} ${keys}>${children.map(serializeSvg).join('')}</${String(node.type)}>`
}

test('StatusIndicator is exported from ui/index.js and renders a distinct SVG shape for every state', () => {
  assert.equal(StatusIndicator, IndexedStatusIndicator)
  const states = ['working', 'alert', 'error', 'unread', 'ok', 'muted']
  const shapes = new Set()
  for (const state of states) {
    const tree = expand(react.createElement(StatusIndicator, { state, size: 'md', label: `State ${state}` }))
    assert.equal(tree.props['data-state'], state)
    assert.equal(tree.props['data-size'], 'md')
    assert.equal(tree.props.className, 'bt-status-ind')
    assert.equal(tree.props.role, 'img')
    assert.equal(tree.props['aria-label'], `State ${state}`)
    assert.equal(tree.props['aria-hidden'], undefined)
    const [svg] = walk(tree, node => node.type === 'svg')
    assert.ok(svg, `Expected inline SVG for state=${state}`)
    assert.equal(svg.props['aria-hidden'], true)
    shapes.add(serializeSvg(svg))
  }
  assert.equal(shapes.size, states.length, 'Every StatusIndicator state must render a unique SVG shape')

  const unknownTree = expand(react.createElement(StatusIndicator, { state: 'nonexistent' }))
  assert.equal(unknownTree.props['data-state'], 'muted', 'Unknown states must fall back to neutral muted instead of ok')
})

test('StatusIndicator sets aria-hidden when decorative or unlabeled to avoid duplicate speech', () => {
  const deco = expand(react.createElement(StatusIndicator, { state: 'alert', label: 'Ignored', decorative: true }))
  assert.equal(deco.props['aria-hidden'], true)
  assert.equal(deco.props.role, undefined)
  assert.equal(deco.props['aria-label'], undefined)

  const decoWithNative = expand(react.createElement(StatusIndicator, {
    state: 'alert',
    decorative: true,
    role: 'status',
    'aria-label': 'Alert',
    'aria-labelledby': 'lbl-1',
  }))
  assert.equal(decoWithNative.props['aria-hidden'], true)
  assert.equal(decoWithNative.props.role, undefined)
  assert.equal(decoWithNative.props['aria-label'], undefined)
  assert.equal(decoWithNative.props['aria-labelledby'], undefined)

  const unlabeled = expand(react.createElement(StatusIndicator, { state: 'unread' }))
  assert.equal(unlabeled.props['aria-hidden'], true)
  assert.equal(unlabeled.props.role, undefined)
  assert.equal(unlabeled.props['aria-label'], undefined)

  // Native role / aria-label / aria-labelledby passed via ...rest are preserved
  // instead of being silently hidden by aria-hidden="true".
  const nativeStatus = expand(react.createElement(StatusIndicator, {
    state: 'alert',
    role: 'status',
    'aria-label': 'Alert',
  }))
  assert.equal(nativeStatus.props['aria-hidden'], undefined)
  assert.equal(nativeStatus.props.role, 'status')
  assert.equal(nativeStatus.props['aria-label'], 'Alert')

  const nativeLabelOnly = expand(react.createElement(StatusIndicator, {
    state: 'alert',
    'aria-label': 'Alert only',
  }))
  assert.equal(nativeLabelOnly.props['aria-hidden'], undefined)
  assert.equal(nativeLabelOnly.props.role, 'img')
  assert.equal(nativeLabelOnly.props['aria-label'], 'Alert only')

  const nativeLabelledBy = expand(react.createElement(StatusIndicator, {
    state: 'alert',
    'aria-labelledby': 'status-heading',
  }))
  assert.equal(nativeLabelledBy.props['aria-hidden'], undefined)
  assert.equal(nativeLabelledBy.props.role, 'img')
  assert.equal(nativeLabelledBy.props['aria-labelledby'], 'status-heading')
})

test('DeepViewRow maps running, isError, tone, and completed states to StatusIndicator glyphs', () => {
  const runningTree = expand(react.createElement(DeepViewRow, { label: 'Read', phase: 'start' }))
  const [runningInd] = walk(runningTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(runningInd.props['data-state'], 'working')
  assert.equal(runningInd.props['aria-hidden'], true)

  const errorTree = expand(react.createElement(DeepViewRow, { label: 'Bash', phase: 'end', isError: true }))
  const [errorInd] = walk(errorTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(errorInd.props['data-state'], 'error')
  assert.equal(errorInd.props['aria-hidden'], true)

  const warnTree = expand(react.createElement(DeepViewRow, { label: 'Question', phase: 'result', tone: 'warn' }))
  const [warnInd] = walk(warnTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(warnInd.props['data-state'], 'alert')
  assert.equal(warnInd.props['aria-hidden'], true)

  const mutedTree = expand(react.createElement(DeepViewRow, { label: 'Plan', phase: 'result', tone: 'muted' }))
  const [mutedInd] = walk(mutedTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(mutedInd.props['data-state'], 'muted')
  assert.equal(mutedInd.props['aria-hidden'], true)

  const dangerToneTree = expand(react.createElement(DeepViewRow, { label: 'Plan', phase: 'result', tone: 'danger' }))
  const [dangerToneInd] = walk(dangerToneTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(dangerToneInd.props['data-state'], 'error')

  const okTree = expand(react.createElement(DeepViewRow, { label: 'Read', phase: 'end', duration: '0.4s' }))
  const [okInd] = walk(okTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(okInd.props['data-state'], 'ok')
  assert.equal(okInd.props['aria-hidden'], true)
  assert.equal(okInd.props.role, undefined)
  assert.equal(okInd.props['aria-label'], undefined)

  const workingToneTree = expand(react.createElement(DeepViewRow, { label: 'Job output', phase: 'result', tone: 'working' }))
  const [workingToneInd] = walk(workingToneTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(workingToneInd.props['data-state'], 'working')
  assert.equal(workingToneInd.props['aria-hidden'], true)

  const errorBeatsWorkingToneTree = expand(react.createElement(DeepViewRow, {
    label: 'Job output',
    phase: 'result',
    isError: true,
    tone: 'working',
  }))
  const [errorBeatsWorkingToneInd] = walk(errorBeatsWorkingToneTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(errorBeatsWorkingToneInd.props['data-state'], 'error')

  // Informational/parameter-echo badges (e.g. `Confirmed`, `Foreground`) must not
  // promote a successful row to `alert` when explicit `tone` is omitted.
  const infoWarnBadgeTree = expand(react.createElement(DeepViewRow, {
    label: 'Click',
    phase: 'result',
    badges: [react.createElement('span', { key: 'confirm', className: 'dsb-tool-pill', 'data-tone': 'warn' }, 'Confirmed')],
  }))
  const [infoWarnBadgeInd] = walk(infoWarnBadgeTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(infoWarnBadgeInd.props['data-state'], 'ok')

  // `.bt-dot` retains an opaque `--bt-sidebar` backing and separation ring so stroke-only
  // SVG glyphs keep >=3:1 contrast over overlapping avatars, and compact density rail
  // keeps `.bt-dot` within the 48x48 row box.
  assert.match(SHELL_CSS, /\.bt-dot\{position:absolute;top:2px;right:3px;border-radius:50%;background:var\(--bt-sidebar\);box-shadow:0 0 0 1\.5px var\(--bt-sidebar\);pointer-events:none\}/)
  const compactCss = appearanceCss({ appearance: { density: 'compact' }, user: false })
  assert.match(compactCss, /html body \.bt-rail \.bt-row>\.bt-dot\{top:1px;right:1px\}/)
})

test('collapsed rail folder button announces active statusKind in aria-label and renders StatusIndicator', () => {
  const renderFolder = ({ statusMap = new Map(), inboxItems = [] }) => {
    const bot = { id: 'coder', name: 'Coder', sectionId: 'ops', createdAt: 1 }
    const roster = {
      ready: true,
      bots: [bot],
      rooms: [],
      agents: [],
      sections: [{ id: 'ops', name: 'Ops', collapsed: true }],
      byId: { coder: bot },
      roomsById: {},
      agentsById: {},
      exchangeTurns: {},
      questions: {},
      views: {},
      learning: {},
      secretRequests: {},
      connectorRequests: {},
      mailRequests: {},
      inbox: { count: inboxItems.length, counts: { decide: inboxItems.length, fix: 0, suggest: 0 }, items: inboxItems },
    }
    const actions = Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'saveSection', 'clearUnread', 'reportError'].map(name => [name, () => {}]))
    const tree = expand(TeamSidebar({
      actions,
      useSidebarPref: () => 'rail',
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {}, renameSection: null }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useBotCompletions: pick => pick({}),
      useUpdate: () => ({}),
      useSessionStatus: pick => pick(statusMap),
      useSessionRetainInfo: (id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
      useComputer: pick => pick({ asks: {}, holds: {} }),
      useBrowserHolds: pick => pick({}),
    }))
    const [folder] = walk(tree, node => classes(node).includes('bt-rail-folder'))
    const [ind] = walk(folder, node => node.props?.['data-status-ind'] !== undefined)
    return { folder, ind }
  }

  const idle = renderFolder({})
  assert.equal(idle.folder.props['aria-label'], 'Ops')
  assert.equal(idle.ind, undefined)

  const working = renderFolder({ statusMap: new Map([['coder', { running: true }]]) })
  assert.equal(working.folder.props['aria-label'], 'Ops, Working')
  assert.equal(working.ind.props['data-state'], 'working')
  assert.equal(working.ind.props['aria-hidden'], true)

  const unread = renderFolder({ statusMap: new Map([['coder', { pendingInteraction: {} }]]) })
  assert.equal(unread.folder.props['aria-label'], 'Ops, Unread activity')
  assert.equal(unread.ind.props['data-state'], 'unread')
  assert.equal(unread.ind.props['aria-hidden'], true)

  const alert = renderFolder({
    inboxItems: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', botId: 'coder', at: Date.now() }],
  })
  assert.equal(alert.folder.props['aria-label'], 'Ops, Needs your attention')
  assert.equal(alert.ind.props['data-state'], 'alert')
  assert.equal(alert.ind.props['aria-hidden'], true)
})

test('wide collapsed sidebar section header renders StatusIndicator and announces statusKind in aria-label', () => {
  const renderSection = ({ statusMap = new Map(), inboxItems = [] }) => {
    const bot = { id: 'coder', name: 'Coder', sectionId: 'ops', createdAt: 1 }
    const roster = {
      ready: true,
      bots: [bot],
      rooms: [],
      agents: [],
      sections: [{ id: 'ops', name: 'Ops', collapsed: true }],
      byId: { coder: bot },
      roomsById: {},
      agentsById: {},
      exchangeTurns: {},
      questions: {},
      views: {},
      learning: {},
      secretRequests: {},
      connectorRequests: {},
      mailRequests: {},
      inbox: { count: inboxItems.length, counts: { decide: inboxItems.length, fix: 0, suggest: 0 }, items: inboxItems },
    }
    const actions = Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'saveSection', 'clearUnread', 'reportError'].map(name => [name, () => {}]))
    const tree = expand(TeamSidebar({
      wide: true,
      actions,
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {}, renameSection: null }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useBotCompletions: pick => pick({}),
      useUpdate: () => ({}),
      useSessionStatus: pick => pick(statusMap),
      useSessionRetainInfo: (id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
      useComputer: pick => pick({ asks: {}, holds: {} }),
      useBrowserHolds: pick => pick({}),
    }))
    const [head] = walk(tree, node => classes(node).includes('bt-sec-head'))
    const [ind] = walk(head, node => classes(node).includes('bt-sec-status'))
    return { head, ind }
  }

  const idle = renderSection({})
  assert.equal(idle.head.props['aria-label'], undefined)
  assert.equal(idle.ind, undefined)

  const working = renderSection({ statusMap: new Map([['coder', { running: true }]]) })
  assert.equal(working.head.props['aria-label'], 'Ops, 1, Working')
  assert.equal(working.ind.props['data-status-ind'], '')
  assert.equal(working.ind.props['data-state'], 'working')
  assert.equal(working.ind.props['data-kind'], 'working')
  assert.equal(working.ind.props['aria-hidden'], true)

  const unread = renderSection({ statusMap: new Map([['coder', { pendingInteraction: {} }]]) })
  assert.equal(unread.head.props['aria-label'], 'Ops, 1, Unread activity')
  assert.equal(unread.ind.props['data-status-ind'], '')
  assert.equal(unread.ind.props['data-state'], 'unread')
  assert.equal(unread.ind.props['data-kind'], 'unread')
  assert.equal(unread.ind.props['aria-hidden'], true)

  const alert = renderSection({
    inboxItems: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', botId: 'coder', at: Date.now() }],
  })
  assert.equal(alert.head.props['aria-label'], 'Ops, 1, Needs your attention')
  assert.equal(alert.ind.props['data-status-ind'], '')
  assert.equal(alert.ind.props['data-state'], 'alert')
  assert.equal(alert.ind.props['data-kind'], 'alert')
  assert.equal(alert.ind.props['aria-hidden'], true)
})

test('RoomRow aria-label announces Unread activity when unread and inactive', () => {
  const renderRoom = ({ completionUnread = false, marked = false, active = false }) => {
    const room = { id: 'room-1', name: 'Design Sync', members: [] }
    const roster = {
      ready: true,
      bots: [],
      rooms: [room],
      agents: [],
      sections: [],
      byId: {},
      roomsById: { 'room-1': room },
      agentsById: {},
      exchangeTurns: {},
      questions: {},
      views: {},
      learning: {},
      secretRequests: {},
      connectorRequests: {},
      mailRequests: {},
      inbox: { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] },
    }
    const statusMap = completionUnread ? new Map([['room-1', { completionUnread: true }]]) : new Map()
    const actions = Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'saveSection', 'clearUnread', 'reportError'].map(name => [name, () => {}]))
    const tree = expand(TeamSidebar({
      actions,
      useSidebarPref: () => 'wide',
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: marked ? { 'room-1': true } : {}, renameSection: null }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useBotCompletions: pick => pick({}),
      useUpdate: () => ({}),
      useSessionStatus: pick => pick(statusMap),
      useSessionRetainInfo: (id, pick) => pick(active ? { retainedBy: { mainView: 1 } } : {}),
      useActivity: pick => pick({}),
      useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
      useComputer: pick => pick({ asks: {}, holds: {} }),
      useBrowserHolds: pick => pick({}),
    }))
    const [row] = walk(tree, node => node.props?.['data-room-id'] === 'room-1')
    const [ind] = walk(row, node => node.props?.['data-status-ind'] !== undefined)
    return { row, ind }
  }

  const read = renderRoom({})
  assert.equal(read.row.props['aria-label'], 'Design Sync')
  assert.equal(read.ind, undefined)

  const unread = renderRoom({ completionUnread: true })
  assert.equal(unread.row.props['aria-label'], 'Design Sync, Unread activity')
  assert.equal(unread.ind.props['data-state'], 'unread')
  assert.equal(unread.ind.props['aria-hidden'], true)

  const markedUnread = renderRoom({ marked: true })
  assert.equal(markedUnread.row.props['aria-label'], 'Design Sync, Unread activity')
  assert.equal(markedUnread.ind.props['data-state'], 'unread')

  const activeRoom = renderRoom({ completionUnread: true, active: true })
  assert.equal(activeRoom.row.props['aria-label'], 'Design Sync')
  assert.equal(activeRoom.ind, undefined)
})

test('SettingsPages renders StatusIndicator glyphs for models, connect, and plugins status cues', () => {
  const roster = {
    ready: true,
    bots: [{ id: 'coder', name: 'Coder', model: 'anthropic/claude' }],
    rooms: [],
    agents: [],
    sections: [],
    models: [{ ref: 'anthropic/claude', needsKey: true }],
    providers: [{ id: 'anthropic', configured: false }],
    phone: { on: true, status: 'online', phones: [{ id: 'p1', connected: true }] },
    plugins: { pendingRestart: true, items: [] },
    prefs: {},
    inbox: { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] },
  }
  const tree = expand(react.createElement(SettingsPages, {
    page: 'general',
    roster,
    actions: { closeSettings() {}, openSettings() {} },
    useUpdate: () => ({}),
    dsh: { list: () => [], renderSlot: () => null },
    frameRef: { current: null },
  }))
  const dots = walk(tree, node => node.props?.['data-status-ind'] !== undefined && classes(node).includes('bt-settings-dot'))
  const summary = dots.map(node => ({
    state: node.props['data-state'],
    size: node.props['data-size'],
    role: node.props.role,
    label: node.props['aria-label'],
  }))
  assert.deepEqual(summary, [
    { state: 'alert', size: 'md', role: 'img', label: 'Needs your attention' },
    { state: 'alert', size: 'md', role: 'img', label: 'Restart required' },
    { state: 'ok', size: 'md', role: 'img', label: 'Phone online' },
  ])
})

test('SHELL_CSS and ds-bot client keep mention pills non-underlined inside bubbles', () => {
  assert.match(SHELL_CSS, /:is\(\.bt-bubble,\.bt-ububble\) a\[href\^="https:\/\/bots\.local\/"\]\{text-decoration:none;/)
  assert.match(SHELL_CSS, /:is\(\.bt-bubble,\.bt-ububble\) a\[href\^="https:\/\/bots\.local\/"\] svg\{display:none\}/)
  assert.match(readFileSync(join(PLUGIN, 'src/client/index.js'), 'utf8'), /const anchor = `:is\(\.bt-bubble,\.bt-ububble\) a\[href="\$\{MENTION_ORIGIN\}\$\{bot\.id\}"\]`/)
})

test('botOwnCss(UI_CSS + SHELL_CSS) preserves StatusIndicator sizing, colors, and motion-gating rules in Agent mode Settings', () => {
  const agentCss = botOwnCss(UI_CSS + SHELL_CSS)
  assert.match(agentCss, /:where\(\[data-status-ind\]\)\{[^}]*display:inline-flex/)
  assert.match(agentCss, /:where\(\[data-status-ind\]\[data-size=sm\]\)\{width:10px;height:10px\}/)
  assert.match(agentCss, /:where\(\[data-status-ind\]\[data-size=md\]\)\{width:12px;height:12px\}/)
  assert.match(agentCss, /:where\(\[data-status-ind\] svg\)\{display:block;width:100%;height:100%;overflow:visible\}/)
  assert.match(agentCss, /:where\(\[data-status-ind\]\[data-state=alert\]\)\{color:var\(--bt-warn\)\}/)
  assert.match(agentCss, /:where\(\[data-status-ind\]\[data-state=ok\]\)\{color:color-mix\(/)
  assert.match(agentCss, /:where\(\[data-status-ind\]\[data-state=muted\]\)\{color:var\(--bt-ink-2\)\}/)
  assert.match(agentCss, /:where\(body\[data-bt-effects=reduced\] \[data-status-ind\]\[data-state=working\] svg\)/)
  assert.match(agentCss, /@media \(prefers-reduced-motion:reduce\)\{[^}]*\[data-status-ind\]\[data-state=working\] svg/)
})

test('CONTROLS_CSS honors prefers-reduced-motion, body[data-bt-effects=reduced|off], and meets >=3:1 contrast from real CSS tokens across all 10 built-in theme modes', () => {
  assert.match(CONTROLS_CSS, /@media \(prefers-reduced-motion:reduce\)\{[^}]*\[data-status-ind\]\[data-state=working\] svg\)?\{animation:none\}/)
  assert.match(CONTROLS_CSS, /:where\(body\[data-bt-effects=reduced\] \[data-status-ind\]\[data-state=working\] svg\)/)
  assert.match(CONTROLS_CSS, /:where\(body\[data-bt-effects=off\] \[data-status-ind\]\[data-state=working\] svg\)\{animation:none\}/)

  const parseVarsFromRule = (css, selectorRegex) => {
    const vars = {}
    for (const match of css.matchAll(selectorRegex)) {
      for (const decl of match[1].matchAll(/(--bt-[a-z0-9-]+)\s*:\s*([^;]+)/gi)) {
        vars[decl[1]] = decl[2].trim()
      }
    }
    return vars
  }

  const baseLightVars = parseVarsFromRule(SHELL_CSS, /(?:^|\n)body\{([^}]+)\}/g)
  const baseDarkVars = { ...baseLightVars, ...parseVarsFromRule(SHELL_CSS, /(?:^|\n)body\[data-ds-dark-theme\]\{([^}]+)\}/g) }
  assert.ok(baseLightVars['--bt-danger'], 'SHELL_CSS must define --bt-danger')
  assert.ok(baseDarkVars['--bt-danger'], 'SHELL_CSS dark mode must define --bt-danger')
  assert.ok(baseLightVars['--bt-green'], 'SHELL_CSS must define --bt-green')

  const parseStatusColorExprs = (css) => {
    const light = {}
    const dark = {}
    for (const match of css.matchAll(/([^{}\n]+)\{([^}]*)\}/g)) {
      const selectors = match[1].split(',').map(s => s.trim())
      const colorMatch = match[2].match(/(?:^|;)\s*color\s*:\s*([^;]+)/)
      if (!colorMatch) continue
      const expr = colorMatch[1].trim()
      for (const sel of selectors) {
        const stateMatch = sel.match(/\[data-status-ind\]\[data-state=([a-z]+)\]/)
        if (!stateMatch) continue
        if (sel.includes('body[data-ds-dark-theme]')) dark[stateMatch[1]] = expr
        else light[stateMatch[1]] = expr
      }
    }
    return { light, dark }
  }

  const statusExprs = parseStatusColorExprs(STATUS_INDICATOR_CSS)
  const hexToRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
  const rgbToHex = rgb => `#${rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`

  const resolveCssColor = (expr, vars, bgHex = null, depth = 0) => {
    assert.ok(depth < 8, `Cyclic CSS color expression: ${expr}`)
    const trimmed = expr.trim()
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase()
    const rgbaMatch = trimmed.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d*(?:\.\d+)?))?\s*\)$/i)
    if (rgbaMatch) {
      const rgb = [Number(rgbaMatch[1]), Number(rgbaMatch[2]), Number(rgbaMatch[3])]
      const alpha = rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4])
      if (alpha >= 1 || !bgHex) return rgbToHex(rgb)
      const bg = hexToRgb(bgHex)
      return rgbToHex(rgb.map((v, i) => v * alpha + bg[i] * (1 - alpha)))
    }
    const varMatch = trimmed.match(/^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i)
    if (varMatch) {
      const raw = vars[varMatch[1]] ?? varMatch[2]
      assert.ok(raw, `Missing CSS variable ${varMatch[1]}`)
      return resolveCssColor(raw, vars, bgHex, depth + 1)
    }
    const mixMatch = trimmed.match(/^color-mix\(\s*in srgb\s*,\s*(.+?)\s+(\d+(?:\.\d+)?)%\s*,\s*(.+?)\s*\)$/i)
    if (mixMatch) {
      const c1 = hexToRgb(resolveCssColor(mixMatch[1], vars, bgHex, depth + 1))
      const p1 = Number(mixMatch[2]) / 100
      const c2 = hexToRgb(resolveCssColor(mixMatch[3], vars, bgHex, depth + 1))
      return rgbToHex(c1.map((v, i) => v * p1 + c2[i] * (1 - p1)))
    }
    assert.fail(`Unsupported CSS color expression in STATUS_INDICATOR_CSS: ${expr}`)
  }

  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    for (const modeName of ['light', 'dark']) {
      const dark = modeName === 'dark'
      const m = theme[modeName]
      const vars = { ...(dark ? baseDarkVars : baseLightVars), ...themeVars(m, dark) }
      for (const state of ['working', 'unread', 'alert', 'error', 'ok', 'muted']) {
        const expr = (dark && statusExprs.dark[state]) || statusExprs.light[state]
        assert.ok(expr, `STATUS_INDICATOR_CSS must declare color for state=${state}`)
        for (const surface of ['bg', 'sidebar', 'card']) {
          const fg = resolveCssColor(expr, vars, m[surface])
          const ratio = contrast(fg, m[surface])
          assert.ok(ratio >= 3.0, `${id}/${modeName} ${state} (${expr} -> ${fg}) on ${surface} (${m[surface]}): ${ratio.toFixed(2)} < 3.0`)
        }
      }
    }
  }
})

test('status-indicator.js evaluates without calling React.createElement at module load time', async () => {
  const { outputFiles: leafFiles } = await build({
    entryPoints: [join(PLUGIN, 'src/client/ui/status-indicator.js')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react'],
  })
  const leafMod = { exports: {} }
  runInNewContext(leafFiles[0].text, {
    module: leafMod,
    exports: leafMod.exports,
    require: () => ({}),
  })
  assert.equal(typeof leafMod.exports.StatusIndicator, 'function')
  assert.equal(leafMod.exports.STATUS_INDICATOR_CSS, undefined)
  assert.equal(typeof STATUS_INDICATOR_CSS, 'string')
  const indexSrc = readFileSync(join(PLUGIN, 'src/client/index.js'), 'utf8')
  assert.match(indexSrc, /offClassicCards \?\?= installCompiledStyles\(BOT_BASE_TOKENS \+ DEEP_VIEW_CSS \+ DEEP_VIEW_BLOCKS_CSS \+ STATUS_INDICATOR_CSS, 'classic-cards'\)/)
})

