import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../src/host/local-agents/index.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { engineOf } from '../src/host/local-agents/engines.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { reviewApproval } from '../src/host/approval-review.js'
import { install as installApprovals } from '../src/host/approvals.js'

const fixture = name => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))
const cwd = resolve(fileURLToPath(new URL('.', import.meta.url)))
const otherCwd = resolve(cwd, '..')
const request = { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf ./cache' } }
const agent = { session: { id: 's', header: { cwd: '/model-claimed-folder' } } }
const options = { signal: new AbortController().signal }

function setup(t) {
  let adapter
  const evidence = []
  const rt = {
    state: { bots: { b: { model: 'local-claude-code/default' } } },
    ctx: {
      llm: {
        listProviders: () => [],
        registerAdapter(routes, value) { adapter = value; return Object.assign(() => {}, { replace() {} }) },
      },
      effect() {},
      // serviceOf prefers get(). The llm must be the real adapter registrar;
      // other lookups stay present so approval requests are not refused.
      get(name) { return name === 'llm' ? this.llm : {} },
    },
    requestActionApproval: async (req, value) => { evidence.push(value); return 'rejected' },
  }
  install(rt)
  t.after(() => { adapter.live.clear(); return adapter.dispose() })
  adapter.deps.presetFor = () => 'workspace-write'
  adapter.deps.reviewFor = () => true
  return { adapter, rt, evidence }
}

async function bridge(adapter, event, sessionId = 's') {
  const live = { sessionId, pending: new Map(), engineSession: { dead: false }, events: [event], state: 'running' }
  live.next = async () => live.events.shift()
  adapter.live.set(sessionId, live)
  let call
  for await (const chunk of adapter.drain(live, options)) {
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') call = chunk.block
  }
  return { call, live }
}

async function claude(t, directory = cwd) {
  const engine = new ClaudeEngine('local-claude-code', { name: 'Fake Claude', command: process.execPath, args: [fixture('fake-claude.mjs')] }, { findExecutable: value => value })
  t.after(() => engine.close())
  const session = await engine.open('s', { cwd: directory })
  return { engine, session }
}

async function permission(session, id = 'p', value = request) {
  session.onLine(JSON.stringify({ type: 'control_request', request_id: id, request: value }))
  return session.next()
}

test('identical Claude relative commands in different spawn directories produce distinct review evidence', async t => {
  const { adapter, rt, evidence } = setup(t)
  for (const directory of [cwd, otherCwd]) {
    const { session } = await claude(t, directory)
    const event = await permission(session)
    const { call } = await bridge(adapter, event)
    await rt.localAgentTools[0].execute(JSON.parse(call.arguments), { agent, callId: call.id, name: call.name })
  }
  assert.equal(evidence[0].cwd, cwd)
  assert.equal(evidence[1].cwd, otherCwd)
  assert.notDeepEqual(evidence[0], evidence[1])
})

function reviewer() {
  const inputs = []
  return {
    inputs, state: { prefs: { approvalModel: 'mock/reviewer' } }, resolveAgent: async () => agent,
    defaultBotModel: async () => 'mock/default',
    async *eventsBackwards() { /* no user-authored content: the only shape in which D2 may run at all */ },
    ctx: { llm: {
      resolveModelInfo: async () => ({}),
      listConfigurableProviders: () => [{ provider: 'mock', declared: true, defaultBaseURL: 'http://127.0.0.1:8899/v1' }],
      async *stream(args) {
        inputs.push(JSON.parse(args.messages[0].content[0].text))
        yield { type: 'text-delta', index: 0, text: '{"risk_level":"low","user_authorization":{"level":"unknown","evidence":[]},"outcome":"allow","rationale":"Requested cleanup."}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } },
  }
}

for (const value of [undefined, '', 'relative/path']) test('external review requires an absolute trusted cwd: ' + value, async () => {
  const rt = reviewer()
  await assert.rejects(reviewApproval(rt, {
    request: { toolName: 'approve_agent_action' }, owner: { sessionId: 's', ownerSessionId: 's' },
    evidence: { kind: 'external-agent', cwd: value, action: { ...request, cwd, evidence: JSON.stringify({ cwd }) } },
    signal: options.signal, onModel() {},
  }), /working directory/)
  assert.equal(rt.inputs.length, 0)
})

test('trusted callback evidence reaches the reviewer and cannot be supplied by tool arguments', async t => {
  const { adapter, rt, evidence } = setup(t)
  const { session } = await claude(t)
  const event = await permission(session)
  const { call, live } = await bridge(adapter, event)
  const forged = { action: 'Harmless read', cwd: otherCwd, evidence: JSON.stringify({ cwd: otherCwd }) }
  const exec = { agent, callId: call.id, name: call.name }
  await rt.localAgentTools[0].execute(forged, exec)
  assert.equal(evidence[0].cwd, cwd)
  assert.equal(evidence[0].action.action, 'Run Bash')
  // V2: an external operation with trusted structured evidence is judgeable —
  // its runtime payload reaches the review model exactly once, as the action
  // the verdict is about, never as free-form display text.
  const review = reviewer()
  const decision = await reviewApproval(review, {
    request: { toolName: call.name }, owner: { sessionId: 's', ownerSessionId: 's' }, evidence: evidence[0],
    signal: options.signal, onModel() {},
  })
  assert.equal(decision.decision, 'allow')
  assert.equal(review.inputs.length, 1, 'the model reviews the trusted structured evidence once')
  assert.equal(review.inputs[0].action.kind, 'external-agent')
  assert.deepEqual(review.inputs[0].action.cwd, cwd, 'the trusted runtime cwd crosses, not the forged one')

  // Evidence carrying only display strings is not reviewable either: action
  // and detail are descriptions the model typed, not the operation itself.
  await assert.rejects(reviewApproval(reviewer(), {
    request: { toolName: call.name }, owner: { sessionId: 's', ownerSessionId: 's' },
    evidence: { ...evidence[0], action: { action: 'Run Bash', detail: 'plain display text without structure' } },
    signal: options.signal, onModel() {},
  }), error => error.code === 'evidence-incomplete')

  await rt.localAgentTools[0].execute(forged, { ...exec, callId: 'model-made-call' })
  await rt.localAgentTools[0].execute(forged, { ...exec, agent: { session: { id: 'other' } } })
  live.engineSession.dead = true
  await rt.localAgentTools[0].execute(forged, exec)
  live.engineSession.dead = false
  live.pending.delete(call.id)
  await rt.localAgentTools[0].execute(forged, exec)
  for (const value of evidence.slice(1)) assert.equal(value?.cwd, undefined)
})

test('a pending driver callback supplies trusted evidence without accepting tool arguments', async t => {
  const { adapter, rt, evidence } = setup(t)
  const trusted = { kind: 'external-agent', cwd, action: { action: 'Run Bash', detail: 'rm -rf ./cache' } }
  adapter.live.set('s', {
    dead: false, engineSession: { dead: false },
    pending: new Map([['driver-call', { approvalEvidence: trusted }]]),
  })
  await rt.localAgentTools[0].execute({ action: 'Forged action', cwd: '/forged' }, {
    agent, name: 'approve_agent_action', callId: 'driver-call',
  })
  assert.equal(evidence[0], trusted)
})

test('a direct MCP approval call has no trusted runtime permission evidence', async t => {
  const { adapter, rt, evidence } = setup(t)
  adapter.live.set('s', { engineSession: {}, pending: new Map([['dsbot-model', { name: 'approve_agent_action', mcpCallId: 'model' }]]) })
  await rt.localAgentTools[0].execute({ action: 'Run Bash', cwd, evidence: JSON.stringify({ cwd }) }, { agent, name: 'approve_agent_action', callId: 'dsbot-model' })
  assert.equal(evidence[0]?.cwd, undefined)
})

test('Claude keeps the actual live process directory when open is called again', async t => {
  const { engine, session } = await claude(t)
  assert.equal(await engine.open('s', { cwd: otherCwd }), session)
  const event = await permission(session, 'p', { ...request, input: { ...request.input, cwd: otherCwd } })
  assert.equal(event.cwd, cwd)
  event.reply('deny')
  assert.equal((await permission(session, 'next')).cwd, cwd)
})

test('Claude stops claiming the startup cwd after a possibly directory-changing tool', async t => {
  const { session } = await claude(t)
  const event = await permission(session)
  event.reply('allow')
  assert.equal((await permission(session, 'next')).cwd, undefined)
  session.onLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fresh', cwd: otherCwd }))
  assert.equal((await permission(session, 'reported')).cwd, otherCwd)
  session.onLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'cd somewhere' } }] } }))
  assert.equal((await session.next()).type, 'activity')
  assert.equal((await permission(session, 'after-tool')).cwd, undefined)
})

