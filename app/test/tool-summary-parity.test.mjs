import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------------------
// Synthetic fixtures are spliced at runtime so this source never contains a
// full PEM header, a secret-shaped literal, or a personal home directory.
const join = (...parts) => parts.join('')
const FIXTURES = {
  sk: join('sk-', '8507549677ohsgrbhiyoBBOPNUZNWHJBOSVB'),
  aws: join('AKIA', '9969BE45BC1FB96B'),
  ghp: join('ghp_', '3820147543snvzipeqpdgznimlsgnfcprqqu690622'),
  pass: join('demo', 'pass123'),
  pemHead: join('-----BEGIN ', 'OPENSSH PRIVATE KEY-----'),
  pemTail: join('-----END ', 'OPENSSH PRIVATE KEY-----'),
  stackPath: join('/app', '/project/dist/index.js'),
}

const SESSION = 's1'
const bot = { id: SESSION, name: 'Writer' }
const roster = { bots: [bot], byId: { [SESSION]: bot }, roomsById: {}, exchangeTurns: {} }

// ---------------------------------------------------------------------------
// Bundle 1: DSH Web cells + the shared summary model + the desktop projection.
const entryCode = `
  export { AssistantCell, AgentActivityRow } from '../ds-bot/src/client/cells.js'
  export { installLocale } from '../ds-bot/src/client/i18n.js'
  export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
  export { buildToolSummary, toolSummaryTitle, sanitizeToolSummaryActivity, isToolSummaryExcluded } from '../ds-bot/src/client/tool-summary.js'
  export { buildSessionRowParts } from './ui/src/session-transcript.js'
  export { EVENT_TOOLS, CARD_TOOLS } from '../ds-bot/src/client/transcript-compaction.js'
`
const bundle1 = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  nodePaths: [resolve(appDir, 'node_modules')],
})

