import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import {
  MAX_ENVELOPE_CHARS,
  MAX_SUMMARY_CHARS,
  ROUTER_ALLOWED_TOOLS,
  buildFallbackWorkerReport,
  cleanWorkMode,
  formatWorkerEnvelope,
  normalizeWorkerConfig,
  normalizeWorkerReport,
} from '../src/host/workers.js'
import { createPayload } from '../src/client/bot-draft.js'
import { activeWorkerCount, workersForConversation } from '../src/client/worker-island.js'

function createMockHost() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-router-worker-'))
  const ctx = fakeContext()
  const guards = []
  const sessions = new Map()
  const selections = new Map()
  const archived = new Set()
  const dispatched = []
  let seqCounter = 0

  const origGuard = ctx.tools.guard.bind(ctx.tools)
  ctx.tools.guard = (fn) => {
    guards.push(fn)
    return origGuard(fn)
  }

  const makeAgent = (sessionId, cwd) => ({
    id: sessionId,
    session: {
      id: sessionId,
      header: { cwd },
      requestHeader: () => ({ config: selections.get(sessionId) ?? {} }),
    },
    prompt: async (messages) => {
      dispatched.push({ sessionId, messages, mode: 'prompt' })
    },
    inject: (messages) => {
      dispatched.push({ sessionId, messages, mode: 'inject' })
    },
    followup: async (messages) => {
      dispatched.push({ sessionId, messages, mode: 'followup' })
    },
    abort: async () => {},
  })

  const origGet = ctx.get?.bind(ctx)
  ctx.get = (name) => {
    if (name === 'agents') return { get: id => sessions.get(id) }
    if (name === 'agentPresets') return { defaultId: 'standard', list: () => [{ id: 'standard', name: 'Standard' }] }
    if (name === 'llm') {
      return {
        listProviders: () => [
          { id: 'mock', name: 'Mock' },
          { id: 'local-codex-cli', name: 'Codex CLI' },
        ],
        listModels: () => [
          { provider: 'mock', id: 'fast', name: 'Mock Fast' },
          { provider: 'mock', id: 'worker-dsh', name: 'Mock Worker DSH' },
        ],
        registerAdapter: () => ({ replace() {}, dispose() {} }),
      }
    }
    if (name === 'agentDefaultModel') {
      return {
        currentSelection: () => ({ provider: 'mock', model: 'fast' }),
        saveSelection: async () => {},
      }
    }
    return origGet?.(name)
  }

  ctx.workspaceRegistry = {
    get: () => ({ id: 'ws-default', path: dir }),
    list: () => [{ id: 'ws-default', path: dir }],
    resolveByPath: async () => ({ id: 'ws-default', path: dir }),
    create: async () => ({ id: 'ws-default', path: dir }),
    createWorkspace: async () => ({ id: 'ws-default', path: dir }),
    listWorkspaces: async () => [{ id: 'ws-default', path: dir }],
    archiveSession: async (id) => { archived.add(id) },
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionController = {
    create: async (opts = {}) => {
      seqCounter += 1
      const sessionId = `sess_${seqCounter}`
      const agent = makeAgent(sessionId, opts.cwd ?? dir)
      sessions.set(sessionId, agent)
      return { sessionId }
    },
    resolve: async (id) => {
      const existing = sessions.get(id)
      if (!existing) throw new Error(`Missing session ${id}`)
      return existing
    },
    selectModel: async ({ sessionId, provider, model, reasoningEffort }) => {
      const selected = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
      selections.set(sessionId, selected)
      return { selected }
    },
    prompt: async (sessionId, messages) => {
      dispatched.push({ sessionId, messages, mode: 'prompt' })
    },
    steer: async (sessionId, messages) => {
      dispatched.push({ sessionId, messages, mode: 'steer' })
    },
    abort: async () => {},
    page: async ({ address }) => {
      const sid = address?.sessionId
      const items = dispatched
        .filter(d => d.sessionId === sid)
        .map((d, i) => ({
          type: 'message/append',
          seq: i + 1,
          timestamp: Date.now(),
          data: { message: d.messages[0] },
        }))
      return { events: items, hasMore: false }
    },
  }

  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') ctx.route = route
    return register(route)
  }

  const rt = apply(ctx, { home: join(dir, 'home'), github: false })
  rt.resolveAgent = async (id) => {
    const existing = sessions.get(id)
    if (!existing) throw new Error(`Missing session ${id}`)
    return existing
  }
  rt.resolveModel = async ref => ref
  rt.defaultBotModel = async () => 'mock/fast'
  rt.cachedDefault = () => 'mock/fast'
  rt.isFolder = async () => true
  rt.real = async p => p
  rt.cleanWorkDir = async p => (p ? p : undefined)
  rt.cleanExtraDirs = async () => []
  rt.checkPrivacyChange = async () => () => {}

  const call = async (endpoint, payload) => (
    await (await ctx.route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))).json()
  )

  const emit = (event, ...args) => ctx.emit(event, ...args)
  const cleanup = () => {
    try { ctx.dispose?.() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, rt, ctx, call, emit, guards, sessions, selections, archived, dispatched, cleanup }
}

