import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { output } from '../src/host/tools.js'

const FAKE_ASK_ACP_SOURCE = `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const recordAt = process.argv.indexOf('--record')
const recordPath = recordAt === -1 ? undefined : process.argv[recordAt + 1]
const record = (method, params) => {
  if (recordPath !== undefined) appendFileSync(recordPath, JSON.stringify({ method, params }) + '\\n')
}
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })

let nextSess = 0
const sessions = new Map()

async function mcpCall(server, name, args) {
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + server.token }
  const post = body => fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) })
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-ask', version: '1' } } })
  const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
  const text = await res.text()
  const line = text.split('\\n').map(r => r.trim()).find(r => r.startsWith('data: ') && r.includes('"result"'))
  if (!line) throw new Error('No MCP result in response: ' + text)
  return JSON.parse(line.slice(6)).result
}

const lines = createInterface({ input: process.stdin })
lines.on('line', async (raw) => {
  const trimmed = raw.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  const { id, method, params } = msg
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true }, loadSession: false },
      agentInfo: { name: 'fake-ask', version: '1.0.0' },
    })
    return
  }
  if (method === 'session/new') {
    const sessionId = 'ask-sess-' + (++nextSess)
    const server = (params?.mcpServers ?? []).find(s => s.name === 'dsbot')
    const mcp = server ? { url: server.url, token: (server.headers ?? []).find(h => h.name === 'Authorization')?.value?.replace('Bearer ', '') } : undefined
    sessions.set(sessionId, { mcp })
    reply(id, { sessionId })
    return
  }
  if (method === 'session/cancel') {
    const s = sessions.get(params?.sessionId)
    if (s?.pendingPrompt !== undefined) {
      const pid = s.pendingPrompt
      delete s.pendingPrompt
      reply(pid, { stopReason: 'cancelled' })
    }
    return
  }
  if (method === 'session/close') {
    sessions.delete(params?.sessionId)
    if (id !== undefined) reply(id, {})
    return
  }
  if (method === 'session/prompt') {
    record('session/prompt', params)
    const sessionId = params.sessionId
    const s = sessions.get(sessionId)
    const text = (params.prompt ?? []).map(b => b.text ?? '').join('\\n')
    const finish = (out) => {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: out } })
      reply(id, { stopReason: 'end_turn' })
    }
    if (text.includes('call-ask-back')) {
      s.pendingPrompt = id
      const expectMatch = text.match(/expect:([A-Za-z0-9_-]+)/)
      const expected = expectMatch ? expectMatch[1] : 'staging-only'
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Calling ask_back.' } })
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't-ask', title: 'mcp dsbot ask_back', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
      try {
        const result = await mcpCall(s.mcp, 'ask_back', { question: 'Which env?' })
        if (s.pendingPrompt === id) delete s.pendingPrompt
        const body = (result.content ?? []).map(b => b.text ?? '').join('')
        if (body.includes('Update —') && body.includes(expected)) {
          finish('FOLDED_OK: ' + body)
        } else {
          finish('PLACEHOLDER_RESULT: ' + body)
        }
      } catch (err) {
        if (s.pendingPrompt === id) delete s.pendingPrompt
        finish('TOOL_ERROR: ' + err.message)
      }
      return
    }
    finish('DONE: ' + text.slice(0, 120))
    return
  }
  if (id !== undefined) reply(id, {})
})
`

const textOf = content => (Array.isArray(content) ? content.map(b => b.text ?? '').join('\n') : String(content ?? ''))

function allTexts(agent) {
  return agent.session.deriveMessages()
    .filter(m => m.role === 'assistant')
    .flatMap(m => (Array.isArray(m.content) ? m.content : []))
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n')
}

