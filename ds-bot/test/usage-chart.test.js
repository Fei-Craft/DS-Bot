import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function load() {
  const code = await loadClientBundle("export { Chart, Heat, UsagePage, USAGE_CSS } from './src/client/usage-page.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : harness.React))
  return { harness, ...mod.exports }
}

function findAll(node, match, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, match, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  findAll(node.children ?? [], match, out)
  return out
}

const textOf = node => (typeof node === 'string' || typeof node === 'number'
  ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('') : (node?.children ?? []).map(textOf).join(''))

test('Usage shows the loading skeleton only after 150 ms (#2618)', async (t) => {
  const { harness, UsagePage } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => harness.unmount())
  const actions = { usage: () => new Promise(() => {}) }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster: {} }))
  const skeletons = tree => findAll(tree, n => n.props?.className === 'bt-us-skel')
  const initial = draw()
  assert.equal(initial.props['aria-busy'], true)
  assert.equal(skeletons(initial).length, 0)
  t.mock.timers.tick(150)
  assert.ok(skeletons(draw()).length > 0)
})

test('Usage Chart renders cohesive hairline-seamed stacks, legend cross-highlighting, and tooltip share %', async (t) => {
  const before = { cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => Object.assign(globalThis, before))
  const { harness, Chart, USAGE_CSS } = await load()

  // Cohesive stacked column CSS: rounded container + flat inner segments with 1px seam + hover dimming.
  assert.match(USAGE_CSS, /\.bt-us-stack\{[^}]*gap:1px[^}]*border-radius:6px;overflow:hidden/)
  assert.match(USAGE_CSS, /\.bt-us-stack>i\{[^}]*border-radius:0/)
  assert.match(USAGE_CSS, /\.bt-us-plot\[data-series-hover\] \.bt-us-stack>i:not\(\[data-match\]\)\{opacity:\.2\}/)

  const range = { id: '7d', unit: 'day', stride: 1 }
  const series = [
    { key: 'm0', name: 'DeepSeek-V4', fill: 'var(--bt-ink-deepseek)', pick: { kind: 'model', key: 'deepseek/v4' } },
    { key: 'm1', name: 'Claude 4', fill: 'var(--bt-ink-tangerine)', pick: { kind: 'model', key: 'anthropic/claude' } },
    { key: 'more', name: 'More models', fill: 'var(--bt-us-more)' },
  ]
  const columns = [
    {
      key: '2026-11-23',
      tick: '11/23',
      title: 'Nov 23',
      total: 1000,
      parts: [['m0', 700], ['m1', 200], ['more', 100]],
      tip: [['m0', 700], ['m1', 200], ['more', 100]],
    },
    {
      key: '2026-11-24',
      tick: '11/24',
      title: 'Nov 24',
      total: 500,
      parts: [['m0', 500], ['m1', 0], ['more', 0]],
      tip: [['m0', 500], ['m1', 0], ['more', 0]],
    },
  ]

  const draw = () => harness.render(harness.React.createElement(Chart, {
    range, columns, series, tipSeries: series, by: 'model', onBy: () => {}, onPick: () => {},
  }))

  let tree = draw()
  const plot = () => findAll(tree, n => n.props?.className === 'bt-us-plot')[0]
  assert.equal(plot().props['data-series-hover'], undefined)

  // Hovering a legend pill marks plot data-series-hover, matching <i> data-match, and dims sibling pills.
  const claudeKey = findAll(tree, n => n.props?.className === 'bt-us-key' && n.props?.['data-series'] === 'm1')[0]
  assert.ok(claudeKey)
  claudeKey.props.onMouseEnter()
  tree = draw()
  assert.equal(plot().props['data-series-hover'], '')
  const segments = findAll(tree, n => n.type === 'i' && n.props?.['data-series'])
  assert.deepEqual(
    segments.map(seg => [seg.props['data-series'], seg.props['data-match'] !== undefined]),
    [['m0', false], ['m1', true], ['more', false], ['m0', false]],
  )
  const legendKeys = findAll(tree, n => n.props?.className === 'bt-us-key')
  assert.equal(legendKeys.find(k => k.props['data-series'] === 'm1').props['data-on'], '')
  assert.equal(legendKeys.find(k => k.props['data-series'] === 'm0').props['data-dim'], '')

  // Leaving legend clears highlight cleanly.
  findAll(tree, n => n.props?.className === 'bt-us-legend')[0].props.onMouseLeave()
  tree = draw()
  assert.equal(plot().props['data-series-hover'], undefined)

  // Hovering a multi-series column shows share % next to compact tokens.
  const cols = findAll(tree, n => n.props?.className === 'bt-us-col')
  cols[0].props.onMouseEnter()
  tree = draw()
  const multiRows = findAll(tree, n => n.props?.className === 'bt-us-tip-row')
  assert.equal(multiRows.length, 3)
  assert.deepEqual(
    multiRows.map(row => textOf(findAll(row, n => n.props?.className === 'bt-us-tip-share')[0])),
    ['70%', '20%', '10%'],
  )

  // Hovering a single-series column omits redundant 100% share %.
  cols[1].props.onMouseEnter()
  tree = draw()
  const singleRows = findAll(tree, n => n.props?.className === 'bt-us-tip-row')
  assert.equal(singleRows.length, 1)
  assert.equal(findAll(singleRows[0], n => n.props?.className === 'bt-us-tip-share').length, 0)
  harness.unmount()
})

