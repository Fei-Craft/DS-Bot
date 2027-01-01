import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function load() {
  const code = await loadClientBundle("export { Chart, Heat, UsagePage, USAGE_CSS } from './src/client/usage-page.js'")
  const harness = makeStatefulReact()
  const react = { ...harness.React, startTransition: fn => fn() }
  const mod = { exports: {} }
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

test('UsagePage pauses polling while active is false and resumes immediately when active becomes true', async (t) => {
  const { harness, UsagePage } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => harness.unmount())
  const calls = []
  const sampleView = {
    owners: [{ key: 'b1', kind: 'bot', id: 'b1', name: 'Chief' }],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 10', 0, 0, 0, 100, 0, 0, 50, 1]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-01-01 00',
    modelTotals: { 'deepseek/v4': 150 },
    dailyTotals: { '2026-12-20': 150 },
    activeDays: ['2026-01-01', '2026-12-20'],
    metaFocus: null,
  }
  const actions = {
    usage: (options) => {
      calls.push(options)
      return Promise.resolve(sampleView)
    },
  }
  const roster = { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {} }

  // Mounted while inactive: emits zero usage calls even as timers advance.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: false }))
  t.mock.timers.tick(60_000)
  assert.equal(calls.length, 0)

  // Becoming active triggers an immediate bounded refresh with metadata.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  await Promise.resolve()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].includeMeta, true)
  assert.equal(typeof calls[0].sinceMs, 'number')

  // Polling runs while active.
  t.mock.timers.tick(20_000)
  await Promise.resolve()
  assert.equal(calls.length, 2)

  // Switching away pauses polling completely.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: false }))
  t.mock.timers.tick(60_000)
  await Promise.resolve()
  assert.equal(calls.length, 2)

  // Returning to active resumes immediately.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  await Promise.resolve()
  assert.equal(calls.length, 3)

  // Changing focusId while active refreshes immediately with focusKey.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b1' }))
  await Promise.resolve()
  assert.equal(calls.length, 4)
  assert.equal(calls[3].focusKey, 'owner:b1')
})