async function waitFor(fn, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await delay(15)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitForIdle(agentCtx, agent) {
  for (let i = 0; i < 6; i += 1) {
    await agent.whenIdle()
    await delay(10)
    if (agent.status === 'idle' && agent.inbox.nextStep.length === 0 && agent.inbox.nextTurn.length === 0) {
      await delay(20)
      if (agent.status === 'idle' && agent.inbox.nextStep.length === 0 && agent.inbox.nextTurn.length === 0) return
    }
  }
  await agent.whenIdle()
}

function teamSeed({ rooms = {} } = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Assistant', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
    },
    rooms,
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

function makeFakeAgentMap() {
  const agents = new Map()
  const get = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      const nextStep = []
      const nextTurn = []
      const keep = (kind, list) => (message) => {
        calls.push([kind, message])
        list.push(message)
      }
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        calls,
        status: 'idle',
        followup: keep('followup', nextTurn),
        steer: keep('steer', nextStep),
        inject: (message) => { calls.push(['inject', message]) },
        cancel: (cause) => { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep,
          nextTurn,
          remove(id) {
            for (const list of [nextStep, nextTurn]) {
              const at = list.findIndex(m => m.id === id)
              if (at !== -1) { list.splice(at, 1); return true }
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  return { map: agents, get }
}

function makeHostCtx(agentLookup) {
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentLookup(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentLookup(id).session },
  })
  ctx.get = key => (key === 'agents' ? { get: agentLookup } : undefined)
  return ctx
}

function emitHost(ctx, agentLookup, id, type, data) {
  const ag = agentLookup(id)
  if (type === 'turn/start' && ag.calls) ag.status = 'running'
  if (type === 'turn/end' && ag.calls) ag.status = 'idle'
  if (type === 'user/message' && ag.calls) ag.session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
  if (type === 'assistant/message' && ag.calls) ag.session.deriveMessages().push({ ...data.message, role: 'assistant' })
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id }, { type, seq: Date.now(), data })
  }
}

async function runAcpAskBackFoldScenario(t, { ptc = false, expectedToken = 'staging-only' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), ptc ? 'dsb-ask-ptc-' : 'dsb-ask-direct-'))
  const home = join(dir, 'host-home')
  const fixturePath = join(dir, 'fake-ask-acp.mjs')
  const recordPath = join(dir, 'acp-calls.jsonl')
  writeFileSync(fixturePath, FAKE_ASK_ACP_SOURCE)
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(teamSeed()))

  let agentCtx
  let adapter
  let hostCtx
  let hostRt
  t.after(async () => {
    try { await adapter?.dispose?.() } finally {
      try { await agentCtx?.fiber?.dispose?.() } finally {
        try { await hostCtx?.dispose?.() } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
        }
      }
    }
  })

  agentCtx = new Context()
  if (ptc) {
    const [
      { default: FsLocal },
      { default: SubprocessLocal },
      { default: SandboxLocal },
      { default: SandboxPolicy },
      { default: NodePtcRuntime },
    ] = await Promise.all([
      import('@deepseek-ai/dsh-fs-local'),
      import('@deepseek-ai/dsh-subprocess-local'),
      import('@deepseek-ai/dsh-sandbox-local'),
      import('@deepseek-ai/dsh-sandbox-policy'),
      import('@deepseek-ai/dsh-ptc-runtime-node'),
    ])
    await mountAgentLoopTestDependencies(agentCtx, { tools: { mode: 'ptc' } })
    await agentCtx.plugin(FsLocal)
    await agentCtx.plugin(SubprocessLocal)
    await agentCtx.plugin(SandboxLocal)
    await agentCtx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
    await agentCtx.plugin(NodePtcRuntime, { executionMode: 'per-call', timeoutMs: 30_000 })
    provideWorkingDirectoryFixture(agentCtx, dir)
  } else {
    await mountAgentLoopTestDependencies(agentCtx)
  }

  const fakeAgents = makeFakeAgentMap()
  let workerAgent
  const agentLookup = id => (id === 'b' ? workerAgent : fakeAgents.get(id))

  hostCtx = makeHostCtx(agentLookup)
  hostRt = createRuntime(hostCtx, { home })
  const origCap = hostRt.localAgentCapability
  hostRt.localAgentCapability = id => (id === 'b'
    ? { isLocalAgent: true, supportsSteer: false, serialPerSession: true, exclusiveWorkspace: false }
    : origCap?.(id))

  const records = {}
  const askSchema = {
    name: 'ask_back',
    description: 'Ask the calling Bot a blocking question',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        work_id: { type: 'string' },
      },
      required: ['question'],
    },
  }
  adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, ctx: agentCtx },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [fixturePath, '--record', recordPath] },
      { findExecutable: path => path },
    ),
    record: sid => records[sid],
    saveRecord: (sid, rec) => { records[sid] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    ...(ptc ? { ptcRuntime: () => agentCtx.get('ptcRuntime') } : {}),
    toolsFor: () => [askSchema],
  })
  agentCtx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(agentCtx)

  const askExecutions = []
  const realAskBack = hostRt.teamTools.find(d => d.name === 'ask_back')
  const origAskExecute = realAskBack.execute
  realAskBack.execute = async function (args, exec) {
    askExecutions.push({ callId: exec.callId, rootCallId: exec.rootCallId })
    return origAskExecute.call(this, args, exec)
  }
  const realAnswerWork = hostRt.teamTools.find(d => d.name === 'answer_work')
  const realDelegateWork = hostRt.teamTools.find(d => d.name === 'delegate_work')

  agentCtx.tools.register({
    ...askSchema,
    output,
    async execute(args, exec) {
      return realAskBack.execute(args, { ...exec, agent: workerAgent })
    },
  })

  workerAgent = await agentCtx.agentLoop.create(SessionId('b'), { provider: 'local-acp-fake', model: 'default' })

  // Mirror real session/event lifecycle from worker ReactLoopAgent into host runtime.
  agentCtx.on('session/event', (session, event) => {
    if (String(session.id) !== 'b') return
    emitHost(hostCtx, agentLookup, 'b', event.type, event.data)
  })

  // Delegate #W1 from Chief ('a') to Writer ('b').
  await realDelegateWork.execute({ to: 'Writer', goal: `call-ask-back expect:${expectedToken}`, deliver_to: 'me' }, { agent: fakeAgents.get('a') })

  await waitFor(() => askExecutions.length === 1, 5_000, 'worker ask_back execution')
  await waitForIdle(agentCtx, workerAgent)
  await waitFor(() => fakeAgents.get('a').calls.some(([k, m]) => k === 'followup' && m?.source?.role === 'ask_back'), 10_000, 'caller receiving ask_back')

  const askMsg = fakeAgents.get('a').calls.find(([k, m]) => k === 'followup' && m?.source?.role === 'ask_back')[1]
  assert.equal(askMsg.source.callId, undefined, 'ask_back delivered to caller must not carry worker tool callId')
  assert.equal(askMsg.source.rootCallId, undefined, 'ask_back delivered to caller must not carry worker tool rootCallId')

  const [{ callId: innerCallId, rootCallId }] = askExecutions
  const workId = askMsg.source.askWork
  const openWaits = hostRt.coordDb.listWaits({ workId, kind: 'ask', status: 'open' })
  assert.equal(openWaits.length, 1)
  const openCall = hostRt.coordDb.listCalls({ childWorkId: workId, status: 'open', limit: 1 })[0]
  assert.equal(openWaits[0].meta?.callId, openCall?.callId, 'coordination delegation callId in waits.meta_json must stay intact')

  // Caller answers #W1 via real answer_work tool.
  emitHost(hostCtx, agentLookup, 'a', 'turn/start', { turn: 1 })
  emitHost(hostCtx, agentLookup, 'a', 'user/message', { content: askMsg.content, source: askMsg.source })
  const answered = await realAnswerWork.execute({ answer: `Use ${expectedToken}.` }, { agent: fakeAgents.get('a') })
  assert.match(answered, /Answered Writer/)
  emitHost(hostCtx, agentLookup, 'a', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '[PASS]' }] } })
  emitHost(hostCtx, agentLookup, 'a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await waitForIdle(agentCtx, workerAgent)
  await waitFor(() => /FOLDED_OK:|PLACEHOLDER_RESULT:|TOOL_ERROR:/.test(allTexts(workerAgent)), 10_000, 'worker finishing ask_back')

  const recordedPrompts = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(c => c.method === 'session/prompt')
  const workerText = allTexts(workerAgent)
  const live = adapter.live.get('b')

  return {
    innerCallId,
    rootCallId,
    workerText,
    recordedPrompts,
    liveQueueLen: live?.queue?.length ?? 0,
    openWaitMeta: openWaits[0].meta,
    openCallId: openCall?.callId,
    answerInbox: hostRt.coordDb.listInbox(workId).filter(m => m.kind === 'answer'),
  }
}

