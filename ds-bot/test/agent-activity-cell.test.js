import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { buildToolSummary, toolSummaryTitle } from '../src/client/tool-summary.js'
import { compactSessionRows } from '../src/client/transcript-compaction.js'

// The single-Bot tool summary of a Turn: native tool calls and local-agent CLI
// activity merge into one default-collapsed row, independent of thinking visibility.
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = await build({
  stdin: {
    contents: "export { AssistantCell, AgentActivityRow } from './src/client/cells.js'\nexport { installLocale } from './src/client/i18n.js'",
    resolveDir: root,
  },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let effects = []
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, AbortController, fetch,
  require: (name) => {
    const platform = {
      react: {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect: (effect) => { effects.push(effect) },
        useLayoutEffect: (effect) => { effects.push(effect) },
        useRef: current => ({ current }),
        useMemo: make => make(), useCallback: fn => fn, useId: () => 'act-id',
        useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
        createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
        useContext: ctx => ctx.value, Fragment: 'fragment',
      },
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
    }
    if (!(name in platform)) throw new Error('no platform module ' + name)
    return platform[name]
  },
})
const { AssistantCell, AgentActivityRow, installLocale } = module.exports

const mount = () => {
  const cleanups = effects.map(effect => effect()).filter(cleanup => typeof cleanup === 'function')
  effects = []
  return () => { for (const cleanup of cleanups) cleanup() }
}
const findAll = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => findAll(child, match))
  if (node === null || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...findAll(node.children ?? node.props?.children, match)]
}
const text = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(text).join('')
  return typeof node === 'object' ? text(node.children ?? node.props?.children) : String(node)
}
const rowOf = cell => findAll(cell, node => node.type === AgentActivityRow)
const thinkOf = cell => findAll(cell, node => typeof node.type === 'function' && node.type.name === 'ThinkingRow')
const headOf = cell => findAll(cell, node => node.type?.name === 'SpeakerHead')
const isEmpty = cell => cell !== null && typeof cell === 'object' && cell.type?.name === 'CellEmpty'

const bot = { id: 'b', name: 'Writer' }
const roster = { bots: [bot], byId: { b: bot }, roomsById: {}, exchangeTurns: {} }
// A step of a local-agent turn: thinking prose, then the CLI's activity lines.
const thinkStep = (over = {}) => ({
  turn: 3, step: 1, seq: 10, status: 'settled', time: 1_700_000_000_000,
  blocks: [
    { kind: 'reasoning', text: 'Looking at the request\n▸ search_tool(query: x)\n▸ Read src/a.js' },
    { kind: 'text', text: 'Done.' },
  ],
  ...over,
})
const toolStep = (over = {}) => ({
  turn: 3, step: 1, seq: 10, status: 'settled', time: 1_700_000_000_000,
  blocks: [{ kind: 'text', text: 'Done.' }],
  ...over,
})
const tool = (callId, name, over = {}) => ({ callId, name, kind: 'tool-result', ...over })
const propsFor = (data, prefs, over = {}) => ({
  node: { key: 'n10', location: { kind: 'step', turn: { turn: 3, status: 'closed' } }, data },
  sessionId: 'b',
  useRoster: select => select({ ...roster, prefs }),
  useUi: () => null,
  useTurnSteps: () => [],
  useTurnTools: () => [],
  useTurnContext: () => [],
  actions: { noteLive() {} },
  ...over,
})

test('with thinking shown, CLI activity collapses into the summary row apart from reasoning', () => {
  const cell = AssistantCell(propsFor(thinkStep(), { thinking: true }))
  const rows = rowOf(cell)
  assert.equal(rows.length, 1)
  // search_tool is a meta tool: skipped; the real CLI activity stays.
  assert.equal(rows[0].props.summary.total, 1)
  const [cliItem] = rows[0].props.summary.items
  assert.equal(typeof cliItem.labelKey, 'string')
  assert.doesNotMatch(cliItem.label, /src\/a\.js|search_tool/)
  assert.equal(AgentActivityRow(rows[0].props).props.open, false)
  assert.equal(toolSummaryTitle(rows[0].props.summary), '1 tool used')
  const thinkRows = thinkOf(cell)
  assert.equal(thinkRows.length, 1)
  assert.equal(thinkRows[0].props.text, 'Looking at the request')
})