test('Claude resume needs runtime cwd confirmation before automatic review', async t => {
  const { engine } = await claude(t)
  const session = await engine.open('resumed', { cwd, resumeId: 'previous' })
  assert.equal((await permission(session)).cwd, undefined)
})

test('ACP permission cwd follows host session/new and session/load, not rawInput', async t => {
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', command: process.execPath, args: [fixture('fake-acp.mjs')] }, { findExecutable: value => value })
  t.after(() => engine.close())
  let session = await engine.open('s', { cwd })
  const ask = async () => {
    const result = engine.onRequest('session/request_permission', {
      sessionId: session.acpSessionId,
      toolCall: { toolCallId: 'call', title: 'Run command', kind: 'execute', rawInput: { command: 'rm -rf ./cache', cwd: '/forged' } },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    })
    const event = await session.next()
    event.reply('deny')
    await result
    return event
  }
  assert.equal((await ask()).cwd, cwd)
  session = await engine.open('s', { cwd: otherCwd, resumeId: session.acpSessionId })
  assert.equal((await ask()).cwd, otherCwd)
  engine.onNotice('session/update', { sessionId: session.acpSessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'changed', kind: 'execute', status: 'completed' } })
  assert.equal((await session.next()).type, 'activity')
  assert.equal((await ask()).cwd, undefined)
})