test('direct ACP ask_back -> answer_work folds real answer into suspended bridged call without live.queue stall', async (t) => {
  const res = await runAcpAskBackFoldScenario(t, { ptc: false, expectedToken: 'staging-only' })
  assert.doesNotMatch(res.workerText, /PLACEHOLDER_RESULT:/, 'answer_work must fold instead of leaving ask_back placeholder')
  assert.match(res.workerText, /FOLDED_OK:[\s\S]*staging-only/)
  assert.equal(res.liveQueueLen, 0, 'folded answer must not remain stalled in live.queue')
  assert.equal(res.recordedPrompts.length, 1, 'folded answer must resolve inside the single open session/prompt')
  assert.equal(res.openWaitMeta?.askCallId, res.innerCallId)
  assert.equal(res.openWaitMeta?.askRootCallId, undefined)
  assert.equal(res.answerInbox.at(-1)?.payload?.role, 'answer')
  assert.equal(res.answerInbox.at(-1)?.payload?.callId, res.innerCallId)
  assert.equal(res.answerInbox.at(-1)?.payload?.rootCallId, undefined)
})

test('PTC run_code ACP ask_back -> answer_work folds by outer rootCallId into suspended run_code call', async (t) => {
  const res = await runAcpAskBackFoldScenario(t, { ptc: true, expectedToken: 'prod-readonly' })
  assert.match(res.innerCallId, /:ptc:1$/, `expected PTC sub-call id, got ${res.innerCallId}`)
  assert.ok(typeof res.rootCallId === 'string' && res.rootCallId !== '' && !res.rootCallId.includes(':ptc:'))
  assert.ok(res.innerCallId.startsWith(`${res.rootCallId}:`))
  assert.doesNotMatch(res.workerText, /PLACEHOLDER_RESULT:/)
  assert.match(res.workerText, /FOLDED_OK:[\s\S]*prod-readonly/)
  assert.equal(res.liveQueueLen, 0)
  assert.equal(res.recordedPrompts.length, 1)
  assert.equal(res.openWaitMeta?.askCallId, res.innerCallId)
  assert.equal(res.openWaitMeta?.askRootCallId, res.rootCallId)
  assert.equal(res.openWaitMeta?.callId, res.openCallId, 'coordination delegation callId must not be overwritten')
  assert.equal(res.answerInbox.at(-1)?.payload?.callId, res.innerCallId)
  assert.equal(res.answerInbox.at(-1)?.payload?.rootCallId, res.rootCallId)
})