test('with thinking hidden, the summary row stays while the reasoning row is gone', () => {
  for (const prefs of [undefined, {}, { thinking: false }]) {
    const cell = AssistantCell(propsFor(thinkStep(), prefs))
    assert.equal(rowOf(cell).length, 1, JSON.stringify(prefs))
    assert.equal(toolSummaryTitle(rowOf(cell)[0].props.summary), '1 tool used', JSON.stringify(prefs))
    assert.equal(thinkOf(cell).length, 0, JSON.stringify(prefs))
  }
})

test('native tool calls alone show a default-collapsed summary with safe category labels', () => {
  const cell = AssistantCell(propsFor(toolStep(), { thinking: false }, {
    useTurnTools: () => [{ root: tool('c1', 'read') }, { root: tool('c2', 'edit') }],
  }))
  const [row] = rowOf(cell)
  assert.ok(row)
  assert.equal(AgentActivityRow(row.props).props.open, false)
  assert.equal(row.props.summary.total, 2)
  assert.deepEqual(Array.from(row.props.summary.items).map(item => item.label), ['Opening a file', 'Writing changes'])
  assert.equal(toolSummaryTitle(row.props.summary), '2 tools used')
  assert.equal(thinkOf(cell).length, 0)
})

test('native tools and CLI activity merge into one summary with failures counted', () => {
  const data = thinkStep({
    blocks: [
      { kind: 'reasoning', text: 'Working\n▸ Read src/a.js\n▸ search_tool(query: schedule)' },
      { kind: 'text', text: 'Done.' },
    ],
  })
  const cell = AssistantCell(propsFor(data, { thinking: false }, {
    useTurnTools: () => [
      { root: tool('c1', 'read', { isError: true }) },
      { root: tool('c2', 'edit') },
    ],
  }))
  const rows = rowOf(cell)
  assert.equal(rows.length, 1)
  const { summary } = rows[0].props
  assert.equal(summary.total, 3)
  assert.equal(summary.failed, 1)
  assert.deepEqual(Array.from(summary.items).map(item => item.source), ['tool', 'tool', 'cli'])
  assert.equal(toolSummaryTitle(summary), '3 tools used · 1 failed')
  const failed = findAll(AgentActivityRow(rows[0].props), node => node.props?.className === 'bt-agent-act bt-agent-act-failed')
  assert.equal(failed.length, 1)
})

test('a running Turn keeps the same viewKey and row shape after it settles', () => {
  const running = toolStep({
    status: 'running',
    blocks: [{ kind: 'reasoning', text: '▸ Read src/a.js' }],
  })
  const liveCell = AssistantCell(propsFor(running, { thinking: false }, {
    useTurnTools: () => [{ root: { callId: 'c1', name: 'read', phase: 'start' } }],
  }))
  const [liveRow] = rowOf(liveCell)
  assert.ok(liveRow)
  assert.equal(liveRow.props.viewKey, 'act:b:3')
  assert.equal(liveRow.props.summary.live, true)
  assert.equal(liveRow.props.summary.running, 1)
  assert.equal(toolSummaryTitle(liveRow.props.summary), 'Using 2 tools…')
  assert.notEqual(liveRow.props.summary.active, '')
  const previews = findAll(AgentActivityRow(liveRow.props), node => node.props?.className === 'bt-think-preview')
  assert.equal(previews.length, 1)

  // The same native call arrives again as a settled result: merged, not duplicated.
  const settled = toolStep({ status: 'settled', blocks: [{ kind: 'reasoning', text: '▸ Read src/a.js' }, { kind: 'text', text: 'Done.' }] })
  const settledCell = AssistantCell(propsFor(settled, { thinking: false }, {
    useTurnTools: () => [
      { root: { callId: 'c1', name: 'read', phase: 'start' } },
      { root: tool('c1', 'read') },
    ],
  }))
  const rows = rowOf(settledCell)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].props.viewKey, 'act:b:3')
  assert.equal(rows[0].props.summary.total, 2)
  assert.equal(rows[0].props.summary.live, false)
  assert.equal(toolSummaryTitle(rows[0].props.summary), '2 tools used')
  assert.equal(findAll(AgentActivityRow(rows[0].props), node => node.props?.className === 'bt-think-preview').length, 0)
})

