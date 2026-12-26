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
import { fakeApproval, fakeContext } from './fake-ctx.js'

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

// #3735 review: a cancelled, aborted or stopped approval is not the user pressing Deny, and not
// the "no approval channel" case either. The adapter gets the reason from approve_agent_action
// (structured in the result, and recorded in-process because under PTC the text is a rendering).
test('an approval cancelled, aborted or unavailable is not reported as a user denial (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => adapter.dispose())
  const replyOf = async (sessionId, result) => {
    const first = await oneTurn(adapter, sessionId, 'Write')
    assert.equal(first.calls[0]?.name, 'approve_agent_action')
    return replyTo((await collect(adapter.stream(options(sessionId, [
      user('m1', ask('Write')),
      toolResult('m2', first.calls[0].id, result),
    ])))).text)
  }

  const cancelled = await replyOf('ww-reason-c', JSON.stringify({ decision: 'deny', reason: 'cancelled' }))
  assert.equal(cancelled.behavior, 'deny')
  assert.match(cancelled.message, /cancelled before the user answered/)
  assert.ok(!cancelled.message.includes(DENIED), 'a cancelled approval is not a user denial')
  assert.ok(!/No approval channel/.test(cancelled.message), 'nor is it a missing channel')

  const aborted = await replyOf('ww-reason-a', JSON.stringify({ decision: 'deny', reason: 'aborted' }))
  assert.match(aborted.message, /cancelled before the user answered/, 'an aborted request is cancelled too')

  const unavailable = await replyOf('ww-reason-u', JSON.stringify({ decision: 'deny', reason: 'unavailable' }))
  assert.match(unavailable.message, /No approval channel/, 'unavailable is the no-channel case')
  assert.ok(!unavailable.message.includes(DENIED))

  // Under PTC the tool text is a rendering, so the recorded decision and reason decide.
  const recordedAdapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => recordedAdapter.dispose())
  const askedRecorded = await oneTurn(recordedAdapter, 'ww-ptc', 'Write')
  recordedAdapter.recordApprovalDecision('ww-ptc', askedRecorded.calls[0].id, 'deny', 'cancelled')
  const ptc = replyTo((await collect(recordedAdapter.stream(options('ww-ptc', [
    user('m1', ask('Write')),
    toolResult('m2', askedRecorded.calls[0].id, 'rendered output of approve_agent_action'),
  ])))).text)
  assert.match(ptc.message, /cancelled before the user answered/, 'the in-process record carries the reason')
  assert.ok(!ptc.message.includes(DENIED))
})

// #3735 review: stopping the turn while an approval card waits is not "no approval channel".
test('stopping the turn resolves a waiting approval with the stopped reason (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'workspace-write' })
  t.after(() => adapter.dispose())
  const first = await oneTurn(adapter, 'ww-stop', 'Write')
  assert.equal(first.calls[0]?.name, 'approve_agent_action')
  const live = adapter.live.get('ww-stop')
  const session = live.engineSession
  const written = []
  const write = session.write.bind(session)
  session.write = (message) => { written.push(message); return write(message) }
  // A permission prompt still queued in the live event list is answered too, not left to the
  // engine's default user-denial wording.
  const queued = []
  live.events.push({ type: 'permission', reply: (option, refusal) => queued.push({ option, refusal }) })
  adapter.stopTurn(live, 'the turn was stopped')
  assert.equal(queued.length, 1, 'the queued permission event is answered')
  assert.equal(queued[0].option, null)
  assert.match(queued[0].refusal?.message ?? '', /turn was stopped before the user answered/)
  const control = written.find(message => message?.type === 'control_response')?.response?.response
  assert.equal(control?.behavior, 'deny')
  assert.match(control.message, /turn was stopped before the user answered/)
  assert.ok(!control.message.includes(DENIED), 'stopping the turn is not a user denial')
  assert.ok(!/No approval channel/.test(control.message), 'nor is it a missing channel')
})

// #3735 review: the read-only refusal may come from a room's or a Session's preset, not only a
// Bot's own, so the wording must not assume a Bot or point the user at Bot settings.
test('the read-only refusal does not assume the preset belongs to a Bot (#3700)', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  const reply = replyTo((await oneTurn(adapter, 'ro-neutral', 'Write')).text)
  assert.equal(reply.behavior, 'deny')
  assert.match(reply.message, /read-only permission preset/)
  assert.match(reply.message, /Session|room/)
  assert.doesNotMatch(reply.message, /\bBot\b/, 'a room or Session preset has no Bot to point at')
})

// #3735 review: approve_agent_action must tell the adapter which outcome it got instead of
// returning a bare deny for a cancelled, unavailable or aborted approval.
test('approve_agent_action reports why it denied (#3700)', async (t) => {
  const run = async (outcome, exec = {}) => {
    const ctx = fakeContext({ services: { approval: fakeApproval(outcome) } })
    t.after(() => ctx.dispose())
    const rt = {
      ctx,
      state: { bots: {}, localAgents: { custom: [], sessions: {} } },
      teamTools: [],
      warn() {},
      save: async () => {},
    }
    installLocalAgents(rt)
    const approve = rt.localAgentTools.find(entry => entry.name === 'approve_agent_action')
    const execArgs = { name: 'approve_agent_action', agent: { session: { id: 's1' } }, callId: 'c1', ...exec }
    return JSON.parse(await approve.execute({ action: 'Run Bash' }, execArgs))
  }
  assert.deepEqual(await run('cancelled'), { decision: 'deny', reason: 'cancelled' })
  assert.deepEqual(await run('unavailable'), { decision: 'deny', reason: 'unavailable' })
  assert.deepEqual(await run('rejected'), { decision: 'deny', reason: 'denied' })
  assert.deepEqual(await run('allowed-once'), { decision: 'allow' })
  const aborted = new AbortController()
  aborted.abort()
  assert.deepEqual(await run('allowed-once', { signal: aborted.signal }), { decision: 'deny', reason: 'aborted' })
})