const module1 = { exports: {} }
runInNewContext(bundle1.outputFiles[0].text, {
  module: module1, exports: module1.exports, AbortController, fetch, console,
  setTimeout, clearTimeout,
  require: (name) => {
    const platform = {
      react: {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect: () => {},
        useLayoutEffect: () => {},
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
const {
  AssistantCell,
  AgentActivityRow,
  installLocale,
  applyFrame,
  emptyLog,
  buildToolSummary,
  toolSummaryTitle,
  sanitizeToolSummaryActivity,
  isToolSummaryExcluded,
  buildSessionRowParts,
  EVENT_TOOLS,
  CARD_TOOLS,
} = module1.exports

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
const isEmpty = cell => cell !== null && typeof cell === 'object' && cell.type?.name === 'CellEmpty'

const cliLines = [
  '▸ search_tool(query: schedule)', // meta tool - excluded
  '▸ Read src/a.js',
  '▸ Edit src/b.js — failed',
  `▸ Bash \`curl -H "Authorization: Bearer ${FIXTURES.sk}" https://api.example.com\``,
  `▸ Bash \`API_KEY=${FIXTURES.aws} node deploy.js --password ${FIXTURES.pass}\``,
  `▸ Read ${FIXTURES.pemHead}`,
  `▸ Run bad\n    at Object.run (${FIXTURES.stackPath}:42:11)`,
]

const nativeSettled = [
  { callId: 'c1', name: 'bash', phase: 'result', isError: false },
  { callId: 'c2', name: 'read_file', phase: 'result', isError: false },
  { callId: 'c2', name: 'read_file', phase: 'result', isError: false }, // duplicate
  { callId: 'c3', name: 'web_search', phase: 'result', isError: true },
  { callId: 'c4', name: 'ask_user', phase: 'result' }, // card tool excluded
  { callId: 'c5', name: 'cua_click', phase: 'result' }, // cua excluded
  { callId: 'c6', name: 'search_tool', phase: 'result' }, // meta excluded
]
const nativeRunning = [
  { callId: 'c1', name: 'bash', phase: 'start' },
  ...nativeSettled.slice(1),
]

function desktopLog({ settled = false, withReply = true, includeReasoning = true } = {}) {
  const calls = settled ? nativeSettled : nativeRunning
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] } },
  ]
  let seq = 10
  for (const call of calls) {
    seq += 1
    events.push({ type: 'tool/call', seq, time: 1100 + seq, data: { turn: 1, step: 1, callId: call.callId, name: call.name, arguments: call.name === 'bash' ? { command: 'echo hi', token: FIXTURES.sk } : {} } })
    if (call.phase === 'result') {
      seq += 1
      events.push({ type: 'tool/result', seq, time: 1100 + seq, data: { turn: 1, step: 1, callId: call.callId, message: { source: { callId: call.callId }, isError: call.isError === true, content: [{ type: 'text', text: call.isError ? `boom\n    at fn (${FIXTURES.stackPath}:1:1)` : 'ok' }] } } })
    }
  }
  seq += 1
  const blocks = []
  if (includeReasoning) blocks.push({ type: 'reasoning', text: ['Looking around', ...cliLines].join('\n') })
  if (withReply) blocks.push({ type: 'text', text: 'Done.' })
  events.push({ type: 'assistant/message', seq, time: 1200, data: { turn: 1, step: 1, final: true, message: { role: 'assistant', content: blocks } } })
  if (settled) events.push({ type: 'turn/end', seq: seq + 1, time: 1300, data: { turn: 1, reason: { kind: 'completed' } } })
  return { kind: 'ds-bot/session-log', version: 1, sessionId: SESSION, segment: 0, closed: settled, events, writing: null }
}

function dshProps({ thinking, settled, groupPart = 'reasoning', includeReasoning = true, withReply = true, extraTools } = {}) {
  const blocks = []
  if (includeReasoning) blocks.push({ kind: 'reasoning', text: ['Looking around', ...cliLines].join('\n') })
  if (withReply) blocks.push({ kind: 'text', text: 'Done.' })
  const data = {
    turn: 1, step: 1, seq: 20, status: settled ? 'settled' : 'running', time: 1000,
    blocks,
    ...(settled ? { finalNode: { seq: 20, messageId: 'm1' } } : {}),
  }
  const calls = extraTools ?? (settled ? nativeSettled : nativeRunning)
  const turnTools = calls.map(call => ({ root: { callId: call.callId, name: call.name, phase: call.phase, isError: call.isError === true } }))
  return {
    node: { key: 'n20', location: { kind: 'step', turn: { turn: 1, status: settled ? 'closed' : 'open' } }, data },
    groupPart,
    sessionId: SESSION,
    useRoster: select => select({ ...roster, prefs: { thinking } }),
    useUi: () => null,
    useTurnSteps: () => [data],
    useTurnTools: () => turnTools,
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }
}

const leakValues = () => [FIXTURES.sk, FIXTURES.aws, FIXTURES.ghp, FIXTURES.pass, FIXTURES.pemHead, FIXTURES.stackPath, 'api.example.com', 'cua_click', 'ask_user', 'search_tool(']
function assertNoLeaks(serialized, label = '') {
  for (const value of leakValues()) assert.ok(!serialized.includes(value), `${label} leaked ${value}: ${serialized}`)
}

test('DSH Web and Electron produce the same summary for the same native+CLI sequence (settled)', () => {
  const webCell = AssistantCell(dshProps({ thinking: false, settled: true, groupPart: 'reasoning' }))
  const [webRow] = rowOf(webCell)
  assert.ok(webRow, 'web summary row should render')

  const { committed } = buildSessionRowParts(desktopLog({ settled: true }), { roster, sessionId: SESSION, classic: false })
  const desktopRow = committed.find(row => row.kind === 'assistant' && row.toolSummary)
  assert.ok(desktopRow, 'desktop summary row should exist')

  const webSummary = webRow.props.summary
  const desktopSummary = desktopRow.toolSummary
  assert.equal(webSummary.total, desktopSummary.total)
  assert.equal(webSummary.failed, desktopSummary.failed)
  assert.equal(webSummary.running, desktopSummary.running)
  assert.equal(webSummary.live, desktopSummary.live)
  assert.equal(toolSummaryTitle(webSummary), toolSummaryTitle(desktopSummary))
  assert.deepEqual(
    webSummary.items.map(i => ({ labelKey: i.labelKey, failed: i.failed, source: i.source })),
    desktopSummary.items.map(i => ({ labelKey: i.labelKey, failed: i.failed, source: i.source })),
  )
  assert.equal(webSummary.activeKey, desktopSummary.activeKey)
  assertNoLeaks(JSON.stringify(webSummary), 'web summary')
  assertNoLeaks(JSON.stringify(desktopSummary), 'desktop summary')
})

test('thinking false and thinking true both show default-collapsed summary; ThinkingRow is gated by thinking', () => {
  for (const thinking of [false, true]) {
    const webCell = AssistantCell(dshProps({ thinking, settled: true, groupPart: 'reasoning' }))
    const rows = rowOf(webCell)
    assert.equal(rows.length, 1, `web summary count thinking=${thinking}`)
    assert.equal(AgentActivityRow(rows[0].props).props.open, false)
    assert.equal(thinkOf(webCell).length, thinking ? 1 : 0, `ThinkingRow gated by thinking=${thinking}`)
  }
})

test('every synthetic credential/stack fixture is mapped to a category and never echoed', () => {
  const cases = [
    { line: `▸ Bash \`curl -H "Authorization: Bearer ${FIXTURES.sk}" https://api.example.com\``, leaks: [FIXTURES.sk, 'api.example.com'] },
    { line: `▸ Bash \`curl -u demo:${FIXTURES.pass} https://example.com/private\``, leaks: [FIXTURES.pass, 'example.com/private', 'curl -u'] },
    { line: `▸ Run {"token":"${FIXTURES.sk}","secret":"${FIXTURES.pass}"}`, leaks: [FIXTURES.sk, FIXTURES.pass, '"token"'] },
    { line: `▸ Bash \`API_KEY=${FIXTURES.aws} node deploy.js\``, leaks: [FIXTURES.aws] },
    { line: `▸ Edit failed badly: ${FIXTURES.sk}\n    at Object.run (${FIXTURES.stackPath}:42:11)`, leaks: [FIXTURES.sk, FIXTURES.stackPath, 'at Object.run'] },
  ]
  for (const { line, leaks } of cases) {
    const summary = buildToolSummary({ activities: [line] })
    assert.equal(summary.total, 1, line)
    assert.equal(summary.items[0].source, 'cli')
    assert.equal(typeof summary.items[0].labelKey, 'string')
    const serialized = JSON.stringify(summary)
    for (const leak of leaks) assert.ok(!serialized.includes(leak), `leaked ${leak}: ${serialized}`)
  }
  // A PEM header line is dropped entirely.
  assert.equal(sanitizeToolSummaryActivity(`▸ Read ${FIXTURES.pemHead}`), null)
  assert.equal(sanitizeToolSummaryActivity(`▸ Read ${FIXTURES.pemHead}\n${FIXTURES.pemTail}`), null)
})

test('ACP replayed failure counts once: Read then Read - failed', () => {
  const replay = buildToolSummary({ activities: ['▸ Read src/a.js', '▸ Read src/a.js — failed'], running: false })
  assert.equal(replay.total, 1)
  assert.equal(replay.failed, 1)
  assert.equal(replay.items[0].labelKey, 'Opening a file')
  assert.equal(replay.items[0].failed, true)
  assert.equal(toolSummaryTitle(replay), '1 tool used · 1 failed')

  const repeated = buildToolSummary({ activities: ['▸ Read src/a.js', '▸ Read src/a.js', '▸ Read src/a.js — failed'], running: false })
  assert.equal(repeated.total, 2)
  assert.equal(repeated.failed, 1)
  assert.equal(toolSummaryTitle(repeated), '2 tools used · 1 failed')
})

test('running:false with an unsettled tool call stays live and previews the tool', () => {
  const summary = buildToolSummary({ tools: [{ callId: 's1', name: 'bash', settled: false }], running: false })
  assert.equal(summary.running, 1)
  assert.equal(summary.live, true)
  assert.equal(summary.activeKey, 'Running shell commands')
  assert.equal(toolSummaryTitle(summary), 'Using 1 tool…')
})

test('summary items carry labelKey/labelParams and summary carries activeKey/activeParams', () => {
  const summary = buildToolSummary({ tools: [{ callId: 'c1', name: 'bash', settled: false }], running: true })
  for (const item of summary.items) {
    assert.equal(typeof item.labelKey, 'string')
    if (item.labelParams !== undefined) assert.equal(typeof item.labelParams, 'object')
  }
  assert.equal(typeof summary.activeKey, 'string')
  assert.equal(summary.activeKey, 'Running shell commands')
  assert.equal(buildToolSummary({}).activeKey, '')
})

test('EVENT_TOOLS/CARD_TOOLS/cua*/computer_*/meta tools never enter summary items', () => {
  const names = [...EVENT_TOOLS, ...CARD_TOOLS, 'cua_click', 'cua_driver_native__click', 'computer_screenshot', 'search_tool', 'use_tool', 'mcp__catalog__search_tool']
  for (const name of names) assert.equal(isToolSummaryExcluded(name), true, name)
  const summary = buildToolSummary({
    tools: names.map((name, i) => ({ callId: `x${i}`, name, settled: true, failed: false })),
    activities: ['▸ ask_user(questions: ...)', '▸ computer_click(x:1)', '▸ search_tool(query: hi)', '▸ Read real.js'],
    running: false,
  })
  assert.equal(summary.total, 1)
  assert.equal(summary.items[0].labelKey, 'Opening a file')
})

test('hidden exchange turn / group chat / classic mode do not produce the single-Bot summary', () => {
  const hidden = AssistantCell({
    ...dshProps({ thinking: true, settled: true, groupPart: 'reasoning' }),
    useRoster: select => select({ ...roster, prefs: { thinking: true }, exchangeTurns: { [SESSION]: [1] } }),
  })
  assert.ok(isEmpty(hidden))
  assert.equal(rowOf(hidden).length, 0)

  const room = AssistantCell({
    ...dshProps({ thinking: true, settled: true, groupPart: 'reasoning' }),
    sessionId: 'room-1',
    useRoster: select => select({ ...roster, prefs: { thinking: true }, roomsById: { 'room-1': { id: 'room-1' } } }),
  })
  assert.ok(isEmpty(room))

  const { committed: hiddenCommitted } = buildSessionRowParts(desktopLog({ settled: true }), {
    roster: { exchangeTurns: { [SESSION]: [1] } },
    sessionId: SESSION,
    classic: false,
  })
  assert.equal(hiddenCommitted.some(row => row.kind === 'assistant' && row.toolSummary), false)

  const { committed: classicCommitted } = buildSessionRowParts(desktopLog({ settled: true }), {
    roster,
    sessionId: SESSION,
    classic: true,
  })
  assert.equal(classicCommitted.some(row => row.kind === 'assistant' && row.toolSummary), false)
})

test('DSH streaming running -> settled keeps the same viewKey and one row', () => {
  const runningCell = AssistantCell(dshProps({ thinking: false, settled: false, groupPart: 'reasoning', withReply: false }))
  const [runningRow] = rowOf(runningCell)
  assert.ok(runningRow)
  assert.equal(runningRow.props.viewKey, 'act:s1:1')
  assert.equal(runningRow.props.summary.live, true)
  assert.match(toolSummaryTitle(runningRow.props.summary), /Using/)

  const settledCell = AssistantCell(dshProps({ thinking: false, settled: true, groupPart: 'reasoning' }))
  const settledRows = rowOf(settledCell)
  assert.equal(settledRows.length, 1)
  assert.equal(settledRows[0].props.viewKey, 'act:s1:1')
  assert.equal(settledRows[0].props.summary.live, false)
  assert.match(toolSummaryTitle(settledRows[0].props.summary), /used/)
})

test('desktop real writing frames -> committed unsettled tool -> tool/result + turn/end', () => {
  let log = emptyLog()
  log = applyFrame(log, {
    type: 'snapshot',
    header: { id: SESSION },
    cursor: 2,
    hasMore: false,
    records: [
      { event: { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } } },
      { event: { seq: 2, time: 1001, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] } } },
    ],
    assistantStream: { revision: 0, activeAttempt: { attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 2, nextIndex: 0, stream: [] } },
  }).log
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { revision: 1, type: 'chunk', attemptId: 'a1', index: 0, time: 1002, chunk: { type: 'tool-call-delta', index: 0, id: 'c1', name: 'bash', argumentsDelta: '{"command":"echo hi"}' } },
  }).log
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { revision: 2, type: 'chunk', attemptId: 'a1', index: 1, time: 1003, chunk: { type: 'text-delta', index: 1, text: 'Working' } },
  }).log

  const writingParts = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const writingRows = [...writingParts.committed, ...writingParts.live].filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(writingRows.length, 1, 'one summary while writing')
  assert.equal(writingRows[0].toolSummary.live, true)
  assert.match(toolSummaryTitle(writingRows[0].toolSummary), /Using 1 tool/)
  assert.equal(writingRows[0].toolSummaryKey ?? `act:${SESSION}:${writingRows[0].turn}`, 'act:s1:1')

  // The reply commits while the tool has no result yet: the summary stays live.
  log = applyFrame(log, {
    type: 'event',
    event: {
      seq: 3, time: 1004, type: 'assistant/message',
      data: { turn: 1, step: 1, final: true, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: { command: 'echo hi' } }, { type: 'text', text: 'Working' }] } },
    },
  }).log
  const committedParts = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const committedRows = [...committedParts.committed, ...committedParts.live].filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(committedRows.length, 1, 'one summary after commit')
  assert.equal(committedRows[0].toolSummary.live, true, 'unfinished tool keeps the committed summary live')
  assert.match(toolSummaryTitle(committedRows[0].toolSummary), /Using 1 tool/)
  assert.equal(committedRows[0].toolSummaryKey ?? `act:${SESSION}:${committedRows[0].turn}`, 'act:s1:1')

  log = applyFrame(log, {
    type: 'event',
    event: { seq: 4, time: 1005, type: 'tool/result', data: { turn: 1, step: 1, callId: 'c1', message: { source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
  }).log
  // The result arrived but the Turn is still open: the summary stays live until turn/end.
  const resultParts = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const resultRows = [...resultParts.committed, ...resultParts.live].filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(resultRows.length, 1, 'one summary after the tool result')
  assert.equal(resultRows[0].toolSummary.live, true, 'an open Turn with a settled tool stays live until turn/end')
  assert.match(toolSummaryTitle(resultRows[0].toolSummary), /Using 1 tool/)

  log = applyFrame(log, { type: 'event', event: { seq: 5, time: 1006, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } }).log
  const settledParts = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const settledRows = [...settledParts.committed, ...settledParts.live].filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(settledRows.length, 1, 'still one summary after settle')
  assert.equal(settledRows[0].toolSummary.live, false)
  assert.equal(toolSummaryTitle(settledRows[0].toolSummary), '1 tool used')
  assert.equal(settledRows[0].toolSummaryKey ?? `act:${SESSION}:${settledRows[0].turn}`, 'act:s1:1')
})

test('desktop cached summary items re-translate through labelKey on language switch', () => {
  let dict = { 'Opening a file': '打开文件' }
  const locale = {
    register: () => () => {},
    bind: () => (key, params) => (params ? (dict[key] ?? key).replace(/\{(\w+)\}/g, (m, n) => String(params[n] ?? m)) : (dict[key] ?? key)),
    getLocale: () => ({ active: 'zh', locales: [] }),
  }
  const off = installLocale(locale)
  try {
    const summary = buildToolSummary({ tools: [{ callId: 'c1', name: 'read_file', settled: true }] })
    const item = () => findAll(AgentActivityRow({ summary, viewKey: 'lang:1' }), node => node.props?.className === 'bt-agent-act-text')[0]
    assert.equal(text(item()), '打开文件')
    dict = { 'Opening a file': 'ファイルを開く' }
    assert.equal(text(item()), 'ファイルを開く')
  } finally {
    off()
  }
})

test('pure-text reply (no reasoning) still carries summary on the carrier response row', () => {
  const toolsOnly = { turn: 1, step: 1, seq: 10, status: 'settled', time: 1000, blocks: [{ kind: 'tool-call', name: 'read_file', callId: 'c2' }] }
  const reply = { turn: 1, step: 2, seq: 12, status: 'settled', time: 1001, blocks: [{ kind: 'text', text: 'Done.' }], finalNode: { seq: 12, messageId: 'm1' } }
  const webCell = AssistantCell({
    node: { key: 'n12', location: { kind: 'step', turn: { turn: 1, status: 'closed' } }, data: reply },
    groupPart: 'response',
    sessionId: SESSION,
    useRoster: select => select({ ...roster, prefs: { thinking: false } }),
    useUi: () => null,
    useTurnSteps: () => [toolsOnly, reply],
    useTurnTools: () => [{ root: { callId: 'c2', name: 'read_file', phase: 'result', isError: false } }],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  })
  const webRows = rowOf(webCell)
  assert.equal(webRows.length, 1)
  assert.equal(webRows[0].props.summary.total, 1)

  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] } },
    { type: 'tool/call', seq: 3, time: 1002, data: { turn: 1, step: 1, callId: 'c2', name: 'read_file', arguments: { path: 'a.js' } } },
    { type: 'tool/result', seq: 4, time: 1003, data: { turn: 1, step: 1, callId: 'c2', message: { source: { callId: 'c2' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'assistant/message', seq: 5, time: 1004, data: { turn: 1, step: 2, final: true, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } } },
    { type: 'turn/end', seq: 6, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const log = { kind: 'ds-bot/session-log', version: 1, sessionId: SESSION, segment: 0, closed: true, events, writing: null }
  const { committed } = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const summaryRows = committed.filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(summaryRows.length, 1)
  assert.equal(summaryRows[0].texts.join(''), 'Done.')
  assert.equal(summaryRows[0].toolSummary.total, 1)
})

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Bundle 2: the real desktop transcript rendered with React into mini-dom, to
// check the thinking gate and classic fallback on the actual component tree.
// Built lazily inside the tests so no top-level await follows test registration.
let harness2
async function desktopHarness() {
  if (harness2 !== undefined) return harness2
  const entryCode2 = `
    export { SessionTranscript } from './ui/src/session-chat.js'
  `
  const bundle2 = await build({
    stdin: { contents: entryCode2, resolveDir: appDir, loader: 'js' },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
    nodePaths: [resolve(appDir, 'node_modules')],
    plugins: [{
      name: 'parity-dsh-primitives',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({
          path: fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)),
        }))
      },
    }],
  })

  const dom = installMiniDom()
  const { Element, HTMLElement, Node, Event } = dom.window
  const windowListeners = new Map()
  dom.window.addEventListener = (type, fn) => {
    let set = windowListeners.get(type)
    if (!set) { set = new Set(); windowListeners.set(type, set) }
    set.add(fn)
  }
  dom.window.removeEventListener = (type, fn) => { windowListeners.get(type)?.delete(fn) }
  dom.window.dispatchEvent = (ev) => { for (const fn of [...(windowListeners.get(ev.type) ?? [])]) fn(ev); return !ev.defaultPrevented }
  const React = await import('react')
  const ReactJsxRuntime = await import('react/jsx-runtime')
  const ReactDOM = await import('react-dom')
  const ReactDOMClient = await import('react-dom/client')
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const module2 = { exports: {} }
  const sandbox2 = {
    module: module2,
    exports: module2.exports,
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, performance,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return [] } },
    URL, URLSearchParams, AbortController, AbortSignal, Blob, TextEncoder, TextDecoder, Buffer,
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    window: dom.window,
    document: dom.document,
    Element, HTMLElement, Node, Event,
    CustomEvent: Event,
    KeyboardEvent: Event,
    MouseEvent: Event,
    navigator: dom.window.navigator ?? { language: 'en', platform: 'MacIntel', clipboard: {} },
    getComputedStyle: dom.window.getComputedStyle ?? (() => ({})),
    requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, result: {} }) }),
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react/jsx-runtime') return ReactJsxRuntime
      if (name === 'react-dom') return ReactDOM
      if (name === 'react-dom/client') return ReactDOMClient
      throw new Error(`unexpected require ${name}`)
    },
  }
  sandbox2.exports = module2.exports
  sandbox2.globalThis = sandbox2
  runInNewContext(bundle2.outputFiles[0].text, sandbox2)
  const { SessionTranscript } = module2.exports
  const h = React.createElement
  function mountDom(element) {
    const host = dom.document.createElement('div')
    dom.document.body.appendChild(host)
    const root = ReactDOMClient.createRoot(host)
    React.act(() => { root.render(element) })
    return {
      host,
      rerender(next) { React.act(() => { root.render(next) }) },
      unmount() { React.act(() => { root.unmount() }); host.remove() },
    }
  }
  harness2 = { SessionTranscript, h, mountDom }
  return harness2
}

