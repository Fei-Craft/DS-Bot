import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as deepView from '../src/deep-view/core.js'
import { viewCardImText, viewImText } from '../src/deep-view/im-format.js'

const table = {
  type: 'table',
  caption: 'Deployment status',
  columns: [
    { key: 'service', label: 'Service' },
    { key: 'status', label: 'Status' },
    { key: 'count', label: 'Count', format: 'number' },
  ],
  rows: [
    ['api', 'Live', 3],
    ['worker', 'Deploying', 2],
  ],
}

test('the IM card formatter keeps table columns and every row', () => {
  assert.equal(typeof viewCardImText, 'function', 'viewCardImText exists')
  const text = viewCardImText({ title: 'Release board', view: table })
  assert.match(text, /^\[View card\] Release board\n/)
  assert.match(text, /Deployment status/)
  assert.match(text, /\| Service \| Status \| Count \|/)
  assert.match(text, /\| api \| Live \| 3 \|/)
  assert.match(text, /\| worker \| Deploying \| 2 \|/)
})

test('the IM card formatter resolves formulas instead of printing formula objects', () => {
  assert.equal(typeof viewImText, 'function', 'viewImText exists')
  const view = {
    type: 'stack',
    children: [
      { type: 'number', id: 'done', label: 'Done', value: 4 },
      { type: 'metric', label: 'Progress', value: { '=': 'done + 1' }, unit: 'tasks' },
      { ...table, rows: [['api', 'Live', { '=': 'done * 2' }]] },
    ],
  }
  const text = viewImText(view)
  assert.match(text, /Progress.*5 tasks/)
  assert.match(text, /\| api \| Live \| 8 \|/)
  assert.doesNotMatch(text, /\[object Object\]|\{"="/)
})

test('the IM card formatter has a bounded budget and says exactly what it omitted', () => {
  assert.equal(typeof viewCardImText, 'function', 'viewCardImText exists')
  const rows = Array.from({ length: 50 }, (_, index) => [`service-${index}`, 'x'.repeat(100), index])
  const text = viewCardImText({ title: 'Large table', view: { ...table, rows } })
  const omitted = /omitted (\d+) rows?/.exec(text)
  assert.ok(omitted, `expected an explicit row omission note in:\n${text}`)
  const shown = (text.match(/\| service-\d+ \|/g) ?? []).length
  assert.equal(shown + Number(omitted[1]), rows.length)
  assert.ok(text.length < 7000, `IM card text is bounded, got ${text.length}`)
})

test('the IM formatter is not limited to eight compact forty-character components', () => {
  const longCaption = 'a detailed caption that is deliberately much longer than forty characters'
  const view = {
    type: 'stack',
    children: Array.from({ length: 10 }, (_, index) => ({
      type: 'metric',
      label: `Metric ${index + 1}`,
      value: `value-${index + 1}`,
      caption: `${longCaption} ${index + 1}`,
    })),
  }
  const text = viewImText(view)
  assert.equal((text.match(/^Metric:/gm) ?? []).length, 10)
  assert.match(text, /a detailed caption that is deliberately much longer than forty characters 10/)
  assert.doesNotMatch(text, /omitted/)
})

test('the compact archive formatter keeps its shape, and a table now carries its rows (#3717)', () => {
  const compact = deepView.viewCardText({ title: 'Release board', view: table })
  // This used to stop at the column names, which is exactly the data loss #3717 reports: the row
  // is what the fallback text exists for, so the assertion moves with the fix.
  assert.equal(compact, '[View card] Release board\ntable: Service/Status/Count | api/Live/3; worker/Deploying/2')
  // Every other component keeps the compact one-line shape.
  assert.equal(
    deepView.viewCardText({ title: 'Meter', view: { type: 'metric', label: '进度', value: '70%' } }),
    '[View card] Meter\nmetric: 进度=70%',
  )
})

// The fallback summary of a table used to print only the column names, so every row disappeared
// from the card text an IM reader sees (#3717).
test('the fallback summary of a table carries its rows, not only the column names (#3717)', () => {
  const summary = deepView.viewSummary(table)
  assert.match(summary, /table: Service\/Status\/Count/)
  assert.match(summary, /api\/Live\/3/)
  assert.match(summary, /worker\/Deploying\/2/)
})

test('a long table keeps three rows and says how many it hid (#3717)', () => {
  const rows = Array.from({ length: 5 }, (_, index) => [`s${index}`, 'Live', index])
  const summary = deepView.viewSummary({ type: 'table', columns: table.columns, rows })
  assert.match(summary, /s0\/Live\/0/)
  assert.match(summary, /s2\/Live\/2/)
  assert.doesNotMatch(summary, /s3\/Live\/3/)
  assert.match(summary, /… \+2 rows/)
})

test('one hidden row is counted in the singular (#3717)', () => {
  const rows = Array.from({ length: 4 }, (_, index) => [`s${index}`, 'Live', index])
  const summary = deepView.viewSummary({ type: 'table', columns: table.columns, rows })
  assert.match(summary, /… \+1 row/)
  assert.doesNotMatch(summary, /\+1 rows/)
})

test('a table with no rows keeps the summary it always had (#3717)', () => {
  const summary = deepView.viewSummary({ type: 'table', columns: table.columns, rows: [] })
  assert.equal(summary, 'table: Service/Status/Count')
  assert.doesNotMatch(summary, /rows/)
})

test('a table with very many columns stays inside its budget (#3717)', () => {
  const columns = Array.from({ length: 20 }, (_, index) => ({ key: `c${index}`, label: `Column ${index}` }))
  const rows = Array.from({ length: 3 }, (_, row) => columns.map((_, column) => `v${row}${column}`))
  const summary = deepView.viewSummary({ type: 'table', columns, rows })
  assert.ok(summary.length <= 200, `the table summary stays within its budget (${summary.length})`)
  assert.match(summary, /^table: /)
  // A cut header like `Co…` is a placeholder: the rows use the room instead.
  assert.doesNotMatch(summary, /Column|Co…/)
})

test('a table with no column names keeps its rows and no dangling separator (#3717)', () => {
  const summary = deepView.viewSummary({ type: 'table', columns: [], rows: [['x', 'y'], ['z', 'w']] })
  assert.equal(summary, 'table: x/y; z/w')
  assert.doesNotMatch(summary, /\|/)
})

// A cut that lands inside a surrogate pair leaves half a character, and a lone surrogate is not a
// legal JSON string — the same rule fold.js and quoted-text-fence.js follow (#3717).
const wellFormed = text => (typeof text.isWellFormed === 'function'
  ? text.isWellFormed()
  : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text))