test('UsagePage distinguishes empty selected window (non-null firstHour) from empty lifetime usage', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const roster = { byId: {}, roomsById: {} }
  const actions = {
    usage: () => Promise.resolve({
      owners: [],
      models: [],
      kinds: [],
      rows: [],
      now: '2026-12-20 12',
      scanning: false,
      firstHour: '2026-01-01 00',
      modelTotals: { 'deepseek/v4': 1000 },
      dailyTotals: {},
      activeDays: ['2026-01-01'],
      metaFocus: null,
    }),
  }
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  await Promise.resolve()
  await Promise.resolve()
  const tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-empty').length, 0)
  assert.ok(findAll(tree, n => n.props?.className === 'bt-us-top').length > 0)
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
      { key: 'openai/gpt-4o', provider: 'openai', model: 'gpt-4o', name: 'GPT-4o', local: true },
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

test('UsagePage keeps displayed range paired with loaded view during range reload and error', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const roster = { byId: {}, roomsById: {} }
  const resolvers = []
  const view7d = {
    owners: [{ kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' }],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'DeepSeek-V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 11', 0, 0, 0, 1000, 0, 0, 500, 2]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-11-01 00',
    modelTotals: { 'deepseek/v4': 1500 },
    dailyTotals: { '2026-12-20': 1500 },
    activeDays: ['2026-12-20'],
    metaFocus: null,
  }
  const actions = {
    usage: () => new Promise((resolve, reject) => resolvers.push({ resolve, reject })),
  }
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(resolvers.length, 1)
  resolvers[0].resolve(view7d)
  await Promise.resolve()
  await Promise.resolve()

  let tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  // 7d has 7 columns (one per day).
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-col').length, 7)

  // Click the 30d tab: RPC is still pending, so columns stay bound to loaded 7d view and aria-busy is set.
  const tabButtons = findAll(tree, n => n.type === 'button' && n.props?.['aria-pressed'] !== undefined)
  const tab30d = tabButtons.find(btn => JSON.stringify(btn.children).includes('30'))
  assert.ok(tab30d, 'expected 30d tab button')
  tab30d.props.onClick()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(resolvers.length, 2)
  assert.equal(tree.props?.['aria-busy'], true)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-col').length, 7)

  // If the 30d request fails, error is shown, aria-busy clears while idle, and columns still stay bound to loaded 7d view (no mismatched 30d summary).
  resolvers[1].reject(new Error('network down'))
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(findAll(tree, n => n.props?.className === 'bt-error').length, 1)
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-col').length, 7)
})

test('UsagePage pairs loaded view with focusId during focus switch/error and preserves overview heatmap on unknown focus', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const roster = { byId: {}, roomsById: {} }
  const resolvers = []
  const overview = {
    owners: [{ kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' }],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'DeepSeek-V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 11', 0, 0, 0, 1000, 0, 0, 500, 2]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-06-01 00',
    modelTotals: { 'deepseek/v4': 2500 },
    dailyTotals: { '2026-06-01': 1000, '2026-12-20': 1500 },
    activeDays: ['2026-06-01', '2026-12-20'],
    metaFocus: null,
  }
  const focusedB2 = {
    owners: [
      { kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' },
      { kind: 'bot', id: 'b2', key: 'b2', name: 'Writer' },
    ],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'DeepSeek-V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 11', 0, 0, 0, 1000, 0, 0, 500, 2]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-06-01 00',
    modelTotals: { 'deepseek/v4': 2500 },
    dailyTotals: { '2026-06-01': 1000 },
    activeDays: ['2026-06-01'],
    metaFocus: 'owner:b2',
  }
  const actions = {
    usage: () => new Promise((resolve, reject) => resolvers.push({ resolve, reject })),
  }
  const activeHeatCells = tree => findAll(tree, n => n.props?.className === 'bt-us-cell' && n.props?.['data-heat-i'] !== undefined && (n.children?.length ?? 0) > 0).length

  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: null }))
  resolvers[0].resolve(overview)
  await Promise.resolve()
  await Promise.resolve()

  let tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: null }))
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(activeHeatCells(tree), 2)

  // Switch to owner:b2 (not present in overview.owners): while RPC is pending, aria-busy is set and heatmap stays on overview's 2 active days (not truncated to 1 bounded row).
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b2' }))
  assert.equal(resolvers.length, 2)
  assert.equal(tree.props?.['aria-busy'], true)
  assert.equal(activeHeatCells(tree), 2)

  // If the focused RPC fails, aria-busy clears while idle waiting for retry and heatmap still stays paired with loaded overview (not truncated).
  resolvers[1].reject(new Error('rpc failed'))
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b2' }))
  assert.equal(findAll(tree, n => n.props?.className === 'bt-error').length, 1)
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(activeHeatCells(tree), 2)

  // Switching to a new focus starts a fresh in-flight request (re-arming aria-busy) and renders focused profile + 1-day heatmap once resolved.
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b1' }))
  assert.equal(resolvers.length, 3)
  assert.equal(tree.props?.['aria-busy'], true)
  resolvers[2].resolve({ ...focusedB2, owners: [{ kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' }], metaFocus: 'owner:b1' })
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b1' }))
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-profile').length, 1)
  assert.equal(activeHeatCells(tree), 1)

  // Switch to unknown owner:missing; host falls back to metaFocus: null with full overview dailyTotals.
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:missing' }))
  assert.equal(resolvers.length, 4)
  assert.equal(tree.props?.['aria-busy'], true)
  resolvers[3].resolve(overview)
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:missing' }))
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-profile').length, 0)
  assert.equal(activeHeatCells(tree), 2)
})

test('DailyBudgetCard disables cleanly with invalid draft warnAt and flags unpriced USD spend with +', async (t) => {
  const prevWindow = globalThis.window
  if (globalThis.window === undefined) {
    globalThis.window = { addEventListener() {}, removeEventListener() {} }
    t.after(() => {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
    })
  }
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const view = {
    now: '2026-12-19 10',
    owners: [{ kind: 'bot', id: 'b1', name: 'Ops' }],
    models: [{ key: 'acme/unpriced-model', provider: 'acme', model: 'unpriced-model', name: 'Unpriced Model' }],
    kinds: ['chat'],
    rows: [['2026-12-19 09', 0, 0, 0, 100_000, 0, 0, 20_000, 1]],
    dailyBudget: { enabled: true, unit: 'usd', limit: 10, warnAt: 80, used: 7.95, usedUsd: 7.95, usedTokens: 120_000, unpricedTokens: 120_000, pct: 79, warned: false, exceeded: false },
  }
  const savedPatches = []
  const roster = {
    byId: { b1: { id: 'b1', name: 'Ops' } },
    roomsById: {},
    prefs: {
      usagePricing: null,
      usageBudget: { enabled: true, unit: 'usd', limit: 10, warnAt: 80 },
    },
  }
  const actions = {
    usage: async () => view,
    setPrefs: async (patch) => { savedPatches.push(patch) },
  }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  findAll(tree, n => n.type === 'button' && textOf(n) === 'Cost')[0].props.onClick()
  tree = draw()

  const budgetCard = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  assert.ok(budgetCard)
  // 7.95 / 10 floors to 79% (not 80% warn) and unpriced tokens append '+'.
  assert.match(textOf(budgetCard), /\$7\.95\+ \/ \$10\.00 \(79%\)/)
  const meter = findAll(budgetCard, n => n.props?.className === 'bt-us-budget-meter')[0]
  assert.equal(meter.props['data-tone'], 'ok')

  // Enter an invalid warnAt draft ('999') then toggle budget OFF: disabling must still succeed with fallback warnAt 80.
  const warnInput = findAll(budgetCard, n => n.type === 'input' && n.props?.max === 100)[0]
  warnInput.props.onChange({ target: { value: '999' } })
  tree = draw()
  const switchBtn = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  findAll(switchBtn, n => n.props?.role === 'switch')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(savedPatches.length, 1)
  assert.equal(savedPatches[0].usageBudget.enabled, false)
  assert.equal(savedPatches[0].usageBudget.warnAt, 80)

  // When all USD budget usage is unpriced (usedUsd === 0 and unpricedTokens > 0), show explicit 'Unpriced' instead of '$0.00+'.
  const allUnpricedView = {
    ...view,
    dailyBudget: { enabled: true, unit: 'usd', limit: 10, warnAt: 80, used: 0, usedUsd: 0, usedTokens: 120_000, unpricedTokens: 120_000, pct: 0, warned: false, exceeded: false },
  }
  const actions2 = { usage: async () => allUnpricedView, setPrefs: async () => {} }
  const { harness: harness2, UsagePage: UsagePage2 } = await load()
  t.after(() => harness2.unmount())
  const draw2 = () => harness2.render(harness2.React.createElement(UsagePage2, { actions: actions2, roster, active: true }))
  draw2()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree2 = draw2()
  findAll(tree2, n => n.type === 'button' && textOf(n) === 'Cost')[0].props.onClick()
  tree2 = draw2()
  const budgetCard2 = findAll(tree2, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  assert.ok(budgetCard2)
  assert.match(textOf(budgetCard2), /Unpriced \/ \$10\.00(?! \(0%\))/)
  assert.ok(!textOf(budgetCard2).includes('(0%)'), 'all-unpriced daily budget summary must not render (0%)')
})

test('PricingDrawer labels subscription models as Subscription without editable zero rate inputs and zh-tw converts 价/万', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const view = {
    now: '2026-12-28 12',
    owners: [{ key: 'b1', name: 'Ops' }],
    models: [
      { key: 'openai-chatgpt/gpt-4o', provider: 'openai-chatgpt', model: 'gpt-4o', name: 'GPT-4o', billing: 'subscription' },
    ],
    rows: [
      ['2026-12-28 11', 0, 0, 0, 100_000, 0, 0, 50_000, 1],
    ],
    dailyBudget: { enabled: false, unit: 'usd', limit: 0, warnAt: 80, used: 0, usedUsd: 0, usedTokens: 150_000, unpricedTokens: 0, pct: 0, warned: false, exceeded: false },
  }
  const roster = { byId: { b1: { id: 'b1', name: 'Ops' } }, roomsById: {}, prefs: { usagePricing: null } }
  const actions = { usage: async () => view, setPrefs: async () => {} }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  findAll(tree, n => n.type === 'button' && textOf(n) === 'Cost')[0].props.onClick()
  tree = draw()
  const pricingBtn = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Model pricing')[0]
  assert.ok(pricingBtn)
  pricingBtn.props.onClick()
  tree = draw()

  const priceRow = findAll(tree, n => n.props?.className === 'bt-us-price-row')[0]
  assert.ok(priceRow)
  assert.match(textOf(priceRow), /Subscription/)
  assert.doesNotMatch(textOf(priceRow), /Default/)
  assert.equal(findAll(priceRow, n => n.type === 'input').length, 0, 'subscription model should not show editable rate inputs')

  const { toTraditional } = await import('../src/client/locales/zh-tw.js')
  assert.equal(toTraditional('预算与定价'), '預算與定價')
  assert.equal(toTraditional('美元 / 百万 Token'), '美元 / 百萬 Token')
})

test('PricingDrawer concurrent saves preserve earlier overrides across intervening roster refresh', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const view = {
    now: '2026-12-29 12',
    owners: [{ key: 'b1', name: 'Ops' }],
    models: [
      { key: 'acme/model-a', provider: 'acme', model: 'model-a', name: 'Model A' },
      { key: 'acme/model-b', provider: 'acme', model: 'model-b', name: 'Model B' },
    ],
    rows: [
      ['2026-12-29 11', 0, 0, 0, 100_000, 0, 0, 50_000, 1],
      ['2026-12-29 11', 0, 1, 0, 100_000, 0, 0, 50_000, 1],
    ],
    dailyBudget: { enabled: false, unit: 'usd', limit: 0, warnAt: 80, used: 0, usedUsd: 0, usedTokens: 300_000, unpricedTokens: 300_000, pct: 0, warned: false, exceeded: false },
  }
  const pendingSaves = []
  let roster = { byId: { b1: { id: 'b1', name: 'Ops' } }, roomsById: {}, prefs: { usagePricing: null } }
  const actions = {
    usage: async () => view,
    setPrefs: patch => new Promise((resolve) => { pendingSaves.push({ patch, resolve }) }),
  }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  findAll(tree, n => n.type === 'button' && textOf(n) === 'Cost')[0].props.onClick()
  tree = draw()
  findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Model pricing')[0].props.onClick()
  tree = draw()

  const rows = findAll(tree, n => n.props?.className === 'bt-us-price-row')
  assert.equal(rows.length, 2)
  // Fill input & output rates on both rows.
  const inputsA = findAll(rows[0], n => n.type === 'input')
  const inputsB = findAll(rows[1], n => n.type === 'input')
  inputsA[0].props.onChange({ target: { value: '1' } })
  inputsA[3].props.onChange({ target: { value: '2' } })
  inputsB[0].props.onChange({ target: { value: '3' } })
  inputsB[3].props.onChange({ target: { value: '4' } })
  tree = draw()

  // Trigger both saves concurrently from the same render (both close over savedPricing === null).
  const saveButtons = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')
  assert.equal(saveButtons.length, 2)
  saveButtons[0].props.onClick()
  saveButtons[1].props.onClick()
  assert.equal(pendingSaves.length, 2)

  // First save completes, then roster refreshes with model-a's saved override (clearing local patch).
  const entryA = pendingSaves[0].patch.usagePricing['acme/model-a']
  pendingSaves[0].resolve()
  await Promise.resolve()
  await Promise.resolve()
  roster = { ...roster, prefs: { usagePricing: { 'acme/model-a': entryA } } }
  tree = draw()

  // Second save completes from the older closure: model-a must stay Custom alongside model-b.
  pendingSaves[1].resolve()
  await Promise.resolve()
  await Promise.resolve()
  tree = draw()

  const afterRows = findAll(tree, n => n.props?.className === 'bt-us-price-row')
  assert.equal(afterRows.length, 2)
  assert.match(textOf(afterRows[0]), /Custom/, 'first model override must not revert to Unpriced/Default')
  assert.match(textOf(afterRows[1]), /Custom/, 'second model override must be shown as Custom')
})

test('Heat in Cost mode uses full-year view.dailyCosts instead of truncating to the query window rows', async (t) => {
  const { loadClientBundle, makeStatefulReact } = await import('./stateful-react.js')
  const code = await loadClientBundle("export { Heat } from './src/client/usage-page.js'")
  const harness = makeStatefulReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, (id) => {
    if (id === 'react') return harness.React
    if (id === 'react-dom') return { createPortal: el => el }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
    throw new Error(`unexpected require ${id}`)
  })
  const { Heat } = mod.exports

  // view.rows only contains today's 24h window, while view.dailyCosts contains 3 active days across the year.
  const view = {
    owners: [{ key: 'bot:b1', kind: 'bot', name: 'Ops' }],
    models: [{ key: 'anthropic/claude-sonnet-4', provider: 'anthropic', model: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
    kinds: ['chat'],
    rows: [
      ['2026-06-15 10', 0, 0, 0, 100_000, 0, 0, 0, 1],
    ],
    dailyTotals: {
      '2026-01-10': 200_000,
      '2026-03-20': 150_000,
      '2026-06-15': 100_000,
    },
    dailyCosts: {
      '2026-01-10': { tokens: 200_000, cost: 0.6, hasPriced: true, hasLocal: false, hasUnpriced: false },
      '2026-03-20': { tokens: 150_000, cost: 0, hasPriced: false, hasLocal: true, hasUnpriced: false },
      '2026-06-15': { tokens: 100_000, cost: 0.3, hasPriced: true, hasLocal: false, hasUnpriced: false },
    },
    metaFocus: null,
    now: '2026-06-15 12',
    scanning: false,
  }
  const tree = harness.render(harness.React.createElement(Heat, {
    view,
    ownerAt: -1,
    modelAt: -1,
    focusId: null,
    paint: 'var(--bt-accent)',
    index: 0,
    metric: 'cost',
    pricing: null,
  }))
  const note = findAll(tree, n => n.props?.className === 'bt-us-head-note')[0]
  assert.equal(textOf(note), 'Active on 3 days in the last year', 'Cost heatmap must count all active days from full-year dailyCosts')
})

test('DailyBudgetCard preserves saved USD limit when toggled off after switching to Tokens, PricingModelRow renders Local agent badge, and refreshLoadedUsage ignores stale responses', async (t) => {
  const prevWindow = globalThis.window
  if (globalThis.window === undefined) {
    globalThis.window = { addEventListener() {}, removeEventListener() {} }
    t.after(() => {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
    })
  }
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const baseView = {
    now: '2026-12-19 10',
    owners: [{ key: 'bot:b1', kind: 'bot', id: 'b1', name: 'Ops' }],
    models: [{ key: 'local-claude-code/claude-sonnet-4', provider: 'local-claude-code', model: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
    kinds: ['chat'],
    rows: [['2026-12-19 09', 0, 0, 0, 100_000, 0, 0, 20_000, 1]],
    dailyBudget: { enabled: true, unit: 'usd', limit: 50, warnAt: 80, used: 2, usedUsd: 2, usedTokens: 120_000, unpricedTokens: 0, pct: 4, warned: false, exceeded: false },
  }
  const savedPatches = []
  let usageCallCount = 0
  let resolveStaleRefresh
  const roster = {
    byId: { b1: { id: 'b1', name: 'Ops' } },
    roomsById: {},
    prefs: {
      usagePricing: null,
      usageBudget: { enabled: true, unit: 'usd', limit: 50, warnAt: 80 },
    },
  }
  const actions = {
    usage: async () => {
      usageCallCount += 1
      if (usageCallCount === 2) {
        // Second call is refreshLoadedUsage() triggered by saveBudget; hold it open until range switches.
        return await new Promise((resolve) => { resolveStaleRefresh = resolve })
      }
      return { ...baseView, now: usageCallCount === 3 ? '2026-12-19 11' : baseView.now }
    },
    setPrefs: async (patch) => { savedPatches.push(patch) },
  }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, focusId: 'pricing', active: true }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  // Switch to Cost mode and verify Local agent badge (not Local endpoint) in the open Model pricing drawer.
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Cost')[0].props.onClick()
  tree = draw()
  const priceRow = findAll(tree, n => n.props?.className === 'bt-us-price-row')[0]
  assert.match(textOf(priceRow), /Local agent/)
  assert.doesNotMatch(textOf(priceRow), /Local endpoint/)

  // In DailyBudgetCard: switch unit tab to Tokens, clear token limit input, then toggle OFF.
  const budgetCard = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  findAll(budgetCard, n => n.type === 'button' && textOf(n) === 'Tokens')[0].props.onClick()
  tree = draw()
  const limitInput = findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0]
  const inputs = findAll(limitInput, n => n.type === 'input')
  inputs[0].props.onChange({ target: { value: '' } })
  tree = draw()
  const switchBtn = findAll(findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0], n => n.props?.role === 'switch')[0]
  switchBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(savedPatches.length, 1)
  assert.deepEqual(
    { enabled: savedPatches[0].usageBudget.enabled, unit: savedPatches[0].usageBudget.unit, limit: savedPatches[0].usageBudget.limit },
    { enabled: false, unit: 'usd', limit: 50 },
    'toggling DailyBudgetCard off after switching unit tab must preserve saved USD unit and limit',
  )

  // Now switch range to '30d' while refreshLoadedUsage() (call #2) is still pending, then resolve the stale refresh.
  findAll(tree, n => n.type === 'button' && textOf(n) === '30 days')[0].props.onClick()
  tree = draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = draw()
  resolveStaleRefresh({ ...baseView, now: '2026-12-01 00', rows: [['2026-12-01 00', 0, 0, 0, 999_000, 0, 0, 0, 99]] })
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = draw()
  const stats = findAll(tree, n => n.props?.className === 'bt-us-stats')[0]
  assert.match(textOf(stats), /Last 30 days/, 'stale refreshLoadedUsage response must not revert active 30d range')
  assert.doesNotMatch(textOf(stats), /99/, 'stale refreshLoadedUsage payload must be ignored')
})

test('UsagePage clears loading and reschedules polling when saveBudget supersedes an in-flight load', async (t) => {
  const prevWindow = globalThis.window
  if (globalThis.window === undefined) {
    globalThis.window = { addEventListener() {}, removeEventListener() {} }
    t.after(() => {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
    })
  }
  const origSetTimeout = globalThis.setTimeout
  const scheduled = []
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 3000 || ms === 10000 || ms === 20000) scheduled.push({ fn, ms })
    return origSetTimeout(fn, ms, ...args)
  }
  t.after(() => { globalThis.setTimeout = origSetTimeout })

  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const baseView = {
    now: '2026-12-19 10',
    owners: [{ key: 'bot:b1', kind: 'bot', id: 'b1', name: 'Ops' }],
    models: [{ key: 'deepseek/deepseek-chat', provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' }],
    kinds: ['chat'],
    rows: [['2026-12-19 09', 0, 0, 0, 100_000, 0, 0, 20_000, 1]],
    dailyBudget: { enabled: true, unit: 'usd', limit: 50, warnAt: 80, used: 2, usedUsd: 2, usedTokens: 120_000, unpricedTokens: 0, pct: 4, warned: false, exceeded: false },
    scanning: false,
  }
  const roster = {
    byId: { b1: { id: 'b1', name: 'Ops' } },
    roomsById: {},
    prefs: {
      usagePricing: null,
      usageBudget: { enabled: true, unit: 'usd', limit: 50, warnAt: 80 },
    },
  }
  let usageCalls = 0
  let resolvePollLoad
  const actions = {
    usage: async () => {
      usageCalls += 1
      if (usageCalls === 2) {
        return await new Promise((resolve) => { resolvePollLoad = resolve })
      }
      return { ...baseView, dailyBudget: { ...baseView.dailyBudget, enabled: usageCalls < 3 } }
    },
    setPrefs: async () => {},
  }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  // Initial load (#1) completes and schedules a 20s background poll.
  draw()
  await new Promise(resolve => origSetTimeout(resolve, 0))
  let tree = draw()
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 20000)

  // Switch range to 30 days so load #2 is in flight with aria-busy=true while DailyBudgetCard is mounted.
  findAll(tree, n => n.type === 'button' && textOf(n) === '30 days')[0].props.onClick()
  tree = draw()
  const rootBefore = findAll(tree, n => n.props?.className === 'bt-us')[0]
  assert.equal(rootBefore.props['aria-busy'], true)

  // Save budget while load #2 is still pending, superseding it via refreshLoadedUsage() (#3).
  const switchBtn = findAll(findAll(tree, n => String(n.props?.className ?? '').includes('bt-us-budget'))[0], n => n.props?.role === 'switch')[0]
  switchBtn.props.onClick()
  await new Promise(resolve => origSetTimeout(resolve, 0))
  // Now resolve the superseded load #2; it must not overwrite or break state.
  resolvePollLoad(baseView)
  await new Promise(resolve => origSetTimeout(resolve, 0))
  tree = draw()

  assert.equal(usageCalls, 3)
  const rootAfter = findAll(tree, n => n.props?.className === 'bt-us')[0]
  assert.equal(rootAfter.props['aria-busy'], undefined, 'aria-busy must clear after superseding refresh finishes')
  assert.equal(scheduled.length, 2, 'polling timer must be rescheduled after superseding refresh finishes')
  assert.equal(scheduled[1].ms, 20000)
})