test('desktop transcript renders the tool summary in both thinking modes, ThinkingRow only when thinking', async () => {
  const { SessionTranscript, h, mountDom } = await desktopHarness()
  const log = desktopLog({ settled: true })
  const render = (thinking) => mountDom(h(SessionTranscript, {
    log,
    sessionId: SESSION,
    bot,
    roster: { ...roster, prefs: thinking ? { thinking: true } : { thinking: false } },
    actions: { openSession() {}, noteTurnTime() {} },
    classic: false,
  }))
  for (const thinking of [false, true]) {
    const view = render(thinking)
    try {
      const summary = view.host.querySelector('.bt-agent-acts')
      assert.ok(summary, `summary visible thinking=${thinking}`)
      assert.equal(summary.hasAttribute('open'), false, `summary default-collapsed thinking=${thinking}`)
      const reasoning = [...view.host.querySelectorAll('.bt-think')].filter(el => !el.classList.contains('bt-agent-acts'))
      assert.equal(reasoning.length, thinking ? 1 : 0, `ThinkingRow gated thinking=${thinking}`)
    } finally {
      view.unmount()
    }
  }
})

test('desktop classic mode with thinking still renders the legacy CLI lines list', async () => {
  const { SessionTranscript, h, mountDom } = await desktopHarness()
  const log = desktopLog({ settled: true })
  const view = mountDom(h(SessionTranscript, {
    log,
    sessionId: SESSION,
    bot,
    roster: { ...roster, prefs: { thinking: true } },
    actions: { openSession() {}, noteTurnTime() {} },
    classic: true,
  }))
  try {
    const legacy = view.host.querySelector('.bt-agent-acts')
    assert.ok(legacy, 'classic activity row renders')
    assert.match(legacy.querySelector('summary')?.textContent ?? '', /actions?$/)
    assert.doesNotMatch(legacy.querySelector('summary')?.textContent ?? '', /tools used/)
  } finally {
    view.unmount()
  }
})