test('normalizeWorkerConfig validates unified team config and rejects invalid entries', () => {
  const valid = normalizeWorkerConfig({
    defaultModel: 'mock/worker-dsh',
    syncWaitSec: 20,
    profiles: [
      { id: 'Coding', name: 'Coding CLI', description: 'Use for code edits', model: 'local-codex-cli/default' },
      { id: 'browser', name: 'Browser', model: 'mock/worker-dsh', agentPreset: 'standard' },
    ],
  })
  assert.equal(valid.defaultModel, 'mock/worker-dsh')
  assert.equal(valid.syncWaitSec, 20)
  assert.equal(valid.profiles.length, 2)
  assert.equal(valid.profiles[0].id, 'coding')
  assert.equal(valid.profiles[0].model, 'local-codex-cli/default')

  assert.throws(() => normalizeWorkerConfig({ syncWaitSec: 999 }), /0 to 120/)
  assert.throws(() => normalizeWorkerConfig({ profiles: [{ id: 'Bad Id!', model: 'mock/a' }] }), /Invalid worker profile id/)
  assert.throws(() => normalizeWorkerConfig({ profiles: [{ id: 'dup', model: 'mock/a' }, { id: 'dup', model: 'mock/b' }] }), /Duplicate/)
  assert.throws(() => normalizeWorkerConfig({ profiles: [{ id: 'empty-model', model: '' }] }), /must specify a model/)

  assert.equal(cleanWorkMode(undefined), undefined)
  assert.equal(cleanWorkMode('direct'), 'direct')
  assert.equal(cleanWorkMode('router'), 'router')
  assert.throws(() => cleanWorkMode('invalid'), /workMode/)
})

test('worker report normalization, fallback distillation, and envelope bounds keep primary context concise', () => {
  const longSummary = 'A'.repeat(MAX_SUMMARY_CHARS + 200)
  const report = normalizeWorkerReport({
    status: 'completed',
    summary: longSummary,
    artifacts: [
      { path: 'src/a.js', detail: 'Fixed parser edge case' },
      'tests/a.test.js: added 3 unit tests',
    ],
    verification: ['npm test -> exit 0 (12/12 passed)'],
  })
  assert.ok(report.summary.length <= MAX_SUMMARY_CHARS)
  assert.equal(report.artifacts.length, 2)
  assert.equal(report.structured, true)

  const rawBlob = `Here is the dump:\n\`\`\`js\n${'console.log(1)\n'.repeat(120)}\`\`\`\n${'Conclusion line. '.repeat(80)}`
  const fallback = buildFallbackWorkerReport(rawBlob)
  assert.equal(fallback.structured, false)
  assert.equal(fallback.truncated, true)
  assert.ok(fallback.summary.length <= MAX_SUMMARY_CHARS)
  assert.ok(!fallback.summary.includes('console.log(1)'))

  const envelope = formatWorkerEnvelope({
    id: 'ws_12345678',
    title: 'Huge task',
    status: 'completed',
    model: 'local-codex-cli/default',
    engine: 'local_cli',
    profileId: 'coding',
    report: fallback,
  })
  assert.ok(envelope.length <= MAX_ENVELOPE_CHARS)
  assert.match(envelope, /\[Worker ws_12345678 · Huge task · completed\]/)
  assert.match(envelope, /worker_inspect/)
})

