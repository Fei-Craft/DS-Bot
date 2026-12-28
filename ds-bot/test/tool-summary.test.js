import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildToolSummary,
  isToolSummaryExcluded,
  sanitizeToolSummaryActivity,
  toolSummaryTitle,
} from '../src/client/tool-summary.js'
import { CARD_TOOLS, EVENT_TOOLS } from '../src/client/transcript-compaction.js'
import { collectTurnToolCalls } from '../src/client/turn-reasoning.js'

const tool = (over = {}) => ({ callId: 'c1', name: 'read_file', settled: true, failed: false, order: 1, ...over })

const join = (...parts) => parts.join('')
const pemHead = () => join('-----BEGIN ', 'OPENSSH PRIVATE KEY-----')
const fakeHome = () => join('/app', '/project/dist/index.js')
const secretLike = (prefix, body) => join(prefix, body)

test('deduplicates by callId, keeps first-seen order, and maps native tools to safe category phrases', () => {
  const summary = buildToolSummary({
    tools: [
      tool({ callId: 'c1', name: 'bash', settled: false, order: 1 }),
      tool({ callId: 'c2', name: 'grep', settled: true, order: 2 }),
      tool({ callId: 'c1', name: 'bash', settled: true, failed: true, order: 3 }),
      tool({ callId: 'c3', name: 'web_search', settled: true, order: 4 }),
      tool({ callId: 'c4', name: 'fetch', settled: true, order: 5 }),
      tool({ callId: 'c5', name: 'write_file', settled: true, order: 6 }),
      tool({ callId: 'c6', name: 'read_file', settled: true, order: 7 }),
      tool({ callId: 'c7', name: 'generate_image', settled: true, order: 8 }),
    ],
  })
  assert.equal(summary.total, 7)
  assert.equal(summary.failed, 0, 'first occurrence of duplicate callId wins')
  assert.equal(summary.running, 1)
  assert.equal(summary.live, true)
  assert.deepEqual(summary.items.map(item => item.label), [
    'Running shell commands',
    'Looking through files',
    'Searching online',
    'Reading a page',
    'Writing changes',
    'Opening a file',
    'Working on an image',
  ])
  assert.deepEqual(summary.items.map(item => item.source), Array(7).fill('tool'))
  assert.equal(summary.items[0].running, true)
  assert.equal(summary.active, 'Running shell commands')
  for (const item of summary.items) {
    assert.equal(typeof item.id, 'string')
    assert.equal(typeof item.failed, 'boolean')
    assert.equal(typeof item.labelKey, 'string')
  }
  assert.deepEqual(summary.items.map(item => item.labelKey), [
    'Running shell commands',
    'Looking through files',
    'Searching online',
    'Reading a page',
    'Writing changes',
    'Opening a file',
    'Working on an image',
  ])
  assert.equal(summary.activeKey, 'Running shell commands')
})

test('excludes EVENT_TOOLS, CARD_TOOLS, cua/computer tools and meta tools without leaking their names', () => {
  const excludedNames = [
    ...EVENT_TOOLS,
    ...CARD_TOOLS,
    'cua',
    'cua_run_code',
    'cua_driver_native__click',
    'cua_custom_action',
    'computer_screenshot',
    'computer_click',
    'search_tool',
    'search_tools',
    'use_tool',
    'list_tools',
    'tool_search',
    'mcp__catalog__search_tool',
    'server__use_tool',
    'search_tool(query: dsbot)',
  ]
  for (const name of excludedNames) assert.equal(isToolSummaryExcluded(name), true, name)
  const summary = buildToolSummary({
    tools: [
      ...excludedNames.map((name, index) => tool({ callId: `x${index}`, name, failed: true, settled: true })),
      tool({ callId: 'keep', name: 'read_file' }),
    ],
  })
  assert.equal(summary.total, 1)
  assert.equal(summary.failed, 0)
  assert.equal(summary.items[0].label, 'Opening a file')
})

test('unknown tools fall back to a generic phrase and never expose raw names, params, results or stacks', () => {
  const unknownName = 'mcp__acme_internal__custom_zz_sensitive_tool_xyz'
  const secret = secretLike('sk-', '4n4k3u9q4h3c8c2t9q2fOWOMLG8355439475')
  const summary = buildToolSummary({
    tools: [tool({
      callId: 'u1',
      name: unknownName,
      args: JSON.stringify({ token: secret }),
      result: `Error: failed with ${secret}\n    at run (/app/secret.js:12:3)`,
      stack: `Error: boom\n    at fn (${secret}.js:1:1)`,
      settled: true,
    })],
  })
  assert.equal(summary.total, 1)
  assert.equal(summary.items[0].label, 'Using a tool')
  assert.equal(summary.items[0].labelKey, 'Using a tool')
  assert.equal(summary.active, '')
  assert.equal(summary.activeKey, '')
  const serialized = JSON.stringify(summary)
  assert.ok(!serialized.includes(unknownName), serialized)
  assert.ok(!serialized.includes('mcp__'), serialized)
  assert.ok(!serialized.includes('acme_internal'), serialized)
  assert.ok(!serialized.includes(secret), serialized)
  assert.ok(!serialized.includes('at run'), serialized)
})