test('ask_back callId/rootCallId persists across reload, clears per wait on re-ask/cancel, and propagates on target_terminal', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ask-reload-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(teamSeed()))
  let ctx1
  let ctx2
  t.after(async () => {
    try { await ctx2?.dispose?.() } finally {
      try { await ctx1?.dispose?.() } finally {
        rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
      }
    }
  })

  // Boot #1: delegate #W1 and call ask_back #1 with PTC callId + rootCallId.
  const agents1 = makeFakeAgentMap()
  ctx1 = makeHostCtx(agents1.get)
  const rt1 = createRuntime(ctx1, { home })
  const tool1 = (name, args, sid, exec = {}) => rt1.teamTools.find(d => d.name === name).execute(args, { agent: { id: sid }, ...exec })
  await tool1('delegate_work', { to: 'Writer', goal: 'Audit logs', deliver_to: 'me' }, 'a')
  const req = agents1.get('b').calls[0][1]
  emitHost(ctx1, agents1.get, 'b', 'turn/start', { turn: 1 })
  emitHost(ctx1, agents1.get, 'b', 'user/message', { content: req.content, source: req.source })
  await tool1('ask_back', { question: 'Q1?' }, 'b', { callId: 'ptc-1:ptc:1', rootCallId: 'ptc-1' })
  emitHost(ctx1, agents1.get, 'b', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })

  const workId = req.source.work
  const openCall1 = rt1.coordDb.listCalls({ childWorkId: workId, status: 'open', limit: 1 })[0]
  const wait1Before = rt1.coordDb.listWaits({ workId, kind: 'ask', status: 'open' })[0]
  assert.equal(wait1Before.meta?.callId, openCall1.callId, 'coordination callId stays untouched')
  assert.equal(wait1Before.meta?.askCallId, 'ptc-1:ptc:1')
  assert.equal(wait1Before.meta?.askRootCallId, 'ptc-1')

  // Simulate restart / reload.
  await ctx1.dispose()
  ctx1 = undefined

  const agents2 = makeFakeAgentMap()
  ctx2 = makeHostCtx(agents2.get)
  const rt2 = createRuntime(ctx2, { home })
  const tool2 = (name, args, sid, exec = {}) => rt2.teamTools.find(d => d.name === name).execute(args, { agent: { id: sid }, ...exec })

  const findWait = (db, wId, waitId) => db.listWaits({ workId: wId, kind: 'ask' }).find(w => w.waitId === waitId)
  // Answer #1 after reload -> preserves ptc-1:ptc:1 + ptc-1.
  await tool2('answer_work', { work_id: workId, answer: 'A1' }, 'a')
  const answers1 = rt2.coordDb.listInbox(workId).filter(m => m.kind === 'answer')
  assert.equal(answers1.length, 1)
  assert.equal(answers1[0].payload?.role, 'answer')
  assert.equal(answers1[0].payload?.callId, 'ptc-1:ptc:1')
  assert.equal(answers1[0].payload?.rootCallId, 'ptc-1')
  assert.equal(findWait(rt2.coordDb, workId, wait1Before.waitId)?.status, 'resolved')

  // ask_back #2 (direct, no rootCallId) -> must NOT leak ptc-1.
  await tool2('ask_back', { work_id: workId, question: 'Q2?' }, 'b', { callId: 'direct-ask-2' })
  await tool2('answer_work', { work_id: workId, answer: 'A2' }, 'a')
  const answers2 = rt2.coordDb.listInbox(workId).filter(m => m.kind === 'answer')
  assert.equal(answers2.length, 2)
  assert.equal(answers2[1].payload?.callId, 'direct-ask-2')
  assert.equal(answers2[1].payload?.rootCallId, undefined, 'wait #1 rootCallId must not leak into wait #2')

  // ask_back #3 -> target work stops before answering -> settleWork targetTerminal carries callId/rootCallId + role.
  const asked3 = await tool2('ask_back', { work_id: workId, question: 'Q3?' }, 'b', { callId: 'ask-stop-3:ptc:1', rootCallId: 'ask-stop-3' })
  assert.match(asked3, /Sent your question/)
  const wait3 = rt2.coordDb.listWaits({ workId, kind: 'ask', status: 'open' })[0]
  const targetWorkId = wait3.targetWorkId
  rt2.coordDb.stopWork(targetWorkId, { reason: 'caller stopped' })
  assert.equal(findWait(rt2.coordDb, workId, wait3.waitId)?.status, 'cancelled')
  const answers3 = rt2.coordDb.listInbox(workId).filter(m => m.kind === 'answer')
  assert.equal(answers3.length, 3)
  assert.equal(answers3[2].payload?.targetTerminal, true)
  assert.equal(answers3[2].payload?.role, 'answer')
  assert.equal(answers3[2].payload?.callId, 'ask-stop-3:ptc:1')
  assert.equal(answers3[2].payload?.rootCallId, 'ask-stop-3')

  // Stale recovery path (reconcileRuntimeInvariants / sweepStarvedWaitingWorks) also propagates askCallId/askRootCallId.
  const staleTarget = rt2.coordDb.createWork({ botId: 'a', kind: 'task', title: 'stale-caller' }).work
  rt2.coordDb.stopWork(staleTarget.workId, { reason: 'ended earlier' })
  const staleWait = rt2.coordDb.addWait({
    workId,
    kind: 'ask',
    targetId: 'ask_stale_rec_1',
    targetWorkId: staleTarget.workId,
    required: true,
    meta: { askCallId: 'ask-stale-1:ptc:2', askRootCallId: 'ask-stale-1' },
  }).wait
  rt2.coordDb.reconcileRuntimeInvariants({ reason: 'test_stale_ask' })
  assert.equal(findWait(rt2.coordDb, workId, staleWait.waitId)?.status, 'cancelled')
  const answers4 = rt2.coordDb.listInbox(workId).filter(m => m.kind === 'answer')
  assert.equal(answers4.length, 4)
  assert.equal(answers4[3].payload?.targetTerminal, true)
  assert.equal(answers4[3].payload?.role, 'answer')
  assert.equal(answers4[3].payload?.callId, 'ask-stale-1:ptc:2')
  assert.equal(answers4[3].payload?.rootCallId, 'ask-stale-1')

  // Cancel worker work while open ask wait exists -> closes wait cleanly.
  const fg2 = rt2.coordDb.createWork({ botId: 'a', kind: 'task', title: 'caller2' }).work
  const child2 = rt2.coordDb.createWork({ botId: 'b', kind: 'task', title: 'child2', parentWorkId: fg2.workId }).work
  rt2.coordDb.createCall({ parentWorkId: fg2.workId, childWorkId: child2.workId, callerBotId: 'a', calleeBotId: 'b' })
  const asked5 = rt2.askBackWork(child2.workId, 'Q5?', { meta: { askCallId: 'ask-cancel-5' } })
  rt2.cancelWork(child2.workId, { reason: 'no longer needed', by: 'a' })
  assert.equal(findWait(rt2.coordDb, child2.workId, asked5.wait.waitId)?.status, 'cancelled')
})

