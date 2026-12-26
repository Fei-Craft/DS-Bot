import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function load() {
  const code = await loadClientBundle("export { Chart, Heat, UsagePage, USAGE_CSS } from './src/client/usage-page.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const react = { ...harness.React, startTransition: fn => fn() }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : react))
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

test('UsagePage keeps persisted pricing and daily budget when setPrefs rejects', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const nowHour = '2026-06-01 12'
  const view = {
    owners: [{ key: 'b1', kind: 'bot', id: 'b1', name: 'Ops' }],
    models: [{ key: 'acme/unpriced-model', provider: 'acme', model: 'unpriced-model', name: 'Unpriced Model' }],
    kinds: ['chat'],
    rows: [[nowHour, 0, 0, 0, 1000, 0, 0, 500, 1]],
    now: nowHour,
    scanning: false,
    dailyBudget: { enabled: false, unit: 'usd', limit: 0, warnAt: 80, used: 0, usedUsd: 0, usedTokens: 1500, pct: 0, warned: false, exceeded: false },
  }
  const roster = {
    byId: { b1: { id: 'b1', name: 'Ops' } },
    roomsById: {},
    prefs: {
      usagePricing: null,
      usageBudget: { enabled: false, unit: 'usd', limit: 10, warnAt: 80 },
    },
  }
  const actions = {
    usage: async () => view,
    setPrefs: async () => { throw new Error('Host rejected preferences') },
  }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, focusId: 'pricing' }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  // Switch to Cost mode so DailyBudgetCard is visible alongside the open PricingDrawer.
  const costBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Cost')[0]
  assert.ok(costBtn)
  costBtn.props.onClick()
  tree = draw()

  // Attempt to save custom pricing for the unpriced model; setPrefs rejects.
  const pricingRow = findAll(tree, n => n.props?.className === 'bt-us-price-row')[0]
  assert.ok(pricingRow)
  const rateInputs = findAll(pricingRow, n => n.type === 'input')
  rateInputs[0].props.onChange({ target: { value: '2' } })
  rateInputs[3].props.onChange({ target: { value: '8' } })
  tree = draw()
  const updatedPricingRow = findAll(tree, n => n.props?.className === 'bt-us-price-row')[0]
  const savePricingBtn = findAll(updatedPricingRow, n => n.type === 'button' && textOf(n) === 'Save')[0]
  assert.ok(savePricingBtn)
  await savePricingBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = draw()

  // Inline error is shown and model remains Unpriced (no unpersisted optimistic Custom badge).
  const afterPricingRow = findAll(tree, n => n.props?.className === 'bt-us-price-row')[0]
  assert.match(textOf(afterPricingRow), /Host rejected preferences/)
  assert.match(textOf(afterPricingRow), /Unpriced/)
  assert.doesNotMatch(textOf(afterPricingRow), /Custom/)

  // Attempt to toggle Daily budget switch on; setPrefs rejects and Switch rolls back to off.
  const budgetCard = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  assert.ok(budgetCard)
  const budgetSwitch = findAll(budgetCard, n => n.props?.role === 'switch')[0]
  assert.ok(budgetSwitch)
  assert.equal(budgetSwitch.props['aria-checked'], false)
  budgetSwitch.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = draw()

  const afterBudgetCard = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  const afterBudgetSwitch = findAll(afterBudgetCard, n => n.props?.role === 'switch')[0]
  assert.equal(afterBudgetSwitch.props['aria-checked'], false)
  assert.equal(findAll(afterBudgetCard, n => n.props?.role === 'progressbar').length, 0)
  assert.match(textOf(afterBudgetCard), /Host rejected preferences/)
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

  // Heatmap scroll wrapper edge fades and narrow scroll rules.
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=start\]/)
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=end\]/)
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=both\]/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-heat-wrap\{[^}]*overflow-x:auto/)

  // Heat renders .bt-us-heat-months and .bt-us-heat-plot inside .bt-us-heat-wrap, leaving head and scale stationary.
  const view = {
    now: '2026-12-19 10',
    owners: [{ kind: 'bot', id: 'b1', name: 'Helper' }],
    models: [{ id: 'deepseek/v4', name: 'DeepSeek-V4' }],
    rows: [['2026-12-19 09', 0, 0, 'chat', 1000, 500, 400, 2]],
  }
  const tree = harness.render(harness.React.createElement(Heat, { view, ownerAt: -1, modelAt: -1, paint: 'var(--bt-accent)', index: 4 }))
  const heatCard = findAll(tree, n => n.props?.className === 'bt-us-card bt-us-heat')[0]
  assert.ok(heatCard, 'expected Heat card to render')
  const directClasses = (heatCard.children ?? []).map(c => c?.props?.className)
  assert.deepEqual(directClasses, ['bt-us-card-head', 'bt-us-heat-wrap', 'bt-us-heat-scale'])
  const wrap = heatCard.children[1]
  const wrapClasses = (wrap.children ?? []).map(c => c?.props?.className)
  assert.deepEqual(wrapClasses, ['bt-us-heat-months', 'bt-us-heat-plot'])
  harness.unmount()
})