test('a pure-text reply after native tools still carries the summary on its response part', () => {
  const toolsOnly = toolStep({ step: 1, blocks: [{ kind: 'tool-call', name: 'read', callId: 'c1' }] })
  const reply = toolStep({ step: 2, seq: 12, blocks: [{ kind: 'text', text: 'Done.' }] })
  const cell = AssistantCell(propsFor(reply, { thinking: false }, {
    groupPart: 'response',
    useTurnSteps: () => [toolsOnly, reply],
    useTurnTools: () => [{ root: tool('c1', 'read') }],
  }))
  const rows = rowOf(cell)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].props.summary.total, 1)
  assert.equal(toolSummaryTitle(rows[0].props.summary), '1 tool used')
  assert.equal(findAll(AgentActivityRow(rows[0].props), node => node.props?.className === 'bt-agent-act-text').length, 1)
})

test('a carrier step with reasoning draws the summary once on its reasoning part, never on response', () => {
  const stepWithReasoning = thinkStep({ blocks: [{ kind: 'reasoning', text: '▸ Read src/a.js' }, { kind: 'text', text: 'Done.' }] })
  const props = prefs => propsFor(stepWithReasoning, prefs, {
    useTurnTools: () => [{ root: tool('c1', 'read') }],
  })
  const responseCell = AssistantCell({ ...props({ thinking: true }), groupPart: 'response' })
  assert.equal(rowOf(responseCell).length, 0)
  const reasoningCell = AssistantCell({ ...props({ thinking: false }), groupPart: 'reasoning' })
  assert.equal(rowOf(reasoningCell).length, 1)
  assert.equal(thinkOf(reasoningCell).length, 0)
})

test('a Turn gets one speaker head and one summary row across its reasoning and reply parts', () => {
  const first = thinkStep({ step: 1, blocks: [{ kind: 'reasoning', text: '▸ Read src/a.js' }] })
  const second = toolStep({ step: 2, seq: 12, blocks: [{ kind: 'text', text: 'Done.' }] })
  const base = {
    useTurnSteps: () => [first, second],
    useTurnTools: () => [{ root: tool('c1', 'read') }],
  }
  const firstCell = AssistantCell(propsFor(first, { layout: 'flat', thinking: false }, { ...base, groupPart: 'reasoning' }))
  assert.equal(rowOf(firstCell).length, 1)
  assert.equal(headOf(firstCell).length, 1)
  const secondCell = AssistantCell(propsFor(second, { layout: 'flat', thinking: false }, { ...base, groupPart: 'response' }))
  assert.equal(rowOf(secondCell).length, 0)
  assert.equal(headOf(secondCell).length, 0)
})

test('group chats and hidden exchange turns never draw the summary', () => {
  const room = AssistantCell(propsFor(toolStep(), { thinking: true }, {
    sessionId: 'room-1',
    useRoster: select => select({ ...roster, prefs: { thinking: true }, roomsById: { 'room-1': { id: 'room-1' } } }),
    useTurnTools: () => [{ root: tool('c1', 'read') }],
  }))
  assert.equal(rowOf(room).length, 0)
  assert.ok(isEmpty(room))
  const hidden = AssistantCell(propsFor(toolStep(), { thinking: true }, {
    useRoster: select => select({ ...roster, prefs: { thinking: true }, exchangeTurns: { b: [3] } }),
    useTurnTools: () => [{ root: tool('c1', 'read') }],
  }))
  assert.equal(rowOf(hidden).length, 0)
  assert.ok(isEmpty(hidden))
})

test('AgentActivityRow keeps the legacy lines shape and supports the summary contract', () => {
  const legacy = AgentActivityRow({ lines: ['read `a.js`'], viewKey: 'legacy:1' })
  assert.equal(legacy.props.open, false)
  assert.equal(text(findAll(legacy, node => node.type === 'summary')[0]), '1 action')

  const summary = buildToolSummary({
    tools: [{ callId: 'c1', name: 'read', settled: true, failed: true }],
    running: false,
  })
  const row = AgentActivityRow({ summary, viewKey: 'summary:1' })
  assert.equal(row.props.open, false)
  assert.equal(text(findAll(row, node => node.type === 'summary')[0]), toolSummaryTitle(summary))
  const items = findAll(row, node => node.type === 'div' && node.props?.className?.includes('bt-agent-act-failed'))
  assert.equal(items.length, 1)
  assert.equal(items[0].props.title, 'Opening a file · Failed')
  assert.equal(text(findAll(row, node => node.props?.className === 'bt-agent-act-text')[0]), 'Opening a file · Failed')

  // A live summary previews its active phrase on the right of the collapsed title.
  const live = buildToolSummary({ tools: [{ callId: 'c2', name: 'edit', settled: false }], running: true })
  const liveRow = AgentActivityRow({ summary: live, viewKey: 'summary:2' })
  const preview = findAll(liveRow, node => node.props?.className === 'bt-think-preview')
  assert.equal(preview.length, 1)
  assert.equal(preview[0].props.title, live.active)
  assert.equal(text(preview[0]), live.active)
})

