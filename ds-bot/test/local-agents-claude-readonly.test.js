// #3700: a Bot on a local Claude Code CLI with the read-only preset could not
// reach the user at all — ask_user and show_view were refused as changes, and
// every refusal, including a preset's own, read as "The user denied this action."
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

const CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
const DENIED = 'The user denied this action.'

// The tools this Session is granted, as the adapter's toolsFor would list them.
const TEAM = ['ask_user', 'show_view']

function makeAdapter({ preset = 'workspace-write', granted = TEAM } = {}) {
  return new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => new ClaudeEngine(route, { ...spec, command: process.execPath, args: [CLAUDE] }, { findExecutable: path => path }),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => preset,
    reviewFor: () => false,
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-cwd-')),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => granted.map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } })),
  })
}

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const toolResult = (id, callId, text, isError = false) => ({ id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId } })
const options = (sessionId, messages) => ({ provider: 'local-claude-code', model: 'default', sessionId, messages, tools: [{ name: 'message_bot' }], signal: AbortSignal.timeout(60_000) })

// `perm-tool:<name>` in the fixture asks permission for exactly that tool, so a
// case can drive any tool through the CLI's can_use_tool request.
const ask = tool => `perm-tool:${tool}`

async function collect(stream) {
  const out = { text: '', calls: [] }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
  }
  return out
}

const oneTurn = (adapter, sessionId, tool) => collect(adapter.stream(options(sessionId, [user('m1', ask(tool))])))

// The CLI echoes the control_response it received; the fixture prints it as `perm:<json>`.
const replyTo = (text) => JSON.parse(text.replace(/^perm:/, ''))

test('read-only lets DS Bot own MCP tools through without an approval card (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  for (const tool of ['mcp__dsbot__ask_user', 'mcp__dsbot__show_view']) {
    const out = await oneTurn(adapter, `ro-${tool}`, tool)
    assert.equal(out.calls.length, 0, `${tool} must not raise an approval card in read-only`)
    assert.deepEqual(replyTo(out.text), { behavior: 'allow', updatedInput: { prompt: 'which one?' } }, `${tool} must reach the user`)
  }
})

test('workspace-write treats DS Bot own MCP tools the same way, as codex and ACP already do (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => adapter.dispose())
  const out = await oneTurn(adapter, 'ww-team', 'mcp__dsbot__ask_user')
  assert.equal(out.calls.length, 0, 'the launch flag already approves DS Bot own server')
  assert.equal(replyTo(out.text).behavior, 'allow')
})

test('a foreign MCP server is not swept in by the team prefix (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => adapter.dispose())
  const out = await oneTurn(adapter, 'ww-foreign', 'mcp__github__create_issue')
  assert.equal(out.calls[0]?.name, 'approve_agent_action')
})

// Claude builds an MCP tool name as `mcp__<server>__<tool>`, so a server called
// `dsbot_` or `dsbot__evil` produces a name that a prefix test would accept.
test('a look-alike MCP server name is not taken for DS Bot own (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  for (const tool of ['mcp__dsbot___run', 'mcp__dsbot__evil__run']) {
    const out = await oneTurn(adapter, `lookalike-${tool}`, tool)
    assert.equal(out.calls.length, 0, `${tool} must not reach an approval card under read-only`)
    const reply = replyTo(out.text)
    assert.equal(reply.behavior, 'deny', `${tool} is another server's tool, not DS Bot's`)
    assert.match(reply.message, /read-only permission preset/)
    assert.ok(!reply.message.includes(DENIED))
  }
})

test('a team tool this Session was not granted still asks, it is not allowed silently (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'workspace-write', granted: ['ask_user'] })
  t.after(() => adapter.dispose())
  const ungranted = await oneTurn(adapter, 'ungranted', 'mcp__dsbot__show_view')
  assert.equal(ungranted.calls[0]?.name, 'approve_agent_action', 'show_view was not in toolsFor')
  const granted = await oneTurn(adapter, 'granted', 'mcp__dsbot__ask_user')
  assert.equal(granted.calls.length, 0, 'ask_user was in toolsFor')
  assert.equal(replyTo(granted.text).behavior, 'allow')
})

test('read-only refuses a foreign MCP tool with the preset reason, not a user denial (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  const out = await oneTurn(adapter, 'ro-foreign', 'mcp__github__create_issue')
  assert.equal(out.calls.length, 0)
  const reply = replyTo(out.text)
  assert.equal(reply.behavior, 'deny')
  assert.match(reply.message, /read-only permission preset/)
  assert.ok(!reply.message.includes(DENIED))
})