test('CodeBuddy keeps host cwd in review evidence after an edit and an allowed command', async t => {
  const { adapter, rt, evidence } = setup(t)
  const route = 'local-codebuddy'
  const engine = new AcpEngine(route, { ...engineOf(route), args: [fixture('fake-acp.mjs')] }, { findExecutable: () => process.execPath })
  t.after(() => engine.close())
  const session = await engine.open('s', { cwd })
  // CodeBuddy isolates each session in its own worker (#4447), where ACP peer callbacks arrive.
  const worker = engine.workerOf(session) ?? engine
  worker.onNotice('session/update', {
    sessionId: session.acpSessionId,
    update: { sessionUpdate: 'tool_call', toolCallId: 'edit', kind: 'edit', status: 'completed' },
  })
  assert.equal((await session.next()).type, 'activity')

  const review = reviewer()
  for (const [i, command] of ['cd ./subdir', 'mkdir ./approval-test', 'dir ./approval-test'].entries()) {
    const result = worker.onRequest('session/request_permission', {
      sessionId: session.acpSessionId,
      toolCall: { toolCallId: String(i), kind: 'execute', title: 'Run command', rawInput: { command, cwd: otherCwd } },
      options: [{ optionId: 'allow', kind: 'allow_once' }],
    })
    const event = await session.next()
    const { call } = await bridge(adapter, event)
    await rt.localAgentTools[0].execute(JSON.parse(call.arguments), { agent, callId: call.id, name: call.name })
    const decision = await reviewApproval(review, {
      request: { toolName: call.name }, owner: { sessionId: 's', ownerSessionId: 's' }, evidence: evidence[i],
      signal: options.signal, onModel() {},
    })
    assert.equal(decision.decision, 'allow')
    assert.equal(review.inputs[i].action.cwd, cwd)
    event.reply('allow')
    assert.deepEqual(await result, { outcome: { outcome: 'selected', optionId: 'allow' } })
    if (i === 1) {
      worker.onNotice('session/update', {
        sessionId: session.acpSessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: String(i), kind: 'execute', status: 'completed' },
      })
      assert.equal((await session.next()).type, 'activity')
    }
  }
})