test('handles non-array and malformed inputs safely without throwing', () => {
  const summary = buildToolSummary(null)
  assert.deepEqual(summary, { items: [], total: 0, running: 0, failed: 0, active: '', activeKey: '', live: false })
  assert.equal(buildToolSummary({ tools: [null, 42, 'x', {}] }).total, 0, 'empty names are excluded')
  assert.equal(buildToolSummary([], null, false).total, 0)
  assert.equal(toolSummaryTitle(summary), '')
})

test('tracks failed counts and running states across settled and running turns', () => {
  const tools = [
    tool({ callId: 'a', name: 'bash', settled: true, failed: true }),
    tool({ callId: 'b', name: 'edit_file', settled: true, failed: false }),
    tool({ callId: 'c', name: 'grep', settled: false }),
  ]
  const runningSummary = buildToolSummary({ tools, running: true })
  assert.equal(runningSummary.total, 3)
  assert.equal(runningSummary.running, 1)
  assert.equal(runningSummary.failed, 1)
  assert.equal(runningSummary.live, true)
  assert.equal(runningSummary.active, 'Looking through files')
  assert.equal(runningSummary.items[0].failed, true)
  assert.equal(runningSummary.items[0].running, false, 'failed calls are settled, not running')

  // Unsettled flag omitted on a running turn still inherits running state.
  const implicit = buildToolSummary({ tools: [{ callId: 'z', name: 'bash' }], running: true })
  assert.equal(implicit.items[0].running, true)
  assert.equal(implicit.running, 1)

  const settled = buildToolSummary({ tools, running: false })
  assert.equal(settled.live, true, 'explicit Turn running=false still stays live while unfinished tool calls remain')
  assert.equal(buildToolSummary({ tools }).live, true, 'without a Turn flag, an unsettled item keeps live true')
  const allSettled = buildToolSummary({
    tools: tools.map(item => ({ ...item, settled: true })),
    running: false,
  })
  assert.equal(allSettled.live, false)
  assert.equal(allSettled.running, 0)
  assert.equal(allSettled.active, '')
  assert.equal(allSettled.activeKey, '')
  assert.equal(allSettled.failed, 1)
})

test('CLI activity lines fold in with source=cli, skipping blanks/meta/card lines and mapping to safe localized categories', () => {
  const summary = buildToolSummary({
    tools: [tool({ callId: 'n1', name: 'bash', settled: true })],
    activities: [
      '▸ search_tool(query: dsbot)',
      '▸ ',
      '   ',
      '▸ Read src/a.js',
      '▸ Edit src/b.js — failed',
      'mcp__server__use_tool(name: x)',
      '▸ search_tools',
      '▸ ask_user(questions: ...)',
      '▸ WebFetch https://example.com?q=token',
      '▸ Run `node -e "console.log(1)"`',
    ],
    running: true,
  })
  assert.equal(summary.total, 5)
  assert.deepEqual(summary.items.map(item => item.labelKey), [
    'Running shell commands',
    'Opening a file',
    'Writing changes',
    'Reading a page',
    'Running shell commands',
  ])
  assert.deepEqual(summary.items.map(item => item.source), ['tool', 'cli', 'cli', 'cli', 'cli'])
  assert.equal(summary.items[2].failed, true)
  assert.equal(summary.failed, 1)
  assert.equal(summary.active, 'Running shell commands', 'live turn falls back to newest item for preview')
  assert.equal(summary.activeKey, 'Running shell commands')
  assert.equal(summary.live, true)

  const cliOnly = buildToolSummary({ activities: ['▸ Read src/a.js', '▸ Edit src/b.js — failed'] })
  assert.equal(cliOnly.total, 2)
  assert.equal(cliOnly.failed, 1)
  assert.equal(cliOnly.live, false)
  assert.equal(toolSummaryTitle(cliOnly), '2 tools used · 1 failed', 'CLI-only settled turns use unified tool title')
})

