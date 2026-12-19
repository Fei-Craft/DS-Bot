import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { normalizeWorkerConfig } from '../src/host/workers.js'
import { formatWorkerEnvelope, workerReceipt, workerTurn } from '../src/host/worker-receipt.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const flush = () => new Promise(resolve => setTimeout(resolve, 25))
const until = async (pred, ms = 3000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail('timed out waiting for condition')
}

function makeHost(teamOverrides = {}, options = {}) {
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'ds-bot-rw-'))
  const teamDir = join(home, 'workspace')
  mkdirSync(teamDir, { recursive: true })
  const baseTeam = {
    version: 1,
    mainBotIds: ['chief'],
    workspaceId: 'w1',
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', workMode: 'router', model: 'ds/chat', sessionId: 'chief', createdAt: 1 },
      directBot: { id: 'directBot', name: 'Direct', role: 'Helper', workMode: 'direct', model: 'ds/chat', sessionId: 'directBot', createdAt: 2 },
      localBot: { id: 'localBot', name: 'Codex', role: 'CLI', workMode: 'direct', model: 'local-codex-cli/default', sessionId: 'localBot', createdAt: 3 },
    },
    rooms: {
      roomA: { id: 'roomA', name: 'Alpha', members: ['chief', 'directBot'], mode: 'admin', admin: 'chief', named: true, sessions: { chief: 'chief-roomA', directBot: 'directBot-roomA' }, log: [], seq: 0, seen: {} },
      roomB: { id: 'roomB', name: 'Beta', members: ['chief', 'directBot'], mode: 'admin', admin: 'chief', named: true, sessions: { chief: 'chief-roomB', directBot: 'directBot-roomB' }, log: [], seq: 0, seen: {} },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {
      workerConfig: {
        defaultModel: 'ds/chat',
        profiles: [
          { id: 'coding', name: 'Coding', model: 'local-codex-cli/default', description: 'Code edits & tests' },
          { id: 'research', name: 'Research', model: 'ds/reasoner', description: 'Deep research' },
        ],
      },
    },
    revision: 0,
    ...teamOverrides,
  }
  if (!options.keepExistingState) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(baseTeam))
  }

  let seq = 0
  const createdSessions = []
  const archivedSessions = []
  const followups = []
  const cancels = []
  const flushes = []
  const permissionCalls = []
  const sessionEvents = new Map()
  const liveAgents = new Map()
  const scoped = []
  const restricted = []
  let createSessionGate = null

  const ensureEvents = (sid) => {
    if (!sessionEvents.has(sid)) sessionEvents.set(sid, [])
    return sessionEvents.get(sid)
  }

  const makeAgent = (sid, meta = {}) => {
    const existing = liveAgents.get(sid)
    if (existing) return existing
    const events = ensureEvents(sid)
    const agent = {
      id: sid,
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
      whenIdle: async () => {},
      runMaintenance: async fn => fn(new AbortController().signal),
      session: {
        id: sid,
        header: { cwd: meta.cwd ?? teamDir, model: meta.model },
        requestHeader: () => ({ cwd: meta.cwd ?? teamDir, model: meta.model }),
        snapshotEvents: () => [...events],
        deriveMessages: () => [],
      },
      ctx: {
        tools: {
          register: (tool) => {
            const entry = { sessionId: sid, name: tool.name, tool }
            scoped.push(entry)
            return () => {
              const i = scoped.indexOf(entry)
              if (i !== -1) scoped.splice(i, 1)
            }
          },
          restrict: (filter) => {
            const entry = { sessionId: sid, filter }
            restricted.push(entry)
            return () => {
              const i = restricted.indexOf(entry)
              if (i !== -1) restricted.splice(i, 1)
            }
          },
        },
        effect: fn => (typeof fn === 'function' ? fn() : undefined),
        on: () => () => {},
      },
      async followup(message, opts = {}) {
        followups.push({ sessionId: sid, message, opts })
        events.push({ type: 'turn/start', data: { turn: events.filter(e => e.type === 'turn/start').length + 1 } })
        events.push({
          type: 'user/message',
          data: {
            content: message.content ?? [],
            source: { ...(message.source ?? {}), idempotencyKey: message.source?.idempotencyKey ?? opts.idempotencyKey },
          },
        })
      },
      async cancel(reason) {
        cancels.push({ sessionId: sid, reason })
      },
    }
    liveAgents.set(sid, agent)
    return agent
  }

  const workspaceRegistry = {
    get: id => (id === 'w1' ? { id: 'w1', path: teamDir, name: 'Team' } : undefined),
    resolveByPath: async path => (path === teamDir ? { id: 'w1', path: teamDir, name: 'Team' } : undefined),
    create: async path => ({ id: 'w1', path }),
    archiveSession: async (sid, opts = {}) => {
      archivedSessions.push({ sid, opts })
      liveAgents.delete(sid)
    },
  }
  const sessionController = {
    create: async (opts = {}) => {
      if (createSessionGate) await createSessionGate()
      const id = `ws-sess-${++seq}`
      const rec = { id, ...opts }
      createdSessions.push(rec)
      makeAgent(id, opts)
      await ctx.emitAsync('agent/created', { agent: liveAgents.get(id) })
      return { sessionId: id }
    },
    resolveAgent: async (sid) => ({ agent: makeAgent(sid) }),
    selectModel: async () => {},
    // Real DSH sessionController.prompt signature is prompt(request, signal);
    // throwing here guarantees workers.js NEVER calls the broken (sessionId, [msg]) shape.
    prompt: async (_req, signal) => {
      signal.throwIfAborted()
      throw new Error('workers.js must dispatch via agent.followup, not sessionController.prompt')
    },
  }
  const sessions = {
    flush: async (session) => {
      flushes.push(session?.id ?? session)
    },
    load: async (sid) => ({
      id: sid,
      snapshotEvents: () => [...ensureEvents(sid)],
    }),
  }
  const permissionPresets = {
    catalog: () => ({
      defaultPreset: 'workspace-write',
      options: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
      ],
    }),
    resolve: name => name,
    set: (session, preset) => {
      permissionCalls.push({ sid: session?.id ?? session, preset })
    },
  }
  const sessionTitle = { rename: async () => {} }
  const agentsSvc = {
    list: () => [...liveAgents.values()],
    get: id => liveAgents.get(id),
    resolveAgent: async (sid) => makeAgent(sid),
  }
  const ctx = fakeContext({
    services: {
      agents: agentsSvc,
      sessions,
      sessionController,
      sessionTitle,
      workspaceRegistry,
      permissionPresets,
      llm: {
        listProviders: () => [
          {
            id: 'ds',
            name: 'DS',
            models: [
              { id: 'chat', name: 'DS Chat' },
              { id: 'reasoner', name: 'DS Reasoner' },
            ],
          },
          ...(ctx.adapters ?? []).flatMap(a => a.routes.map(id => ({
            id,
            name: id,
            models: [{ id: 'default', name: `${id} default` }],
          }))),
        ],
        listModels: async (provider) => {
          const all = [
            { provider: 'ds', id: 'chat', name: 'DS Chat' },
            { provider: 'ds', id: 'reasoner', name: 'DS Reasoner' },
            ...(ctx.adapters ?? []).flatMap(a => a.routes.map(id => ({ provider: id, id: 'default', name: `${id} default` }))),
          ]
          return provider ? all.filter(m => m.provider === provider) : all
        },
        registerAdapter: (routes, adapter) => {
          ctx.adapters = [...(ctx.adapters ?? []), { routes, adapter }]
          const handle = () => {}
          handle.replace = (next) => { ctx.adapters.at(-1).routes = next }
          return handle
        },
      },
    },
  })
  Object.assign(ctx, { workspaceRegistry, sessionController, sessionTitle, sessions, permissionPresets, agents: agentsSvc })
  ctx.tools.schemas = () => ['bash', 'read', 'write'].map(name => ({ name }))

  // Register global execution tools so we can verify Router primary thread hides + blocks them
  // while Worker Sessions can see and execute them.
  for (const name of ['bash', 'read', 'write']) {
    ctx.tools.register({ name, description: name, execute: async () => `ran:${name}` })
  }

  let route
  const baseRegister = ctx.connection.fetch.register.bind(ctx.connection.fetch)
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return baseRegister(options)
  }

  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload = {}) => {
    assert.ok(route, 'missing /api/bot route')
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const toolOf = (name) => rt.teamTools.find(tool => tool.name === name)
  const emitEvent = async (sid, event) => {
    const agent = makeAgent(sid)
    ensureEvents(sid).push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      await listener(agent.session, event)
    }
  }
  const assembleTools = async (sid, globalToolNames) => {
    const agent = makeAgent(sid)
    await ctx.emitAsync('agent/created', { agent })
    const denied = new Set()
    for (const r of restricted) {
      if (r.sessionId !== sid) continue
      for (const name of r.filter?.deny ?? []) denied.add(name)
    }
    const visibleGlobals = globalToolNames.filter(name => !denied.has(name))
    const scopedForSession = scoped.filter(s => s.sessionId === sid).map(s => s.name)
    const unique = [...new Set([...visibleGlobals, ...scopedForSession])]
    const payload = {
      agent,
      tools: unique.map(name => ({ name })),
      sections: [],
    }
    const listeners = ctx.listeners.get('prompt/assemble') ?? []
    for (const fn of listeners) {
      if (fn.length < 2) await fn(payload)
    }
    return payload.tools.map(t => t.name)
  }
  const runBeforeToolCall = async (sid, toolName, args = {}) => {
    const agent = makeAgent(sid)
    const exec = { agent, name: toolName, args }
    const middlewares = ctx.listeners.get('tools/execute') ?? []
    let idx = 0
    const runNext = async () => {
      const fn = middlewares[idx++]
      if (!fn) return 'ok'
      return fn(exec, runNext)
    }
    return runNext()
  }
  const stop = async () => {
    await ctx.dispose()
    if (!options.keepHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return {
    home, ctx, rt, call, toolOf, makeAgent, emitEvent, assembleTools, runBeforeToolCall,
    createdSessions, archivedSessions, followups, cancels, flushes, permissionCalls,
    sessionEvents, liveAgents, scoped, restricted,
    setCreateSessionGate: (fn) => { createSessionGate = fn },
    stop,
  }
}

test('normalizeWorkerConfig validates profiles, trims values, and rejects invalid ids or duplicates', () => {
  const clean = normalizeWorkerConfig({
    defaultModel: ' ds/chat ',
    defaultEffort: ' high ',
    profiles: [
      { id: 'Coding', name: 'Code Worker', model: 'local-codex-cli/default', description: 'Write code' },
      { id: 'research_1', model: 'ds/reasoner' },
    ],
  })
  assert.equal(clean.defaultModel, 'ds/chat')
  assert.equal(clean.defaultEffort, 'high')
  assert.equal(clean.profiles.length, 2)
  assert.equal(clean.profiles[0].id, 'coding')
  assert.equal(clean.profiles[1].name, 'research_1')

  assert.throws(() => normalizeWorkerConfig({ profiles: [{ id: 'bad id!', model: 'ds/chat' }] }), /Invalid worker profile id/)
  assert.throws(() => normalizeWorkerConfig({ profiles: [{ id: 'a', model: 'ds/chat' }, { id: 'a', model: 'ds/r' }] }), /Duplicate worker profile id/)
  assert.throws(() => normalizeWorkerConfig({ profiles: [{ id: 'a', model: '' }] }), /must specify a model/)
})

test('workerReceipt extracts real assistant/message, enforces objective tool errors, handles error/abort/blocked, and keeps UTF-8 envelope <= 2048 bytes with question intact', () => {
  // 1) Real assistant/message without worker_report -> extracts exact text
  const turnOk = workerTurn([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { idempotencyKey: 'run-1' }, content: [{ type: 'text', text: 'check' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'CHECKED 7 OF 7' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ], 'run-1')
  const rOk = workerReceipt(turnOk, undefined, s => s)
  assert.equal(rOk.status, 'completed')
  assert.equal(rOk.summary, 'CHECKED 7 OF 7')

  // 2) turn/end error -> failed (never completed)
  const turnErr = workerTurn([
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { source: { idempotencyKey: 'run-2' }, content: [] } },
    { type: 'turn/end', data: { reason: { kind: 'error', message: 'API 500' } } },
  ], 'run-2')
  const rErr = workerReceipt(turnErr, { status: 'completed', summary: 'claimed ok' }, s => s)
  assert.equal(rErr.status, 'failed')
  assert.match(rErr.summary, /API 500/)

  // 3) blocked candidate stays blocked
  const rBlocked = workerReceipt(turnOk, { status: 'blocked', summary: 'Missing API token', question: 'Provide token?' }, s => s)
  assert.equal(rBlocked.status, 'blocked')
  assert.equal(rBlocked.question, 'Provide token?')

  // 4) Objective tool error downgrades self-claimed completed -> partial
  const turnToolErr = workerTurn([
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'user/message', data: { source: { idempotencyKey: 'run-3' }, content: [] } },
    { type: 'tool/call', data: { name: 'bash', callId: 'c1' } },
    { type: 'tool/result', data: { name: 'bash', callId: 'c1', isError: true } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ], 'run-3')
  const rPartial = workerReceipt(turnToolErr, { status: 'completed', summary: 'All done' }, s => s)
  assert.equal(rPartial.status, 'partial')
  assert.equal(rPartial.tools, 1)
  assert.equal(rPartial.errors, 1)

  // 5) Unexpected abort -> needs_verification; user stop -> stopped
  const turnAbort = workerTurn([
    { type: 'turn/start', data: { turn: 4 } },
    { type: 'user/message', data: { source: { idempotencyKey: 'run-4' }, content: [] } },
    { type: 'turn/end', data: { reason: { kind: 'aborted' } } },
  ], 'run-4')
  assert.equal(workerReceipt(turnAbort, undefined, s => s, { userStopped: false }).status, 'needs_verification')
  assert.equal(workerReceipt(turnAbort, undefined, s => s, { userStopped: true }).status, 'stopped')

  // 6) UTF-8 byte budget <= 2048 bytes even with heavy Chinese text AND question is never truncated away
  const env = formatWorkerEnvelope({
    id: 'ws_cn',
    title: '中文长报告测试',
    status: 'needs_input',
    model: 'ds/chat',
    runCount: 2,
    report: {
      status: 'needs_input',
      summary: '已完成核心分析与代码审查。'.repeat(120),
      artifacts: Array.from({ length: 8 }, (_, i) => ({ path: `/repo/src/文件${i}.js`, detail: '包含很长的改动说明文字'.repeat(15) })),
      verification: Array.from({ length: 6 }, (_, i) => `验证项${i}：` + '通过测试'.repeat(20)),
      openIssues: ['存在一个关键边界条件需要拍板。'],
      tools: 12,
      errors: 1,
      question: '请确认是否立即迁移数据库表结构？',
    },
    pendingQuestion: { question: '请确认是否立即迁移数据库表结构？', options: ['立即迁移', '暂缓'] },
  })
  assert.ok(Buffer.byteLength(env, 'utf8') <= 2048, `envelope exceeded 2048 UTF-8 bytes: ${Buffer.byteLength(env, 'utf8')}`)
  assert.match(env, /请确认是否立即迁移数据库表结构？/)
})

test('real builtin-packs + tools.js scope: direct hides worker_*, router exposes worker_* and hides+blocks bash/read/write, switching mode rotates part, local CLI rejected as router', async (t) => {
  const host = makeHost()
  t.after(host.stop)
  await host.call('state', {})

  // 1) Direct Bot hides all worker_* tools, keeps bash/read/write
  const directTools = await host.assembleTools('directBot', ['bash', 'read', 'write'])
  assert.equal(directTools.includes('worker_start'), false)
  assert.equal(directTools.includes('worker_send'), false)
  assert.equal(directTools.includes('worker_report'), false)
  assert.equal(directTools.includes('bash'), true)

  // 2) Router Bot primary thread (via real builtin-packs computeScope!) exposes worker_* & request_secret, hides + blocks bash/read/write
  const scope = host.rt.toolScopeForTurn('chief')
  assert.equal(scope.isRouterPrimary, true)
  assert.equal(scope.isWorker, false)
  const routerTools = await host.assembleTools('chief', ['bash', 'read', 'write'])
  assert.equal(routerTools.includes('worker_start'), true, 'Router must receive worker_start')
  assert.equal(routerTools.includes('worker_send'), true, 'Router must receive worker_send')
  assert.equal(routerTools.includes('worker_inspect'), true)
  assert.equal(routerTools.includes('worker_stop'), true)
  assert.equal(routerTools.includes('worker_list'), true)
  assert.equal(routerTools.includes('request_secret'), true)
  assert.equal(routerTools.includes('worker_report'), false, 'Router must not receive worker-only tools')
  assert.equal(routerTools.includes('bash'), false, 'Router must hide bash')
  assert.equal(routerTools.includes('read'), false, 'Router must hide read')
  assert.equal(routerTools.includes('write'), false, 'Router must hide write')
  await assert.rejects(() => host.runBeforeToolCall('chief', 'bash', { command: 'ls' }), /does not run "bash" directly/)

  // 3) Switching directBot -> router via update-bot genuinely rotates sessionId to a new part and updates tool scope
  const oldSessionId = host.rt.state.bots.directBot.sessionId
  const switched = await host.call('update-bot', { id: 'directBot', workMode: 'router', changeWorkMode: true })
  assert.equal(switched.ok, true)
  const newSessionId = host.rt.state.bots.directBot.sessionId
  assert.notEqual(newSessionId, oldSessionId, 'Switching workMode must rotate to a fresh part sessionId')
  const switchedTools = await host.assembleTools(newSessionId, ['bash', 'read', 'write'])
  assert.equal(switchedTools.includes('worker_start'), true)
  assert.equal(switchedTools.includes('bash'), false)

  // 4) Local CLI Bot cannot be switched to Router primary thread
  const badLocal = await host.call('update-bot', { id: 'localBot', workMode: 'router', changeWorkMode: true })
  assert.equal(badLocal.ok, false)
  assert.match(badLocal.error.message, /Choose a DS Bot model for the Router primary thread/)
})

test('end-to-end Worker dispatch via agent.followup, profile routing, permission propagation, worker_ask_router -> warm worker_send -> worker_report -> single receipt dedup, and worker_stop via agent.cancel', async (t) => {
  const host = makeHost()
  t.after(host.stop)
  await host.call('state', {})

  const startTool = host.toolOf('worker_start')
  const askTool = host.toolOf('worker_ask_router')
  const reportTool = host.toolOf('worker_report')
  const sendTool = host.toolOf('worker_send')
  const stopTool = host.toolOf('worker_stop')

  // 1) worker_start returns immediately without blocking and dispatches via real agent.followup + flush
  const chiefAgent = host.makeAgent('chief')
  const rawStart = await startTool.execute({
    title: 'Inspect API',
    goal: 'Check endpoints and summarize',
    profile: 'research',
  }, { agent: chiefAgent, callId: 'call-start-1' })
  const started = JSON.parse(rawStart)
  assert.ok(started.worker_id)
  assert.equal(started.model, 'ds/reasoner')
  assert.equal(started.engine, 'dsh')

  await until(() => host.followups.length === 1)
  const workerSid = host.followups[0].sessionId
  assert.ok(host.flushes.includes(workerSid), 'must flush session after agent.followup')
  // Verify Worker Session tool scope: execution tools + worker_report/worker_ask_router, NO nested worker_start/ask_user
  const workerScope = host.rt.toolScopeForTurn(workerSid)
  assert.equal(workerScope.isWorker, true)
  assert.equal(workerScope.isRouterPrimary, false)
  const workerTools = await host.assembleTools(workerSid, ['bash', 'read', 'write'])
  assert.equal(workerTools.includes('bash'), true)
  assert.equal(workerTools.includes('worker_report'), true)
  assert.equal(workerTools.includes('worker_ask_router'), true)
  assert.equal(workerTools.includes('worker_start'), false)
  assert.equal(workerTools.includes('ask_user'), false)
  await assert.rejects(() => host.runBeforeToolCall(workerSid, 'worker_start', {}), /not available inside a Worker Session/)

  // Permission propagation: update-bot permission propagates to active Worker Session too
  const permBefore = host.permissionCalls.length
  const permRes = await host.call('update-bot', { id: 'chief', permission: 'read-only' })
  assert.equal(permRes.ok, true)
  assert.ok(host.permissionCalls.slice(permBefore).some(c => c.sid === workerSid && c.preset === 'read-only'),
    'update-bot permission must propagate to active Worker Session')

  // 2) worker_ask_router records candidate only (status stays running until turn/end)
  const workerAgent = host.makeAgent(workerSid)
  await askTool.execute({ question: 'Which environment?', options: ['staging', 'prod'] }, { agent: workerAgent })
  assert.equal(host.rt.workerById(started.worker_id).status, 'running', 'worker_ask_router must not mutate terminal state before turn/end')

  // Real turn/end settles worker to needs_input
  await host.emitEvent(workerSid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await until(() => host.rt.workerById(started.worker_id).status === 'needs_input')
  assert.equal(host.rt.workerById(started.worker_id).pendingQuestion.question, 'Which environment?')

  // 3) Warm worker_send reuses the SAME sessionId (runCount === 2)
  await sendTool.execute({ worker_id: started.worker_id, message: 'Use staging' }, { agent: chiefAgent, callId: 'call-send-1' })
  await until(() => host.followups.length === 2)
  assert.equal(host.followups[1].sessionId, workerSid, 'Warm follow-up must reuse the exact Worker sessionId')
  assert.equal(host.rt.workerById(started.worker_id).runCount, 2)

  // Worker calls worker_report -> settles on turn/end; duplicate turn/end does NOT double-deliver
  await reportTool.execute({
    status: 'completed',
    summary: 'Staging API verified OK',
    verification: ['GET /health -> 200'],
  }, { agent: workerAgent })
  const { work: fgWork } = host.rt.coordDb.ensureForegroundWork({ botId: 'chief', sessionId: 'chief' })
  const notesBefore = host.rt.coordDb.listInbox(fgWork.workId).length
  await host.emitEvent(workerSid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await until(() => host.rt.workerById(started.worker_id).status === 'completed')
  await flush()
  const notesAfterFirst = host.rt.coordDb.listInbox(fgWork.workId).length
  assert.equal(notesAfterFirst, notesBefore + 1, 'Receipt must publish foreground note once')
  // Duplicate turn/end must be a complete no-op
  await host.emitEvent(workerSid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await flush()
  assert.equal(host.rt.coordDb.listInbox(fgWork.workId).length, notesAfterFirst, 'Duplicate turn/end must not double-notify')

  // 4) Local CLI profile routes to local_cli engine and worker_stop calls real agent.cancel + ignores late turn/end
  const rawCoding = await startTool.execute({
    title: 'Fix tests',
    goal: 'Run test suite',
    profile: 'coding',
  }, { agent: chiefAgent, callId: 'call-start-2' })
  const coding = JSON.parse(rawCoding)
  assert.equal(coding.model, 'local-codex-cli/default')
  assert.equal(coding.engine, 'local_cli')
  await until(() => host.followups.length === 3)
  const codingSid = host.followups[2].sessionId

  await stopTool.execute({ worker_id: coding.worker_id, reason: 'No longer needed' }, { agent: chiefAgent })
  assert.equal(host.rt.workerById(coding.worker_id).status, 'stopped')
  assert.ok(host.cancels.some(c => c.sessionId === codingSid), 'worker_stop must invoke real agent.cancel')

  // Late turn/end after stop must NOT revert stopped -> completed
  await host.emitEvent(codingSid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await flush()
  assert.equal(host.rt.workerById(coding.worker_id).status, 'stopped', 'Late turn/end must never overwrite stopped state')
})

test('async creation races: stopping a worker or deleting its parent Bot while createSession is pending prevents dispatch and archives orphan session', async (t) => {
  const host = makeHost()
  t.after(host.stop)
  await host.call('state', {})

  // Race 1: stop while createSession is paused
  let releaseGate1
  host.setCreateSessionGate(() => new Promise(resolve => { releaseGate1 = resolve }))
  const w1 = await host.rt.startWorker({
    botId: 'chief',
    parentSessionId: 'chief',
    title: 'Slow start 1',
    goal: 'Will be stopped mid-create',
  })
  await until(() => typeof releaseGate1 === 'function')
  await host.rt.stopWorker({ botId: 'chief', roomId: '', workerId: w1.id, reason: 'Cancelled early' })
  assert.equal(host.rt.workerById(w1.id).status, 'stopped')
  releaseGate1()
  host.setCreateSessionGate(null)
  await flush()
  assert.equal(host.followups.length, 0, 'Stopped worker must never dispatch after createSession resolves')
  assert.equal(host.rt.workerById(w1.id).status, 'stopped')
  assert.equal(host.archivedSessions.length, 1, 'Orphaned session from cancelled creation must be archived')

  // Race 2: delete parent Bot while createSession is paused
  const created = await host.call('create-bot', { name: 'TempRouter', look: { shape: 'circle', color: 'coral' }, model: 'ds/chat', workMode: 'router' })
  assert.equal(created.ok, true)
  const tempId = created.value.id
  let releaseGate2
  host.setCreateSessionGate(() => new Promise(resolve => { releaseGate2 = resolve }))
  await host.rt.startWorker({
    botId: tempId,
    parentSessionId: created.value.sessionId,
    title: 'Slow start 2',
    goal: 'Bot deleted mid-create',
  })
  await until(() => typeof releaseGate2 === 'function')
  const deleted = await host.call('delete-bot', { id: tempId })
  assert.equal(deleted.ok, true)
  releaseGate2()
  host.setCreateSessionGate(null)
  await flush()
  assert.equal(host.followups.length, 0, 'Deleted Bot must never dispatch worker after createSession resolves')
  assert.ok(host.archivedSessions.length >= 2, 'Orphaned session after Bot deletion must be archived')
})

test('strict (botId, roomId) isolation across Room A, Room B, and DM', async (t) => {
  const host = makeHost()
  t.after(host.stop)
  await host.call('state', {})

  const startTool = host.toolOf('worker_start')
  const inspectTool = host.toolOf('worker_inspect')
  const sendTool = host.toolOf('worker_send')
  const stopTool = host.toolOf('worker_stop')

  const roomAAgent = host.makeAgent('chief-roomA')
  const roomBAgent = host.makeAgent('chief-roomB')
  const dmAgent = host.makeAgent('chief')

  const rawA = await startTool.execute({ title: 'Alpha secret task', goal: 'Work inside roomA' }, { agent: roomAAgent, callId: 'ra-1' })
  const workerA = JSON.parse(rawA)
  await until(() => host.followups.length === 1)

  // Room A can inspect its own worker
  const ownInspect = await inspectTool.execute({ worker_id: workerA.worker_id }, { agent: roomAAgent })
  assert.match(ownInspect, /Alpha secret task/)

  // Room B is blocked from inspecting, sending to, or stopping Room A's worker
  await assert.rejects(() => inspectTool.execute({ worker_id: workerA.worker_id }, { agent: roomBAgent }), /belongs to a different conversation/)
  await assert.rejects(() => sendTool.execute({ worker_id: workerA.worker_id, message: 'hi' }, { agent: roomBAgent }), /belongs to a different conversation/)
  await assert.rejects(() => stopTool.execute({ worker_id: workerA.worker_id }, { agent: roomBAgent }), /belongs to a different conversation/)

  // DM is also blocked from accessing Room A's worker
  await assert.rejects(() => inspectTool.execute({ worker_id: workerA.worker_id }, { agent: dmAgent }), /belongs to a different conversation/)
})

test('SQLite persistence & recoverWorkers: running worker without live process becomes needs_verification, action idempotency prevents duplicate starts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-rw-recover-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // First process: start a worker and leave it running when host shuts down
  const host1 = makeHost({}, { home, keepHome: true })
  await host1.call('state', {})
  const w1 = await host1.rt.startWorker({
    botId: 'chief',
    parentSessionId: 'chief',
    title: 'Long migration',
    goal: 'Migrate records',
    requestKey: 'idem-start-1',
  })
  // Idempotent replay with same requestKey returns the exact same worker without creating a second one
  const w1Dup = await host1.rt.startWorker({
    botId: 'chief',
    parentSessionId: 'chief',
    title: 'Long migration',
    goal: 'Migrate records',
    requestKey: 'idem-start-1',
  })
  assert.equal(w1Dup.id, w1.id)
  await until(() => host1.followups.length === 1)
  assert.equal(host1.rt.workerById(w1.id).status, 'running')
  await host1.stop()

  // Second process (simulated restart): recoverWorkers reconciles uncertain running worker -> needs_verification
  const host2 = makeHost({}, { home, keepHome: true, keepExistingState: true })
  t.after(host2.stop)
  await host2.call('state', {})
  await host2.rt.recoverWorkers()
  const recovered = host2.rt.workerById(w1.id)
  assert.equal(recovered.status, 'needs_verification', 'Uncertain running worker after restart must pause as needs_verification without blind retry')
  assert.equal(host2.followups.length, 0, 'Must not blindly re-dispatch an interrupted running worker')
})

test('real React WorkerIslandPod binds selection and drafts to worker.id so live list reordering never misroutes a reply', async () => {
  const { outputFiles } = await build({
    stdin: { contents: "export { WorkerIslandPod } from './src/client/worker-island.js'", resolveDir: PLUGIN },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })

  const slots = []
  let idx = 0
  let concrete = null
  let props = {}
  const expand = (node) => {
    if (node === null || node === undefined || node === false || node === true) return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type(node.props))
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  const rerender = () => { idx = 0; concrete = expand(mod.exports.WorkerIslandPod(props)) }
  const react = {
    createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
    Fragment: 'fragment',
    useCallback: fn => fn,
    useMemo: make => make(),
    useEffect() {},
    useLayoutEffect() {},
    useRef: (current) => {
      const i = idx++
      if (!(i in slots)) slots[i] = { current }
      return slots[i]
    },
    useState: (init) => {
      const i = idx++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; rerender() }]
    },
  }
  const dom = new JSDOM('<!doctype html><body></body>')
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    document: dom.window.document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: n => n } : {}),
  })

  const flatten = (node, out = []) => {
    if (node === null || node === undefined || node === false || node === true) return out
    if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
    flatten(node.props?.children, out)
    return out
  }
  const collect = (match) => {
    const out = []
    const walk = (node) => {
      if (node === null || node === undefined || node === false || node === true) return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (typeof node !== 'object') return
      if (match(node)) out.push(node)
      walk(node.props?.children)
    }
    walk(concrete)
    return out
  }

  const sent = []
  const workerA = { id: 'A', botId: 'b', title: 'Task A', goal: 'A', status: 'running', model: 'ds/chat', engine: 'dsh', revision: 1, updatedAt: 200 }
  const workerB = { id: 'B', botId: 'b', title: 'Task B', goal: 'B', status: 'running', model: 'ds/chat', engine: 'dsh', revision: 1, updatedAt: 100 }
  props = {
    bot: { id: 'b', name: 'Chief', workers: [workerA, workerB] },
    roster: { readOnly: false },
    open: true,
    onToggle() {},
    onClose() {},
    actions: { workerSend: async payload => { sent.push(payload) } },
  }
  rerender()

  // User types "Answer for A" while Task A is at index 0
  const inputBefore = collect(n => n.type === 'input' && n.props['aria-label'] === 'Follow-up message')[0]
  assert.ok(inputBefore)
  inputBefore.props.onChange({ target: { value: 'Answer for A' } })

  // Task B suddenly transitions to needs_input -> sorted list puts Task B at index 0!
  props = {
    ...props,
    bot: {
      id: 'b',
      name: 'Chief',
      workers: [
        workerA,
        { ...workerB, status: 'needs_input', pendingQuestion: { question: 'Need B?' }, updatedAt: 300 },
      ],
    },
  }
  rerender()

  // Input must STILL belong to Task A and hold "Answer for A"
  const inputAfter = collect(n => n.type === 'input' && n.props['aria-label'] === 'Follow-up message')[0]
  assert.equal(inputAfter.props.value, 'Answer for A')

  // Clicking Send must route strictly to workerId "A", NEVER "B"
  const sendBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Send')[0]
  assert.ok(sendBtn)
  await sendBtn.props.onClick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].botId, 'b')
  assert.equal(sent[0].workerId, 'A')
  assert.equal(sent[0].message, 'Answer for A')
  assert.equal(sent[0].revision, 1)
  assert.ok(sent[0].requestId)
})