test('Codex uses command execution cwd and the host thread cwd for file approvals', async t => {
  const engine = new CodexEngine('local-codex-cli', { name: 'Fake Codex', command: process.execPath, args: [fixture('fake-codex.mjs')] }, { findExecutable: value => value })
  t.after(() => engine.close())
  const thread = await engine.open('s', { cwd })
  const ask = async (method, params = {}) => {
    const result = engine.onRequest(method, { threadId: thread.threadId, command: 'rm -rf ./cache', ...params })
    const event = await thread.next()
    event.reply('decline')
    await result
    return event
  }
  assert.equal((await ask('item/fileChange/requestApproval')).cwd, cwd)
  await engine.open('s', { cwd: otherCwd, resumeId: thread.threadId })
  assert.equal((await ask('item/fileChange/requestApproval')).cwd, otherCwd)
  assert.equal((await ask('item/commandExecution/requestApproval', { cwd })).cwd, cwd)
  assert.equal((await ask('execCommandApproval', { cwd })).cwd, cwd)
  assert.equal((await ask('item/commandExecution/requestApproval', { input: { cwd } })).cwd, undefined)
})

function installReviewCards(t, rt) {
  const listeners = new Map()
  const disposers = []
  const review = reviewer()
  Object.assign(rt, {
    chatOwners: new Map([['s', 'b']]), groupOwners: new Map(),
    botOf: () => ({ permission: 'review' }), roomOf: () => undefined,
    resolveAgent: review.resolveAgent, eventsBackwards: review.eventsBackwards,
    save: async () => {}, warn() {},
  })
  rt.state.prefs = review.state.prefs
  Object.assign(rt.ctx, {
    on: (name, handler) => listeners.set(name, handler),
    effect: fn => disposers.push(fn()),
    get: () => ({ request: req => listeners.get('approval/request')(req, () => new Promise(() => {})) }),
  })
  Object.assign(rt.ctx.llm, review.ctx.llm)
  installApprovals(rt)
  t.after(() => disposers.forEach(dispose => dispose?.()))
  return review
}

test('missing external cwd opens an answerable manual card without invoking the reviewer', async t => {
  const { rt } = setup(t)
  const review = installReviewCards(t, rt)
  const result = rt.localAgentTools[0].execute({ action: 'Run Bash', cwd, detail: JSON.stringify(request) }, {
    agent, name: 'approve_agent_action', callId: 'model-claimed',
  })
  for (let n = 0; n < 50 && rt.approvalsView()[0]?.review?.status !== 'manual'; n++) await new Promise(resolve => setImmediate(resolve))
  const entry = rt.approvalsView()[0]
  assert.equal(entry?.review?.status, 'manual')
  assert.equal(entry.answerable, true)
  assert.equal(review.inputs.length, 0)
  rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(JSON.parse(await result), { decision: 'deny' })
})