test('CLI activities never leak tokens, key=value secrets, Authorization headers, PEM, JSON payloads or stack traces', () => {
  const secrets = [
    secretLike('sk-', '8507549677ohsgrbhiyoBBOPNUZNWHJBOSVB'),
    secretLike('ghp_', '3820147543snvzipeqpdgznimlsgnfcprqqu690622'),
    secretLike('AKIA', '9969BE45BC1FB96B'),
    'demo-pass-123',
  ]
  const rawLines = [
    `▸ Bash \`curl -H "Authorization: Bearer ${secrets[0]}" https://api.example.com\``,
    `▸ Bash \`curl --token=${secrets[1]} https://example.com\``,
    `▸ Bash \`API_KEY=${secrets[0]} node deploy.js --password ${secrets[3]}\``,
    `▸ Bash \`export AWS_ACCESS_KEY_ID=${secrets[2]}; deploy\``,
    `▸ Read ${pemHead()}`,
    `▸ Edit failed badly: ${secrets[0]}\n    at Object.run (${fakeHome()}:42:11)\n    at main (${fakeHome()}:10:1)`,
    `▸ Bash curl -u demo:${secrets[3]} https://example.com/private`,
    `▸ Run {"token":"${secrets[0]}","password":"${secrets[3]}"}`,
  ]
  const summary = buildToolSummary({ activities: rawLines })
  assert.ok(summary.total >= 4, `expected surviving activities, got ${JSON.stringify(summary)}`)
  const serialized = JSON.stringify(summary)
  for (const secret of secrets) assert.ok(!serialized.includes(secret), `leaked ${secret} in ${serialized}`)
  assert.ok(!serialized.includes('PRIVATE KEY'), serialized)
  assert.ok(!serialized.includes(fakeHome()), serialized, `stack frame leaked: ${serialized}`)
  assert.ok(!serialized.includes('curl -u'), serialized)
  assert.ok(!serialized.includes('example.com/private'), serialized)
  assert.ok(!serialized.includes('"token"'), serialized)
  assert.deepEqual(summary.items.map(item => item.labelKey), [
    'Running shell commands',
    'Running shell commands',
    'Running shell commands',
    'Running shell commands',
    'Writing changes',
    'Running shell commands',
    'Running shell commands',
  ])

  assert.equal(sanitizeToolSummaryActivity(`▸ Read ${pemHead()}`), null)
  const clipped = sanitizeToolSummaryActivity(`Bash ${'argument '.repeat(40)}`)
  assert.ok(clipped.text.length <= 120)
  assert.equal(clipped.labelKey, 'Running shell commands')
})

test('native and CLI entries merge into one summary with stable ids and source tags', () => {
  const input = {
    tools: [tool({ callId: 't1', name: 'grep' }), tool({ callId: 't2', name: 'bash', settled: false })],
    activities: ['▸ Read package.json'],
    running: true,
  }
  const first = buildToolSummary(input)
  const second = buildToolSummary(input)
  assert.deepEqual(first, second)
  assert.equal(new Set(first.items.map(item => item.id)).size, first.total, 'item ids are unique')
  assert.equal(first.total, 3)
  assert.deepEqual(first.items.map(item => item.source), ['tool', 'tool', 'cli'])
  assert.deepEqual(first.items.map(item => item.labelKey), ['Looking through files', 'Running shell commands', 'Opening a file'])
})

test('ACP replayed failure collapses to one failed item and preserves same-name distinct calls', () => {
  const replay = buildToolSummary({
    activities: ['▸ Read src/a.js', '▸ Read src/a.js — failed'],
    running: false,
  })
  assert.equal(replay.total, 1)
  assert.equal(replay.failed, 1)
  assert.equal(replay.items[0].labelKey, 'Opening a file')
  assert.equal(replay.items[0].failed, true)
  assert.equal(toolSummaryTitle(replay), '1 tool used · 1 failed')

  const repeated = buildToolSummary({
    activities: ['▸ Read src/a.js', '▸ Read src/a.js', '▸ Read src/a.js — failed'],
    running: false,
  })
  assert.equal(repeated.total, 2)
  assert.equal(repeated.failed, 1)
  assert.deepEqual(repeated.items.map(item => item.failed), [false, true])
  assert.equal(toolSummaryTitle(repeated), '2 tools used · 1 failed')

  const unmatched = buildToolSummary({ activities: ['▸ Read src/a.js — failed'], running: false })
  assert.equal(unmatched.total, 1)
  assert.equal(unmatched.failed, 1)
})

test('running false with unsettled tool calls remains live', () => {
  const summary = buildToolSummary({
    tools: [tool({ callId: 's1', name: 'bash', settled: false })],
    running: false,
  })
  assert.equal(summary.running, 1)
  assert.equal(summary.live, true)
  assert.equal(summary.active, 'Running shell commands')
  assert.equal(summary.activeKey, 'Running shell commands')
  assert.equal(toolSummaryTitle(summary), 'Using 1 tool…')
})