test('image-only committed step with later streaming text renders exactly one summary row', () => {
  let log = emptyLog()
  log = applyFrame(log, {
    type: 'snapshot',
    header: { id: SESSION },
    cursor: 6,
    hasMore: false,
    records: [
      { event: { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } } },
      { event: { seq: 2, time: 1001, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] } } },
      { event: { seq: 3, time: 1002, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: {} } } },
      { event: { seq: 4, time: 1003, type: 'tool/result', data: { turn: 1, step: 1, callId: 'c1', message: { source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } } },
      { event: { seq: 5, time: 1004, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'image', attachment: { attachmentId: 'att1' } }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: {} }] } } } },
      { event: { seq: 6, time: 1005, type: 'step/start', data: { turn: 1, step: 2 } } },
    ],
    assistantStream: { revision: 0, activeAttempt: { attemptId: 'a2', turn: 1, step: 2, startedAfterSeq: 6, nextIndex: 0, stream: [] } },
  }).log
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { revision: 1, type: 'chunk', attemptId: 'a2', index: 0, time: 1006, chunk: { type: 'text-delta', index: 0, text: 'Streaming now' } },
  }).log

  const parts = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const all = [...parts.committed, ...parts.live]
  const summaryRows = all.filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(summaryRows.length, 1, 'committed image row and writing row must not both carry toolSummary')
  assert.equal(summaryRows[0].streaming, false, 'summary stays on the committed carrier row')
  assert.equal(summaryRows[0].toolSummary.total, 1)
  assert.equal(summaryRows[0].toolSummary.live, true)
})