test('group delegation wakeRoomClarification forwards callId/rootCallId on answer only', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ask-group-'))
  const room = { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} }
  writeFileSync(join(home, 'state.json'), JSON.stringify(teamSeed({ rooms: { r1: room } })))
  const agents = makeFakeAgentMap()
  const ctx = makeHostCtx(agents.get)
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })
  const tool = (name, args, sid, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sid }, ...exec })

  // Start group round and delegate from ga to gb.
  const { workId } = rt.openRoomCall(rt.roomOf('r1'), 'a', [rt.botOf('b')]).children[0].work
  emitHost(ctx, agents.get, 'gb', 'turn/start', { turn: 1 })
  await tool('ask_back', { work_id: workId, question: 'Which branch?' }, 'gb', { callId: 'grp-ptc:ptc:1', rootCallId: 'grp-ptc' })
  emitHost(ctx, agents.get, 'gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })

  await waitFor(() => agents.get('ga').inbox.nextTurn.length === 1, 5_000, 'group caller receiving ask_back')
  const askMsg = agents.get('ga').inbox.nextTurn.shift()
  assert.equal(askMsg.source.role, 'ask_back')
  assert.equal(askMsg.source.callId, undefined, 'ask_back delivered to group caller must not carry worker callId')
  assert.equal(askMsg.source.rootCallId, undefined, 'ask_back delivered to group caller must not carry worker rootCallId')

  // Caller answers in group -> wakeRoomClarification forwards callId and rootCallId into rt.deliver.
  emitHost(ctx, agents.get, 'ga', 'turn/start', { turn: 1 })
  emitHost(ctx, agents.get, 'ga', 'user/message', { content: askMsg.content, source: askMsg.source })
  await tool('answer_work', { work_id: workId, answer: 'Check dev.' }, 'ga')
  emitHost(ctx, agents.get, 'ga', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await waitFor(() => agents.get('gb').inbox.nextTurn.length === 1, 5_000, 'group worker receiving answer')
  const answerMsg = agents.get('gb').inbox.nextTurn[0]
  assert.equal(answerMsg.source.role, 'answer')
  assert.equal(answerMsg.source.callId, 'grp-ptc:ptc:1')
  assert.equal(answerMsg.source.rootCallId, 'grp-ptc')
})