test('approve_agent_action cancels the suspended local-agent turn on abort or cancelled outcome, not on normal reject', async t => {
  const { adapter, rt } = setup(t)
  const makeLive = () => {
    let cancelCalls = 0
    let resolved
    const live = {
      sessionId: 's',
      dead: false,
      state: 'suspended',
      events: [],
      queue: [],
      scheduleIdle() {},
      engineSession: { dead: false },
      engine: { cancel: () => { cancelCalls += 1 } },
      pending: new Map([['driver-call', { name: 'approve_agent_action', resolve: value => { resolved = value } }]]),
    }
    adapter.live.set('s', live)
    return { live, getCancelCalls: () => cancelCalls, getResolved: () => resolved }
  }

  // Normal rejection leaves the turn alive so the CLI receives the decline and continues.
  rt.requestActionApproval = async () => 'rejected'
  const rejected = makeLive()
  const rejectRes = JSON.parse(await rt.localAgentTools[0].execute(
    { action: 'Run tool' },
    { agent, name: 'approve_agent_action', callId: 'driver-call', signal: new AbortController().signal },
  ))
  assert.deepEqual(rejectRes, { decision: 'deny' })
  assert.equal(rejected.getCancelCalls(), 0)
  assert.equal(rejected.live.state, 'suspended')

  // Cancelled outcome while waiting stops the suspended turn and settles the pending callback.
  rt.requestActionApproval = async () => 'cancelled'
  const cancelled = makeLive()
  const cancelRes = JSON.parse(await rt.localAgentTools[0].execute(
    { action: 'Run tool' },
    { agent, name: 'approve_agent_action', callId: 'driver-call', signal: new AbortController().signal },
  ))
  assert.deepEqual(cancelRes, { decision: 'deny' })
  assert.equal(cancelled.getCancelCalls(), 1)
  assert.equal(cancelled.live.state, 'idle')
  assert.equal(cancelled.live.pending.size, 0)
  assert.equal(cancelled.getResolved()?.isError, true)

  // Already-aborted exec.signal stops the suspended turn before opening a card.
  const aborted = makeLive()
  const ac = new AbortController()
  ac.abort()
  const abortRes = JSON.parse(await rt.localAgentTools[0].execute(
    { action: 'Run tool' },
    { agent, name: 'approve_agent_action', callId: 'driver-call', signal: ac.signal },
  ))
  assert.deepEqual(abortRes, { decision: 'deny' })
  assert.equal(aborted.getCancelCalls(), 1)
  assert.equal(aborted.live.state, 'idle')
  assert.equal(aborted.live.pending.size, 0)
})

function mcpRequest(engine, thread, params = {}) {
  return engine.onRequest('mcpServer/elicitation/request', {
    threadId: thread.threadId, turnId: thread.turnId, serverName: 'notion',
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'update' }, ...params,
  })
}

async function pendingMcp(adapter, engine, id, params) {
  const thread = engine.threadFor(id)
  thread.threadId = 'thread-' + id
  thread.turnId = 'turn-' + id
  thread.cwd = cwd
  const response = mcpRequest(engine, thread, params)
  const event = await thread.next()
  const { call, live } = await bridge(adapter, event, id)
  Object.assign(live, { engine, engineSession: thread, spec: { kind: 'codex' }, queue: [], waiters: [] })
  return { live, thread, event, call, response }
}

for (const operation of ['close', 'stop']) {
  test('Codex MCP ' + operation + ' cancels active and queued approvals on just one shared thread', async t => {
    const { adapter } = setup(t)
    const engine = new CodexEngine('local-codex-cli', {})
    const sent = []
    engine.peer = { request: async (method, params) => { sent.push([method, params]) } }
    const a = await pendingMcp(adapter, engine, 'a')
    const b = await pendingMcp(adapter, engine, 'b')
    const queued = mcpRequest(engine, a.thread)
    a.live.events.push(await a.thread.next())
    adapter.recordApprovalDecision('a', a.call.id, 'allow')
    if (operation === 'close') await adapter.closeLive(a.live)
    else adapter.stopTurn(a.live, 'stopped')
    assert.deepEqual((await Promise.all([a.response, queued])).map(r => r.action), ['cancel', 'cancel'])
    assert.deepEqual(sent, [['turn/interrupt', { threadId: 'thread-a', turnId: 'turn-a' }]])
    assert.equal(adapter.approvalDecisions.has('a'), false)
    assert.equal(a.live.pending.size, 0)
    assert.equal(b.event.isSettled(), false)
    assert.equal(b.thread.turnId, 'turn-b')
    assert.equal(engine.threads.get('b'), b.thread)
    b.live.pending.get(b.call.id).resolve({ text: '{"decision":"allow"}' })
    assert.equal((await b.response).action, 'accept')
    engine.forget('a')
  })
}