test('PricingDrawer includes saved custom overrides outside the current range and opens even with zero range models', async (t) => {
  const prevWindow = globalThis.window
  if (globalThis.window === undefined) {
    globalThis.window = { addEventListener() {}, removeEventListener() {} }
    t.after(() => {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
    })
  }
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const view = {
    now: '2026-12-19 10',
    owners: [],
    models: [],
    kinds: [],
    rows: [],
    firstHour: '2026-01-01 00',
    modelTotals: { 'acme/old-model': 50_000 },
    dailyTotals: {},
    activeDays: ['2026-01-01'],
    scanning: false,
  }
  const savedPatches = []
  const roster = {
    byId: {},
    roomsById: {},
    prefs: {
      usagePricing: {
        'acme/old-model': { input: 2, cacheRead: 0.2, cacheWrite: 0, output: 8 },
      },
      usageBudget: null,
    },
  }
  const actions = {
    usage: async () => view,
    setPrefs: async (patch) => { savedPatches.push(patch) },
  }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  // Model pricing button is rendered even though shaped.models is empty, because a saved custom override exists.
  const pricingBtn = findAll(tree, n => n.type === 'button' && n.props?.title === 'Model pricing')[0]
  assert.ok(pricingBtn, 'expected Model pricing button when custom pricing overrides exist outside the current range')
  pricingBtn.props.onClick()
  tree = draw()

  const priceRows = findAll(tree, n => n.props?.className === 'bt-us-price-row')
  assert.equal(priceRows.length, 1)
  assert.match(textOf(priceRows[0]), /old-model/)
  assert.match(textOf(priceRows[0]), /Custom/)

  // Clicking Reset removes the out-of-range custom override.
  const resetBtn = findAll(priceRows[0], n => n.type === 'button' && textOf(n) === 'Reset')[0]
  assert.ok(resetBtn)
  await resetBtn.props.onClick()
  assert.equal(savedPatches.length, 1)
  assert.deepEqual(savedPatches[0].usagePricing, { 'acme/old-model': null })
})