test('mixed coordination redelivery prioritizes ask_back answer_work receipt ahead of earlier plain note', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ask-mixed-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(teamSeed()))
  const agents = makeFakeAgentMap()
  const ctx = makeHostCtx(agents.get)
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })
  await rt.load()

  // Create delegated work and ask_back with askCallId.
  const callerWork = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'a' }).work
  const workerWork = rt.coordDb.createWork({ botId: 'b', kind: 'task', originKind: 'bot', title: 'worker', parentWorkId: callerWork.workId, sessionId: 'b' }).work
  rt.coordDb.createCall({ parentWorkId: callerWork.workId, childWorkId: workerWork.workId, callerBotId: 'a', calleeBotId: 'b' })
  // Queue a plain note/message ahead of the answer receipt (seq 1).
  rt.coordDb.receiveMessage({
    workId: workerWork.workId,
    kind: 'request',
    bodyPreview: 'Earlier plain follow-up',
    payload: { text: 'Earlier plain follow-up', renderedText: 'Earlier plain follow-up' },
    wake: false,
  })
  // Worker asks back (with askCallId) and parks waiting.
  rt.askBackWork(workerWork.workId, 'Need confirmation?', { meta: { askCallId: 'ask-mixed-1' } })
  rt.coordDb.parkWaiting(workerWork.workId)
  // Caller answers -> answer row is seq 2 with role:'answer' + callId:'ask-mixed-1'.
  const ans = rt.answerWork(workerWork.workId, 'Go ahead', { senderBotId: 'a', senderAddress: 'foreground:a' })
  assert.equal(ans.status, 'answered')
  const ansRow = rt.coordDb.listInbox(workerWork.workId).find(m => m.kind === 'answer')
  assert.equal(ansRow.payload?.callId, 'ask-mixed-1')

  await rt.kickScheduler({ botId: 'b', workId: workerWork.workId })
  const workerCalls = agents.get('b').calls.filter(([k]) => k === 'followup')
  assert.equal(workerCalls.length, 1, `card receipt answer must dispatch first as a singleton turn (status=${rt.coordDb.getWork(workerWork.workId)?.status} woke=${ans.workWoken} calls=${JSON.stringify(agents.get('b').calls.map(([k]) => k))} ready=${JSON.stringify(rt.coordDb.listReady?.())})`)
  const receiptMsg = workerCalls[0][1]
  assert.equal(receiptMsg.source.role, 'answer')
  assert.equal(receiptMsg.source.callId, 'ask-mixed-1')
  assert.equal(receiptMsg.source.coordExactSeq, ansRow.seq)
  assert.match(textOf(receiptMsg.content), /Go ahead/)
  assert.doesNotMatch(textOf(receiptMsg.content), /Earlier plain follow-up/)
})

