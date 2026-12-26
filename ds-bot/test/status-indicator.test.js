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
const ROOT = dirname(PLUGIN)

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { StatusIndicator, CONTROLS_CSS } from './src/client/ui/controls.js'",
      "export { STATUS_INDICATOR_CSS } from './src/client/ui/status-indicator.js'",
      "export { StatusIndicator as IndexedStatusIndicator, UI_CSS } from './src/client/ui/index.js'",
      "export { DeepViewRow } from './src/client/ui/deep-view-row.js'",
      "export { TeamSidebar } from './src/client/sidebar.js'",
      "export { SettingsPages } from './src/client/settings.js'",
      "export { SHELL_CSS, botOwnCss } from './src/client/styles.js'",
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
  useState: initial => [initial, () => {}],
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

const { StatusIndicator, IndexedStatusIndicator, CONTROLS_CSS, STATUS_INDICATOR_CSS, UI_CSS, DeepViewRow, TeamSidebar, SettingsPages, SHELL_CSS, botOwnCss, themeVars } = mod.exports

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

  const unlabeled = expand(react.createElement(StatusIndicator, { state: 'unread' }))
  assert.equal(unlabeled.props['aria-hidden'], true)
  assert.equal(unlabeled.props.role, undefined)
  assert.equal(unlabeled.props['aria-label'], undefined)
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

  // Domain status badges (`data-tone`) must drive StatusIndicator when `tone` is omitted.
  const dangerBadgeTree = expand(react.createElement(DeepViewRow, {
    label: 'Job output',
    phase: 'result',
    badges: [
      react.createElement('span', { key: 'st', className: 'dsb-tool-pill', 'data-tone': 'danger' }, 'Failed'),
      react.createElement('span', { key: 'tr', className: 'dsb-tool-pill', 'data-tone': 'warn' }, 'Truncated'),
    ],
  }))
  const [dangerBadgeInd] = walk(dangerBadgeTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(dangerBadgeInd.props['data-state'], 'error')

  const warnBadgeTree = expand(react.createElement(DeepViewRow, {
    label: 'Web fetch',
    phase: 'result',
    badges: [
      react.createElement('span', { key: 'code', className: 'dsb-tool-pill', 'data-tone': 'ok' }, '200'),
      react.createElement('span', { key: 'tr', className: 'dsb-tool-pill', 'data-tone': 'warn' }, 'Truncated'),
    ],
  }))
  const [warnBadgeInd] = walk(warnBadgeTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(warnBadgeInd.props['data-state'], 'alert')

  const explicitToneWinsTree = expand(react.createElement(DeepViewRow, {
    label: 'Explicit',
    phase: 'result',
    tone: 'ok',
    badges: [react.createElement('span', { key: 'tr', className: 'dsb-tool-pill', 'data-tone': 'warn' }, 'Note')],
  }))
  const [explicitToneInd] = walk(explicitToneWinsTree, node => node.props?.['data-status-ind'] !== undefined)
  assert.equal(explicitToneInd.props['data-state'], 'ok')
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

test('app.css applies persistent default underlines to markdown and code URL links while excluding button/card/mention anchors', () => {
  const css = readFileSync(join(ROOT, 'app/ui/src/app.css'), 'utf8')
  assert.match(css, /\.md_markdown a\{[^}]*text-decoration:underline;text-underline-offset:2px;text-decoration-thickness:1px/)
  assert.match(css, /\.md_markdown a:is\(\[role=button\],\[class\*="btn"\],\[class\*="card"\],\[href\^="https:\/\/bots\.local\/"\]\)\{text-decoration:none\}/)
  assert.match(SHELL_CSS, /:is\(\.bt-bubble,\.bt-ububble\) a\[href\^="https:\/\/bots\.local\/"\]\{text-decoration:none;/)
  assert.match(SHELL_CSS, /:is\(\.bt-bubble,\.bt-ububble\) a\[href\^="https:\/\/bots\.local\/"\] svg\{display:none\}/)
  assert.match(readFileSync(join(ROOT, 'ds-bot/src/client/index.js'), 'utf8'), /const anchor = `:is\(\.bt-bubble,\.bt-ububble\) a\[href="\$\{MENTION_ORIGIN\}\$\{bot\.id\}"\]`/)
  assert.match(readFileSync(join(ROOT, 'app/ui/src/app.js'), 'utf8'), /const anchor = `:is\(\.bt-bubble,\.bt-ububble\) a\[href="\$\{MENTION_ORIGIN\}\$\{bot\.id\}"\]`/)
  assert.match(css, /\.md_markdown a\.dsb-code-url\{[^}]*text-decoration:underline;text-underline-offset:2px;text-decoration-thickness:1px/)
  assert.match(css, /@keyframes dsb-tool-pulse\{0%,100%\{opacity:1\}50%\{opacity:\.35\}\}/)
  assert.match(css, /body\[data-bt-effects=off\] :is\([^)]*\.dsb-pending-dot[^)]*\.dsb-retry-row\[data-active\] \.dsb-retry-dot[^)]*\)\{animation:none\}/)
  assert.match(css, /body\[data-bt-effects=reduced\] :is\([^)]*\.dsb-pending-dot[^)]*\.dsb-retry-row\[data-active\] \.dsb-retry-dot[^)]*\)\{animation:none\}/)
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{[^\n]*\.dsb-pending-dot,[^\n]*\.dsb-retry-row\[data-active\] \.dsb-retry-dot[^\n]*\{animation:none\}\}/)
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
  assert.equal(typeof leafMod.exports.STATUS_INDICATOR_CSS, 'string')
})