test('paginated orphan tool/result is counted and active writing without turn/start keeps summary live', () => {
  const orphanEvents = [
    { type: 'tool/result', seq: 50, time: 2000, data: { turn: 3, step: 2, callId: 'orphan-1', name: 'bash', message: { source: { callId: 'orphan-1' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'assistant/message', seq: 51, time: 2001, data: { turn: 3, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Halfway' }] } } },
  ]
  const base = { kind: 'ds-bot/session-log', version: 1, sessionId: SESSION, segment: 0, closed: false, writing: null }
  const settledWindow = buildSessionRowParts({ ...base, events: orphanEvents }, { roster, sessionId: SESSION, classic: false })
  const orphanSummaries = settledWindow.committed.filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(orphanSummaries.length, 1)
  assert.equal(orphanSummaries[0].toolSummary.total, 1)
  assert.equal(orphanSummaries[0].toolSummary.items[0].labelKey, 'Running shell commands')

  const unnamedWindow = buildSessionRowParts({
    ...base,
    events: [
      orphanEvents[0],
      { ...orphanEvents[0], seq: 51, data: { ...orphanEvents[0].data, callId: 'orphan-2', name: undefined, message: { source: { callId: 'orphan-2' }, content: [] } } },
      orphanEvents[1],
    ],
  }, { roster, sessionId: SESSION, classic: false })
  const unnamedSummaries = unnamedWindow.committed.filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(unnamedSummaries.length, 1)
  assert.equal(unnamedSummaries[0].toolSummary.total, 2, 'unnamed orphan results on a visible turn still count as generic tools')

  let log = { ...base, events: orphanEvents }
  log = applyFrame(log, {
    type: 'snapshot',
    header: { id: SESSION },
    cursor: 51,
    hasMore: true,
    records: orphanEvents.map(event => ({ event })),
    assistantStream: { revision: 0, activeAttempt: { attemptId: 'a3', turn: 3, step: 3, startedAfterSeq: 51, nextIndex: 0, stream: [] } },
  }).log
  // Before step 3 emits its first chunk (step gap with writing.length === 0), log.writing.turn still proves turn 3 is live.
  const gapParts = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const gapSummaries = [...gapParts.committed, ...gapParts.live].filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(gapSummaries.length, 1)
  assert.equal(gapSummaries[0].toolSummary.live, true, 'step gap before first chunk keeps paginated summary live via log.writing.turn')

  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { revision: 1, type: 'chunk', attemptId: 'a3', index: 0, time: 2002, chunk: { type: 'text-delta', index: 0, text: 'still working' } },
  }).log
  const liveParts = buildSessionRowParts(log, { roster, sessionId: SESSION, classic: false })
  const liveSummaries = [...liveParts.committed, ...liveParts.live].filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(liveSummaries.length, 1)
  assert.equal(liveSummaries[0].toolSummary.live, true, 'active writing keeps summary live even without turn/start in window')

  // Once turn/end lands for turn 3, the summary settles even if the stream end frame lags behind.
  const endedParts = buildSessionRowParts(
    { ...log, events: [...log.events, { type: 'turn/end', seq: 52, time: 2003, data: { turn: 3 } }], writing: { ...log.writing, tail: null, count: 0 } },
    { roster, sessionId: SESSION, classic: false },
  )
  const endedSummaries = [...endedParts.committed, ...endedParts.live].filter(row => row.kind === 'assistant' && row.toolSummary)
  assert.equal(endedSummaries.length, 1)
  assert.equal(endedSummaries[0].toolSummary.live, false, 'turn/end settles summary even before stream closes')
})

test('desktop DM keeps unified tool summary on tool-only turns during execution, after error/abort, and before card tools', () => {
  // 1. Mid-execution between steps (`writing === null`), non-thinking model with tool-call only.
  const midTurnEvents = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'check' }] } },
    { type: 'assistant/message', seq: 3, time: 1002, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: {} }] } } },
    { type: 'tool/call', seq: 4, time: 1003, data: { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: {} } },
    { type: 'tool/result', seq: 5, time: 1004, data: { turn: 1, step: 1, callId: 'c1', message: { source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
  ]
  const baseLog = { kind: 'ds-bot/session-log', version: 1, sessionId: SESSION, segment: 0, closed: false, writing: null }
  const midParts = buildSessionRowParts({ ...baseLog, events: midTurnEvents }, { roster, sessionId: SESSION, classic: false })
  const midSummaryIdx = midParts.committed.findIndex(r => r.kind === 'assistant' && r.toolSummary)
  const firstToolIdx = midParts.committed.findIndex(r => r.kind === 'tool')
  assert.ok(midSummaryIdx >= 0 && midSummaryIdx < firstToolIdx, 'synthetic summary mounts before the first tool row')
  assert.equal(midParts.committed[midSummaryIdx].syntheticSummary, true)
  assert.equal(midParts.committed[midSummaryIdx].toolSummary.total, 1)
  assert.equal(midParts.committed[midSummaryIdx].toolSummary.live, true)

  // 2. Subsequent streaming step patches synthetic carrier in place (no duplicate).
  let streamingLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: SESSION },
    cursor: 5,
    hasMore: false,
    records: midTurnEvents.map(event => ({ event })),
    assistantStream: { revision: 0, activeAttempt: { attemptId: 'a2', turn: 1, step: 2, startedAfterSeq: 5, nextIndex: 0, stream: [] } },
  }).log
  streamingLog = applyFrame(streamingLog, {
    type: 'assistant-stream',
    frame: { revision: 1, type: 'chunk', attemptId: 'a2', index: 0, time: 1005, chunk: { type: 'text-delta', index: 0, text: 'Almost done' } },
  }).log
  const streamParts = buildSessionRowParts(streamingLog, { roster, sessionId: SESSION, classic: false })
  const streamSummaries = [...streamParts.committed, ...streamParts.live].filter(r => r.kind === 'assistant' && r.toolSummary)
  assert.equal(streamSummaries.length, 1, 'streaming step patches synthetic carrier without duplicating')
  assert.equal(streamSummaries[0].streaming, false)

  // 3. Settled errored pure-tool turn retains failure count above turn-error row.
  const erroredEvents = [
    ...midTurnEvents,
    { type: 'tool/call', seq: 6, time: 1005, data: { turn: 1, step: 2, callId: 'c2', name: 'bash', arguments: {} } },
    { type: 'turn/end', seq: 7, time: 1006, data: { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } } },
  ]
  const erroredParts = buildSessionRowParts({ ...baseLog, closed: true, events: erroredEvents }, { roster, sessionId: SESSION, classic: false })
  const errSummaryIdx = erroredParts.committed.findIndex(r => r.kind === 'assistant' && r.toolSummary)
  const errRowIdx = erroredParts.committed.findIndex(r => r.kind === 'turn-error')
  assert.ok(errSummaryIdx >= 0 && errSummaryIdx < errRowIdx, 'errored pure-tool summary renders above turn-error')
  assert.equal(erroredParts.committed[errSummaryIdx].toolSummary.total, 2)
  assert.equal(erroredParts.committed[errSummaryIdx].toolSummary.failed, 1)
  assert.equal(erroredParts.committed[errSummaryIdx].toolSummary.live, false)
  assert.equal(toolSummaryTitle(erroredParts.committed[errSummaryIdx].toolSummary), '2 tools used · 1 failed')

  // 4. Card-only turn (read_file + ask_user) mounts summary before ask_user card.
  const cardEvents = [
    ...midTurnEvents,
    { type: 'tool/call', seq: 6, time: 1005, data: { turn: 1, step: 2, callId: 'c-ask', name: 'ask_user', arguments: { questions: [] } } },
    { type: 'tool/result', seq: 7, time: 1006, data: { turn: 1, step: 2, callId: 'c-ask', message: { source: { callId: 'c-ask' }, isError: false, content: [{ type: 'text', text: '{}' }] } } },
    { type: 'turn/end', seq: 8, time: 1007, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const cardParts = buildSessionRowParts({ ...baseLog, closed: true, events: cardEvents }, { roster, sessionId: SESSION, classic: false })
  const cardSummaryIdx = cardParts.committed.findIndex(r => r.kind === 'assistant' && r.toolSummary)
  const askIdx = cardParts.committed.findIndex(r => r.kind === 'tool' && r.toolName === 'ask_user')
  assert.ok(cardSummaryIdx >= 0 && cardSummaryIdx < askIdx, 'card-only turn summary sits above ask_user card')
  assert.equal(cardParts.committed[cardSummaryIdx].toolSummary.total, 1)
  assert.equal(cardParts.committed[cardSummaryIdx].toolSummary.live, false)

  // 5. Hidden exchange turn still never gets a synthetic summary.
  const hiddenParts = buildSessionRowParts({ ...baseLog, closed: true, events: erroredEvents }, {
    roster: { ...roster, exchangeTurns: { [SESSION]: [1] } },
    sessionId: SESSION,
    classic: false,
  })
  assert.equal(hiddenParts.committed.some(r => r.kind === 'assistant' && r.toolSummary), false)
})