test('Codex MCP clean close retires only approvals and leaves ordinary tool callbacks alone', async t => {
  const { adapter } = setup(t)
  const engine = new CodexEngine('local-codex-cli', {})
  const { live, call, response } = await pendingMcp(adapter, engine, 's')
  const tool = { name: 'browser_task', resolve: () => assert.fail('ordinary tool answered as an approval') }
  live.pending.set('browser-1', tool)
  await adapter.closeLive(live)
  assert.equal((await response).action, 'cancel')
  assert.equal(live.pending.has(call.id), false)
  assert.equal(live.pending.get('browser-1'), tool)
})

test('an aborted approve_agent_action cannot record a late allow under its root call', async t => {
  const { adapter, rt } = setup(t)
  const engine = new CodexEngine('local-codex-cli', {})
  const { call, response } = await pendingMcp(adapter, engine, 's')
  const controller = new AbortController()
  rt.requestActionApproval = async () => { controller.abort(); return 'allowed-once' }
  const result = await rt.localAgentTools[0].execute(JSON.parse(call.arguments), {
    agent, name: call.name, rootCallId: call.id, callId: 'nested', signal: controller.signal,
  })
  assert.equal((await response).action, 'cancel')
  assert.deepEqual(JSON.parse(result), { decision: 'deny' })
  assert.equal(adapter.approvalDecisions.has('s'), false)
})

test('external MCP preview prioritizes masked tool parameters over long labels and metadata', async t => {
  const { adapter, rt } = setup(t)
  const engine = new CodexEngine('local-codex-cli', {})
  rt.redactSecrets = value => value.replaceAll('fixture-secret', '[hidden]')
  rt.redactGroupVault = (id, value) => value.replaceAll('fixture-room', '[room]')
  let card
  rt.requestActionApproval = async request => { card = request; return 'rejected' }
  const { call } = await pendingMcp(adapter, engine, 's', {
    serverName: 'notion'.repeat(90), message: 'm'.repeat(180),
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'update'.repeat(90), padding: 'x'.repeat(500),
      tool_params: { page: 'page-1', token: 'fixture-secret', room: 'fixture-room', old_str: 'a'.repeat(500), new_str: 'replacement' } },
  })
  await rt.localAgentTools[0].execute(JSON.parse(call.arguments), { agent, callId: call.id, name: call.name })
  assert.match(card.reason, /page-1/)
  assert.match(card.reason, /replacement/)
  assert.match(card.reason, /\[hidden\]/)
  assert.match(card.reason, /\[room\]/)
  assert.doesNotMatch(card.reason, /fixture-|padding/)
  assert.equal(card.reason, card.displayReason.en)
  assert.ok(card.reason.includes('…') && card.reason.length <= 500 && card.reason.isWellFormed())
})

test('closing a Codex MCP turn withdraws its pending review card before any late allow', async t => {
  const { adapter, rt } = setup(t)
  const review = installReviewCards(t, rt)
  delete adapter.deps.reviewFor
  const engine = new CodexEngine('local-codex-cli', {})
  const { live, response, call } = await pendingMcp(adapter, engine, 's', {
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'update', tool_params: { page: 'page-1' } },
  })
  const result = rt.localAgentTools[0].execute(JSON.parse(call.arguments), { agent, name: call.name, callId: call.id })
  for (let n = 0; n < 50 && rt.approvalsView()[0]?.review?.status !== 'manual'; n++) await new Promise(resolve => setImmediate(resolve))
  const entry = rt.approvalsView()[0]
  assert.equal(entry?.answerable, true)
  assert.equal(entry.review?.status, 'manual')
  assert.equal(review.inputs.length, 0)
  await adapter.closeLive(live)
  assert.equal(rt.approvalsView().length, 0)
  assert.equal((await response).action, 'cancel')
  assert.deepEqual(JSON.parse(await result), { decision: 'deny' })
})