test('read-only refuses a write and says the preset did it, not the user (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  const out = await oneTurn(adapter, 'ro-write', 'Write')
  assert.equal(out.calls.length, 0)
  const reply = replyTo(out.text)
  assert.equal(reply.behavior, 'deny')
  assert.match(reply.message, /read-only permission preset/)
  assert.ok(!reply.message.includes(DENIED), 'a preset refusal must not read as a user denial')
})

test('read-only still refuses ExitPlanMode, because leaving plan mode hands the CLI back its own rules (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  const out = await oneTurn(adapter, 'ro-exitplan', 'ExitPlanMode')
  const reply = replyTo(out.text)
  assert.equal(reply.behavior, 'deny', 'ExitPlanMode must not be allowed under read-only')
  assert.match(reply.message, /read-only permission preset/)
  assert.ok(!reply.message.includes(DENIED), 'the refusal must say why, not blame the user')
})

test('an approval channel that never answers is not reported as a user denial (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => adapter.dispose())
  const first = await oneTurn(adapter, 'ww-channel', 'Write')
  assert.equal(first.calls[0]?.name, 'approve_agent_action')
  const second = await collect(adapter.stream(options('ww-channel', [
    user('m1', ask('Write')),
    toolResult('m2', first.calls[0].id, 'approval channel closed', true),
  ])))
  const reply = replyTo(second.text)
  assert.equal(reply.behavior, 'deny')
  assert.match(reply.message, /No approval channel/)
  assert.ok(!reply.message.includes(DENIED), 'nobody refused, so the agent must not hear a refusal')
})

test('a real denial keeps the required message string (#1539, #3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => adapter.dispose())
  const first = await oneTurn(adapter, 'ww-deny', 'Write')
  assert.equal(first.calls[0]?.name, 'approve_agent_action')
  const second = await collect(adapter.stream(options('ww-deny', [
    user('m1', ask('Write')),
    toolResult('m2', first.calls[0].id, JSON.stringify({ decision: 'deny' })),
  ])))
  assert.equal(second.text, `perm:{"behavior":"deny","message":"${DENIED}"}`)
})

test('with no approval service the agent hears "no approval channel", not a refusal (#3700)', async (t) => {
  // The tool body fails, so the adapter sees an errored result instead of a
  // refusal it would have to report as the user's decision.
  const ctx = fakeContext()
  const rt = {
    ctx,
    state: { bots: {}, localAgents: { custom: [{ id: 'x', name: 'X', command: process.execPath, args: [] }], sessions: {} } },
    teamTools: [],
    warn() {},
    save: async () => {},
  }
  installLocalAgents(rt)
  t.after(() => ctx.dispose())
  const approve = rt.localAgentTools.find(entry => entry.name === 'approve_agent_action')
  assert.ok(approve !== undefined, 'the approval tool is registered for a local-agent Session')
  await assert.rejects(() => approve.execute({ action: 'Run Bash' }, { name: 'approve_agent_action' }))

  const adapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => adapter.dispose())
  const asked = await oneTurn(adapter, 'no-approval', 'Write')
  assert.equal(asked.calls[0]?.name, 'approve_agent_action')
  const out = await collect(adapter.stream(options('no-approval', [
    user('m1', ask('Write')),
    toolResult('m2', asked.calls[0].id, 'Error: approvals are not available here', true),
  ])))
  const reply = replyTo(out.text)
  assert.equal(reply.behavior, 'deny')
  assert.match(reply.message, /No approval channel/)
  assert.ok(!reply.message.includes(DENIED), 'no approver is not a refusal by the user')
})

test('the three refusals carry three different messages (#3700)', async (t) => {
  const readOnly = makeAdapter({ preset: 'read-only' })
  t.after(() => readOnly.dispose())
  const presetRefusal = replyTo((await oneTurn(readOnly, 'm-preset', 'Write')).text).message

  const writable = makeAdapter({ preset: 'workspace-write' })
  t.after(() => writable.dispose())
  const asked = await oneTurn(writable, 'm-others', 'Write')
  const channel = replyTo((await collect(writable.stream(options('m-others', [
    user('m1', ask('Write')),
    toolResult('m2', asked.calls[0].id, 'approval channel closed', true),
  ])))).text).message
  const denial = replyTo((await collect(writable.stream(options('m-denied', [
    user('m1', ask('Write')),
    toolResult('m2', (await oneTurn(writable, 'm-denied', 'Write')).calls[0].id, JSON.stringify({ decision: 'deny' })),
  ])))).text).message

  assert.equal(new Set([presetRefusal, channel, denial]).size, 3, 'each refusal must say what actually happened')
  assert.equal(denial, DENIED)
})