test('a failed summary item shows a localized Failed state beside its label', () => {
  const summary = buildToolSummary({ tools: [{ callId: 'c1', name: 'read', settled: true, failed: true }], running: false })
  const row = AgentActivityRow({ summary, viewKey: 'failed:1' })
  const item = findAll(row, node => node.props?.className?.includes('bt-agent-act-failed') && node.type === 'div')
  assert.equal(item.length, 1)
  assert.match(text(item[0]), / · Failed$/)
  assert.equal(item[0].props.title, text(item[0]))
})

test('summary items follow the active language through their labelKey', () => {
  let dict = { 'Opening a file': '打开文件' }
  const locale = {
    dicts: new Map(),
    register: () => () => {},
    bind: () => (key, params) => (params ? (dict[key] ?? key).replace(/\{(\w+)\}/g, (m, n) => String(params[n] ?? m)) : (dict[key] ?? key)),
    getLocale: () => ({ active: 'zh', locales: [] }),
  }
  const off = installLocale(locale)
  try {
    const item = { id: 'tool:c1', label: 'stale', labelKey: 'Opening a file', running: false, failed: false, source: 'tool' }
    const summary = { items: [item], total: 1, running: 0, failed: 0, active: 'stale', activeKey: 'Opening a file', live: false }
    const zhText = () => findAll(AgentActivityRow({ summary, viewKey: 'lang:1' }), node => node.props?.className === 'bt-agent-act-text')[0]
    assert.equal(text(zhText()), '打开文件')
    dict = { 'Opening a file': 'ファイルを開く' }
    assert.equal(text(zhText()), 'ファイルを開く')
    // The title and the live preview also read their keys at render time.
    const live = { ...summary, live: true, activeKey: 'Opening a file' }
    const preview = findAll(AgentActivityRow({ summary: live, viewKey: 'lang:1' }), node => node.props?.className === 'bt-think-preview')[0]
    assert.equal(text(preview), 'ファイルを開く')
  } finally {
    off()
  }
})

test('a meta-only activity step never steals the speaker head from the step that answers', () => {
  const first = thinkStep({ step: 1, blocks: [{ kind: 'reasoning', text: '▸ search_tool(query: schedule)\n▸ ask_user(question: x)' }] })
  const second = toolStep({ step: 2, seq: 12, blocks: [{ kind: 'text', text: 'Done.' }] })
  const base = { useTurnSteps: () => [first, second], useTurnTools: () => [] }
  const firstCell = AssistantCell(propsFor(first, { layout: 'flat', thinking: true }, { ...base, groupPart: 'reasoning' }))
  assert.equal(headOf(firstCell).length, 0)
  const secondCell = AssistantCell(propsFor(second, { layout: 'flat', thinking: true }, { ...base, groupPart: 'response' }))
  assert.equal(headOf(secondCell).length, 1)
})

test('the transcript compactor treats a tool summary row as visible with thinking off', () => {
  const ev = (key, time) => ({ kind: 'event', key, eventKind: 'note', time })
  const groups = rows => compactSessionRows(rows, { classic: false, showThinking: false }).filter(row => row.kind === 'event-group')
  const summaryRow = { kind: 'assistant', key: 'a1', time: 2000, texts: [], activity: [], reasoning: '', toolSummary: { total: 2 } }
  // A visible summary row separates the events: they must not fold together.
  assert.equal(groups([ev('e1', 1000), summaryRow, ev('e2', 3000)]).length, 0)
  // Without a summary and with thinking off, a filtered raw activity row is
  // invisible, so the events around it still fold into one group.
  const filtered = { kind: 'assistant', key: 'a2', time: 2000, texts: [], activity: ['read `a.js`'], reasoning: '' }
  const folded = groups([ev('e1', 1000), filtered, ev('e2', 3000)])
  assert.equal(folded.length, 1)
  assert.equal(folded[0].items.length, 2)
})