test('strict pure router tool guard, dual-engine worker sessions, warm follow-up, and cascade cleanup', async () => {
  const host = createMockHost()
  try {
    const { rt, emit, guards, selections, archived } = host
    await rt.load()

    // Save unified team worker configuration via real /api/bot set-prefs route.
    const prefsRes = await host.call('set-prefs', {
      workerConfig: {
        defaultModel: 'mock/worker-dsh',
        syncWaitSec: 10,
        profiles: [
          { id: 'coding', name: 'Codex Worker', description: 'Code tasks', model: 'local-codex-cli/default' },
        ],
      },
    })
    assert.equal(prefsRes.ok, true)
    assert.equal(rt.state.prefs.workerConfig.defaultModel, 'mock/worker-dsh')

    const directBot = await rt.createBot({ name: 'DirectBot', model: 'mock/fast' })
    const routerBot = await rt.createBot({ name: 'RouterBot', model: 'mock/fast', workMode: 'router' })
    assert.equal(directBot.workMode, undefined)
    assert.equal(routerBot.workMode, 'router')

    // Changing workMode on an existing Bot requires confirmation.
    await assert.rejects(
      () => rt.updateBot(directBot.id, { workMode: 'router' }),
      /needs a confirmation/,
    )
    await rt.updateBot(directBot.id, { workMode: 'router', changeWorkMode: true })
    assert.equal(rt.botOf(directBot.id).workMode, 'router')

    // 1a Pure Router guard: primary thread allows worker_* & blocks direct execution tools.
    const routerSid = rt.chatOf(routerBot.id)
    assert.equal(rt.isRouterPrimarySession(routerSid), true)
    assert.equal(rt.isLocalAgentSession(routerSid), false)
    const runGuard = (sessionId, toolName) => guards.map(fn => fn({ agent: { id: sessionId }, name: toolName, arguments: {} })).find(Boolean)
    assert.equal(runGuard(routerSid, 'worker_start'), undefined)
    assert.equal(runGuard(routerSid, 'ask_user'), undefined)
    assert.match(runGuard(routerSid, 'bash'), /Router mode/)
    assert.match(runGuard(routerSid, 'read_file'), /Router mode/)
    assert.ok(ROUTER_ALLOWED_TOOLS.has('worker_start'))

    // Start a DSH Worker Session asynchronously (waitSec: 0) then report via worker_report.
    const startedDsh = await rt.startWorker({
      botId: routerBot.id,
      parentSessionId: routerSid,
      title: 'Inspect config',
      goal: 'Read config and summarize settings',
      deliverable: 'Concise settings summary',
      waitSec: 0,
    })
    assert.equal(startedDsh.settled, false)
    assert.equal(startedDsh.worker.engine, 'dsh')
    assert.equal(startedDsh.worker.model, 'mock/worker-dsh')
    assert.equal(rt.isWorkerSession(startedDsh.worker.sessionId), true)
    assert.equal(rt.isLocalAgentSession(startedDsh.worker.sessionId), false)
    assert.deepEqual(selections.get(startedDsh.worker.sessionId), { provider: 'mock', model: 'worker-dsh' })

    // Worker Session flat two-layer guard: blocks nested worker_start & direct ask_user, allows bash & worker_report.
    const dshWorkerSid = startedDsh.worker.sessionId
    assert.match(runGuard(dshWorkerSid, 'worker_start'), /strictly flat/)
    assert.match(runGuard(dshWorkerSid, 'ask_user'), /worker_ask_router/)
    assert.equal(runGuard(dshWorkerSid, 'bash'), undefined)
    assert.equal(runGuard(dshWorkerSid, 'worker_report'), undefined)

    // Worker reports structured result and finishes turn.
    const reportTool = rt.teamTools.find(t => t.name === 'worker_report')
    await reportTool.execute({
      status: 'completed',
      summary: 'Config parsed: 3 active flags.',
      artifacts: [{ path: 'config.json', detail: 'Validated schema' }],
      verification: ['schema check passed'],
    }, { agent: { id: dshWorkerSid, session: { id: dshWorkerSid } } })
    emit('session/event', { id: dshWorkerSid }, { type: 'turn/end', data: {} })
    const updatedDsh = rt.workerById(startedDsh.worker.id)
    assert.equal(updatedDsh.status, 'completed')
    assert.equal(updatedDsh.report.summary, 'Config parsed: 3 active flags.')
    assert.equal(updatedDsh.report.structured, true)

    // 3a Warm follow-up reuses the exact same Worker Session and increments runCount.
    const followup = await rt.sendWorker({
      botId: routerBot.id,
      workerId: startedDsh.worker.id,
      message: 'Also check timeout values.',
      waitSec: 0,
    })
    assert.equal(followup.worker.sessionId, dshWorkerSid)
    assert.equal(followup.worker.runCount, 2)
    assert.equal(followup.worker.status, 'running')

    // Worker asks Router via worker_ask_router -> transitions to needs_input.
    const askTool = rt.teamTools.find(t => t.name === 'worker_ask_router')
    await askTool.execute({
      question: 'Should we raise timeout to 30s?',
      options: ['Yes (30s)', 'Keep 15s'],
    }, { agent: { id: dshWorkerSid, session: { id: dshWorkerSid } } })
    assert.equal(rt.workerById(startedDsh.worker.id).status, 'needs_input')
    assert.equal(rt.workerById(startedDsh.worker.id).pendingQuestion.question, 'Should we raise timeout to 30s?')

    // Start a Local Agent CLI Worker Session via named profile "coding".
    const startedCli = await rt.startWorker({
      botId: routerBot.id,
      parentSessionId: routerSid,
      title: 'Fix auth bug',
      goal: 'Fix token expiry handling and run tests',
      profile: 'coding',
      waitSec: 0,
    })
    assert.equal(startedCli.worker.engine, 'local_cli')
    assert.equal(startedCli.worker.profileId, 'coding')
    assert.equal(startedCli.worker.model, 'local-codex-cli/default')
    assert.equal(rt.isLocalAgentSession(startedCli.worker.sessionId), true)
    assert.equal(rt.isLocalAgentSession(routerSid), false)

    // Stop CLI worker cleanly.
    const stopped = await rt.stopWorker({ botId: routerBot.id, workerId: startedCli.worker.id, reason: 'Superseded' })
    assert.equal(stopped.status, 'stopped')

    // Read worker log and list workers via real /api/bot registered channel routes.
    const listRes = await host.call('worker-list', { botId: routerBot.id })
    assert.equal(listRes.ok, true)
    assert.equal(listRes.value.workers.length, 2)
    const readRes = await host.call('worker-read', { botId: routerBot.id, workerId: startedDsh.worker.id })
    assert.equal(readRes.ok, true)
    assert.equal(readRes.value.worker.id, startedDsh.worker.id)
    assert.ok(readRes.value.entries.length >= 2)

    // Deleting the Bot cascades to archive all of its Worker Sessions.
    await rt.deleteBot(routerBot.id)
    assert.equal(rt.workerById(startedDsh.worker.id), undefined)
    assert.equal(rt.workerById(startedCli.worker.id), undefined)
    assert.equal(archived.has(dshWorkerSid), true)
    assert.equal(archived.has(startedCli.worker.sessionId), true)
  } finally {
    host.cleanup()
  }
})

