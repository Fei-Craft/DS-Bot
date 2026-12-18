import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { install } from '../src/host/worker-sessions.js'

const bot = { id: 'b', sessionId: 'dm', workMode: 'router', name: 'Tester', model: 'test/model', workerModel: 'local-acp-fake/default' }
const brief = { botId: bot.id, title: 'Draft', input: ['Draft only'], model: bot.model }
const done = { status: 'completed', summary: 'Drafted.' }
const begin = (db, key, sid) => {
  const { worker } = db.workers.accept(brief, key)
  return db.workers.change(worker, ['queued'], { sessionId: sid, status: 'running' })
}

function runtime(ctx, db, patch = {}) {
  const rt = {
    ctx, coordDb: db, existingCoordDb: () => db, onAdopted() {}, teamTools: [],
    chatOwners: new Map([['dm', 'b']]), taskOwners: new Map(), groupOwners: new Map(),
    botOf: id => id === bot.id ? bot : undefined, selfOf: id => id === 'dm' ? 'b' : undefined,
    chatOf: () => bot.sessionId, readOnly() {}, workDirOf() {}, teamFolder() {},
    save: async () => {}, redactSecrets: value => value, warn() {},
    ...patch,
  }
  install(rt)
  return rt
}

test('accept once; stale completions and a failed publication must not lose or duplicate a result', () => {
  const db = openCoordinationDb({ path: ':memory:' })
  try {
    const run = begin(db, 'user:1', 's1')
    assert.equal(db.workers.accept(brief, 'user:1').created, false)
    const amend = db.workers.amend(run, 'add totals', 'user:2')
    assert.equal(amend.worker.status, 'running')
    assert.equal(db.workers.amend(run, 'add totals', 'user:2').created, false)
    const next = db.workers.settle(run, done, assert.fail)
    assert.deepEqual(next.input, ['add totals'])
    assert.notEqual(next.runId, run.runId)
    assert.equal(db.workers.settle(run, done, assert.fail), undefined)
    const current = db.workers.change(next, ['queued'], { status: 'running' })
    assert.throws(() => db.workers.settle(current, done, () => {
      db.ensureForegroundWork({ botId: bot.id })
      throw Error('disk full')
    }), /disk full/)
    assert.equal(db.getForegroundWork(bot.id), undefined)
    assert.equal(db.workers.get(current.id).status, 'running')
    db.workers.change(current, ['running'], { status: 'stopping' })
    assert.equal(db.workers.settle(current, done, assert.fail), undefined)
    db.workers.settle(current, { status: 'stopped' }, () => {})
    assert.equal(db.workers.settle(current, done, assert.fail), undefined)
    assert.equal(db.workers.get(current.id).status, 'stopped')
  } finally {
    db.close()
  }
})

test('cold restart pauses uncertain effects; never replays a command or posts a second note', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsb-worker-restart-'))
  const db = openCoordinationDb({ home: dir.path })
  const run = begin(db, 'once', 'worker')
  db.close()
  const reopened = openCoordinationDb({ home: dir.path })
  const ctx = new Context()
  try {
    const rt = runtime(ctx, reopened, { readSessionEvidence: async () => ({ status: 'not_found', events: [] }), createSession: assert.fail })
    await rt.recoverWorkers()
    await rt.recoverWorkers()
    assert.equal(reopened.workers.get(run.id).status, 'needs_verification')
    const notes = reopened.listInbox('fg:b', { includeNotes: true })
    assert.equal(notes.length, 1)
    assert.equal(notes[0].kind, 'note')
    assert.deepEqual(reopened.peekReady(), [])
    assert.throws(() => rt.sendWorker('other', run.id, 'try again'), /Unknown Worker/)
    await assert.rejects(() => rt.stopWorker('other', run.id), /Unknown Worker/)
    const uncertain = reopened.workers.get(run.id)
    const { worker } = reopened.workers.amend(uncertain, 'Check the receipt only', 'check')
    assert.equal(worker.sessionId, undefined, 'never rehydrate the interrupted command to verify it')
    assert.deepEqual(worker.previousSessions, ['worker'])
    assert.equal(worker.input.at(-1), 'Check the receipt only')
    assert.ok(!worker.input.join(' ').includes('Draft only'))
  } finally {
    await ctx.fiber.dispose()
    reopened.close()
  }
})