test('toolSummaryTitle formats exact running, settled, and failure strings for singular and plural', () => {
  assert.equal(toolSummaryTitle({ total: 1, failed: 0, live: true }), 'Using 1 tool…')
  assert.equal(toolSummaryTitle({ total: 3, failed: 0, live: true }), 'Using 3 tools…')
  assert.equal(toolSummaryTitle({ total: 1, failed: 0, live: false }), '1 tool used')
  assert.equal(toolSummaryTitle({ total: 3, failed: 0, live: false }), '3 tools used')
  assert.equal(toolSummaryTitle({ total: 1, failed: 1, live: false }), '1 tool used · 1 failed')
  assert.equal(toolSummaryTitle({ total: 4, failed: 2, live: false }), '4 tools used · 2 failed')

  // Options override summary fields (e.g. caller knows live Turn status directly).
  assert.equal(toolSummaryTitle({ total: 2, failed: 1, live: false }, { running: true }), 'Using 2 tools…')
  assert.equal(toolSummaryTitle({ total: 1, failed: 1, running: 1 }, { running: false }), '1 tool used · 1 failed')
  assert.equal(toolSummaryTitle(buildToolSummary({ activities: ['▸ Read a.js'] })), '1 tool used')
  assert.equal(toolSummaryTitle(buildToolSummary({ activities: ['▸ Read a.js', '▸ Read b.js'] })), '2 tools used')
})

test('walkCalls and collectTurnToolCalls keep distinct empty-callId calls and skip transient waiting summary items', () => {
  const entries = [
    { root: { callId: '', name: 'bash', phase: 'result' } },
    { root: { callId: '', name: 'read_file', phase: 'result' } },
    { root: { callId: 'dup', name: 'bash', phase: 'start', subCalls: [{ callId: 'sub-1', name: 'read_file', phase: 'result' }, { callId: 'sub-2', name: 'grep', phase: 'result' }] } },
  ]
  const records = collectTurnToolCalls(entries)
  assert.deepEqual(records.map(r => r.name), ['bash', 'read_file', 'bash', 'read_file', 'grep'])

  const summary = buildToolSummary({
    activities: ['▸ Waiting on subagent', '▸ Waiting on subagent · researcher', '▸ Waiting on 3 subagents', '▸ Subagent (researcher · code): run'],
    running: false,
  })
  assert.equal(summary.total, 1, 'waiting statuses are live-only, not counted tools')
  assert.equal(summary.items[0].labelKey, 'Running subagent · {role}')
  assert.equal(summary.items[0].labelParams.role, 'researcher')
  assert.equal(sanitizeToolSummaryActivity('▸ Waiting on subagent'), null)
})

test('subagent role never echoes URLs, JSON, env assignments, or bare Bearer tokens', () => {
  const webhook = 'https://hooks.slack.com/services/T123/B456/' + 'abcdefghijkl'
  const summary = buildToolSummary({
    activities: [
      `Subagent (${webhook} · code): run`,
      'Subagent ({"repo":"acme/internal","branch":"main"} · code): run',
      `Subagent (AWS_SECRET_ACCESS_KEY=${secretLike('wJalrXUtnFEMI', 'K7MDENG/bPxRfiCYEXAMPLEKEY')} · code): deploy`,
      `Waiting on subagent · Bearer ${secretLike('tok', '1234567890abcdef')}`,
      'Subagent (研究员 · code): run',
    ],
    running: false,
  })
  assert.equal(summary.total, 4, 'transient waiting line excluded')
  assert.equal(summary.items[0].labelParams, undefined)
  assert.equal(summary.items[1].labelParams, undefined)
  assert.equal(summary.items[2].labelParams, undefined)
  assert.deepEqual(summary.items[3].labelParams, { role: '研究员' })
  const serialized = JSON.stringify(summary)
  for (const bad of ['hooks.slack.com', 'acme', 'AWS_SECRET_ACCESS_KEY', 'EXAMPLEKEY', 'Bearer']) assert.ok(!serialized.includes(bad), `leaked ${bad}: ${serialized}`)
})