test('client helpers pass workMode and prioritize needs_input/running workers', () => {
  const payload = createPayload({
    name: 'Chief Router',
    look: { shape: 'orb', color: '#4f46e5' },
    model: 'mock/fast',
    workMode: 'router',
  })
  assert.equal(payload.workMode, 'router')

  const directPayload = createPayload({
    name: 'Normal Bot',
    look: { shape: 'orb', color: '#4f46e5' },
    model: 'mock/fast',
    workMode: 'direct',
  })
  assert.equal(directPayload.workMode, undefined)

  const bot = {
    id: 'b1',
    name: 'Router',
    workers: [
      { id: 'ws_done', status: 'completed', updatedAt: 300 },
      { id: 'ws_run', status: 'running', updatedAt: 100 },
      { id: 'ws_ask', status: 'needs_input', updatedAt: 50 },
      { id: 'ws_room', status: 'running', roomId: 'r1', updatedAt: 400 },
    ],
  }
  const dmWorkers = workersForConversation({ bot, roster: { byId: { b1: bot } } })
  assert.deepEqual(dmWorkers.map(w => w.id), ['ws_ask', 'ws_run', 'ws_done'])
  assert.equal(activeWorkerCount(dmWorkers), 2)

  const roomWorkers = workersForConversation({
    room: { id: 'r1', members: ['b1'] },
    roster: { byId: { b1: bot } },
  })
  assert.deepEqual(roomWorkers.map(w => w.id), ['ws_room'])
})