test('Cost mode Row labels Subscription and Local agent instead of $0.00, and Chart tooltip labels Unpriced and mixed buckets', async (t) => {
  const prevCancel = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => {
    if (prevCancel === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = prevCancel
  })
  const { harness, UsagePage, Chart } = await load()
  t.after(() => harness.unmount())

  // 1) Cost-mode model rows for Subscription and Local agent.
  const view = {
    now: '2026-12-19 10',
    owners: [{ key: 'bot:b1', kind: 'bot', id: 'b1', name: 'Ops' }],
    models: [
      { key: 'openai-chatgpt/gpt-5', provider: 'openai-chatgpt', model: 'gpt-5', name: 'GPT-5' },
      { key: 'local-claude-code/claude-sonnet-4', provider: 'local-claude-code', model: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
    ],
    kinds: ['chat'],
    rows: [
      ['2026-12-19 09', 0, 0, 0, 100_000, 0, 0, 20_000, 1],
      ['2026-12-19 09', 0, 1, 0, 80_000, 0, 0, 10_000, 1],
    ],
    scanning: false,
  }
  const roster = { byId: { b1: { id: 'b1', name: 'Ops' } }, roomsById: {}, prefs: {} }
  const actions = { usage: async () => view }
  const drawPage = () => harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  drawPage()
  await new Promise(resolve => setTimeout(resolve, 0))
  let pageTree = drawPage()
  findAll(pageTree, n => n.type === 'button' && textOf(n) === 'Cost')[0].props.onClick()
  pageTree = drawPage()

  const rows = findAll(pageTree, n => String(n.props?.className ?? '').includes('bt-us-row'))
  const subRow = rows.find(r => textOf(r).includes('GPT-5'))
  const agentRow = rows.find(r => textOf(r).includes('Claude Sonnet 4'))
  assert.ok(subRow && agentRow)
  assert.match(textOf(subRow), /Subscription/)
  assert.doesNotMatch(textOf(subRow), /\$0\.00/)
  assert.match(textOf(agentRow), /Local agent/)
  assert.doesNotMatch(textOf(agentRow), /\$0\.00/)
  harness.unmount()

  // 2) Cost-mode Chart tooltip for unpriced-only bucket vs mixed priced+unpriced bucket.
  const range = { id: '7d', unit: 'day', stride: 1 }
  const series = [{ key: 'm0', name: 'Model A', fill: 'var(--bt-accent)' }]
  const columns = [
    { key: '2026-12-18', tick: '12/18', title: 'Dec 18', total: 0, hasUnpriced: true, allUnpriced: true, parts: [['m0', 0]], tip: [['m0', 0]] },
    { key: '2026-12-19', tick: '12/19', title: 'Dec 19', total: 1.25, hasUnpriced: true, allUnpriced: false, parts: [['m0', 1.25]], tip: [['m0', 1.25]] },
  ]
  const drawChart = () => harness.render(harness.React.createElement(Chart, {
    range, columns, series, tipSeries: series, by: 'model', onBy: () => {}, onPick: () => {}, metric: 'cost',
  }))
  let chartTree = drawChart()
  const cols = findAll(chartTree, n => n.props?.className === 'bt-us-col')
  cols[0].props.onMouseEnter()
  chartTree = drawChart()
  const unpricedTip = findAll(chartTree, n => n.props?.className === 'bt-us-tip-total')[0]
  assert.match(textOf(unpricedTip), /Unpriced/)
  assert.doesNotMatch(textOf(unpricedTip), /\$0\.00/)

  cols[1].props.onMouseEnter()
  chartTree = drawChart()
  const mixedTip = findAll(chartTree, n => n.props?.className === 'bt-us-tip-total')[0]
  assert.match(textOf(mixedTip), /\$1\.25\+/)
})