test('Router hands off to a real DSH loop and ACP adapter, independent of its own model and context', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsb-worker-acp-'))
  const db = openCoordinationDb({ home: dir.path })
  const ctx = new Context()
  const records = new Map()
  const trace = join(dir.path, 'trace.jsonl')
  const fixture = join(import.meta.dirname, 'fixtures/fake-acp.mjs')
  await mountAgentLoopTestDependencies(ctx)
  const adapter = new LocalAgentAdapter({
    rt: { ctx, warn() {} },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [] }],
    findExecutable: path => path,
    spawnEngine: (_, route, spec) => new AcpEngine(route, {
      ...spec, command: process.execPath, args: [fixture, '--record', trace],
    }, { findExecutable: path => path }),
    record: id => records.get(id), saveRecord: (id, record) => records.set(id, record),
    presetFor: () => 'read-only', cwdFor: async () => dir.path, probeCwd: () => dir.path, toolsFor: () => [],
  })
  try {
    ctx.llm.registerAdapter(['local-acp-fake'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const agents = new Map()
    const gate = Promise.withResolvers()
    const rt = runtime(ctx, db, {
      resolveModel: async model => model,
      createSession: async () => {
        await gate.promise
        const agent = await ctx.agentLoop.create(SessionId('ws'), { provider: 'local-acp-fake', model: 'default' }, { cwd: dir.path })
        agents.set(agent.id, agent)
        return agent.id
      },
      withSessionLease: (_sid, fn) => fn(), resolveAgent: async sid => agents.get(sid),
      hideBotUnusedTools() {}, refreshToolScopeForSession() {}, applyPermission: async () => {},
      selectSessionModel: async (sid, selection) => agents.get(sid).model.select(selection),
    })
    const tool = name => rt.teamTools.find(t => t.name === name)
    const exec = { agent: { id: 'dm', session: { snapshotEvents: () => [] } }, callId: 'one' }
    const start = async () => JSON.parse(await tool('worker_start').execute({ title: 'Mode', goal: 'show-mode' }, exec))
    const accepted = await start()
    assert.equal(accepted.status, 'queued')
    assert.equal((await start()).id, accepted.id)
    assert.equal(rt.workerToolAllowed('dm', 'bash'), false)
    assert.equal(rt.workerToolAllowed('dm', 'run_code'), false)
    gate.resolve()
    for (let i = 0; i < 200 && !db.workers.get(accepted.id).report; i++) await delay(25)
    const w = db.workers.get(accepted.id)
    assert.equal(w.report?.summary, 'mode: ask; refused: 0', JSON.stringify(w.report))
    assert.equal(rt.workerToolAllowed(w.sessionId, 'worker_start'), false)
    assert.equal(rt.workerToolAllowed(w.sessionId, 'worker_report'), true)
    assert.equal(rt.workerToolAllowed(w.sessionId, 'read_own_chat'), false)
    assert.equal(rt.workerToolAllowed('dm', 'worker_report'), false)
    assert.equal(rt.workerToolAllowed('plain', 'worker_start'), false)
    const calls = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const requests = calls.filter(c => c.method === 'session/prompt')
    assert.equal(requests.length, 1)
    assert.equal(records.get(w.sessionId).cliSessionId, requests[0].params.sessionId)
    assert.equal(records.has('dm'), false)
    const [note] = db.listInbox('fg:b', { includeNotes: true })
    assert.match(note.payload.renderedText, /mode: ask/)
    assert.doesNotMatch(note.payload.renderedText, /show-mode|agent_thought_chunk/)
  } finally {
    await adapter.dispose()
    await ctx.fiber.dispose()
    db.close()
  }
})