test('Heat cost mode counts local and unpriced days as active and labels tooltips accurately', async () => {
  const { harness, Heat } = await load()
  const view = {
    now: '2026-12-19 10',
    owners: [{ kind: 'bot', id: 'b1', name: 'Helper' }],
    models: [
      { key: 'ollama/qwen3:32b', provider: 'ollama', model: 'qwen3:32b', name: 'Qwen3', local: true },
      { key: 'acme/unpriced-x', provider: 'acme', model: 'unpriced-x', name: 'Unpriced X' },
    ],
    rows: [
      ['2026-12-18 09', 0, 0, 0, 50_000, 0, 0, 10_000, 1],
      ['2026-12-19 09', 0, 1, 0, 40_000, 0, 0, 5_000, 1],
    ],
  }
  const draw = () => harness.render(harness.React.createElement(Heat, {
    view,
    ownerAt: -1,
    modelAt: -1,
    paint: 'var(--bt-accent)',
    index: 4,
    metric: 'cost',
    pricing: null,
  }))
  let tree = draw()
  assert.match(textOf(tree), /Active on 2 days in the last year/)
  const shadedCells = findAll(tree, n => n.props?.className === 'bt-us-cell' && (n.children ?? []).some(c => c?.type === 'i'))
  assert.ok(shadedCells.length >= 2, 'expected both local and unpriced active days to be shaded')

  // Hover the unpriced day (today) and verify tooltip shows Unpriced instead of $0.00.
  const todayCell = findAll(tree, n => n.props?.className === 'bt-us-cell' && n.props?.['data-today'] === '')[0]
  assert.ok(todayCell)
  const grid = findAll(tree, n => n.props?.className === 'bt-us-heat-grid')[0]
  const fakeNode = {
    getAttribute: attr => (attr === 'data-heat-i' ? String(todayCell.props['data-heat-i']) : null),
    setAttribute: () => {},
    removeAttribute: () => {},
    closest: () => fakeNode,
  }
  grid.props.onMouseOver({ target: fakeNode })
  tree = draw()
  const tip = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-heat-tip'))[0]
  assert.ok(tip)
  assert.match(textOf(tip), /Unpriced/)
  assert.doesNotMatch(textOf(tip), /\$0\.00/)
  harness.unmount()
})

test('PricingModelRow rejects blank rates, PricingDrawer preserves local host metadata, and DailyBudgetCard recovers from limit 0', async (t) => {
  const prevWindow = globalThis.window
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1280,
      innerHeight: 800,
    }
    t.after(() => {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
    })
  }
  const { harness, UsagePage } = await load()
  const view = {
    now: '2026-12-19 10',
    owners: [{ kind: 'bot', id: 'b1', name: 'Ops' }],
    models: [
      { key: 'acme/unpriced-model', provider: 'acme', model: 'unpriced-model', name: 'Unpriced Model' },
      { key: 'openai/gpt-4o', provider: 'openai', model: 'gpt-4o', name: 'GPT-4o', local: true, baseURL: 'http://127.0.0.1:11434/v1' },
    ],
    kinds: ['chat'],
    rows: [
      ['2026-12-19 09', 0, 0, 0, 100_000, 0, 0, 20_000, 1],
      ['2026-12-19 09', 0, 1, 0, 100_000, 0, 0, 20_000, 1],
    ],
    dailyBudget: { enabled: false, unit: 'usd', limit: 0, warnAt: 80, used: 0, usedUsd: 0, usedTokens: 0, pct: 0, warned: false, exceeded: false },
  }
  const savedPatches = []
  const roster = {
    byId: { b1: { id: 'b1', name: 'Ops' } },
    roomsById: {},
    prefs: {
      usagePricing: null,
      usageBudget: { enabled: false, unit: 'usd', limit: 0, warnAt: 80 },
    },
  }
  const actions = {
    usage: async () => view,
    setPrefs: async (patch) => { savedPatches.push(patch) },
  }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, focusId: 'pricing' }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  // Switch to Cost mode so DailyBudgetCard is also mounted.
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Cost')[0].props.onClick()
  tree = draw()

  // 1) PricingModelRow for unpriced model must NOT save blank input/output as $0.00.
  const rows = findAll(tree, n => n.props?.className === 'bt-us-price-row')
  assert.equal(rows.length, 2)
  const unpricedRow = rows.find(r => textOf(r).includes('Unpriced Model'))
  const localRow = rows.find(r => textOf(r).includes('GPT-4o'))
  assert.ok(unpricedRow && localRow)

  // 2) PricingDrawer preserves host `local: true` metadata on custom local `openai/gpt-4o`.
  assert.match(textOf(localRow), /Local/)
  assert.doesNotMatch(textOf(localRow), /Default/)

  const saveBlankBtn = findAll(unpricedRow, n => n.type === 'button' && textOf(n) === 'Save')[0]
  await saveBlankBtn.props.onClick()
  tree = draw()
  assert.equal(savedPatches.length, 0, 'blank rates must not call setPrefs')
  const updatedUnpricedRow = findAll(tree, n => n.props?.className === 'bt-us-price-row').find(r => textOf(r).includes('Unpriced Model'))
  assert.match(textOf(updatedUnpricedRow), /Enter non-negative rates per 1M tokens\./)

  // 3) DailyBudgetCard with persisted limit: 0 defaults to a positive limit so toggling ON succeeds.
  const budgetCard = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  const budgetSwitch = findAll(budgetCard, n => n.props?.role === 'switch')[0]
  budgetSwitch.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = draw()
  assert.equal(savedPatches.length, 1)
  assert.equal(savedPatches[0].usageBudget.enabled, true)
  assert.ok(savedPatches[0].usageBudget.limit > 0)
  harness.unmount()
})