test('legacy/missing/mismatched callId never folds onto an unrelated ask_back call', async (t) => {
  // Part A: legacy wait row lacking askCallId produces undefined callId/rootCallId on answer & targetTerminal.
  const home = mkdtempSync(join(tmpdir(), 'dsb-ask-legacy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(teamSeed()))
  const agents = makeFakeAgentMap()
  const hostCtx = makeHostCtx(agents.get)
  const hostRt = createRuntime(hostCtx, { home })

  // Part B: LocalAgentAdapter rejects missing and mismatched callId against a live ask_back call.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ask-mismatch-'))
  const fixturePath = join(dir, 'fake-ask-acp.mjs')
  writeFileSync(fixturePath, FAKE_ASK_ACP_SOURCE)
  let agentCtx
  let adapter
  t.after(async () => {
    try { await adapter?.dispose?.() } finally {
      try { await agentCtx?.fiber?.dispose?.() } finally {
        try { await hostCtx.dispose() } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
          rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
        }
      }
    }
  })

  const callerWork = hostRt.coordDb.createWork({ botId: 'a', kind: 'task', title: 'caller' }).work
  const workerWork = hostRt.coordDb.createWork({ botId: 'b', kind: 'task', title: 'worker', parentWorkId: callerWork.workId, sessionId: 'b' }).work
  hostRt.coordDb.createCall({ parentWorkId: callerWork.workId, childWorkId: workerWork.workId, callerBotId: 'a', calleeBotId: 'b' })
  // Legacy ask wait without askCallId in meta.
  hostRt.askBackWork(workerWork.workId, 'Legacy Q1?')
  hostRt.answerWork(workerWork.workId, 'Legacy A1', { senderBotId: 'a', senderAddress: 'foreground:a' })
  const legacyAnswer = hostRt.coordDb.listInbox(workerWork.workId).find(m => m.kind === 'answer')
  assert.equal(legacyAnswer.payload?.callId, undefined)
  assert.equal(legacyAnswer.payload?.rootCallId, undefined)
  // Legacy targetTerminal without askCallId keeps payload shape unchanged.
  hostRt.askBackWork(workerWork.workId, 'Legacy Q2?')
  hostRt.coordDb.stopWork(callerWork.workId, { reason: 'stopped' })
  const legacyTerm = hostRt.coordDb.listInbox(workerWork.workId).filter(m => m.kind === 'answer')[1]
  assert.equal(legacyTerm.payload?.targetTerminal, true)
  assert.equal(legacyTerm.payload?.role, undefined)
  assert.equal(legacyTerm.payload?.callId, undefined)
  assert.equal(legacyTerm.payload?.rootCallId, undefined)

  // LocalAgentAdapter mismatch check: answer without callId or with stale callId must never fold.
  agentCtx = new Context()
  await mountAgentLoopTestDependencies(agentCtx)
  adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, ctx: agentCtx },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [fixturePath] },
      { findExecutable: path => path },
    ),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [{ name: 'ask_back', description: 'ask back', parameters: { type: 'object', properties: {} } }],
  })
  agentCtx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(agentCtx)
  agentCtx.tools.register({
    name: 'ask_back',
    description: 'ask back',
    parameters: { type: 'object', properties: { question: { type: 'string' } } },
    output,
    async execute(_args, exec) {
      exec.concludeTurn()
      return 'Sent your question. Your turn is paused.'
    },
  })
  const agent = await agentCtx.agentLoop.create(SessionId('s-mismatch'), { provider: 'local-acp-fake', model: 'default' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'call-ask-back expect:WRONG' }], source: { kind: 'user' } }))
  await waitForIdle(agentCtx, agent)

  // Deliver a mismatched stale callId answer: it must NOT fold into the active ask_back call.
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Use WRONG.' }],
    source: { kind: 'bot', role: 'answer', callId: 'stale-ask-call-999' },
  }))
  await waitForIdle(agentCtx, agent)
  const out = allTexts(agent)
  assert.doesNotMatch(out, /FOLDED_OK:/, 'mismatched callId must never fold into a newer ask_back call')
  assert.match(out, /PLACEHOLDER_RESULT:/, 'unmatched answer leaves placeholder intact')

  // Same check for legacy answer with no callId at all.
  const agent2 = await agentCtx.agentLoop.create(SessionId('s-missing'), { provider: 'local-acp-fake', model: 'default' })
  agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'call-ask-back expect:WRONG' }], source: { kind: 'user' } }))
  await waitForIdle(agentCtx, agent2)
  agent2.followup(createUserMessage({
    content: [{ type: 'text', text: 'Use WRONG.' }],
    source: { kind: 'bot', role: 'answer' },
  }))
  await waitForIdle(agentCtx, agent2)
  const out2 = allTexts(agent2)
  assert.doesNotMatch(out2, /FOLDED_OK:/, 'callId-less answer must never fold into an unrelated ask_back call')
  assert.match(out2, /PLACEHOLDER_RESULT:/)
})