test('a running step feeds its latest action to the activity row, transcript clean or not', () => {
  for (const prefs of [{ thinking: false }, { thinking: true }]) {
    const notes = []
    const props = {
      ...propsFor(thinkStep({ status: 'running', blocks: [{ kind: 'reasoning', text: '▸ Read src/a.js\n▸ edit `src/b.js`' }] }), prefs),
      actions: { noteLive: (sessionId, id, entry) => notes.push({ sessionId, id, entry }) },
    }
    AssistantCell(props)
    const unmount = mount()
    const agentNotes = notes.filter(note => note.id.startsWith('agent:') && note.entry)
    assert.equal(agentNotes.length, 1, JSON.stringify(notes))
    assert.equal(agentNotes[0].entry.label, 'Writing changes')
    assert.equal(agentNotes[0].entry.state, 'working')
    // A meta action whispers as generic work, never with its raw name.
    const metaProps = {
      ...props,
      node: { key: 'n11', location: { kind: 'step', turn: { turn: 4, status: 'closed' } }, data: thinkStep({ turn: 4, status: 'running', blocks: [{ kind: 'reasoning', text: '▸ search_tool(query: schedule)' }] }) },
    }
    notes.length = 0
    AssistantCell(metaProps)
    mount()
    const meta = notes.filter(note => note.id.startsWith('agent:') && note.entry)[0]
    assert.equal(meta.entry.label, null, JSON.stringify(notes))
    assert.equal(meta.entry.state, 'working')
    unmount()
  }
})

test('a running step whose reply text started feeds no local action', () => {
  const notes = []
  const props = {
    ...propsFor(thinkStep({ status: 'running', blocks: [{ kind: 'reasoning', text: '▸ Read src/a.js' }, { kind: 'text', text: 'Answering' }] }), { thinking: false }),
    actions: { noteLive: (sessionId, id, entry) => notes.push({ sessionId, id, entry }) },
  }
  AssistantCell(props)
  mount()
  assert.equal(notes.filter(note => note.id.startsWith('agent:') && note.entry).length, 0, JSON.stringify(notes))
  effects = []
})

test('a running subagent step updates text live-note length in place without flashing null and clears on unmount', () => {
  const notes = []
  const stepData = thinkStep({
    status: 'running',
    blocks: [
      { kind: 'reasoning', text: '▸ Subagent (Probe Reader · research): Read hello.txt' },
      { kind: 'text', text: 'Launched subagent.' },
    ],
  })
  const props = {
    ...propsFor(stepData, { thinking: false }),
    actions: { noteLive: (sessionId, id, entry) => notes.push({ sessionId, id, entry }) },
  }
  AssistantCell(props)
  const unmount = mount()
  const textNotes = notes.filter(note => note.id.startsWith('text:'))
  assert.equal(textNotes.length, 1)
  assert.equal(textNotes[0].entry.text, true)
  assert.equal(textNotes[0].entry.len, 'Launched subagent.'.length)
  unmount()
  const afterUnmount = notes.filter(note => note.id.startsWith('text:'))
  assert.equal(afterUnmount.at(-1)?.entry, null)
})

test('multi-step tool-only turn renders one summary row and one flat speaker head on step 1 only', () => {
  const s1 = toolStep({ step: 1, seq: 10, blocks: [{ kind: 'tool-call', name: 'read_file', callId: 'c1' }] })
  const s2 = toolStep({ step: 2, seq: 12, blocks: [{ kind: 'tool-call', name: 'bash', callId: 'c2' }] })
  const base = {
    useTurnSteps: () => [s1, s2],
    useTurnTools: () => [{ root: tool('c1', 'read_file') }, { root: tool('c2', 'bash') }],
  }
  const firstCell = AssistantCell(propsFor(s1, { layout: 'flat', thinking: false }, { ...base, groupPart: 'response' }))
  const secondCell = AssistantCell(propsFor(s2, { layout: 'flat', thinking: false }, { ...base, groupPart: 'response' }))
  assert.equal(rowOf(firstCell).length, 1)
  assert.equal(headOf(firstCell).length, 1)
  assert.equal(rowOf(secondCell).length, 0)
  assert.equal(headOf(secondCell).length, 0)
})