test('Web and Desktop choose the same carrier step on signature-only reasoning and [PASS] steps, and keep reused short callIds', () => {
  const sigStep = { turn: 1, step: 1, seq: 10, status: 'settled', time: 1000, blocks: [{ kind: 'reasoning', text: '<signature>opaque</signature>' }] }
  const passStep = { turn: 1, step: 2, seq: 11, status: 'settled', time: 1001, blocks: [{ kind: 'text', text: '[PASS]' }] }
  const replyStep = { turn: 1, step: 3, seq: 12, status: 'settled', time: 1002, blocks: [{ kind: 'text', text: 'Done.' }], finalNode: { seq: 12, messageId: 'm1' } }
  const webCell = AssistantCell({
    node: { key: 'n12', location: { kind: 'step', turn: { turn: 1, status: 'closed' } }, data: replyStep },
    groupPart: 'response',
    sessionId: SESSION,
    useRoster: select => select({ ...roster, prefs: { thinking: true } }),
    useUi: () => null,
    useTurnSteps: () => [sigStep, passStep, replyStep],
    useTurnTools: () => [
      { root: { callId: 'call_1@1.1', name: 'read_file', phase: 'result', isError: false } },
      { root: { callId: 'call_1', name: 'bash', phase: 'result', isError: false } },
    ],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  })
  assert.equal(rowOf(webCell).length, 1)
  assert.equal(rowOf(webCell)[0].props.summary.total, 2)

  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] } },
    { type: 'tool/call', seq: 3, time: 1002, data: { turn: 1, step: 1, callId: 'call_1', name: 'read_file', arguments: {} } },
    { type: 'tool/result', seq: 4, time: 1003, data: { turn: 1, step: 1, callId: 'call_1', message: { source: { callId: 'call_1' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'assistant/message', seq: 5, time: 1004, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '<signature>opaque</signature>' }] } } },
    { type: 'tool/call', seq: 6, time: 1005, data: { turn: 1, step: 2, callId: 'call_1', name: 'bash', arguments: {} } },
    { type: 'tool/result', seq: 7, time: 1006, data: { turn: 1, step: 2, callId: 'call_1', message: { source: { callId: 'call_1' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'assistant/message', seq: 8, time: 1007, data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '[PASS]' }] } } },
    { type: 'assistant/message', seq: 9, time: 1008, data: { turn: 1, step: 3, final: true, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } } },
    { type: 'turn/end', seq: 10, time: 1009, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const { committed } = buildSessionRowParts({ kind: 'ds-bot/session-log', version: 1, sessionId: SESSION, segment: 0, closed: true, events, writing: null }, { roster, sessionId: SESSION, classic: false })
  const summaryRows = committed.filter(r => r.kind === 'assistant' && r.toolSummary)
  assert.equal(summaryRows.length, 1)
  assert.equal(summaryRows[0].texts.join(''), 'Done.')
  assert.equal(summaryRows[0].toolSummary.total, 2, 'reused short callId across settled steps must not drop earlier call')
})