test('deferred handback via entry.later preserves answer callId/rootCallId through turns and delivery', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ask-later-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(teamSeed()))
  const agents = makeFakeAgentMap()
  const ctx = makeHostCtx(agents.get)
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })
  await rt.load()

  const deliverArgs = []
  const origDeliver = rt.deliver
  rt.deliver = (...args) => {
    deliverArgs.push(args[0])
    return origDeliver(...args)
  }

  // Session 'b' starts turn 1 working on work-cur.
  emitHost(ctx, agents.get, 'b', 'turn/start', { turn: 1 })
  emitHost(ctx, agents.get, 'b', 'user/message', {
    content: [{ type: 'text', text: 'Current work prompt' }],
    source: { kind: 'bot', role: 'reply', exchangeId: 'ex-current-work', work: 'work-cur', senderSessionId: 'a', senderName: 'Chief' },
  })

  // Two cross-work answer receipts land while turn 1 is busy and are deferred into entry.later.
  emitHost(ctx, agents.get, 'b', 'user/message', {
    content: [{ type: 'text', text: 'Deferred PTC answer text' }],
    source: {
      kind: 'bot', form: 'relay', role: 'answer', exchangeId: 'ex-def-ptc', work: 'work-other-a',
      callId: 'call-inner-ptc-1', rootCallId: 'call-outer-root-1', senderSessionId: 'a', senderName: 'Chief',
    },
  })
  emitHost(ctx, agents.get, 'b', 'user/message', {
    content: [{ type: 'text', text: 'Deferred malformed answer text' }],
    source: {
      kind: 'bot', form: 'relay', role: 'answer', exchangeId: 'ex-def-invalid', work: 'work-other-b',
      callId: '', rootCallId: 'orphan-root-id', senderSessionId: 'a', senderName: 'Chief',
    },
  })
  emitHost(ctx, agents.get, 'b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await waitFor(
    () => deliverArgs.filter(c => c.deferred === true && (c.exchangeId === 'ex-def-ptc' || c.exchangeId === 'ex-def-invalid')).length === 2,
    5_000,
    'two deferred handback rt.deliver calls',
  )
  await waitFor(
    () => agents.get('b').calls.some(([, m]) => m?.source?.exchangeId === 'ex-def-ptc'),
    5_000,
    'deferred PTC handback enqueued to worker agent',
  )

  const ptcHandback = deliverArgs.find(c => c.exchangeId === 'ex-def-ptc' && c.deferred === true)
  assert.equal(ptcHandback.callId, 'call-inner-ptc-1', 'handback rt.deliver must forward source.callId')
  assert.equal(ptcHandback.rootCallId, 'call-outer-root-1', 'handback rt.deliver must forward source.rootCallId')

  const badHandback = deliverArgs.find(c => c.exchangeId === 'ex-def-invalid' && c.deferred === true)
  assert.equal(badHandback.callId, undefined, 'handback must not forward empty callId')
  assert.equal(badHandback.rootCallId, undefined, 'handback must not forward rootCallId without a valid callId')

  const deliveredPtc = agents.get('b').calls.map(([, m]) => m).find(m => m?.source?.exchangeId === 'ex-def-ptc')
  assert.equal(deliveredPtc.source.role, 'answer')
  assert.equal(deliveredPtc.source.callId, 'call-inner-ptc-1')
  assert.equal(deliveredPtc.source.rootCallId, 'call-outer-root-1')
  assert.match(textOf(deliveredPtc.content), /Deferred PTC answer text/)

  const deliveredBad = agents.get('b').calls.map(([, m]) => m).find(m => m?.source?.exchangeId === 'ex-def-invalid')
  assert.ok(deliveredBad, 'second deferred answer must also be delivered')
  assert.equal(deliveredBad.source.callId, undefined)
  assert.equal(deliveredBad.source.rootCallId, undefined)
})

test('shared receipt-identity helper normalizes non-empty strings and omits redundant rootCallId', async () => {
  const { receiptCallFields, askBackCallMeta } = await import('../src/host/receipt-identity.js')
  assert.deepEqual(receiptCallFields('c1', 'r1'), { callId: 'c1', rootCallId: 'r1' })
  assert.deepEqual(receiptCallFields('c1', 'c1'), { callId: 'c1' })
  assert.deepEqual(receiptCallFields('c1', ''), { callId: 'c1' })
  assert.deepEqual(receiptCallFields('c1', undefined), { callId: 'c1' })
  assert.deepEqual(receiptCallFields('', 'r1'), {})
  assert.deepEqual(receiptCallFields(undefined, 'r1'), {})
  assert.deepEqual(receiptCallFields(null, 42), {})

  assert.deepEqual(askBackCallMeta('c1', 'r1'), { askCallId: 'c1', askRootCallId: 'r1' })
  assert.deepEqual(askBackCallMeta('c1', 'c1'), { askCallId: 'c1' })
  assert.equal(askBackCallMeta('', 'r1'), undefined)
  assert.equal(askBackCallMeta(undefined, undefined), undefined)
})