test('signature-only reasoning with reply renders summary and speaker head once on response seat, skipping reasoning seat', () => {
  const step = thinkStep({
    step: 1,
    blocks: [
      { kind: 'reasoning', text: '<signature>opaque-token</signature>' },
      { kind: 'text', text: 'Done.' },
    ],
  })
  const base = {
    useTurnSteps: () => [step],
    useTurnTools: () => [{ root: tool('c1', 'read_file') }],
  }
  const reasoningCell = AssistantCell(propsFor(step, { layout: 'flat', thinking: true }, { ...base, groupPart: 'reasoning' }))
  const responseCell = AssistantCell(propsFor(step, { layout: 'flat', thinking: true }, { ...base, groupPart: 'response' }))
  assert.equal(rowOf(reasoningCell).length, 0)
  assert.equal(headOf(reasoningCell).length, 0)
  assert.equal(rowOf(responseCell).length, 1)
  assert.equal(headOf(responseCell).length, 1)
})

test('multi-step turn skips signature-only and [PASS] steps when picking summary carrier', () => {
  const sigStep = thinkStep({ step: 1, seq: 10, blocks: [{ kind: 'reasoning', text: '<signature>abc</signature>' }] })
  const passStep = toolStep({ step: 2, seq: 11, blocks: [{ kind: 'text', text: '[PASS]' }] })
  const replyStep = toolStep({ step: 3, seq: 12, blocks: [{ kind: 'text', text: 'Done.' }] })
  const base = {
    useTurnSteps: () => [sigStep, passStep, replyStep],
    useTurnTools: () => [{ root: tool('c1', 'read_file') }],
  }
  assert.equal(rowOf(AssistantCell(propsFor(sigStep, { layout: 'flat', thinking: true }, { ...base, groupPart: 'reasoning' }))).length, 0)
  assert.equal(rowOf(AssistantCell(propsFor(passStep, { layout: 'flat', thinking: true }, { ...base, groupPart: 'response' }))).length, 0)
  const replyCell = AssistantCell(propsFor(replyStep, { layout: 'flat', thinking: true }, { ...base, groupPart: 'response' }))
  assert.equal(rowOf(replyCell).length, 1)
  assert.equal(headOf(replyCell).length, 1)
})

test('carrier with both signature-only reasoning and filtered text renders summary and head on one seat only', () => {
  for (const filteredText of ['[PASS]', '<｜DSML｜invoke name="read_file"></｜DSML｜invoke>']) {
    const step = thinkStep({
      step: 1,
      blocks: [
        { kind: 'reasoning', text: '<signature>opaque-token</signature>' },
        { kind: 'text', text: filteredText },
      ],
    })
    const base = {
      useTurnSteps: () => [step],
      useTurnTools: () => [{ root: tool('c1', 'read_file') }],
    }
    const reasoningCell = AssistantCell(propsFor(step, { layout: 'flat', thinking: true }, { ...base, groupPart: 'reasoning' }))
    const responseCell = AssistantCell(propsFor(step, { layout: 'flat', thinking: true }, { ...base, groupPart: 'response' }))
    assert.equal(rowOf(reasoningCell).length, 0, filteredText)
    assert.equal(headOf(reasoningCell).length, 0, filteredText)
    assert.equal(rowOf(responseCell).length, 1, filteredText)
    assert.equal(headOf(responseCell).length, 1, filteredText)
  }

  const sigOnly = thinkStep({
    step: 1,
    blocks: [{ kind: 'reasoning', text: '<signature>opaque-token</signature>' }],
  })
  const sigBase = {
    useTurnSteps: () => [sigOnly],
    useTurnTools: () => [{ root: tool('c1', 'read_file') }],
  }
  const sigReasoning = AssistantCell(propsFor(sigOnly, { layout: 'flat', thinking: true }, { ...sigBase, groupPart: 'reasoning' }))
  const sigResponse = AssistantCell(propsFor(sigOnly, { layout: 'flat', thinking: true }, { ...sigBase, groupPart: 'response' }))
  assert.equal(rowOf(sigReasoning).length, 1)
  assert.equal(headOf(sigReasoning).length, 1)
  assert.equal(rowOf(sigResponse).length, 0)
  assert.equal(headOf(sigResponse).length, 0)
})