test('Desktop mixed Bot+human turn emits pure-tool summary and DSH Web stays live while turn.status is open', () => {
  // 1. Mixed Bot+human turn: turn/start + hidden Bot relay request precede human steer and visible tool.
  const mixedEvents = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'bot', role: 'request', senderSessionId: 'other-bot' }, content: [{ type: 'text', text: 'internal request' }] } },
    { type: 'user/message', seq: 3, time: 1002, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'steer now' }] } },
    { type: 'tool/call', seq: 4, time: 1003, data: { turn: 1, step: 2, callId: 'c-steer', name: 'read_file', arguments: {} } },
    { type: 'tool/result', seq: 5, time: 1004, data: { turn: 1, step: 2, callId: 'c-steer', message: { source: { callId: 'c-steer' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
  ]
  const mixedLog = { kind: 'ds-bot/session-log', version: 1, sessionId: SESSION, segment: 0, closed: false, events: mixedEvents, writing: null }
  const mixedParts = buildSessionRowParts(mixedLog, { roster, sessionId: SESSION, classic: false })
  const mixedSummaryIdx = mixedParts.committed.findIndex(r => r.kind === 'assistant' && r.toolSummary)
  const mixedToolIdx = mixedParts.committed.findIndex(r => r.kind === 'tool' && r.callId === 'c-steer')
  assert.ok(mixedSummaryIdx >= 0 && mixedSummaryIdx < mixedToolIdx, 'mixed Bot+human pure-tool turn must emit synthetic summary before visible tool')
  assert.equal(mixedParts.committed[mixedSummaryIdx].toolSummary.total, 1)
  assert.equal(mixedParts.committed[mixedSummaryIdx].toolSummary.live, true)

  // 2. DSH Web AssistantCell keeps summary live when step 1 & its tool settled but node.location.turn.status is still 'open'.
  const step1 = { turn: 1, step: 1, seq: 10, status: 'settled', time: 1000, blocks: [{ kind: 'text', text: 'Checking…' }] }
  const settledTool = [{ root: { kind: 'tool-result', callId: 'c1', name: 'bash', phase: 'result', isError: false } }]
  const openCell = AssistantCell({
    node: { key: 'n10', location: { kind: 'step', turn: { turn: 1, status: 'open' }, step: { step: 1 } }, data: step1 },
    groupPart: 'response',
    sessionId: SESSION,
    useRoster: select => select({ ...roster, prefs: { thinking: true } }),
    useUi: () => null,
    useTurnSteps: () => [step1],
    useTurnTools: () => settledTool,
    useTurnContext: () => [],
    actions: { noteLive() {} },
  })
  assert.equal(rowOf(openCell).length, 1)
  assert.equal(rowOf(openCell)[0].props.summary.live, true, 'open turn between steps must keep DSH Web summary live')

  const closedCell = AssistantCell({
    node: { key: 'n10', location: { kind: 'step', turn: { turn: 1, status: 'closed' }, step: { step: 1 } }, data: step1 },
    groupPart: 'response',
    sessionId: SESSION,
    useRoster: select => select({ ...roster, prefs: { thinking: true } }),
    useUi: () => null,
    useTurnSteps: () => [step1],
    useTurnTools: () => settledTool,
    useTurnContext: () => [],
    actions: { noteLive() {} },
  })
  assert.equal(rowOf(closedCell).length, 1)
  assert.equal(rowOf(closedCell)[0].props.summary.live, false, 'closed turn settles DSH Web summary')
})

test('pure-tool synthetic summary row receives New unread divider while keeping empty-page auto-fill count at 0', async () => {
  const { SessionTranscript, h, mountDom } = await desktopHarness()
  const deferStates = []
  const pureToolLog = {
    kind: 'ds-bot/session-log',
    version: 1,
    sessionId: SESSION,
    segment: 0,
    closed: true,
    events: [
      { type: 'turn/start', seq: 1, time: 2000, data: { turn: 1 } },
      { type: 'tool/call', seq: 2, time: 2001, data: { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: {} } },
      { type: 'tool/result', seq: 3, time: 2002, data: { turn: 1, step: 1, callId: 'c1', message: { source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'ok' }] } } },
      { type: 'turn/end', seq: 4, time: 2003, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
    writing: null,
  }
  const view = mountDom(h(SessionTranscript, {
    log: pureToolLog,
    sessionId: SESSION,
    bot,
    roster: { ...roster, prefs: { thinking: false } },
    useUi: pick => pick({ visits: { [SESSION]: { seen: 1500, entered: 2500 } } }),
    actions: { openSession() {}, noteTurnTime() {} },
    onDeferState: (...args) => deferStates.push(args),
    classic: false,
  }))
  try {
    assert.ok(view.host.querySelector('.bt-agent-acts'), 'synthetic pure-tool summary row renders')
    assert.ok(view.host.querySelector('.bt-new-sep'), 'New unread divider renders on pure-tool synthetic summary row')
    const lastDefer = deferStates.at(-1)
    assert.ok(lastDefer, 'onDeferState fired')
    assert.equal(lastDefer[2], 0, 'deferVisibleRowCount excludes synthetic-only tool tails so empty-page auto-fill still escalates')
  } finally {
    view.unmount()
  }
})

test('activity-row-lazy stays dormant on idle sessions, activates when running/preparing, and exposes compact-lazy reset', async () => {
  let dynamicImports = 0
  let lazyMounted = 0
  const proxyBundle = await build({
    stdin: {
      contents: "export { ActivityIndicator } from './ui/src/lazy-client/activity-row-lazy.js'",
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react'],
    plugins: [{
      name: 'stub-compact-lazy',
      setup(b) {
        b.onResolve({ filter: /compact-lazy\.js$/ }, () => ({ path: 'compact-lazy', namespace: 'stub' }))
        b.onResolve({ filter: /activity-row\.js$/ }, () => ({ path: 'activity-row', namespace: 'stub' }))
        b.onLoad({ filter: /^activity-row$/, namespace: 'stub' }, () => ({ contents: 'export const ActivityIndicator = () => null', loader: 'js' }))
        b.onLoad({ filter: /^compact-lazy$/, namespace: 'stub' }, () => ({
          contents: `
            export function createCompactLazy({ name, load }) {
              let resets = 0
              function Comp(props) {
                globalThis.__onLazyMount(name, load)
                return { type: 'compact-lazy', props: { name, ...props } }
              }
              Comp.reset = () => { resets += 1; globalThis.__onReset(resets) }
              return Comp
            }
          `,
          loader: 'js',
        }))
      },
    }],
  })
  const mod = { exports: {} }
  let resetCalls = 0
  const refCell = { current: false }
  runInNewContext(proxyBundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    __onLazyMount: (_name, load) => { lazyMounted += 1; if (typeof load === 'function') dynamicImports += 1 },
    __onReset: n => { resetCalls = n },
    require: (name) => {
      if (name === 'react') return { createElement: (type, props) => ({ type, props }), useRef: () => refCell }
      throw new Error(`unexpected require ${name}`)
    },
  })
  const { ActivityIndicator } = mod.exports
  assert.equal(typeof ActivityIndicator.reset, 'function', 'ActivityIndicator exposes reset for error-boundary recovery')
  ActivityIndicator.reset()
  assert.equal(resetCalls, 1)

  const idleOut = ActivityIndicator({
    sessionId: 's1',
    away: false,
    useRoster: pick => pick({ byId: { s1: { id: 's1' } }, roomsById: {} }),
    useSessionStatus: pick => pick(new Map()),
    useWork: pick => pick({ bots: {} }),
    useLive: pick => pick({}),
  })
  assert.equal(idleOut, null, 'idle session must not mount lazy ActivityIndicator or fetch chunk')
  assert.equal(lazyMounted, 0)
  assert.equal(dynamicImports, 0)

  const runningOut = ActivityIndicator({
    sessionId: 's1',
    away: false,
    useRoster: pick => pick({ byId: { s1: { id: 's1' } }, roomsById: {} }),
    useSessionStatus: pick => pick(new Map([['s1', { running: true }]])),
    useWork: pick => pick({ bots: {} }),
    useLive: pick => pick({}),
  })
  assert.ok(runningOut, 'running session mounts LazyActivityIndicator')
  assert.equal(refCell.current, true)
})