test('a cut never splits an emoji in half (#3717)', () => {
  // The leading character shifts the pair boundaries so a UTF-16 slice lands on a high surrogate.
  const summary = deepView.viewSummary({ type: 'table', columns: table.columns, rows: [['a' + '😀'.repeat(120), '1'], ['b', '2']] })
  assert.ok(wellFormed(summary), `the summary keeps whole characters: ${JSON.stringify(summary.slice(0, 40))}`)
  assert.match(summary, /…/)
})

test('a cut keeps Chinese text whole and inside the budget (#3717)', () => {
  const rows = Array.from({ length: 3 }, () => ['中文'.repeat(40), '1'])
  const summary = deepView.viewSummary({ type: 'table', columns: table.columns, rows })
  assert.ok(wellFormed(summary), 'the summary keeps whole characters')
  assert.match(summary, /中文中文/)
  assert.ok(summary.length <= 200, `the table summary stays within its budget (${summary.length})`)
  assert.match(summary, /…/)
})

test('small budgets never discard fitting text or overflow head length, and non-finite budgets normalize', () => {
  assert.equal(viewImText({ type: 'text', text: 'OK' }, { budget: 10 }), 'OK')
  const medium = 'a'.repeat(150)
  assert.equal(viewImText({ type: 'text', text: medium }, { budget: 180 }), medium)
  const tinyCard = viewCardImText({ title: 'Very long card title here', view: { type: 'text', text: 'Body' } }, { budget: 10 })
  assert.equal(tinyCard.length, 10)
  assert.equal(tinyCard, '[View card')
  const infCard = viewCardImText({ title: 'Release', view: table }, { budget: Number.POSITIVE_INFINITY })
  assert.match(infCard, /\| api \| Live \| 3 \|/)
  assert.ok(infCard.length <= 6000)

  // Budget smaller than omission note (~52 chars) keeps fitted items instead of wiping them to empty string.
  const keptOnTinyOmit = viewImText({
    type: 'stack',
    children: [
      { type: 'text', text: 'Keep me' },
      { type: 'text', text: 'x'.repeat(100) },
    ],
  }, { budget: 30 })
  assert.equal(keptOnTinyOmit, 'Keep me')

  // Multi-line metric block pops atomically (+1 item, never split mid-block).
  const atomicBlock = viewImText({
    type: 'stack',
    children: [
      { type: 'metric', label: 'A', value: '1', caption: 'cap A' },
      { type: 'metric', label: 'B', value: '2', caption: 'cap B' },
      { type: 'text', text: 'x'.repeat(200) },
    ],
  }, { budget: 110 })
  assert.match(atomicBlock, /Metric: A = 1\n  Caption: cap A/)
  assert.doesNotMatch(atomicBlock, /Metric: B = 2(?!\n  Caption: cap B)/)
  assert.match(atomicBlock, /omitted 2 items/)
})

test('tabs do not duplicate panel labels and direct viewImText tolerates malformed/circular inputs', () => {
  const tabbed = {
    type: 'tabs',
    label: 'Environments',
    children: [
      { type: 'stack', label: 'Prod', children: [{ type: 'text', text: 'Healthy' }] },
      { type: 'stack', label: 'Staging', children: [{ type: 'text', text: 'Warming' }] },
    ],
  }
  const text = viewImText(tabbed)
  assert.equal((text.match(/Prod/g) ?? []).length, 1, `tab panel label must not duplicate:\n${text}`)
  assert.match(text, /Environments/)
  assert.match(text, /Tab: Prod\nHealthy/)

  const cyclic = {}
  cyclic.self = cyclic
  assert.doesNotThrow(() => viewImText({
    type: 'table',
    columns: [{ key: 'a', label: 'A' }],
    rows: [[cyclic]],
  }))
  assert.doesNotThrow(() => viewImText({
    type: 'sources',
    items: [null, { label: 'Spec [v1]', url: 'https://example.com' }],
  }))
})