test('ACP failure after partial input update folds onto the bare first description, but bare failure never corrupts an earlier distinct fuller call', () => {
  const summary = buildToolSummary({ activities: ['Read', 'Read src/a.js — failed'], running: false })
  assert.equal(summary.total, 1)
  assert.equal(summary.failed, 1)
  assert.equal(summary.items[0].failed, true)

  // Reverse direction: a later distinct bare-verb failure must NOT mutate an earlier succeeded call.
  const distinct = buildToolSummary({ activities: ['▸ Read src/a.js', '▸ Read — failed'], running: false })
  assert.equal(distinct.total, 2)
  assert.equal(distinct.failed, 1)
  assert.deepEqual(distinct.items.map(i => i.failed), [false, true])

  // Nameless orphaned tool-result (truncated paired tool/call after pagination) counts as generic tool.
  const orphanRecords = collectTurnToolCalls([
    { root: { kind: 'tool-result', callId: 'orphan-1', name: '', call: null, isError: true } },
    { root: { kind: 'tool-result', callId: 'orphan-2', name: '', call: null, isError: false } },
  ])
  assert.deepEqual(orphanRecords.map(r => r.name), ['tool', 'tool'])
  const orphanSummary = buildToolSummary({ tools: orphanRecords, running: false })
  assert.equal(orphanSummary.total, 2)
  assert.equal(orphanSummary.failed, 1)
  assert.deepEqual(orphanSummary.items.map(i => i.labelKey), ['Using a tool', 'Using a tool'])
})

test('slash-namespaced and mixed-case ACP card/event/cua tools are excluded from summary', () => {
  const excludedLines = [
    '▸ dsbot/ask_user(questions: q)',
    '▸ dsbot/show_view(title: chart)',
    '▸ dsbot/message_bot(to: helper)',
    '▸ srv/cua_click(x: 10)',
    '▸ Ask_User(questions: q)',
    '▸ Show_View(title: chart)',
    '▸ Message_Bot(to: helper)',
  ]
  for (const name of ['dsbot/ask_user', 'dsbot/message_bot', 'Ask_User', 'Show_View']) {
    assert.equal(isToolSummaryExcluded(name), true, name)
  }
  const summary = buildToolSummary({
    tools: [
      tool({ callId: 'c1', name: 'Ask_User' }),
      tool({ callId: 'c2', name: 'dsbot/show_view' }),
      tool({ callId: 'c3', name: 'read_file' }),
    ],
    activities: [...excludedLines, '▸ Read src/real.js'],
    running: false,
  })
  assert.equal(summary.total, 2)
  assert.deepEqual(summary.items.map(i => i.labelKey), ['Opening a file', 'Opening a file'])
})

test('multiline failed CLI activity, read-only blocked lines, path/verb tokens, and prototype tool names classify safely', () => {
  // 1. Direct multiline input keeps trailing ` — failed` before taking first line and folds in place.
  const multi = buildToolSummary({
    activities: ['▸ Run git commit -m "a\nb"', '▸ Run git commit -m "a\nb" — failed'],
    running: false,
  })
  assert.equal(multi.total, 1)
  assert.equal(multi.failed, 1)
  assert.equal(multi.items[0].labelKey, 'Running shell commands')
  assert.equal(sanitizeToolSummaryActivity('▸ Run echo one\necho two — failed')?.failed, true)

  // 2. Read-only blocked lines classify by inner action as failed and fold against a prior matching start line.
  const blockedPaired = buildToolSummary({
    activities: ['▸ Run `rm -rf tmp`', '▸ Blocked in read-only mode: Run `rm -rf tmp`'],
    running: false,
  })
  assert.equal(blockedPaired.total, 1)
  assert.equal(blockedPaired.failed, 1)
  assert.equal(blockedPaired.items[0].labelKey, 'Running shell commands')
  const blockedAlone = sanitizeToolSummaryActivity('▸ Blocked in read-only mode: Edit src/a.js')
  assert.equal(blockedAlone?.failed, true)
  assert.equal(blockedAlone?.labelKey, 'Writing changes')

  // 3. Verb-prefixed or file-path tokens ending in excluded names are NOT dropped.
  const paths = buildToolSummary({
    activities: ['▸ Read:src/remember', '▸ edit:tools/forget', '▸ src/client/show_view', '▸ src/remember'],
    running: false,
  })
  assert.equal(paths.total, 4)
  assert.deepEqual(paths.items.map(i => i.labelKey), ['Opening a file', 'Writing changes', 'Using a tool', 'Using a tool'])

  // 4. Native tool names colliding with Object.prototype properties never yield functions/objects.
  const proto = buildToolSummary({
    tools: ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'mcp__srv__constructor']
      .map((name, i) => tool({ callId: `p${i}`, name })),
    running: false,
  })
  assert.equal(proto.total, 5)
  for (const item of proto.items) {
    assert.equal(typeof item.labelKey, 'string')
    assert.equal(item.labelKey, 'Using a tool')
    assert.equal(typeof item.label, 'string')
  }
})