test('Usage page uses inline-size container queries, minmax stat tracks, 2x2 dividers, and scrollable heatmap wrapper', async () => {
  const { harness, Heat, USAGE_CSS } = await load()

  // Root container query and narrow breakpoint.
  assert.match(USAGE_CSS, /\.bt-us\{[^}]*container-type:inline-size/)
  assert.doesNotMatch(USAGE_CSS, /@media \(max-width:780px\)/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{/)

  // Wide and narrow stat grid tracks and 2x2 dividers.
  assert.match(USAGE_CSS, /\.bt-us-stats\{[^}]*grid-template-columns:minmax\(0,1\.6fr\) repeat\(3,minmax\(0,1fr\)\)/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-stats\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-stat:nth-child\(odd\)\{border-left:0\}/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-stat:nth-child\(n\+3\)\{border-top:1px solid var\(--bt-line\)\}/)

  // Picker footer wraps in narrow containers.
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-pick-foot\{[^}]*flex-wrap:wrap[^}]*white-space:normal/)

  // Heatmap scroll wrapper edge fades, outline clearance padding, and card positioning context.
  assert.match(USAGE_CSS, /\.bt-us-heat\{position:relative;gap:8px\}/)
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=start\]/)
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=end\]/)
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=both\]/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-heat-wrap\{[^}]*overflow-x:auto[^}]*padding:3px 3px 6px;margin:-3px -3px -6px/)

  // Heat renders .bt-us-heat-months and .bt-us-heat-plot inside .bt-us-heat-wrap, leaving head and scale stationary.
  const view = {
    now: '2026-12-19 10',
    owners: [{ kind: 'bot', id: 'b1', name: 'Helper' }],
    models: [{ id: 'deepseek/v4', name: 'DeepSeek-V4' }],
    rows: [['2026-12-19 09', 0, 0, 'chat', 1000, 500, 400, 2]],
  }
  const draw = () => harness.render(harness.React.createElement(Heat, { view, ownerAt: -1, modelAt: -1, paint: 'var(--bt-accent)', index: 4 }))
  let tree = draw()
  const heatCard = () => findAll(tree, n => n.props?.className === 'bt-us-card bt-us-heat')[0]
  assert.ok(heatCard(), 'expected Heat card to render')
  assert.deepEqual((heatCard().children ?? []).map(c => c?.props?.className), ['bt-us-card-head', 'bt-us-heat-wrap', 'bt-us-heat-scale'])
  const wrapNode = heatCard().children[1]
  assert.deepEqual((wrapNode.children ?? []).map(c => c?.props?.className), ['bt-us-heat-months', 'bt-us-heat-plot'])

  // Hovering a cell renders .bt-us-heat-tip outside .bt-us-heat-wrap, positioned relative to .bt-us-heat,
  // and flips sides live when .bt-us-heat-wrap scrolls horizontally.
  const scrollListeners = new Set()
  let cellRect = { left: 410, right: 420, top: 150, bottom: 160, width: 10, height: 10 }
  heatCard().props.ref.current = {
    clientLeft: 1,
    clientTop: 1,
    clientWidth: 482,
    clientHeight: 178,
    getBoundingClientRect: () => ({ left: 100, top: 100, right: 584, bottom: 280, width: 484, height: 180 }),
  }
  wrapNode.props.ref.current = {
    getBoundingClientRect: () => ({ left: 119, top: 130, right: 565, bottom: 250, width: 446, height: 120 }),
    addEventListener: (type, fn) => { if (type === 'scroll') scrollListeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'scroll') scrollListeners.delete(fn) },
  }
  const grid = findAll(tree, n => n.props?.className === 'bt-us-heat-grid')[0]
  const fakeCell = {
    closest: () => fakeCell,
    getAttribute: attr => (attr === 'data-heat-i' ? '7' : null), // week 1, day 0
    setAttribute: () => {},
    removeAttribute: () => {},
    getBoundingClientRect: () => cellRect,
  }
  grid.props.onMouseOver({ target: fakeCell })
  tree = draw() // commits hover + runs useLayoutEffect -> syncTip()
  tree = draw() // renders with computed tipSide
  assert.equal(findAll(heatCard().children[1], n => n.props?.className?.includes('bt-us-heat-tip')).length, 0, 'tooltip must stay outside .bt-us-heat-wrap')
  let tip = findAll(heatCard(), n => n.props?.className === 'bt-us-tip bt-us-heat-tip')[0]
  assert.ok(tip, 'expected tooltip as direct child of .bt-us-heat')
  assert.equal(tip.props.style.right, '181px')
  assert.equal(tip.props.style.left, undefined)

  // Scroll the hovered cell into the left half of .bt-us-heat-wrap: tooltip flips to left without re-hovering.
  cellRect = { left: 160, right: 170, top: 150, bottom: 160, width: 10, height: 10 }
  for (const fn of scrollListeners) fn()
  tree = draw()
  tip = findAll(heatCard(), n => n.props?.className === 'bt-us-tip bt-us-heat-tip')[0]
  assert.ok(tip)
  assert.equal(tip.props.style.left, '77px')
  assert.equal(tip.props.style.right, undefined)

  // Scroll the hovered cell completely past the left edge: tooltip hides cleanly.
  cellRect = { left: 105, right: 115, top: 150, bottom: 160, width: 10, height: 10 }
  for (const fn of scrollListeners) fn()
  tree = draw()
  assert.equal(findAll(heatCard(), n => n.props?.className === 'bt-us-tip bt-us-heat-tip').length, 0)
  harness.unmount()
})