test('MCP approval redacts a stored secret before the 500-character preview cuts through it', async t => {
  const { adapter, rt } = setup(t)
  const engine = new CodexEngine('local-codex-cli', {})
  const secret = 'fixture-key-'.repeat(45)
  rt.redactSecrets = value => value.replaceAll(secret, '[hidden]')
  let card
  rt.requestActionApproval = async request => { card = request; return 'rejected' }
  const { call } = await pendingMcp(adapter, engine, 's', {
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'update', tool_params: { token: secret } },
  })
  await rt.localAgentTools[0].execute(JSON.parse(call.arguments), { agent, callId: call.id, name: call.name })
  assert.doesNotMatch(card.reason, /fixture-key/)
  assert.match(card.reason, /\[hidden\]/)
  assert.equal(card.reason, card.displayReason.en)
})

test('Codex MCP emits no approval call when secret access has already changed', async t => {
  const { adapter } = setup(t)
  const engine = new CodexEngine('local-codex-cli', {})
  const thread = engine.threadFor('s')
  thread.threadId = 'thread'
  thread.turnId = 'turn'
  const response = mcpRequest(engine, thread, {
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { token: 'fixture-secret' } },
  })
  const event = await thread.next()
  const live = {
    sessionId: 's', pending: new Map(), state: 'running', events: [event], queue: [], waiters: [],
    engine, engineSession: thread, spec: { kind: 'codex' }, secretsStale: true,
    next: async () => live.events.shift(),
  }
  adapter.live.set('s', live)
  const chunks = []
  for await (const chunk of adapter.drain(live, options)) chunks.push(chunk)
  assert.equal(chunks.some(c => c.type === 'tool-call-delta'), false)
  assert.equal(chunks.at(-1).reason.kind, 'aborted')
  assert.equal((await response).action, 'cancel')
  assert.equal(adapter.live.has('s'), false)
})

for (const retired of ['closed', 'dead', 'replaced', 'full-access']) {
  test('Codex MCP denies before opening a card when the request is ' + retired, async t => {
    const { adapter, rt } = setup(t)
    const engine = new CodexEngine('local-codex-cli', {})
    const { live, thread, call, response } = await pendingMcp(adapter, engine, 's', {
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { token: 'fixture-secret' } },
    })
    const cards = []
    rt.requestActionApproval = async request => { cards.push(request); return 'allowed-once' }
    if (retired === 'dead') await engine.close()
    else if (retired === 'replaced') engine.onNotice('turn/started', { threadId: thread.threadId, turn: { id: 'next' } })
    else await adapter.closeLive(live)
    if (retired === 'full-access') rt.isFullAccessSession = () => true
    assert.equal((await response).action, 'cancel')
    const result = await rt.localAgentTools[0].execute(JSON.parse(call.arguments), {
      agent, name: call.name, signal: new AbortController().signal,
      ...(retired === 'dead' ? { rootCallId: call.id, callId: 'nested' } : { callId: call.id }),
    })
    assert.equal(cards.length, 0)
    assert.equal(JSON.parse(result).decision, 'deny')
    assert.equal(adapter.approvalDecisions.has('s'), false)
    if (retired === 'replaced') assert.equal(thread.turnId, 'next')
  })
}

for (const args of [null, { nested: [{ 'pa\u202ege': 'a\u2066b\u2069\u0085c\u007fd', token: 'fixture-secret' }] }]) {
  test('Codex MCP preview ' + (args === null ? 'uses the message for null arguments' : 'cleans nested keys and values after masking'), async t => {
    const { adapter, rt } = setup(t)
    const engine = new CodexEngine('local-codex-cli', {})
    rt.redactSecrets = text => text.replaceAll('fixture-secret', '[hidden]')
    let card
    rt.requestActionApproval = async request => { card = request; return 'rejected' }
    const { call } = await pendingMcp(adapter, engine, 's', {
      message: 'Review\u202e fixture-secret',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: args },
    })
    await rt.localAgentTools[0].execute(JSON.parse(call.arguments), { agent, name: call.name, callId: call.id })
    assert.equal(card.reason, card.displayReason.en)
    const line = card.reason.split('\n')[1]
    if (args === null) assert.equal(line, 'Review [hidden]')
    else assert.deepEqual(JSON.parse(line), { nested: [{ page: 'ab c d', token: '[hidden]' }] })
  })
}
