import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createRuntime } from '../index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { bookFile } from '../src/host/ledger.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { WORKER_LIMITS, WORKER_SCHEMA, workerJournal } from '../src/host/worker-journal.js'
import {
  RECEIPT_SUMMARY_MAX,
  compactResult,
  workerEnvelope,
  workerFullOutput,
  workerJobOutcome,
  workerReceipt,
  workerTurn,
} from '../src/host/worker-receipt.js'
import { normalizeWorkerConfig, workerRoute } from '../src/host/worker-routing.js'
import { install } from '../src/host/worker-sessions.js'
import { isWorkerResultSource } from '../src/shared/worker-source.js'
import { fakeContext } from './fake-ctx.js'
import { addFsOpenHook, createRealDshWebHost, settle } from './web-dm-send-durability-helpers.js'

const bot = { id: 'b', sessionId: 'dm', workMode: 'router', name: 'Tester', model: 'test/model', workerModel: 'local-acp-fake/default' }
const brief = { botId: bot.id, title: 'Draft', input: ['Draft only'], model: bot.model }
const done = { status: 'completed', summary: 'Drafted.' }
const begin = (db, key, sid) => {
  const { worker } = db.workers.accept(brief, key)
  return db.workers.change(worker, ['queued'], { sessionId: sid, status: 'running' })
}
const tempDir = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function runtime(ctx, db, patch = {}) {
  const rt = {
    ctx, coordDb: db, existingCoordDb: () => db, onAdopted() {}, teamTools: [],
    chatOwners: new Map([['dm', 'b']]), taskOwners: new Map(), groupOwners: new Map(), workerOwners: new Map(),
    botOf: id => id === bot.id ? bot : undefined, selfOf: id => id === 'dm' ? 'b' : undefined,
    chatOf: () => bot.sessionId, readOnly() {}, workDirOf() {}, teamFolder() {},
    save: async () => {}, redactSecrets: value => value, warn() {},
    ...patch,
  }
  install(rt)
  return rt
}

test('team profiles and the Bot override select only configured executors', () => {
  const coding = { id: 'coding', model: 'local-test/default' }
  const config = normalizeWorkerConfig({ defaultModel: 'team/default', defaultPreset: 'team-preset', profiles: [coding] })
  assert.equal(workerRoute({ model: bot.model }, config).agentPreset, 'team-preset')
  assert.equal(workerRoute(bot, config).agentPreset, undefined)
  assert.equal(workerRoute(bot, config, { profile: coding.id }).agentPreset, undefined)
  assert.equal(workerRoute({ model: bot.model }, config).model, config.defaultModel)
  assert.equal(workerRoute(bot, config).model, bot.workerModel)
  assert.equal(workerRoute(bot, config, { profile: coding.id }).model, coding.model)
  assert.throws(() => workerRoute(bot, config, { model: 'other/route' }), /configured/)
  assert.throws(() => workerRoute(bot, config, { profile: 'gone' }), /Unknown/)
  assert.throws(() => normalizeWorkerConfig({ profiles: [coding, { ...coding, id: 'Coding' }] }), /Duplicate/)
})

test('a waiting sibling survives restart, a late result cannot wake twice, and an ordinary follow-up is not another batch', async (t) => {
  const dir = tempDir(t, 'dsb-worker-batch-')
  let db = openCoordinationDb({ home: dir })
  const ctx = new Context()
  try {
    const tasks = [{ ...brief, title: 'A' }, { ...brief, title: 'B' }]
    const { workers: [first, second] } = db.workers.acceptBatch(tasks, 'batch-1')
    const replay = db.workers.acceptBatch(tasks, 'batch-1')
    assert.equal(replay.created, false)
    assert.deepEqual(replay.workers.map(w => w.id), [first.id, second.id])
    const waiting = db.workers.settle(first, { status: 'needs_input', summary: 'Which one?' }, () => {})
    db.workers.settle(second, done, assert.fail)
    const follow = db.workers.amend(waiting, 'B', 'answer').worker
    const revision = db.workers.change(follow, ['queued'], { status: 'running', sessionId: 'ws' })
    db.close()
    db = openCoordinationDb({ home: dir })
    const rt = runtime(ctx, db, { readSessionEvidence: async () => ({ status: 'ok', events: [
      { type: 'user/message', data: { source: { idempotencyKey: revision.runId } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Selected B' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ] }) })
    await rt.recoverWorkers()
    await rt.recoverWorkers()
    const inbox = db.listInbox('fg:b', { includeNotes: true })
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].kind, 'result')
    assert.equal(isWorkerResultSource(inbox[0].payload), true)
    assert.match(inbox[0].payload.renderedText, /Selected B/)
    assert.match(inbox[0].payload.renderedText, /Drafted/)
    assert.equal(db.peekReady().length, 1)
    assert.deepEqual(rt.publicWorkersOf('b').map(w => w.batchClosed), [true, true])
    assert.equal(db.workers.settle(revision, done, assert.fail), undefined)
    const next = db.workers.amend(db.workers.get(first.id), 'Check', 'later').worker
    assert.equal(next.delivery, 'synthesize', 'the batch is closed, so a later round needs its own reply')
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a group receipt can only be inspected and answered in the originating room; recovery never sends it to the DM', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  const posts = []
  try {
    const room = { id: 'r', members: [bot.id] }
    const rt = runtime(ctx, db, {
      groupOwners: new Map([['group', { roomId: room.id, botId: bot.id }]]),
      roomOf: id => id === room.id ? room : undefined,
      postWorkerReceipt: async (target, sender, runId) => posts.push([target.id, sender.id, runId]),
    })
    const { worker } = db.workers.accept({ ...brief, roomId: room.id }, 'group-call')
    db.workers.settle(worker, done, assert.fail)
    assert.equal(rt.isRouterPrimarySession('group'), true)
    assert.equal(rt.workerToolAllowed('group', 'worker_batch'), false)
    assert.throws(() => rt.sendWorker(bot.id, worker.id, 'private note'), /Unknown Worker/)
    await assert.rejects(() => rt.stopWorker(bot.id, worker.id, 'other'), /Unknown Worker/)
    await assert.rejects(() => rt.inspectWorker(bot.id, worker.id), /Unknown Worker/)
    assert.deepEqual(await rt.inspectWorker(bot.id, worker.id, room.id), [])
    await rt.recoverWorkers()
    await rt.recoverWorkers()
    assert.deepEqual(posts, [[room.id, bot.id, worker.runId]])
    assert.equal(db.getForegroundWork(bot.id), undefined)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('stopping a waiting group Worker commits a distinct receipt even before the question is acknowledged', async () => {
  for (const status of ['needs_input', 'blocked']) {
    const db = openCoordinationDb({ path: ':memory:' })
    const ctx = new Context()
    const posts = []
    const firstPost = Promise.withResolvers()
    const release = Promise.withResolvers()
    try {
      const room = { id: 'r', members: [bot.id] }
      const rt = runtime(ctx, db, {
        roomOf: () => room,
        postWorkerReceipt: async (_room, _bot, id, text) => {
          posts.push({ id, text })
          if (posts.length === 1) {
            firstPost.resolve()
            await release.promise
          }
        },
      })
      const { worker } = db.workers.accept({ ...brief, roomId: room.id }, 'start')
      db.workers.settle(worker, { status, summary: 'Pick a file?' }, assert.fail)
      const recovery = rt.recoverWorkers()
      await firstPost.promise
      const stopped = await rt.stopWorker(bot.id, worker.id, room.id)
      assert.equal(stopped.status, 'stopped')
      assert.notEqual(db.workers.get(worker.id).runId, worker.runId)
      release.resolve()
      await recovery
      await rt.stopWorker(bot.id, worker.id, room.id)
      await rt.recoverWorkers()
      assert.equal(posts.length, 2)
      assert.notEqual(posts[0].id, posts[1].id)
      assert.match(posts[0].text, /Pick a file/)
      assert.match(posts[1].text, /Stopped/)
      assert.deepEqual(db.workers.pendingRooms(), [])
    } finally {
      release.resolve()
      await ctx.fiber.dispose()
      db.close()
    }
  }
})

test('a failed room delivery cannot suppress a stop or replay the question after the stop', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const room = { id: 'r', members: [bot.id] }
    const posts = []
    let offline = true
    const rt = runtime(ctx, db, {
      roomOf: () => room,
      postWorkerReceipt: async (_room, _bot, id) => {
        if (offline) throw new Error('Room ledger temporarily unavailable')
        posts.push(id)
      },
    })
    const { worker } = db.workers.accept({ ...brief, roomId: room.id }, 'question')
    db.workers.settle(worker, { status: 'blocked', summary: 'Which one?' }, assert.fail)
    await rt.recoverWorkers()
    assert.equal(db.workers.pendingRooms().length, 1)
    await rt.stopWorker(bot.id, worker.id, room.id)
    const stop = db.workers.get(worker.id)
    assert.equal(stop.status, 'stopped')
    assert.equal(db.workers.pendingRooms().length, 2)
    offline = false
    await rt.recoverWorkers()
    await rt.recoverWorkers()
    assert.deepEqual(posts, [worker.runId, stop.runId])
    assert.deepEqual(db.workers.pendingRooms(), [])
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('history pages preserve active, waiting and blocked work without leaking between conversations', () => {
  const db = openCoordinationDb({ path: ':memory:' })
  try {
    const { workers } = db
    const running = begin(db, 'active', 'active-session')
    for (const status of ['needs_input', 'blocked']) {
      workers.settle(workers.accept(brief, status).worker, { status, summary: 'Which scope?' }, () => {})
    }
    const ids = new Set()
    for (let i = 0; i < 60; i++) {
      const w = workers.accept(brief, `past-${i}`).worker
      workers.settle(w, done, () => {})
      ids.add(w.id)
    }
    workers.settle(workers.accept({ ...brief, roomId: 'r' }, 'room').worker, done, assert.fail)
    workers.accept({ ...brief, botId: 'other', roomId: 'r' }, 'other-room-member')
    assert.equal(workers.page(undefined, 'r').length, 2)
    assert.deepEqual(workers.page(bot.id, 'r').map(w => w.botId), [bot.id])
    assert.equal(workers.page('other').length, 0)
    assert.ok(workers.hasPending(bot.id))
    const first = workers.page(bot.id)
    assert.equal(first.length, 28)
    assert.ok(first.some(w => w.id === running.id))
    assert.ok(first.some(w => w.status === 'blocked'))
    const cursor = first.at(-1)
    assert.ok(cursor.hasOlder)
    workers.settle(workers.accept(brief, 'new').worker, done, () => {})
    const second = workers.page(bot.id, undefined, cursor)
    const third = workers.page(bot.id, undefined, second.at(-1))
    assert.equal(second.length, 25)
    assert.equal(third.length, 10)
    assert.equal(third.at(-1).hasOlder, undefined)
    assert.deepEqual(new Set([...first.slice(3), ...second, ...third].map(w => w.id)), ids)
    assert.ok(workers.get(third.at(-1).id))
  } finally {
    db.close()
  }
})

test('a peer request changes turn permissions without changing Router session ownership', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const rt = runtime(ctx, undefined, {
    live: new Map(), groupOwners: new Map([['member', { botId: bot.id, roomId: 'room' }]]),
  })
  for (const id of ['dm', 'member']) {
    for (const role of ['user', 'request', 'user']) {
      rt.live.set(id, { info: { role } })
      assert.equal(rt.isRouterPrimarySession(id, { includePeerTurns: true }), true)
      assert.equal(rt.workerToolAllowed(id, 'worker_start'), role === 'user')
    }
  }
})

test('a late Router decision cannot restart a Worker stopped while the answer was being generated', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const w = begin(db, 'needs-decision', 'ask')
    const waiting = db.workers.settle(w, { status: 'blocked', askRouter: true, summary: 'Which branch?' }, () => {})
    const rt = runtime(ctx, db)
    const send = rt.teamTools.find(t => t.name === 'worker_send')
    const stopped = await rt.stopWorker(bot.id, w.id)
    const stoppedRun = db.workers.get(w.id).runId
    const answer = expected_revision => send.execute({ worker_id: w.id, expected_revision, message: 'Try main' },
      { agent: { id: 'dm' }, callId: 'answer' })
    await assert.rejects(answer(waiting.revision), /Worker changed/)
    await assert.rejects(answer(undefined), /revision/)
    assert.equal(db.workers.get(w.id).status, 'stopped')
    assert.equal(db.workers.get(w.id).runId, stoppedRun)
    assert.equal(db.workers.get(w.id).runCount, 1)
    assert.ok(stopped.revision > waiting.revision)
    assert.equal(JSON.parse(await answer(stopped.revision)).status, 'queued')
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a group decision cannot be overwritten by a later report in the same turn', async t => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const { worker } = db.workers.accept({ ...brief, roomId: 'r' }, 'question')
  db.workers.change(worker, ['queued'], { status: 'running', sessionId: 'ws' })
  const rt = runtime(ctx, db, { onAdopted: index => { index() }, roomOf: () => ({ id: 'r', members: [bot.id] }) })
  const call = (name, args) => rt.teamTools.find(tool => tool.name === name).execute(args, { agent: { id: 'ws' } })
  await call('worker_ask_router', { question: 'Which file?' })
  await assert.rejects(call('worker_report', done), /decision/)
  assert.equal(db.workers.get(worker.id).candidate.summary, 'Which file?')
})

test('a Worker decision wakes the Router once only after turn end; a late direct answer stays silent at the newest turn', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  const worker = begin(db, 'ask', 'ask-sid')
  const late = db.workers.accept({ ...brief, parentTurn: 1, parentSessionId: 'dm' }, 'late').worker
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  let wakes = 0
  try {
    const rt = runtime(ctx, db, {
      onAdopted: index => { index() },
      latestTurnOf: () => 3, kickScheduler: () => { wakes++ },
      readSessionEvidence: async sid => ({ status: 'ok', events: [
        { type: 'user/message', data: { source: { idempotencyKey: sid === 'ask-sid' ? worker.runId : late.runId } } }, end,
      ] }),
    })
    const ask = rt.teamTools.find(tool => tool.name === 'worker_ask_router')
    assert.equal(rt.workerToolAllowed('dm', ask.name), false)
    assert.equal(rt.workerToolAllowed('ask-sid', ask.name), true)
    await ask.execute({ question: 'Which quarter?' }, { agent: { id: 'ask-sid' } })
    assert.equal(db.workers.get(worker.id).status, 'running')
    assert.equal(db.getForegroundWork(bot.id), undefined)
    db.workers.change(late, ['queued'], { status: 'running', sessionId: 'late-sid', candidate: done })
    await rt.recoverWorkers()
    await rt.recoverWorkers()
    assert.equal(wakes, 1)
    const blocked = db.workers.get(worker.id)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.report.execution, 'waiting')
    const delivered = db.workers.get(late.id)
    assert.equal(delivered.parentTurn, 1)
    assert.equal(delivered.resultTurn, 3)
    const messages = db.listInbox('fg:b', { includeNotes: true })
    assert.deepEqual(messages.map(m => m.kind).sort(), ['note', 'result'])
    assert.match(messages.find(m => m.kind === 'result').payload.renderedText, /Which quarter\?/)
    assert.equal(db.workers.amend(blocked, 'Q3', 'decision').worker.status, 'queued')
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a Worker result wakes the Bot to report unless the dispatch asked for a card or silence', async () => {
  for (const [delivery, status, wakes] of [
    [undefined, 'completed', true], [undefined, 'partial', true], [undefined, 'failed', true],
    ['direct', 'completed', false], ['silent', 'completed', false],
  ]) {
    const ctx = new Context()
    const db = openCoordinationDb({ path: ':memory:' })
    const kicks = []
    try {
      const rt = runtime(ctx, db, {
        kickScheduler: async target => kicks.push(target),
        resolveModel: () => new Promise(() => {}),
      })
      const start = rt.teamTools.find(t => t.name === 'worker_start')
      const exec = { agent: { id: 'dm', session: { snapshotEvents: () => [] } }, callId: 'start' }
      const { id } = JSON.parse(await start.execute({ title: 'Check', goal: 'Check', answer_only: true, ...(delivery ? { delivery } : {}) }, exec))
      await delay(0)
      db.workers.change(db.workers.get(id), ['queued', 'starting'], {
        status: 'running', sessionId: 'ws', candidate: { status, summary: 'Checked.' },
      })
      await rt.recoverWorkers()
      const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
      ctx.emit('session/event', { id: 'ws', snapshotEvents: () => [
        { type: 'user/message', data: { source: { idempotencyKey: db.workers.get(id).runId } } }, end,
      ] }, end)
      await delay(0)
      const label = `${delivery ?? 'default'} ${status}`
      assert.equal(db.workers.get(id).status, status, label)
      const [receipt] = db.listInbox('fg:b', { includeNotes: true })
      assert.equal(receipt.kind, wakes ? 'result' : 'note', label)
      assert.equal(isWorkerResultSource(receipt.payload), wakes, label)
      assert.equal(db.peekReady().length, wakes ? 1 : 0, label)
      assert.deepEqual(kicks, wakes ? [{ botId: bot.id }] : [], label)
    } finally {
      await ctx.fiber.dispose()
      db.close()
    }
  }
})

test('the user starts a Worker on any model: once per request, with a card and without waking the Bot', async (t) => {
  const dir = tempDir(t, 'dsb-worker-user-')
  const db = openCoordinationDb({ home: dir })
  try {
    const rt = runtime(new Context(), db, { chatTail: () => ({ latestTurn: 4 }) })
    const row = rt.startUserWorker('b', { goal: ' Fix login\nKeep the API ', model: 'other/model' }, 'k')
    assert.deepEqual(rt.startUserWorker('b', { goal: 'Fix login', model: 'other/model' }, 'k').look, row.look, 'a Worker keeps its color')
    assert.equal(rt.startUserWorker('b', { goal: 'Fix login', model: 'other/model' }, 'k').id, row.id)
    assert.deepEqual([row.title, row.model, row.delivery, row.parentSessionId], ['Fix login', 'other/model', 'direct', 'dm'])
    assert.equal(row.parentTurn, 4, 'a chat not opened since a restart still has its last turn')
    assert.throws(() => rt.startUserWorker('b', { goal: 'x', model: 'm/x', profile: 'coding' }, 'k0'), /Unknown Worker profile|not both/)
    assert.equal(rt.startUserWorker('b', { goal: 'x', model: 'other/model', effort: 'max' }, 'k4').effort, 'max')
    assert.equal(rt.startUserWorker('b', { goal: 'x', effort: null }, 'k5').effort, undefined, 'null is the level of the model itself')
    assert.throws(() => rt.startUserWorker('b', { goal: ' ' }, 'k2'), /needs a goal/)
    for (const model of ['bad-ref', 'other/', 'other/ ', 7]) assert.throws(() => rt.startUserWorker('b', { goal: 'x', model }, 'k6'), /Choose a Worker model/)
    assert.equal(rt.startUserWorker('b', { goal: 'x', model: 'other/My Model' }, 'k7').model, 'other/My Model')
    assert.throws(() => rt.startUserWorker('nobody', { goal: 'x' }, 'k3'), /Unknown Bot/)
    const settle = () => {
      const w = db.workers.get(row.id)
      const running = db.workers.change(w, [w.status], { sessionId: 'ws', status: 'running' })
      return db.workers.settle(running, done, () => {})
    }
    settle()
    db.workers.amend(db.workers.get(row.id), 'And the docs', 'k4', undefined, 1)
    assert.equal(db.workers.get(row.id).delivery, 'direct', 'a follow-up keeps its result card')
  } finally { db.close() }
})

test('a follow-up on settled private work reports back; answers, silent work and groups keep their delivery', () => {
  const db = openCoordinationDb({ path: ':memory:' })
  try {
    const follow = (patch, report) => {
      const { worker } = db.workers.accept({ ...brief, ...patch }, JSON.stringify([patch, report]))
      const settled = db.workers.settle(worker, report, () => {})
      return db.workers.amend(settled, 'Continue', undefined).worker.delivery
    }
    assert.equal(follow({ delivery: 'direct' }, done), 'synthesize')
    assert.equal(follow({ delivery: 'direct' }, { status: 'needs_input', summary: 'Which?' }), 'direct')
    assert.equal(follow({ delivery: 'silent' }, done), 'silent')
    assert.equal(follow({ delivery: 'direct', roomId: 'room' }, done), 'direct')
    const { workers: [first] } = db.workers.acceptBatch([{ ...brief, title: 'A' }, { ...brief, title: 'B' }], 'open-batch')
    const early = db.workers.settle(first, done, assert.fail)
    assert.equal(db.workers.amend(early, 'Continue', undefined).worker.delivery, 'aggregate', 'an open batch still answers once')
  } finally {
    db.close()
  }
})

test('stopping a synthesized IM Worker notifies the original chat without waking the Router', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const imOrigin = { connId: 'one', chatKey: 'from', senderId: 'u', binding: 'bot:b' }
  const { worker } = db.workers.accept({ ...brief, imOrigin, delivery: 'synthesize' }, 'stop-synthesis')
  const rt = runtime(ctx, db, { kickScheduler: assert.fail })
  await rt.stopWorker(bot.id, worker.id)
  await rt.recoverWorkers()
  const pending = db.workers.pendingRoomIm()
  assert.equal(pending.length, 1)
  assert.deepEqual(pending[0].imOrigin, imOrigin)
  assert.match(pending[0].imText, /stopped/)
  assert.deepEqual(db.peekReady(), [])
})

test('silent IM delivery suppresses only successful receipts, not failures or uncertainty', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const imOrigin = { connId: 'one', chatKey: 'from', binding: 'bot:b' }
  const events = new Map()
  for (const status of ['completed', 'reported', 'partial', 'failed', 'needs_verification', 'needs_input']) {
    const { worker } = db.workers.accept({ ...brief, imOrigin, delivery: 'silent', answerOnly: status === 'completed' }, status)
    db.workers.change(worker, ['queued'], {
      sessionId: status, status: 'running', candidate: { status: status === 'reported' ? 'completed' : status, summary: status },
    })
    if (status !== 'needs_verification') events.set(status, [
      { type: 'user/message', data: { source: { idempotencyKey: worker.runId } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ])
  }
  const rt = runtime(ctx, db, {
    readSessionEvidence: async sid => ({ events: events.get(sid) }),
  })
  await rt.recoverWorkers()
  await rt.recoverWorkers()
  const pending = db.workers.pendingRoomIm()
  assert.deepEqual(pending.map(w => w.imOrigin.chatKey), Array(4).fill('from'))
  assert.deepEqual(pending.map(w => db.workers.get(w.id).status).sort(), ['failed', 'needs_input', 'needs_verification', 'partial'])
})

test('a replaced foreground receives direct, IM, question and batch receipts exactly once, even before its first turn', async () => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  const origin = { connId: 'test', chatKey: 'from', binding: 'b' }
  const previous = { ...brief, parentSessionId: 'dm', parentTurn: 9, imOrigin: origin, generation: 'dm' }
  try {
    db.ensureForegroundWork({ botId: bot.id, sessionId: 'dm' })
    const jobs = [
      ...['direct', 'needs_input', 'decision'].map(name => db.workers.accept({ ...previous, title: name }, name).worker),
      ...db.workers.acceptBatch([previous, previous], 'batch').workers,
    ]
    const events = new Map()
    for (const w of jobs) {
      const candidate = w.title === 'needs_input' ? { status: 'needs_input', summary: 'Pick one?' }
        : w.title === 'decision' ? { status: 'blocked', askRouter: true, summary: 'Which quarter?' } : done
      db.workers.change(w, ['queued'], { status: 'running', sessionId: w.id, candidate })
      events.set(w.id, [
        { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ])
    }
    const replacement = { ...bot, sessionId: 'new-part', foregroundNoteGeneration: 'new-part' }
    const rt = runtime(ctx, db, {
      chatOf: () => replacement.sessionId, botOf: () => replacement,
      readSessionEvidence: async sid => ({ status: 'ok', events: events.get(sid) }),
    })
    await rt.recoverWorkers()
    await rt.recoverWorkers()
    const inbox = db.listInbox('fg:b', { includeNotes: true })
    assert.equal(inbox.length, 4)
    assert.ok(inbox.every(m => m.payload.foregroundGeneration === 'new-part'))
    const wakes = inbox.filter(m => m.kind === 'result')
    assert.equal(wakes.length, 2)
    assert.equal(wakes.filter(m => m.payload.senderName === 'Workers').length, 1)
    assert.ok(wakes.every(m => m.payload.imOrigin.chatKey === origin.chatKey))
    const posted = db.workers.pendingRoomIm()
    assert.equal(posted.length, 2)
    assert.ok(posted.every(m => m.imOrigin.binding === origin.binding))
    assert.ok(posted.some(m => m.imText.includes('Pick one?')))
    const direct = () => db.workers.get(jobs[0].id)
    assert.equal(direct().parentSessionId, 'dm')
    assert.equal(direct().resultSessionId, 'new-part')
    assert.equal(direct().resultTurn, null)
    for (const turn of [1, 2]) ctx.emit('session/event', { id: 'new-part' }, { type: 'turn/start', data: { turn } })
    assert.equal(direct().resultTurn, 1)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('an unavailable journal during settlement and its timer retry never loses or reruns the finished turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  const run = begin(db, 'offline', 'completed-session')
  let reads = 0
  let retries = 0
  try {
    const rt = runtime(ctx, db, {
      warn: message => { if (message.includes('retrying worker receipt')) retries++ },
      createSession: assert.fail,
      readSessionEvidence: async () => {
        reads++
        rt.coordDb = { get workers() { throw Error('SQLite temporarily unavailable') } }
        return { status: 'ok', events: [
          { type: 'user/message', data: { source: { idempotencyKey: run.runId } } },
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Already finished' }] } } },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ] }
      },
    })
    await rt.recoverWorkers()
    assert.equal(retries, 1)
    t.mock.timers.tick(1000)
    assert.equal(retries, 2)
    assert.equal(db.workers.get(run.id).status, 'running')
    rt.coordDb = db
    t.mock.timers.tick(2000)
    assert.equal(db.workers.get(run.id).report.summary, 'Already finished')
    assert.equal(db.listInbox('fg:b', { includeNotes: true }).length, 1)
    assert.equal(reads, 1)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('late results skip hidden exchanges, including ones hidden only after settlement', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const state = { exchangeTurns: { dm: [5, 6] } }
    const { worker } = db.workers.accept({ ...brief, parentSessionId: 'dm', parentTurn: 1 }, 'hidden')
    db.workers.change(worker, ['queued'], { status: 'running', sessionId: 'ws', candidate: done })
    const rt = runtime(ctx, db, {
      state, latestTurnOf: () => 6,
      readSessionEvidence: async () => ({ status: 'ok', events: [
        { type: 'user/message', data: { source: { idempotencyKey: worker.runId } } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ] }),
    })
    await rt.recoverWorkers()
    assert.equal(db.workers.get(worker.id).resultTurn, 4)
    state.exchangeTurns.dm.push(4)
    assert.equal(rt.publicWorkersOf(bot.id)[0].resultTurn, 3)
    assert.equal(db.listInbox('fg:b', { includeNotes: true }).length, 1)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

for (const restart of [false, true]) test(`a receipt on a clean part is pinned to the first visible turn after hidden turns (restart=${restart})`, async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const state = { exchangeTurns: { fresh: [] } }
    const { worker } = db.workers.accept({ ...brief, parentTurn: 2, parentSessionId: 'dm' }, 'late')
    db.workers.settle(worker, done, () => {}, { sessionId: 'fresh', turn: null })
    const rt = runtime(ctx, db, { state, chatOf: () => 'fresh' })
    await rt.recoverWorkers()
    const start = turn => ctx.emit('session/event', { id: 'fresh' }, { type: 'turn/start', data: { turn } })
    const end = turn => ctx.emit('session/event', { id: 'fresh' }, { type: 'turn/end', data: { turn } })
    const anchor = () => rt.publicWorkersOf(bot.id)[0].resultTurn
    for (const turn of [1, 2, 3]) {
      start(turn)
      state.exchangeTurns.fresh.push(turn)
      end(turn)
      assert.equal(anchor(), null, 'stay at the tail during a hidden exchange')
      assert.equal(db.workers.get(worker.id).resultTurn, turn, 'keep tracking the provisional anchor without a restart')
      if (restart && turn === 2) await rt.recoverWorkers()
    }
    start(4)
    end(4)
    start(5)
    assert.equal(anchor(), 4)
    assert.equal(db.workers.get(worker.id).resultTurn, 4)
    await rt.recoverWorkers()
    assert.equal(anchor(), 4)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a job settling between the turn snapshot and registry read uses fresh outcome evidence', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const w = begin(db, 'racing-job', 'job-session')
  db.workers.change(w, ['running'], { candidate: done, answerOnly: true })
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  const events = [
    { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
    { type: 'job/registered', data: { jobId: 'j' } }, end,
  ]
  const session = { id: w.sessionId, snapshotEvents: () => events.slice() }
  runtime(ctx, db, {
    onAdopted: index => { index() },
    runningJobs() {
      if (events.at(-1) === end) events.push({ type: 'job/settled', data: { jobId: 'j', status: 'completed', exitCode: 0 } })
      return []
    },
  })
  ctx.emit('session/event', session, end)
  await settle(() => db.workers.get(w.id).report)
  assert.equal(db.workers.get(w.id).status, 'completed')
  assert.equal(db.listInbox('fg:b', { includeNotes: true }).length, 1)
})

for (const stop of [false, true]) test(`an unavailable jobs registry cannot hold a Worker slot forever (stop=${stop})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const w = begin(db, 'unavailable', 'jobs-sid')
  const events = [
    { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  let available = true
  const rt = runtime(ctx, db, {
    runningJobs: () => available ? [{ id: 'still-running' }] : undefined,
    resolveAgent: async () => ({ cancel() {}, whenIdle: async () => {} }),
    stopSessionJobs: async () => {},
    readSessionEvidence: async () => ({ status: 'ok', events }),
  })
  await rt.recoverWorkers()
  if (stop) await rt.stopWorker(bot.id, w.id)
  const tick = async () => { t.mock.timers.tick(5000); await new Promise(resolve => setImmediate(resolve)) }
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(db.workers.get(w.id).status, stop ? 'stopping' : 'running', 'no deadlines on known live jobs')
  available = false
  await tick()
  assert.equal(db.workers.hasPending(bot.id), true, 'a temporary outage is not a terminal outcome')
  for (let i = 0; i < 4; i++) await tick()
  assert.equal(db.workers.get(w.id).status, 'needs_verification')
  assert.equal(db.workers.hasPending(bot.id), false)
  assert.equal(db.listInbox('fg:b', { includeNotes: true }).length, 1)
})

test('a deferred Worker stop settles on the last job event without waiting for the polling timer', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const w = begin(db, 'stop-jobs', 'jobs-sid')
    const session = { id: w.sessionId }
    const jobs = [{ id: 'first' }, { id: 'second' }]
    let cancels = 0
    const rt = runtime(ctx, db, {
      onAdopted: index => { index() },
      runningJobs: () => jobs,
      resolveAgent: async () => ({ cancel() { cancels++ }, whenIdle: async () => {} }),
      stopSessionJobs: async () => {},
    })
    const settled = jobId => ctx.emit('session/event', session, { type: 'job/settled', data: { jobId } })
    assert.equal((await rt.stopWorker(bot.id, w.id)).status, 'stopping')
    settled(jobs.shift().id)
    await delay(0)
    assert.equal(db.workers.get(w.id).status, 'stopping')
    const last = jobs.shift().id
    settled(last)
    settled(last)
    await delay(0)
    assert.equal(db.workers.get(w.id).status, 'stopped')
    assert.equal(cancels, 1, 'job completion is not a second cancellation request')
    assert.equal(db.listInbox('fg:b', { includeNotes: true }).length, 1)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a job settling during cancellation does not release the Worker before Agent idle', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  const idle = Promise.withResolvers()
  const cancelling = Promise.withResolvers()
  try {
    const w = begin(db, 'in-flight', 'in-flight-sid')
    const jobs = [{ id: 'last' }]
    const rt = runtime(ctx, db, {
      runningJobs: () => jobs,
      resolveAgent: async () => ({ cancel() {}, whenIdle: () => idle.promise }),
      stopSessionJobs: async () => { cancelling.resolve() },
      readSessionEvidence: async () => ({ events: [
        { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ] }),
    })
    await rt.recoverWorkers()
    const stopped = rt.stopWorker(bot.id, w.id)
    await cancelling.promise
    ctx.emit('session/event', { id: w.sessionId }, { type: 'job/settled', data: { jobId: jobs.pop().id } })
    await delay(0)
    assert.equal(db.workers.get(w.id).status, 'stopping')
    idle.resolve()
    assert.equal((await stopped).status, 'stopped')
  } finally {
    idle.resolve()
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a real DSH job keeps a Worker running and stoppable after model turn/end', async t => {
  const done = Promise.withResolvers()
  let jobId
  let cancelled = 0
  const host = await createRealDshWebHost(t, {
    withJobs: true,
    onStream(options) {
      const sid = host.rt.originalSessionId?.(options) ?? options.sessionId
      if (jobId || !host.rt.workerOwners.has(sid)) return
      jobId = host.root.get('jobs').start({
        owner: sid, kind: 'bash', label: 'Worker background command',
        run: () => ({ done: done.promise, cancel: () => { cancelled++; done.resolve({ status: 'killed' }) } }),
      })
    },
  })
  const { rt } = host
  const state = (await host.postBot('state', {})).body.value
  const owner = rt.botOf(state.mainBotId)
  owner.workMode = 'router'
  owner.workerModel = 'durability-test/m1'
  const start = rt.teamTools.find(tool => tool.name === 'worker_start')
  const { id } = JSON.parse(await start.execute({ title: 'Run', goal: 'Background job' }, {
    agent: { id: rt.chatOf(owner.id), session: { snapshotEvents: () => [] } }, callId: 'start',
  }))
  const row = () => rt.coordDb.workers.get(id)
  await settle(() => jobId && host.root.get('agents').get(row().sessionId)?.status === 'idle', 6000, 'Worker did not finish its turn')
  await delay(0)
  assert.equal(row().status, 'running')
  assert.equal(row().report, undefined)
  await rt.stopWorker(owner.id, id)
  await settle(() => row().status === 'stopped')
  assert.equal(cancelled, 1)
  assert.deepEqual(rt.runningJobs(row().sessionId), [])
})

test('in-place surface replacements never reset a Worker run or hide earlier failures', () => {
  const start = { type: 'user/message', data: { source: { idempotencyKey: 'run' } } }
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  for (const surfaceOp of ['replace', { op: 'replace', startSeq: 1, endSeq: 1 }]) {
    const replacement = { ...start, surfaceOp }
    const events = [
      start,
      { type: 'tool/result', data: { name: 'read', ok: false } },
      { type: 'job/registered', data: { jobId: 'compile' } },
      replacement, end,
    ]
    const turn = workerTurn(events, 'run')
    assert.equal(workerJobOutcome(turn, events)?.status, 'needs_verification')
    events.push({ type: 'job/settled', data: { jobId: 'compile', status: 'failed' } })
    assert.equal(workerJobOutcome(turn, events)?.status, 'failed')
    assert.equal(workerReceipt(turn, done, s => s).errors, 1)
    assert.equal(workerTurn([...events, replacement], 'run')[0], start)
    assert.equal(workerTurn([replacement, end], 'run'), undefined)
  }
})

test('a live Worker with no matching evidence after idle releases its slot without claiming success', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const run = begin(db, 'lost', 'missing')
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  const events = [{ type: 'user/message', data: { source: { idempotencyKey: 'older' } } }, end]
  const session = { id: run.sessionId, snapshotEvents: () => events }
  const idle = Promise.withResolvers()
  const agent = { status: 'running', whenIdle: () => idle.promise }
  const get = ctx.get.bind(ctx)
  ctx.get = name => name === 'agents' ? { get: () => agent } : get(name)
  runtime(ctx, db, { onAdopted: index => { index() }, readSessionEvidence: async () => ({ status: 'ok', events }) })
  ctx.emit('session/event', session, end)
  await delay(0)
  assert.equal(db.workers.get(run.id).status, 'running')
  agent.status = 'idle'
  idle.resolve()
  await settle(() => db.workers.get(run.id).status !== 'running')
  assert.equal(db.workers.get(run.id).status, 'needs_verification')
  assert.equal(db.workers.hasPending(bot.id), false)
  assert.equal(db.listInbox('fg:b', { includeNotes: true }).length, 1)
})

test('an older turn ending does not close a still queued Worker or lose later committed evidence', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const run = begin(db, 'late', 'session')
  db.workers.change(run, ['running'], { candidate: done, answerOnly: true })
  const message = { source: { idempotencyKey: run.runId } }
  const agent = { status: 'idle', inbox: { nextTurn: [message] } }
  const get = ctx.get.bind(ctx)
  ctx.get = name => name === 'agents' ? { get: () => agent } : get(name)
  const session = { id: run.sessionId, snapshotEvents: () => [] }
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  const events = []
  runtime(ctx, db, { onAdopted: index => { index() }, readSessionEvidence: async () => ({ status: 'ok', events }) })
  ctx.emit('session/event', session, end)
  await delay(0)
  assert.equal(db.workers.get(run.id).status, 'running')
  agent.inbox.nextTurn.pop()
  events.push({ type: 'user/message', data: message }, end)
  ctx.emit('session/event', session, end)
  await settle(() => db.workers.get(run.id).status !== 'running')
  assert.equal(db.workers.get(run.id).status, 'completed')
})

test('reconciling an older turn uses a decision submitted while the Worker was busy', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const run = begin(db, 'followup', 'ws')
  const waiting = Promise.withResolvers()
  const idle = Promise.withResolvers()
  const agent = { id: 'ws', status: 'running', whenIdle() { waiting.resolve(); return idle.promise } }
  const get = ctx.get.bind(ctx)
  ctx.get = name => name === 'agents' ? { get: () => agent } : get(name)
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  const rt = runtime(ctx, db, {
    onAdopted: index => { index() },
    readSessionEvidence: async () => ({ status: 'ok', events: [
      { type: 'user/message', data: { source: { idempotencyKey: run.runId } } }, end,
    ] }),
  })
  ctx.emit('session/event', { id: 'ws', snapshotEvents: () => [] }, end)
  await waiting.promise
  await rt.teamTools.find(tool => tool.name === 'worker_ask_router').execute({ question: 'Which branch?' }, { agent })
  agent.status = 'idle'
  idle.resolve()
  await settle(() => db.workers.get(run.id).status !== 'running')
  const { report } = db.workers.get(run.id)
  assert.equal(report.status, 'blocked')
  assert.equal(report.summary, 'Which branch?')
  assert.equal(report.askRouter, true)
})

test('a teardown or missing exit record is not a verified job outcome, even when a previous run succeeded', () => {
  const events = [
    { type: 'job/settled', data: { jobId: 'old', status: 'completed' } },
    { type: 'user/message', data: { source: { idempotencyKey: 'run' } } },
    { type: 'job/registered', data: { jobId: 'new' } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  const turn = workerTurn(events, 'run')
  assert.equal(workerJobOutcome(turn, events).status, 'needs_verification')
  const result = data => workerJobOutcome(turn, [...events, { type: 'job/settled', data: { jobId: 'new', ...data } }])
  assert.equal(result({ status: 'failed', cause: 'teardown', producerReported: false }).status, 'needs_verification')
  assert.equal(result({ status: 'completed', exitCode: 2 }).status, 'failed')
  assert.equal(result({ status: 'completed', exitCode: 0 }), undefined)
})

test('an in-turn nonzero exit contradicts a successful job launch and an optimistic Worker report', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const w = begin(db, 'early-exit', 'ws')
    db.workers.change(w, ['running'], { candidate: { ...done, summary: 'Build succeeded.', artifacts: 'build.log', verification: 'Ran build' } })
    const events = [
      { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
      { type: 'job/registered', data: { jobId: 'build' } },
      { type: 'tool/result', data: { name: 'bash', ok: true, message: { details: { jobId: 'build' } } } },
      { type: 'job/settled', data: { jobId: 'build', status: 'completed', exitCode: 1 } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const rt = runtime(ctx, db, { runningJobs: () => [], readSessionEvidence: async () => ({ status: 'ok', events }) })
    await rt.recoverWorkers()
    const { report } = db.workers.get(w.id)
    assert.equal(report.status, 'failed')
    assert.equal(report.errors, 1)
    assert.doesNotMatch(report.summary, /succeeded/)
    assert.equal(report.artifacts, 'build.log')
    assert.equal(report.verification, 'Ran build')
    assert.equal(report.tools, 1)
    assert.equal(report.evidence[0].name, 'bash')
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

for (const [status, edit, answer] of [
  ['needs_input', 'Use report-new.md', 'Use the corrected path'],
  ['blocked', 'Use bullet points', 'Read report.md'],
]) test(`a queued edit survives restart without hiding a ${status} question after a tool error`, async (t) => {
  const dir = tempDir(t, 'dsb-worker-question-')
  let db = openCoordinationDb({ home: dir })
  try {
    const w = begin(db, 'read-report', 'ws-read')
    db.workers.amend(w, edit, 'edit')
    const report = workerReceipt([
      { type: 'tool/result', data: { name: 'read', ok: false, error: 'File not found' } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ], { status, askRouter: status === 'blocked', summary: 'Which report?' }, text => text)
    assert.equal(report.errors, 1)
    const published = []
    db.workers.settle(w, report, row => published.push(row.report.summary))
    assert.deepEqual(published, ['Which report?'])
    db.close()
    db = openCoordinationDb({ home: dir })
    const waiting = db.workers.get(w.id)
    assert.equal(waiting.status, status)
    assert.deepEqual(waiting.edits, [edit])
    assert.equal(Boolean(waiting.report.askRouter), status === 'blocked')
    assert.deepEqual(db.workers.claimReady(new Set(), () => true), [])
    const next = db.workers.amend(waiting, answer, 'reply').worker
    assert.equal(next.status, 'queued')
    assert.equal(next.sessionId, w.sessionId)
    assert.deepEqual(next.input, [edit, answer])
    assert.equal(db.workers.amend(waiting, answer, 'reply').created, false)
    assert.equal(next.unapplied, undefined)
  } finally {
    db.close()
  }
})

test('stopping a waiting Worker never replays its queued instructions', async () => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  try {
    const w = begin(db, 'ask', 'ask-sid')
    db.workers.amend(w, 'stale change', 'edit')
    db.workers.settle(w, { status: 'needs_input', summary: 'Which file?' }, () => {})
    const rt = runtime(ctx, db)
    await rt.stopWorker(bot.id, w.id)
    const stopped = db.workers.get(w.id)
    assert.equal(stopped.status, 'stopped')
    assert.deepEqual(stopped.unapplied, ['stale change'])
    assert.equal(stopped.edits, undefined)
    const next = db.workers.amend(stopped, 'verify only', 'verify').worker
    assert.ok(!next.input.includes('stale change'))
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a failed job contradicts success without erasing a question or replaying queued edits', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const events = new Map()
    const questions = [
      { status: 'blocked', askRouter: true, summary: 'Which branch?', gap: 'Two choices.' },
      { status: 'needs_input', summary: 'Which file?' },
    ]
    const runs = questions.map((candidate, i) => {
      const w = begin(db, `question-${i}`, `ws-${i}`)
      db.workers.change(w, ['running'], { candidate })
      db.workers.amend(w, 'old edit', `edit-${i}`)
      const turn = [
        { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
        { type: 'job/registered', data: { jobId: 'compile' } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ]
      turn.splice(2 + i, 0, { type: 'job/settled', data: { jobId: 'compile', status: 'failed', exitCode: 1 } })
      events.set(w.sessionId, turn)
      return w
    })
    let wakes = 0
    const rt = runtime(ctx, db, {
      readSessionEvidence: async sid => ({ status: 'ok', events: events.get(sid) }),
      kickScheduler: () => { wakes++ }, createSession: assert.fail,
    })
    await rt.recoverWorkers()
    await rt.recoverWorkers()
    for (const [i, w] of runs.entries()) {
      const row = db.workers.get(w.id)
      assert.equal(row.status, questions[i].status)
      assert.equal(row.report.summary, questions[i].summary)
      assert.equal(row.report.confidence, 'contradicted')
      assert.equal(row.report.execution, 'waiting')
      assert.match(row.report.gap, /background command/i)
      assert.deepEqual(row.unapplied, ['old edit'])
      assert.deepEqual(db.workers.amend(row, 'new answer', `answer-${i}`).worker.input, ['new answer'])
    }
    assert.equal(wakes, 1)
    const inbox = db.listInbox('fg:b', { includeNotes: true })
    assert.equal(inbox.length, 2)
    assert.match(inbox.find(m => m.kind === 'result').payload.renderedText, /Which branch\?/)
    assert.match(inbox.find(m => m.kind === 'note').payload.renderedText, /Which file\?/)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a background failure after turn/end overrides the candidate; recovery never repeats the command', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const w = begin(db, 'background', 'ws')
    db.workers.change(w, ['running'], { candidate: done })
    const events = [
      { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
      { type: 'job/registered', data: { jobId: 'j' } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const jobs = [{ id: 'j' }]
    const rt = runtime(ctx, db, {
      runningJobs: () => jobs, readSessionEvidence: async () => ({ status: 'ok', events }), createSession: assert.fail,
    })
    await rt.recoverWorkers()
    assert.equal(db.workers.get(w.id).status, 'running')
    jobs.length = 0
    events.push({ type: 'job/settled', data: { jobId: 'j', status: 'failed' } })
    ctx.emit('session/event', { id: 'ws', snapshotEvents: () => events }, events.at(-1))
    await delay(0)
    assert.equal(db.workers.get(w.id).status, 'failed')
    await rt.recoverWorkers()
    assert.equal(db.listInbox('fg:b', { includeNotes: true }).length, 1)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('Stop all cancels only the targeted group snapshot, including waiting and queued Workers', async t => {
  const host = await createRealDshWebHost(t)
  const { rt } = host
  const state = (await host.postBot('state', {})).body.value
  const botId = state.mainBotId
  const peer = (await host.postBot('create-bot', { name: 'Peer', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'Stop', members: [botId, peer.id], admin: botId })).body.value
  const journal = rt.coordDb.workers
  const accept = (key, roomId, owner = botId) => journal.accept({ ...brief, botId: owner, roomId }, key).worker
  const dm = accept('dm')
  const other = accept('other', 'another')
  const queued = accept('queued', room.id)
  const waiting = accept('waiting', room.id, peer.id)
  journal.settle(waiting, { status: 'needs_input', summary: 'Choose' }, assert.fail)
  for (const w of [dm, other]) journal.change(w, ['queued'], { status: 'running', sessionId: w.id })
  const result = await host.postBot('stop-room-work', { roomId: room.id })
  assert.equal(result.body.value, true, JSON.stringify(result.body.error))
  for (const w of [waiting, queued]) assert.equal(journal.get(w.id).status, 'stopped')
  for (const w of [dm, other]) assert.equal(journal.get(w.id).status, 'running')
  await settle(() => !journal.pendingRooms().length)
})

test('a started Worker is announced in its group once, and stays in the earlier chat', async t => {
  const host = await createRealDshWebHost(t)
  const { rt } = host
  const state = (await host.postBot('state', {})).body.value
  const owner = rt.botOf(state.mainBotId)
  owner.workMode = 'router'
  owner.workerModel = 'durability-test/m1'
  const peer = (await host.postBot('create-bot', { name: 'Peer', role: 'Writer' })).body.value
  const created = (await host.postBot('create-room', { name: 'Launch', members: [owner.id, peer.id], admin: owner.id })).body.value
  const room = rt.roomOf(created.id)
  room.sessions = { ...room.sessions, [owner.id]: 'member' }
  rt.groupOwners.set('member', { botId: owner.id, roomId: room.id })
  const start = (callId, args = {}) => rt.teamTools.find(tool => tool.name === 'worker_start').execute({ title: 'Draft', goal: 'Write it', ...args }, {
    agent: { id: 'member', session: { snapshotEvents: () => [] } }, callId,
  })
  const result = await start('once')
  await start('once')
  const { id } = JSON.parse(result)
  const said = room.log.filter(line => line.kind === 'worker')
  assert.deepEqual(said.map(line => [line.botId, line.workerId, line.text]), [[owner.id, id, 'Draft']])
  const [row] = rt.groupRows(room.id, said[0].seq, said[0].seq)
  assert.equal(row.kind, 'worker')
  assert.equal(row.workerId, id)
  await rt.stopWorker(owner.id, id, room.id)

  const events = (name, text) => [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, data: { turn: 1, callId: 'c', name, arguments: {} } },
    { type: 'tool/result', seq: 3, time: 9, data: { turn: 1, message: { toolCallId: 'c', content: [{ type: 'text', text }] } } },
  ]
  const items = (...args) => rt.displayItems(rt.chatOf(owner.id), events(...args)).map(item => item.reply?.workers)
  assert.deepEqual(items('worker_start', result), [[{ id, title: 'Draft' }]])
  assert.deepEqual(items('worker_start', 'Error: no'), [[]], 'a failed start is said too')
  assert.deepEqual(items('worker_list', result), [])
  const reused = [...events('worker_start', result), ...events('read', 'plain text').map(event => ({ ...event, seq: event.seq + 3, data: { ...event.data, turn: 2 } }))]
  assert.equal(rt.displayItems(rt.chatOf(owner.id), reused).length, 1, 'a reused call ID is not taken for a second start')
  assert.equal(rt.displayItems(rt.chatOf(owner.id), [reused[0], reused[1], ...reused.slice(3)]).length, 0, 'nor when the first call never returned')
})

test('a failed ledger fsync leaves the receipt in the outbox until the same row is durable and drawn once', async t => {
  const host = await createRealDshWebHost(t)
  const { rt } = host
  const state = (await host.postBot('state', {})).body.value
  const botId = state.mainBotId
  const peer = (await host.postBot('create-bot', { name: 'Peer', role: 'Writer' })).body.value
  const created = (await host.postBot('create-room', { name: 'Receipts', members: [botId, peer.id], admin: botId })).body.value
  const room = rt.roomOf(created.id)
  const book = `group-${room.id}`
  const file = join(host.home, 'ledger', bookFile(book))
  const journal = rt.coordDb.workers
  const { worker } = journal.accept({ ...brief, botId, roomId: room.id }, 'outbox')
  journal.settle(worker, done, assert.fail)
  await rt.ledger.written(book)
  const restore = addFsOpenHook(async (path, flags, rest, next) => {
    const handle = await next()
    if (String(path) === file) handle.sync = async () => { throw new Error('test fsync failure') }
    return handle
  })
  try {
    await rt.recoverWorkers()
    assert.equal(journal.pendingRooms().length, 1)
    assert.equal(rt.ledger.records(book).filter(line => line.workerRun === worker.runId).length, 1)
    assert.ok(!room.log.some(line => line.workerRun === worker.runId))
  } finally {
    restore()
  }
  await rt.recoverWorkers()
  assert.deepEqual(journal.pendingRooms(), [])
  assert.equal(room.log.filter(line => line.workerRun === worker.runId).length, 1)
  assert.equal(readFileSync(file, 'utf8').split(worker.runId).length, 2)
})

test('a rejected report cannot turn a fallback answer into an apparent success', () => {
  const result = workerReceipt([
    { type: 'tool/call', data: { callId: 'report', name: 'worker_report' } },
    { type: 'tool/result', data: { message: { toolCallId: 'report', isError: true } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ], undefined, value => value, { answerOnly: true })
  assert.equal(result.status, 'partial')
  assert.equal(result.errors, 1)
  assert.equal(result.summary, 'Done')
  assert.match(result.gap, /worker_report failed/)
})

test('a later success preserves both the Worker conclusion and evidence of the earlier failure', () => {
  const turn = [
    ...[1, 0].map(exitCode => ({ type: 'tool/result', data: { name: 'bash', exitCode } })),
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  const summary = 'Fixed the parser. All 12 tests now pass.'
  const result = workerReceipt(turn, { status: 'completed', summary }, s => s)
  assert.equal(result.summary, summary)
  assert.equal(result.status, 'partial')
  assert.match(result.gap, /bash failed/)
  assert.deepEqual(result.evidence.map(r => r.exit), [1, 0])
  const empty = workerReceipt(turn.slice(-1), undefined, s => s)
  assert.equal(empty.status, 'needs_verification')
  assert.equal(empty.reported, false)
})

test('CJK receipts preserve a blocking question inside the byte budget', () => {
  const large = '问题？'.repeat(800)
  const envelope = workerEnvelope({ id: 'ws_a', title: large, status: 'needs_input', report: {
    status: 'needs_input', summary: `Which input? ${large}`, verification: large, artifacts: large, gap: large,
  } })
  assert.ok(Buffer.byteLength(envelope) <= 1500)
  const parsed = JSON.parse(envelope)
  assert.match(parsed.summary, /^Which input\?/)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.full_chars, `Which input? ${large}`.length)
})

test('long Worker output surfaces truncation explicitly and worker_inspect pages full redacted verbatim text', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  try {
    const ctx = fakeContext()
    const marker = 'REDACTED_VALUE_XYZ'
    const head = `HEAD-${'a'.repeat(5000)}-`
    const middle = `MID-${marker}-${'b'.repeat(9000)}-`
    const tail = `TAIL-${'c'.repeat(5000)}-END`
    const fullOriginal = `${head}${middle}${tail}`
    const fullRedacted = fullOriginal.replaceAll(marker, '•••')

    const { worker: accepted } = db.workers.accept({ ...brief, delivery: 'synthesize' }, 'verbatim')
    const w = db.workers.change(accepted, ['queued'], { sessionId: 'ws-verbatim', status: 'running' })
    const events = [
      { type: 'user/message', data: { source: { idempotencyKey: w.runId } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: fullOriginal }] } } },
      { type: 'tool/call', data: { callId: 'rep-1', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Read requested files.' }) } },
      { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'rep-1', isError: false } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const redact = value => String(value).replaceAll(marker, '•••')
    const rt = runtime(ctx, db, {
      redactSecrets: redact,
      readSessionEvidence: async sid => (sid === 'ws-verbatim' ? { status: 'ok', events } : { status: 'missing' }),
    })
    rt.workerOwners.set('ws-verbatim', w)

    // 1. Receipt marks truncation when full Worker output exceeds report.summary (including
    //    when verbatim text sits in the Worker's message beside a short worker_report summary).
    const turn = workerTurn(events, w.runId)
    const report = workerReceipt(turn, { status: 'completed', summary: 'Read requested files.' }, redact)
    assert.equal(report.summary, 'Read requested files.')
    assert.equal(report.truncated, true)
    assert.equal(report.fullChars, `Read requested files.\n\n${fullRedacted}`.length)

    // 2. When worker_report.summary itself exceeds RECEIPT_SUMMARY_MAX, summary keeps up to
    //    RECEIPT_SUMMARY_MAX chars while preserving exact fullChars and flagging compactResult.
    const longReportTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'long-rep' } } },
      { type: 'tool/call', data: { callId: 'rep-2', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: fullOriginal }) } },
      { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'rep-2', isError: false } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const longReport = workerReceipt(longReportTurn, { status: 'completed', summary: fullOriginal }, redact)
    assert.equal(longReport.summary.length, RECEIPT_SUMMARY_MAX)
    assert.equal(longReport.truncated, true)
    assert.equal(longReport.fullChars, fullRedacted.length)
    assert.equal(workerFullOutput(longReportTurn, undefined, redact), fullRedacted)

    const compact = compactResult({ ...w, status: 'reported', report: longReport })
    assert.equal(compact.truncated, true)
    assert.equal(compact.full_chars, fullRedacted.length)
    assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 1500)

    // 3. Rejected worker_report arguments are ignored by workerFullOutput, and earlier
    //    pre-tool narration never leaks into a later step's concise worker_report.
    const rejectedTurn = [
      { type: 'tool/call', data: { callId: 'bad', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'BOGUS' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'bad', isError: true } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Real fallback text' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(workerFullOutput(rejectedTurn, undefined, redact), 'Real fallback text')

    const narrationTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'narr' } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Let me inspect the configuration files before answering.' }] } } },
      { type: 'tool/call', data: { callId: 'r-1', name: 'read', arguments: '{}' } },
      { type: 'tool/result', data: { message: { toolCallId: 'r-1', isError: false } } },
      { type: 'tool/call', data: { callId: 'rep-3', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'All ok.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-3', isError: false } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const narrationReport = workerReceipt(narrationTurn, { status: 'completed', summary: 'All ok.' }, redact)
    assert.equal(narrationReport.summary, 'All ok.')
    assert.equal(narrationReport.truncated, undefined)
    assert.equal(workerFullOutput(narrationTurn, undefined, redact), 'All ok.')

    // 3b. workerFullOutput preserves leading indentation and trailing newlines verbatim without
    //     spuriously marking short receipts as truncated; it also retains a shorter distinct final reply.
    const indentedCode = '    def fib(n):\n        return n\n'
    const indentedTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'indent' } } },
      { type: 'tool/call', data: { callId: 'rep-indent', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: indentedCode }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-indent', isError: false } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(workerFullOutput(indentedTurn, undefined, redact), indentedCode)
    const indentedReport = workerReceipt(indentedTurn, { status: 'completed', summary: indentedCode }, redact)
    assert.equal(indentedReport.truncated, undefined, 'leading/trailing whitespace alone must not trigger spurious truncation')

    const shorterDistinctTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'short-distinct' } } },
      { type: 'tool/call', data: { callId: 'rep-sd', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Detailed summary covering all checked config files.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-sd', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Appendix: token=ok' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(
      workerFullOutput(shorterDistinctTurn, undefined, redact),
      'Detailed summary covering all checked config files.\n\nAppendix: token=ok',
    )
    const shortDistinctReport = workerReceipt(shorterDistinctTurn, { status: 'completed', summary: 'Detailed summary covering all checked config files.' }, redact)
    assert.equal(shortDistinctReport.truncated, true, 'short distinct single-line non-boilerplate answer omitted from summary must flag truncated')
    assert.equal(shortDistinctReport.fullChars, 'Detailed summary covering all checked config files.\n\nAppendix: token=ok'.length)

    const shortVerbatimTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'short-verbatim' } } },
      { type: 'tool/call', data: { callId: 'rep-sv', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Reported.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-sv', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'export const MAX_RETRIES = 7;' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(workerReceipt(shortVerbatimTurn, { status: 'completed', summary: 'Reported.' }, redact).truncated, true)

    const containingDistinctTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'cont-distinct' } } },
      { type: 'tool/call', data: { callId: 'rep-cd', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Done.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-cd', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done. SHA-256=9f86d081884c' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(workerReceipt(containingDistinctTurn, { status: 'completed', summary: 'Done.' }, redact).truncated, true)

    const cjkAckTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'cjk-ack' } } },
      { type: 'tool/call', data: { callId: 'rep-cjk', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: '已完成配置更新。' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-cjk', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已完成并汇报。' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(workerReceipt(cjkAckTurn, { status: 'completed', summary: '已完成配置更新。' }, redact).truncated, undefined, 'CJK boilerplate closing ack must not false-positive as truncated')
    assert.equal(workerFullOutput(cjkAckTurn, { status: 'completed', summary: '已完成配置更新。' }, redact), '已完成配置更新。', 'CJK closing ack must not pollute verbatim workerFullOutput')

    // Repetitive CJK text near the 120-char cap must match in linear time with zero ReDoS.
    const repeatCjk = `已完成${'并已完成'.repeat(28)}X`
    const repeatCjkTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'cjk-repeat' } } },
      { type: 'tool/call', data: { callId: 'rep-cjk-r', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Summary.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-cjk-r', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: repeatCjk }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const t0 = performance.now()
    const repeatCjkReport = workerReceipt(repeatCjkTurn, { status: 'completed', summary: 'Summary.' }, redact)
    assert.ok(performance.now() - t0 < 200, 'CJK ack classification must stay strictly linear-time')
    assert.equal(repeatCjkReport.truncated, true)

    // 3c. Post-report truncation detection: substantive distinct final reply (even if shorter
    //     than worker_report.summary) triggers truncated:true, whereas a short single-line
    //     closing acknowledgement (even if longer than a terse summary) does not.
    const substantiveDistinctTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'sub-distinct' } } },
      { type: 'tool/call', data: { callId: 'rep-sub', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'A'.repeat(300) }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-sub', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'B'.repeat(250) }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const subReport = workerReceipt(substantiveDistinctTurn, { status: 'completed', summary: 'A'.repeat(300) }, redact)
    assert.equal(subReport.truncated, true, 'substantive distinct final reply omitted from summary must flag truncated')

    const conciseAckTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'concise-ack' } } },
      { type: 'tool/call', data: { callId: 'rep-ack', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Updated config.json.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-ack', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'All done, I have submitted the report above.' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const ackReport = workerReceipt(conciseAckTurn, { status: 'completed', summary: 'Updated config.json.' }, redact)
    assert.equal(ackReport.truncated, undefined, 'short single-line post-report ack must not false-positive as truncated')
    assert.equal(workerFullOutput(conciseAckTurn, { status: 'completed', summary: 'Updated config.json.' }, redact), 'Updated config.json.', 'closing ack must not pollute verbatim workerFullOutput')

    const preNarrationTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'pre-narr' } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'I will submit the summary of the files I checked to the router.' }] } } },
      { type: 'tool/call', data: { callId: 'rep-pre', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Tests passed: 12/12.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-pre', isError: false } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(
      workerReceipt(preNarrationTurn, { status: 'completed', summary: 'Tests passed: 12/12.' }, redact).truncated,
      undefined,
      'short single-line same-step pre-report narration must not false-positive as truncated',
    )
    assert.equal(
      workerFullOutput(preNarrationTurn, { status: 'completed', summary: 'Tests passed: 12/12.' }, redact),
      'Tests passed: 12/12.',
      'short pre-report narration must not be appended to formal workerFullOutput',
    )

    const containingAckTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'cont-ack' } } },
      { type: 'tool/call', data: { callId: 'rep-cont', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Done.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-cont', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done. Reported to the Router.' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(
      workerReceipt(containingAckTurn, { status: 'completed', summary: 'Done.' }, redact).truncated,
      undefined,
      'short single-line post-report ack containing summary must not false-positive as truncated',
    )
    assert.equal(
      workerFullOutput(containingAckTurn, { status: 'completed', summary: 'Done.' }, redact),
      'Done.',
      'trailing closing ack clause after summary must not pollute workerFullOutput',
    )

    const multilinePostTurn = [
      { type: 'user/message', data: { source: { idempotencyKey: 'multi-post' } } },
      { type: 'tool/call', data: { callId: 'rep-multi', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'Summary.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-multi', isError: false } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'key=alpha\nval=beta' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    assert.equal(workerReceipt(multilinePostTurn, { status: 'completed', summary: 'Summary.' }, redact).truncated, true)

    // 3d. Local Agent CLI Worker whose MCP-bridged worker_report leaves no DSH tool/call event
    //     persists full redacted verbatim output atomically on settle so worker_inspect recovers
    //     all 12,000+ chars (and never overwrites reports with a short CLI closing message), even
    //     when session evidence is unavailable.
    const cliAccepted = db.workers.accept({ ...brief, delivery: 'synthesize' }, 'cli-verbatim').worker
    const cliLive = db.workers.change(cliAccepted, ['queued'], { sessionId: 'ws-cli-verbatim', status: 'running' })
    rt.workerOwners.set('ws-cli-verbatim', cliLive)
    const cliEvents = [
      { type: 'user/message', data: { source: { idempotencyKey: cliLive.runId } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '▸ worker_report' }, { type: 'text', text: 'Done, reported.' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const cliTrack = ctx.listeners.get('session/event').find(fn => fn.name === 'trackWorkerTurn')
    const cliReportTool = rt.teamTools.find(t => t.name === 'worker_report')
    await cliReportTool.execute({ status: 'completed', summary: fullOriginal }, { agent: { id: 'ws-cli-verbatim' } })
    cliTrack({ id: 'ws-cli-verbatim', snapshotEvents: () => cliEvents }, cliEvents.at(-1))
    await settle(() => Boolean(db.workers.get(cliLive.id)?.report))
    const cliSettled = db.workers.get(cliLive.id)
    assert.equal(cliSettled.candidate, undefined, 'settle clears w.candidate')
    assert.equal(cliSettled.report.truncated, true)
    assert.equal(cliSettled.report.summary.length, RECEIPT_SUMMARY_MAX)

    const cliInspectTool = rt.teamTools.find(t => t.name === 'worker_inspect')
    const cliPage1 = JSON.parse(await cliInspectTool.execute({ worker_id: cliLive.id, offset: 0, limit: 8000 }, { agent: { id: 'dm' }, callId: 'cli-i-1' }))
    assert.equal(cliPage1.output_unavailable, undefined)
    assert.ok(cliPage1.output.startsWith(head), 'persisted CLI report must not be overwritten by closing ack')
    assert.equal(cliPage1.output.includes(marker), false)
    let cliAssembled = cliPage1.output
    let cliNext = cliPage1.next_offset
    while (cliNext !== undefined) {
      const page = JSON.parse(await cliInspectTool.execute({ worker_id: cliLive.id, offset: cliNext, limit: 8000 }, { agent: { id: 'dm' }, callId: 'cli-i-n' }))
      cliAssembled += page.output
      cliNext = page.has_more ? page.next_offset : undefined
    }
    assert.equal(cliAssembled, fullRedacted, 'closing ack must not be appended onto verbatim CLI worker deliverable')

    // 3e. Pre-upgrade truncated Worker lacking persisted output AND unreadable session evidence
    //     signals output_unavailable: true explicitly instead of silently returning capped summary.
    const legacyTruncated = db.workers.accept({ ...brief, delivery: 'direct' }, 'legacy-trunc').worker
    const legacyLive = db.workers.change(legacyTruncated, ['queued'], { sessionId: 'ws-missing-evidence', status: 'running' })
    db.workers.settle(legacyLive, { status: 'reported', summary: 'X'.repeat(RECEIPT_SUMMARY_MAX), truncated: true, fullChars: 9999, reported: true, tools: 1, errors: 0, evidence: [] }, () => {})
    const legacyInspect = JSON.parse(await cliInspectTool.execute({ worker_id: legacyLive.id }, { agent: { id: 'dm' }, callId: 'legacy-i' }))
    assert.equal(legacyInspect.output_unavailable, true, 'fallback to capped summary on missing evidence must flag output_unavailable')
    assert.equal(legacyInspect.output_length, RECEIPT_SUMMARY_MAX)

    // 3e2. Pre-upgrade CLI Worker with readable session evidence containing only a short closing
    //      assistant message (no tool/call for MCP worker_report) recovers w.report.summary and
    //      flags output_unavailable: true when truncated.
    const preUpgradeCli = db.workers.accept({ ...brief, delivery: 'direct' }, 'legacy-cli-ack').worker
    const preUpgradeLive = db.workers.change(preUpgradeCli, ['queued'], { sessionId: 'ws-preupgrade-cli', status: 'running' })
    const preUpgradeEvents = [
      { type: 'user/message', data: { source: { idempotencyKey: preUpgradeLive.runId } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const prevReadEv = rt.readSessionEvidence
    rt.readSessionEvidence = async sid => (sid === 'ws-preupgrade-cli' ? { status: 'ok', events: preUpgradeEvents } : prevReadEv(sid))
    db.workers.settle(preUpgradeLive, { status: 'reported', summary: 'R'.repeat(RECEIPT_SUMMARY_MAX), truncated: true, fullChars: 9999, reported: true, tools: 1, errors: 0, evidence: [] }, () => {})
    const preUpgradeInspect = JSON.parse(await cliInspectTool.execute({ worker_id: preUpgradeLive.id }, { agent: { id: 'dm' }, callId: 'legacy-cli-i' }))
    assert.equal(preUpgradeInspect.output, 'R'.repeat(RECEIPT_SUMMARY_MAX), 'must recover preserved report.summary cleanly without Done. appended')
    assert.equal(preUpgradeInspect.output_unavailable, true, 'fallback to capped summary without tool/call evidence must flag output_unavailable')

    // 3e2b. Transcript fallback with a real worker_report tool/call does NOT falsely flag
    //       output_unavailable: true even if a newly registered secret shortens re-redacted text.
    const laterMarker = 'NEW_LATER_REDACTED_VALUE_1234567890_ABCDEFGH'
    const fullWithLaterMarker = `${'L'.repeat(5000)}-${laterMarker}-${'M'.repeat(1000)}`
    const dshEvicted = db.workers.accept({ ...brief, delivery: 'direct' }, 'dsh-evicted-secret').worker
    const dshEvictedLive = db.workers.change(dshEvicted, ['queued'], { sessionId: 'ws-evicted-secret', status: 'running' })
    const dshEvictedEvents = [
      { type: 'user/message', data: { source: { idempotencyKey: dshEvictedLive.runId } } },
      { type: 'tool/call', data: { callId: 'rep-ev', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: fullWithLaterMarker }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-ev', isError: false } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    rt.readSessionEvidence = async sid => (sid === 'ws-evicted-secret' ? { status: 'ok', events: dshEvictedEvents } : prevReadEv(sid))
    const origRedactSecrets = rt.redactSecrets
    rt.redactSecrets = value => origRedactSecrets(String(value).replaceAll(laterMarker, '•••'))
    db.workers.settle(dshEvictedLive, { status: 'reported', summary: fullWithLaterMarker.slice(0, RECEIPT_SUMMARY_MAX), truncated: true, fullChars: fullWithLaterMarker.length, reported: true, tools: 1, errors: 0, evidence: [] }, () => {})
    const evictedInspect = JSON.parse(await cliInspectTool.execute({ worker_id: dshEvictedLive.id }, { agent: { id: 'dm' }, callId: 'evicted-i' }))
    assert.equal(evictedInspect.output_unavailable, undefined, 'real transcript fallback must not falsely flag output_unavailable when newer secret shortens output')
    assert.equal(evictedInspect.output.includes(laterMarker), false)
    assert.equal(evictedInspect.output, fullWithLaterMarker.replaceAll(laterMarker, '•••'))
    rt.redactSecrets = origRedactSecrets
    rt.readSessionEvidence = prevReadEv

    // 3e3. worker_inspect pagination never splits UTF-16 surrogate pairs (e.g. emoji) across pages.
    const emojiText = `${'a'.repeat(19)}🚀${'b'.repeat(10)}`
    const emojiAccepted = db.workers.accept({ ...brief, delivery: 'direct' }, 'emoji-page').worker
    const emojiLive = db.workers.change(emojiAccepted, ['queued'], { sessionId: 'ws-emoji', status: 'running' })
    db.workers.settle(emojiLive, { status: 'reported', summary: emojiText, reported: true, tools: 0, errors: 0, evidence: [] }, () => {}, undefined, emojiText)
    const ep1 = JSON.parse(await cliInspectTool.execute({ worker_id: emojiLive.id, offset: 0, limit: 20 }, { agent: { id: 'dm' }, callId: 'emoji-1' }))
    assert.equal(ep1.output, 'a'.repeat(19), 'boundary must step back before high surrogate')
    assert.equal(ep1.next_offset, 19)
    const ep2 = JSON.parse(await cliInspectTool.execute({ worker_id: emojiLive.id, offset: ep1.next_offset, limit: 1 }, { agent: { id: 'dm' }, callId: 'emoji-2' }))
    assert.equal(ep2.output, '🚀', 'limit=1 on surrogate pair emits full pair for forward progress')
    assert.equal(ep2.next_offset, 21)
    const ep3 = JSON.parse(await cliInspectTool.execute({ worker_id: emojiLive.id, offset: ep2.next_offset, limit: 20 }, { agent: { id: 'dm' }, callId: 'emoji-3' }))
    assert.equal(ep3.output, 'b'.repeat(10))
    assert.equal(ep3.has_more, false)
    assert.equal(`${ep1.output}${ep2.output}${ep3.output}`, emojiText)

    // 3e4. worker_outputs bounds retained SQLite outputs per Bot to WORKER_LIMITS.retainedOutputsPerBot.
    const retentionBrief = { ...brief, botId: 'bot-retain', delivery: 'direct' }
    const totalSettled = WORKER_LIMITS.retainedOutputsPerBot + 3
    const retainedIds = []
    for (let idx = 0; idx < totalSettled; idx++) {
      const acc = db.workers.accept(retentionBrief, `ret-${idx}`).worker
      const liveW = db.workers.change(acc, ['queued'], { sessionId: `ws-ret-${idx}`, status: 'running' })
      const settledW = db.workers.settle(liveW, { status: 'reported', summary: `S-${idx}`, reported: true, tools: 0, errors: 0, evidence: [] }, () => {}, undefined, `FULL-${idx}`)
      retainedIds.push({ id: settledW.id, runId: settledW.runId })
    }
    let storedCount = 0
    for (const row of retainedIds) {
      if (db.workers.readOutput(row.id, row.runId) !== undefined) storedCount += 1
    }
    assert.equal(storedCount, WORKER_LIMITS.retainedOutputsPerBot, 'SQLite worker_outputs must stay bounded per Bot')
    assert.equal(db.workers.readOutput(retainedIds.at(-1).id, retainedIds.at(-1).runId), `FULL-${totalSettled - 1}`, 'newest output stays persisted')

    // 3f. A group Worker settling while the vault is locked must NOT persist the lock notice into
    //     worker_outputs; after unlock, worker_inspect reads the real session transcript cleanly.
    let vaultLocked = true
    const grpAccepted = db.workers.accept({ ...brief, roomId: 'room-lock', delivery: 'direct' }, 'grp-lock').worker
    const grpLive = db.workers.change(grpAccepted, ['queued'], { sessionId: 'ws-grp-lock', status: 'running' })
    const grpEvents = [
      { type: 'user/message', data: { source: { idempotencyKey: grpLive.runId } } },
      { type: 'tool/call', data: { callId: 'rep-grp', name: 'worker_report', arguments: JSON.stringify({ status: 'completed', summary: 'The build passed cleanly.' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'rep-grp', isError: false } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const origRoomOf = rt.roomOf
    const origGroupOwners = rt.groupOwners
    const origSelfOf = rt.selfOf
    const origVaultUnavailable = rt.groupVaultUnavailable
    const origRedactGroup = rt.redactGroupVaultScope
    const origReadEvidence = rt.readSessionEvidence
    rt.roomOf = id => (id === 'room-lock' ? { id: 'room-lock', members: [bot.id] } : origRoomOf?.(id))
    rt.groupOwners = new Map([['gm-lock', { botId: bot.id, roomId: 'room-lock' }]])
    rt.selfOf = id => (id === 'gm-lock' ? bot.id : origSelfOf(id))
    rt.groupVaultUnavailable = () => vaultLocked
    rt.redactGroupVaultScope = (_scope, val) => (vaultLocked ? '[hidden until vault unlocks]' : String(val))
    rt.readSessionEvidence = async sid => (sid === 'ws-grp-lock' ? { status: 'ok', events: grpEvents } : origReadEvidence(sid))
    rt.workerOwners.set('ws-grp-lock', grpLive)
    try {
      await cliReportTool.execute({ status: 'completed', summary: 'The build passed cleanly.' }, { agent: { id: 'ws-grp-lock' } })
      cliTrack({ id: 'ws-grp-lock', snapshotEvents: () => grpEvents }, grpEvents.at(-1))
      await settle(() => Boolean(db.workers.get(grpLive.id)?.report))
      assert.equal(db.workers.readOutput(grpLive.id, grpLive.runId), undefined, 'must not persist lock notice in worker_outputs')
      const whileLocked = JSON.parse(await cliInspectTool.execute({ worker_id: grpLive.id }, { agent: { id: 'gm-lock' }, callId: 'grp-i-locked' }))
      assert.equal(whileLocked.output, '[hidden until vault unlocks]')
      vaultLocked = false
      const afterUnlock = JSON.parse(await cliInspectTool.execute({ worker_id: grpLive.id }, { agent: { id: 'gm-lock' }, callId: 'grp-i-unlocked' }))
      assert.equal(afterUnlock.output, 'The build passed cleanly.', 'unlocking restores real transcript output')
    } finally {
      rt.roomOf = origRoomOf
      rt.groupOwners = origGroupOwners
      rt.selfOf = origSelfOf
      rt.groupVaultUnavailable = origVaultUnavailable
      rt.redactGroupVaultScope = origRedactGroup
      rt.readSessionEvidence = origReadEvidence
    }

    // 4. Settle through real session/event trackWorkerTurn -> publish() and verify the Router
    //    wakeup explicitly flags truncation and instructs calling worker_inspect.
    const track = ctx.listeners.get('session/event').find(fn => fn.name === 'trackWorkerTurn')
    const reportTool = rt.teamTools.find(t => t.name === 'worker_report')
    await reportTool.execute({ status: 'completed', summary: 'Read requested files.' }, { agent: { id: 'ws-verbatim' } })
    track({ id: 'ws-verbatim', snapshotEvents: () => events }, events.at(-1))
    await settle(() => Boolean(db.workers.get(w.id)?.report))
    const settled = db.workers.get(w.id)
    assert.equal(settled.report.truncated, true)
    const [wakeMsg] = db.listInbox('fg:b', { includeNotes: true })
    assert.match(wakeMsg.payload.renderedText, /truncated.*worker_inspect/i)
    assert.match(wakeMsg.payload.renderedText, /"truncated":true/)

    // 5. worker_inspect pages through the entire redacted verbatim output losslessly.
    const inspectTool = rt.teamTools.find(t => t.name === 'worker_inspect')
    const exec = { agent: { id: 'dm' }, callId: 'inspect-1' }
    const expectedFull = `Read requested files.\n\n${fullRedacted}`
    const page1 = JSON.parse(await inspectTool.execute({ worker_id: w.id, offset: 0, limit: 8000 }, exec))
    assert.equal(page1.output_length, expectedFull.length)
    assert.equal(page1.output_offset, 0)
    assert.equal(page1.has_more, true)
    assert.equal(page1.next_offset, 8000)
    assert.equal(page1.output.includes(marker), false, 'worker_inspect must redact secrets')

    let assembled = page1.output
    let next = page1.next_offset
    while (next !== undefined) {
      const page = JSON.parse(await inspectTool.execute({ worker_id: w.id, offset: next, limit: 8000 }, exec))
      assert.equal(page.output.includes(marker), false)
      assembled += page.output
      next = page.has_more ? page.next_offset : undefined
    }
    assert.equal(assembled, expectedFull)

    // 6. Invalid pagination inputs are rejected clearly.
    await assert.rejects(() => inspectTool.execute({ worker_id: w.id, offset: -1 }, exec), /offset/)
    await assert.rejects(() => inspectTool.execute({ worker_id: w.id, limit: 0 }, exec), /limit/)

    // 7. Router exposes read-only file & schedule tools while still blocking writes/shell/code-mode;
    //    Worker blocks all schedule tools; ACP bridge instructions reflect Router schedule ownership.
    for (const name of ['read', 'glob', 'grep', 'read_image', 'read_document', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'schedule_delete', 'group_schedule_create', 'schedule_script']) {
      assert.equal(rt.workerToolAllowed('dm', name), true, `Router allows ${name}`)
    }
    for (const name of ['bash', 'write', 'edit', 'apply_patch', 'run_code']) {
      assert.equal(rt.workerToolAllowed('dm', name), false, `Router blocks ${name}`)
    }
    rt.workerOwners.set('ws-verbatim', settled)
    for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'schedule_delete', 'group_schedule_create', 'schedule_script']) {
      assert.equal(rt.workerToolAllowed('ws-verbatim', name), false, `Worker blocks ${name}`)
    }
    const acpAdapter = new LocalAgentAdapter({ rt, specs: () => [], state: { sessions: {} }, save() {} })
    const acpLive = { spec: { kind: 'acp', id: 'local-acp-fake' } }
    const workerPrompt = acpAdapter.scopeSystem(acpLive, 'ws-verbatim', 'Base prompt')
    const regularPrompt = acpAdapter.scopeSystem(acpLive, 'dm', 'Base prompt')
    assert.match(workerPrompt, /managed by the main chat Router/i)
    assert.doesNotMatch(workerPrompt, /schedule_create/)
    assert.match(regularPrompt, /schedule_create/)
  } finally {
    db.close()
  }
})

test('PTC receipts count nested operations once and retain failures at either layer', () => {
  const wrapped = (id, name) => {
    const data = { rootCallId: id, subCallId: `${id}:ptc:1`, name }
    return [
      { type: 'tool/call', data: { callId: id, name: 'run_code' } },
      { type: 'tool/ptc-dispatch-start', data },
      { type: 'tool/ptc-dispatch', data: { ...data, isError: false } },
      { type: 'tool/result', data: { message: { toolCallId: id, isError: false } } },
    ]
  }
  const write = wrapped('write-id', 'write')
  const inspect = () => workerReceipt([
    ...write, ...wrapped('report-id', 'worker_report'),
    { type: 'tool/call', data: { callId: 'other', name: 'run_code' } },
    { type: 'tool/result', data: { message: { toolCallId: 'other' } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ], done, text => text)
  const report = inspect()
  assert.equal(report.tools, 2)
  assert.deepEqual(report.evidence.map(e => e.name), ['write', 'run_code'])
  write[2].data.isError = true
  assert.equal(inspect().status, 'partial')
  write[2].data.isError = false
  write[3].data.message.isError = true
  const failed = inspect()
  assert.equal(failed.errors, 1)
  assert.equal(failed.status, 'partial')
})

test('a successful write proves the tool ran, not the Worker conclusion or the contents of a later run', () => {
  const file = 'report.txt'
  const content = 'Private input\n'
  const events = [
    { type: 'user/message', data: { source: { idempotencyKey: 'first' } } },
    { type: 'tool/call', data: { callId: 'write-1', name: 'write', arguments: { file_path: file, content } } },
    { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'write-1', isError: false } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { source: { idempotencyKey: 'second' } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  const claim = { status: 'completed', summary: '999 rows', verification: 'Compared inputs', artifacts: file }
  const inspect = key => workerReceipt(workerTurn(events, key), claim, s => s)
  const report = inspect('first')
  assert.equal(report.status, 'reported')
  assert.equal(report.reported, true)
  assert.equal(report.summary, claim.summary)
  assert.equal(report.verification, claim.verification)
  assert.equal(report.artifacts, file)
  assert.equal(report.measured, undefined)
  assert.deepEqual(report.evidence, [{ seq: 3, name: 'write', ok: true }])
  assert.doesNotMatch(JSON.stringify(report), /Private input/)
  events[1].data.arguments = 'not JSON'
  assert.deepEqual(inspect('first'), report)
  assert.equal(inspect('second').tools, 0)
  events[3].data.reason = { kind: 'error' }
  assert.equal(inspect('first').status, 'failed')
})

test('stopping or removing the owner during creation archives the new session without dispatching', async () => {
  for (const remove of [false, true]) {
    const ctx = new Context()
    const db = openCoordinationDb({ path: ':memory:' })
    const entered = Promise.withResolvers()
    const session = Promise.withResolvers()
    const archived = Promise.withResolvers()
    ctx.workspaceRegistry = { archiveSession: sid => archived.resolve(sid) }
    let dispatched = false
    try {
      const rt = runtime(ctx, db, {
        resolveModel: async model => model,
        createSession: () => { entered.resolve(); return session.promise },
        withSessionLease: () => { dispatched = true },
      })
      const start = rt.teamTools.find(t => t.name === 'worker_start')
      const exec = { agent: { id: 'dm', session: { snapshotEvents: () => [] } }, callId: 'start' }
      const { id } = JSON.parse(await start.execute({ title: 'Draft', goal: 'Wait' }, exec))
      await entered.promise
      if (remove) await rt.retireWorkers(bot.id)
      else await rt.stopWorker(bot.id, id)
      session.resolve('late-session')
      assert.equal(await archived.promise, 'late-session')
      assert.equal(dispatched, false)
      assert.equal(db.workers.get(id)?.status, remove ? undefined : 'stopped')
    } finally {
      await ctx.fiber.dispose()
      db.close()
    }
  }
})

test('mixed DSH and CLI dispatch keeps slots through turn end and never launches a cancelled queued job', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  const calls = []
  const models = new Map()
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  try {
    const rt = runtime(ctx, db, {
      state: { prefs: { workerConfig: { profiles: [{ id: 'research', model: bot.model }, { id: 'coding', model: bot.workerModel }] } } },
      redactSecrets: value => value.replaceAll('private-marker', '[redacted]'),
      resolveModel: async ref => ref,
      createSession: async (_title, { bot: owner }) => {
        const id = `session-${models.size}`
        models.set(id, owner.model)
        return id
      },
      withSessionLease: (_id, fn) => fn(), hideBotUnusedTools() {}, refreshToolScopeForSession: () => scope.promise,
      applyPermission: async () => {}, selectSessionModel: async () => {},
      resolveAgent: async sid => ({ followup: message => calls.push({ sid, message }) }),
    })
    const invoke = (name, args, callId) => rt.teamTools.find(t => t.name === name).execute(args, {
      agent: { id: 'dm', session: { snapshotEvents: () => [] } }, callId,
    })
    const scope = Promise.withResolvers()
    const tasks = Array.from({ length: WORKER_LIMITS.perBot + 2 }, (_, i) => ({
      title: `Task ${i}`, goal: `goal-${i}`, profile: i % 2 ? 'coding' : 'research',
    }))
    await assert.rejects(invoke('worker_batch', { tasks: Array(WORKER_LIMITS.batch + 1).fill(tasks[0]) }, 'oversize'), /batch/i)
    assert.deepEqual(db.workers.list(), [])
    const accepted = JSON.parse(await invoke('worker_batch', { tasks }, 'batch'))
    const single = JSON.parse(await invoke('worker_start', { ...tasks[0], title: 'x'.repeat(112) + 'private-marker' }, 'single'))
    assert.doesNotMatch(db.workers.get(single.id).title, /private/)
    await delay(0)
    assert.equal(calls.length, 0, 'no dispatch until tool scopes are ready')
    scope.resolve()
    await delay(0)
    assert.equal(calls.length, WORKER_LIMITS.perBot)
    assert.deepEqual(new Set(models.values()), new Set([bot.model, bot.workerModel]))
    assert.equal(db.workers.get(single.id).status, 'queued')
    const cancelled = accepted.at(-1).worker_id
    await rt.stopWorker(bot.id, cancelled)
    const complete = async ({ sid, message }) => {
      ctx.emit('session/event', { id: sid, snapshotEvents: () => [
        { type: 'user/message', data: { source: message.source } }, end,
      ] }, end)
      await delay(0)
    }
    await complete(calls[0])
    assert.equal(calls.length, WORKER_LIMITS.perBot + 1)
    assert.equal(db.workers.get(accepted.at(-2).worker_id).status, 'running')
    assert.equal(db.workers.get(single.id).status, 'queued')
    await complete(calls[1])
    assert.equal(db.workers.get(single.id).status, 'running')
    assert.equal(db.workers.get(cancelled).status, 'stopped')
    assert.equal(db.workers.get(cancelled).sessionId, undefined)
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('cold adoption shares one team budget across Bots, skipping a saturated owner without starving peers', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  const gate = Promise.withResolvers()
  try {
    for (const id of ['first', 'second', 'third']) {
      for (let i = 0; i <= WORKER_LIMITS.perBot; i++) {
        const { worker } = db.workers.accept({ ...brief, botId: id }, `${id}-${i}`)
        if (i % 2) db.workers.change(worker, ['queued'], { status: 'starting', sessionId: worker.id })
      }
    }
    const rt = runtime(ctx, db, {
      botOf: id => ({ ...bot, id }), resolveModel: () => gate.promise,
    })
    await rt.recoverWorkers()
    const starting = () => db.workers.list().filter(w => w.status === 'starting')
    assert.equal(starting().length, WORKER_LIMITS.team)
    assert.equal(starting().filter(w => w.botId === 'first').length, WORKER_LIMITS.perBot)
    assert.equal(starting().filter(w => w.botId === 'second').length, WORKER_LIMITS.perBot)
    for (const worker of db.workers.list().filter(w => w.sessionId)) {
      assert.equal(rt.workerOwners.get(worker.sessionId).status, worker.status)
    }
    await rt.recoverWorkers()
    assert.equal(starting().length, WORKER_LIMITS.team)
  } finally {
    await ctx.fiber.dispose()
    gate.resolve(bot.model)
    db.close()
  }
})

test('a read-only window discovers the Worker tables after another window upgrades the database', (t) => {
  const dir = tempDir(t, 'dsb-worker-reader-')
  const path = join(dir, 'shared.sqlite')
  const writer = new DatabaseSync(path)
  let reader
  try {
    reader = new DatabaseSync(path, { readOnly: true })
    const view = workerJournal(reader, assert.fail)
    assert.deepEqual(view.page(bot.id), [])
    writer.exec(WORKER_SCHEMA)
    const { worker } = workerJournal(writer, fn => fn()).accept(brief, 'accepted')
    assert.equal(view.page(bot.id)[0].id, worker.id)
    assert.equal(view.get(worker.id).status, 'queued')
  } finally {
    reader?.close()
    writer.close()
  }
})

test('read-only group history pages by visible members, even with a full page of former members', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const room = { id: 'room', members: [bot.id] }
  const rt = runtime(ctx, db, { readOnly: () => 'secondary', roomOf: () => room })
  for (let i = 0; i < 51; i++) {
    const { worker } = db.workers.accept({ ...brief, roomId: room.id, botId: i < 26 ? bot.id : 'removed' }, `row-${i}`)
    db.workers.change(worker, ['queued'], { status: 'completed', finishedAt: i + 1, report: done })
  }
  const first = rt.publicWorkersOf(undefined, room.id)
  assert.equal(first.length, 25)
  assert.equal(first.at(-1).hasOlder, true)
  const second = rt.publicWorkersOf(undefined, room.id, first.at(-1))
  assert.equal(second.length, 1)
  assert.equal(second[0].finishedAt, 1)
  assert.equal(second[0].hasOlder, undefined)
})

test('read-only Worker history uses the existing journal and checks room membership after each read', async t => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const room = { id: 'room', members: [bot.id] }
  const { worker } = db.workers.accept({ ...brief, roomId: room.id, sessionId: 'history' }, 'read-only')
  db.workers.settle(worker, done, assert.fail)
  const rt = runtime(ctx, db, {
    readOnly: () => 'other window', roomOf: () => room,
    readSessionEvidence: async () => ({ status: 'ok', events: [] }),
  })
  Object.defineProperty(rt, 'coordDb', { get: () => assert.fail('must not initialize a journal') })
  const [row] = rt.publicWorkersOf(bot.id, room.id)
  const inspect = () => rt.inspectWorker(bot.id, row.id, room.id)
  assert.deepEqual(await inspect(), [])
  rt.readSessionEvidence = async () => {
    room.members = []
    return { status: 'ok', events: [] }
  }
  await assert.rejects(inspect, /Unknown Worker/)
  await rt.recoverWorkers()
  assert.ok(db.workers.get(worker.id), 'only the writer retires missing owners')
})

test('cold adoption reclaims orphaned slots without waking a deleted Bot or former room member', async (t) => {
  const dir = tempDir(t, 'dsb-worker-orphans-')
  let db = openCoordinationDb({ home: dir })
  const ctx = new Context()
  const archived = []
  const closed = []
  const room = { id: 'removed', members: [] }
  ctx.workspaceRegistry = {
    async archiveSession(id, options) {
      assert.equal(options.stopActivity, true)
      archived.push(id)
      if (id === 'running' && archived.filter(sid => sid === id).length === 1) throw new Error('offline')
    },
  }
  try {
    const states = ['running', 'starting', 'stopping', 'running', 'queued', 'blocked', 'needs_input']
    for (const [i, status] of states.entries()) {
      const { worker } = db.workers.accept({ ...brief, roomId: i === 3 ? 'deleted' : room.id }, `lost-${i}`)
      db.workers.change(worker, ['queued'], { status, sessionId: i === 0 ? 'running' : undefined })
    }
    const gone = db.workers.accept({ ...brief, botId: 'gone', previousSessions: ['prior'] }, 'gone').worker
    db.workers.change(gone, ['queued'], { status: 'running', sessionId: 'deleted-bot' })
    const keep = db.workers.accept(brief, 'keep').worker
    db.workers.settle(keep, done, () => {})
    db.close()
    db = openCoordinationDb({ home: dir })
    const rt = runtime(ctx, db, {
      roomOf: id => id === room.id ? room : undefined,
      closeLocalAgentSession: async id => closed.push(id),
      resolveAgent: assert.fail, readSessionEvidence: assert.fail,
    })
    await rt.recoverWorkers()
    assert.equal(db.workers.hasPending(bot.id), false)
    assert.equal(db.workers.hasPending('gone'), false)
    assert.deepEqual(closed.sort(), ['deleted-bot', 'prior', 'running'])
    assert.deepEqual(archived.sort(), closed)
    room.members.push(bot.id)
    assert.deepEqual(rt.publicWorkersOf(bot.id, room.id), [], 'rejoining does not restore old work')
    await rt.recoverWorkers()
    assert.deepEqual(db.workers.list().map(w => w.id), [keep.id])
    assert.equal(rt.workerOwners.size, 0)
    assert.equal(archived.filter(id => id === 'running').length, 2)
    for (let i = 0; i < WORKER_LIMITS.perBot; i++) db.workers.accept(brief, `fresh-${i}`)
    assert.equal(db.workers.claimReady(new Map(), () => true).length, WORKER_LIMITS.perBot)
    assert.deepEqual(db.listInbox('fg:b', { includeNotes: true }), [])
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

for (const roomId of ['room', undefined]) test(`live retirement retains ownership through archive failures (${roomId ?? 'DM'})`, async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const attempts = []
  const rt = runtime(ctx, db, { roomOf: () => ({ id: roomId, members: [bot.id] }) })
  for (const sid of ['ok', 'missing', 'retry']) {
    const { worker } = db.workers.accept({ ...brief, roomId, sessionId: sid }, `retire-${sid}`)
    db.workers.settle(worker, done, () => {})
  }
  ctx.workspaceRegistry = {
    async archiveSession(sid, options) {
      attempts.push(sid)
      assert.equal(options.stopActivity, true)
      if (sid === 'missing') throw Object.assign(new Error('gone'), { name: 'WorkspaceUnknownSessionError' })
      if (sid === 'retry' && attempts.length === 1) throw new Error('offline')
    },
  }
  await rt.retireWorkers(bot.id, roomId)
  assert.deepEqual(attempts, ['retry', 'missing', 'ok'])
  assert.deepEqual(db.workers.list().map(w => [w.sessionId, w.status]), [['retry', 'retired']])
  assert.equal(rt.workerOwners.get('retry').status, 'retired')
  assert.equal(rt.workerToolAllowed('retry', 'delegate_work'), false)
  assert.deepEqual(db.workers.pendingRooms(), [])
  assert.deepEqual(rt.publicWorkersOf(bot.id, roomId), [])
  await rt.recoverWorkers()
  assert.equal(attempts.filter(sid => sid === 'retry').length, 2)
  assert.equal(rt.workerOwners.size, 0)
  assert.deepEqual(db.workers.list(), [])
})

test('overlapping retirements block new dispatch until both archives finish', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const rt = runtime(ctx, db)
  const { worker } = db.workers.accept({ ...brief, sessionId: 'old' }, 'old')
  db.workers.settle(worker, done, () => {})
  const hold = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let attempts = 0
  ctx.workspaceRegistry = {
    async archiveSession() {
      if (++attempts === 1) {
        entered.resolve()
        await hold.promise
      }
    },
  }
  const first = rt.retireWorkers(bot.id)
  await entered.promise
  try {
    await rt.retireWorkers(bot.id)
    const start = rt.teamTools.find(tool => tool.name === 'worker_start')
    const exec = { agent: { id: 'dm', session: { snapshotEvents: () => [] } }, callId: 'late' }
    await assert.rejects(start.execute({ title: 'Late', goal: 'Do not start' }, exec), /being removed/)
    assert.deepEqual(db.workers.list(), [])
  } finally {
    hold.resolve()
    await first
  }
})

test('group retirement accounts for late session binding and retains the room of earlier CLI parts', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  const stopped = Promise.withResolvers()
  const archived = []
  const closed = []
  ctx.workspaceRegistry = { archiveSession: async id => archived.push(id) }
  try {
    const group = { ...brief, roomId: 'room', model: bot.workerModel }
    const late = db.workers.accept({ ...group, previousSessions: ['prior'] }, 'late').worker
    db.workers.change(late, ['queued'], { status: 'starting' })
    const active = db.workers.accept(group, 'active').worker
    db.workers.change(active, ['queued'], { status: 'running', sessionId: 'current' })
    const room = { id: 'room', members: [bot.id] }
    const rt = runtime(ctx, db, {
      onAdopted: index => { index() }, roomOf: () => room,
      resolveAgent: () => stopped.promise, stopSessionJobs: async () => {},
      closeLocalAgentSession: async id => closed.push(id),
    })
    assert.equal(rt.workerOwners.get('prior').roomId, 'room')
    const retiring = rt.retireWorkers(bot.id, 'room')
    assert.equal(db.workers.get(active.id).status, 'stopping')
    room.members = []
    const binding = db.workers.change(late, ['starting'], { sessionId: 'bound-during-stop' })
    rt.workerOwners.set(binding.sessionId, binding)
    assert.throws(() => rt.sendWorker(bot.id, late.id, 'race', 'race', undefined, undefined, 'room'), /removed/)
    stopped.resolve({ cancel() {} })
    const expected = ['bound-during-stop', 'current', 'prior']
    assert.deepEqual((await retiring).sort(), expected)
    assert.deepEqual(archived.sort(), expected)
    assert.deepEqual(closed.sort(), expected)
    assert.equal(rt.workerOwners.size, 0)
    assert.deepEqual(db.workers.list(), [])
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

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

test('a queued Worker keeps its directory after a move unless it has become private', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const launch = workDir => db.workers.accept({ ...brief, workDir }, workDir).worker
  const original = launch('old')
  const protectedDir = launch('private')
  const dispatched = []
  const rt = runtime(ctx, db, {
    workDirOf: () => 'new', isFolder: async () => true, real: async dir => dir,
    guarded: async () => false, privateClash: async dir => dir === 'private',
    resolveModel: async model => model, createSession: async (_, { dir }) => `ws-${dir}`,
    withSessionLease: (_id, fn) => fn(), hideBotUnusedTools() {}, refreshToolScopeForSession() {},
    applyPermission: async () => {}, selectSessionModel: async () => {},
    resolveAgent: async id => ({ followup: () => dispatched.push(id) }),
  })
  await rt.recoverWorkers()
  await settle(() => dispatched.length && db.workers.get(protectedDir.id).status === 'failed')
  assert.deepEqual(dispatched, ['ws-old'])
  assert.equal(db.workers.get(original.id).workDir, 'old')
  assert.equal(db.workers.get(protectedDir.id).sessionId, undefined)
})

test('a launch failure before or after binding cannot consume the brief before the first followup', async t => {
  const ctx = new Context()
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const attachment = { type: 'file', attachment: { id: 'source', name: 'source.txt' } }
  const { worker } = db.workers.accept({ ...brief, attachments: [attachment] }, 'launch')
  const dispatched = []
  let attempt = 0
  const rt = runtime(ctx, db, {
    resolveModel: async model => {
      if (++attempt === 1) throw new Error('Model offline')
      return model
    },
    createSession: async () => 'bound',
    withSessionLease: (_id, fn) => fn(), hideBotUnusedTools() {}, refreshToolScopeForSession() {},
    applyPermission: async () => {
      if (attempt < 4) throw new Error('Preset unavailable')
    },
    selectSessionModel: async () => {},
    resolveAgent: async () => ({ followup: message => dispatched.push(message) }),
  })
  await rt.recoverWorkers()
  for (const [i, message] of ['first retry', 'second retry', 'continue with totals'].entries()) {
    await settle(() => db.workers.get(worker.id).status === 'failed')
    const failed = db.workers.get(worker.id)
    assert.equal(failed.sessionId, i === 0 ? undefined : 'bound')
    assert.equal(dispatched.length, 0)
    rt.sendWorker(bot.id, worker.id, message, message, failed.revision)
  }
  await settle(() => dispatched.length)
  const [text, file] = dispatched[0].content
  assert.match(text.text, /Draft only.*continue with totals$/s)
  assert.doesNotMatch(text.text, /first retry|second retry/)
  assert.deepEqual(file, attachment)
  assert.equal(dispatched.length, 1)
})

for (const status of ['stopped', 'needs_verification']) test(`a fresh session gets the original brief as history after ${status}, never abandoned edits`, async (t) => {
  const dir = tempDir(t, 'dsb-worker-brief-')
  const ctx = new Context()
  let db = openCoordinationDb({ home: dir })
  try {
    const attachment = { type: 'file', attachment: { name: 'source.txt', id: 'source' } }
    const { worker } = db.workers.accept({
      ...brief, input: ['Original goal', 'Project context', 'Deliverable'], attachments: [attachment],
    }, 'initial')
    const running = db.workers.change(worker, ['queued'], { status: 'running', sessionId: 'prior' })
    db.workers.amend(running, 'discarded instruction', 'old')
    db.workers.settle(running, { status, summary: 'Interrupted' }, () => {})
    db.close()
    db = openCoordinationDb({ home: dir })
    const dispatched = []
    const rt = runtime(ctx, db, {
      resolveModel: async ref => ref, createSession: async () => 'fresh',
      withSessionLease: (_id, fn) => fn(), hideBotUnusedTools() {}, refreshToolScopeForSession() {},
      applyPermission: async () => {}, selectSessionModel: async () => {},
      resolveAgent: async sid => ({ followup: message => dispatched.push({ sid, message }) }),
    })
    await rt.recoverWorkers()
    assert.equal(dispatched.length, 0)
    rt.sendWorker(bot.id, worker.id, 'Only verify the receipt', 'check', db.workers.get(worker.id).revision)
    await delay(0)
    assert.equal(dispatched.length, 1)
    const { sid, message } = dispatched[0]
    assert.equal(sid, 'fresh')
    const text = message.content[0].text
    assert.match(text, /historical.*Original goal.*Project context.*Deliverable/is)
    assert.match(text, /Do not repeat earlier actions without explicit authorization/)
    assert.match(text, /Only verify the receipt$/)
    assert.doesNotMatch(text, /discarded instruction/)
    assert.deepEqual(message.content.slice(1), [attachment])
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('a follow-up added during the first launch is reported as unsent if setup fails', () => {
  const db = openCoordinationDb({ path: ':memory:' })
  try {
    const { worker } = db.workers.accept(brief, 'first')
    const starting = db.workers.change(worker, ['queued'], { status: 'starting' })
    db.workers.amend(starting, 'add details', 'correction')
    const failed = db.workers.settle(starting, { status: 'failed', summary: 'Model offline' }, () => {})
    assert.deepEqual(failed.unapplied, ['add details'])
    assert.match(failed.report.gap, /not dispatched/)
  } finally {
    db.close()
  }
})

test('a queued follow-up that fails before dispatch stays inspectable but does not replay', async t => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); db.close() })
  const first = begin(db, 'task', 'ws')
  db.workers.amend(first, 'add details', 'edit-1')
  const queued = db.workers.settle(first, done, assert.fail)
  const starting = db.workers.change(queued, ['queued'], { status: 'starting' })
  db.workers.amend(starting, 'and references', 'edit-2')
  const failed = db.workers.settle(starting, { status: 'failed', summary: 'Model offline' }, () => {})
  const rt = runtime(ctx, db, { readSessionEvidence: async () => ({ status: 'ok', events: [] }) })
  assert.deepEqual((await rt.inspectWorker(bot.id, failed.id)).map(line => line.text), [
    'add details', 'and references',
  ])
  assert.match(failed.report.gap, /not dispatched/)
  assert.deepEqual(db.workers.amend(failed, 'new request', 'retry').worker.input, ['new request'])
})

test('failed and uncertain runs keep abandoned edits inspectable but never execute them on a later follow-up', async () => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = new Context()
  try {
    const rt = runtime(ctx, db, { readSessionEvidence: async () => ({ status: 'ok', events: [] }) })
    for (const status of ['failed', 'needs_verification']) {
      const run = begin(db, status, `worker-${status}`)
      db.workers.amend(run, 'abandoned change', `${status}-edit`)
      db.workers.amend(run, 'also abandoned', `${status}-edit-2`)
      db.workers.settle(run, { status, summary: 'Interrupted.' }, () => {})
      const row = rt.publicWorkersOf(bot.id).find(w => w.id === run.id)
      assert.equal(row.pending, 0)
      assert.deepEqual((await rt.inspectWorker(bot.id, run.id)).map(line => line.text), [
        'abandoned change', 'also abandoned',
      ])
      const next = db.workers.amend(run, 'only check status', `${status}-resume`).worker
      assert.equal(next.input.at(-1), 'only check status')
      assert.doesNotMatch(next.input.join(' '), /abandoned/)
    }
  } finally {
    await ctx.fiber.dispose()
    db.close()
  }
})

test('production startup reconciles a cold Worker journal and flushes its group outbox without manual recovery', async (t) => {
  const home = tempDir(t, 'dsb-worker-startup-')
  const room = { id: 'r', name: 'Ops', members: [bot.id, 'peer'], admin: bot.id, mode: 'admin', sessions: {}, seq: 0, log: [], seen: {} }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1, mainBotIds: [bot.id], bots: { b: bot, peer: { id: 'peer', sessionId: 'peer', name: 'Peer' } },
    rooms: { r: room }, prefs: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }))
  const db = openCoordinationDb({ home })
  let completed, uncertain, queued, group
  try {
    completed = begin(db, 'done', 'finished')
    uncertain = begin(db, 'unknown', 'interrupted')
    queued = db.workers.accept({ ...brief, workDir: join(home, 'missing-folder') }, 'queued').worker
    group = db.workers.accept({ ...brief, roomId: room.id }, 'group').worker
    db.workers.settle(group, done, assert.fail)
  } finally {
    db.close()
  }
  for (let restart = 0; restart < 2; restart++) {
    const ctx = fakeContext({ services: { sessionQuery: {
      observeSession: async id => ({ source: 'prepared', events: id === completed.sessionId ? [
        { type: 'user/message', data: { source: { idempotencyKey: completed.runId } } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Persisted answer' }] } } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ] : [] }),
    } } })
    try {
      const rt = createRuntime(ctx, { home })
      await rt.load()
      const workers = rt.coordDb.workers
      for (let i = 0; i < 300 && (workers.hasPending(bot.id) || workers.pendingRooms().length); i++) await delay(10)
      assert.equal(workers.get(completed.id).report?.summary, 'Persisted answer')
      assert.equal(workers.get(uncertain.id).status, 'needs_verification')
      assert.equal(workers.get(queued.id).status, 'failed', 'an undispatched job reaches folder validation')
      assert.match(workers.get(queued.id).report.summary, /folder/i)
      assert.deepEqual(workers.pendingRooms(), [])
      assert.equal(rt.roomOf(room.id).log.filter(line => line.workerRun === group.runId).length, 1)
      assert.equal(rt.coordDb.listInbox('fg:b', { includeNotes: true }).length, 3)
    } finally {
      await ctx.dispose()
    }
  }
})

test('cold restart pauses uncertain effects; never replays a command or posts a second note', async (t) => {
  const dir = tempDir(t, 'dsb-worker-restart-')
  const db = openCoordinationDb({ home: dir })
  let run
  try {
    run = begin(db, 'once', 'worker')
  } finally {
    db.close()
  }
  const reopened = openCoordinationDb({ home: dir })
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

test('Router hands off to a real DSH loop and ACP adapter, independent of its own model and context', async (t) => {
  const dir = tempDir(t, 'dsb-worker-acp-')
  const db = openCoordinationDb({ home: dir })
  const ctx = new Context()
  const records = new Map()
  const trace = join(dir, 'trace.jsonl')
  const fixture = join(import.meta.dirname, 'fixtures/fake-acp.mjs')
  let adapter
  try {
    await mountAgentLoopTestDependencies(ctx)
    adapter = new LocalAgentAdapter({
      rt: { ctx, warn() {} },
      customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [] }],
      findExecutable: path => path,
      spawnEngine: (_, route, spec) => new AcpEngine(route, {
        ...spec, command: process.execPath, args: [fixture, '--record', trace],
      }, { findExecutable: path => path }),
      record: id => records.get(id), saveRecord: (id, record) => records.set(id, record),
      presetFor: () => 'read-only', cwdFor: async () => dir, probeCwd: () => dir, toolsFor: () => [],
    })
    ctx.llm.registerAdapter(['local-acp-fake'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const agents = new Map()
    const gate = Promise.withResolvers()
    const rt = runtime(ctx, db, {
      resolveModel: async model => model,
      createSession: async () => {
        await gate.promise
        const agent = await createTestAgent(ctx, SessionId(`ws-${agents.size}`), { provider: 'local-acp-fake', model: 'default' }, { cwd: dir })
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
    assert.equal(rt.workerToolAllowed('dm', 'create_bot'), true)
    assert.equal(rt.workerToolAllowed('dm', 'request_secret'), true)
    assert.equal(rt.workerToolAllowed('dm', 'list_secrets'), true)
    assert.equal(rt.workerToolAllowed('dm', 'run_code'), false)
    gate.resolve()
    for (let i = 0; i < 200 && !db.workers.get(accepted.id).report; i++) await delay(25)
    const w = db.workers.get(accepted.id)
    assert.equal(w.report?.summary, 'mode: ask; refused: 0', JSON.stringify(w.report))
    assert.equal(w.status, 'reported', 'a CLI reply without independent evidence is not verified completion')
    assert.equal(rt.workerToolAllowed(w.sessionId, 'worker_start'), false)
    assert.equal(rt.workerToolAllowed(w.sessionId, 'request_secret'), false)
    assert.equal(rt.workerToolAllowed(w.sessionId, 'worker_batch'), false)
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
    rt.sendWorker(bot.id, w.id, 'show-mode', 'second', 1)
    assert.equal(rt.sendWorker(bot.id, w.id, 'show-mode', 'second', 1).revision, 2)
    assert.throws(() => rt.sendWorker(bot.id, w.id, 'show-mode', 'stale', 1), /Worker changed/)
    for (let i = 0; i < 200 && !db.workers.get(w.id).report; i++) await delay(25)
    const resumed = db.workers.get(w.id)
    assert.equal(resumed.status, 'reported')
    assert.equal(resumed.sessionId, w.sessionId)
    const turns = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(turns.filter(c => c.method === 'session/prompt').map(c => c.params.sessionId),
      [requests[0].params.sessionId, requests[0].params.sessionId])
    assert.equal(turns.filter(c => c.method === 'session/new').length, 1)
    const other = JSON.parse(await tool('worker_start').execute({ title: 'Another', goal: 'show-mode' }, { ...exec, callId: 'another' }))
    for (let i = 0; i < 200 && !db.workers.get(other.id).report; i++) await delay(25)
    const second = db.workers.get(other.id)
    assert.equal(second.report?.summary, 'mode: ask; refused: 0')
    assert.notEqual(second.sessionId, w.sessionId)
    const traceRows = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const prompts = traceRows.filter(c => c.method === 'session/prompt')
    // ACP IDs are local to a CLI process. Follow-ups reuse the pair, independent work does not.
    const address = call => [call.pid, call.params.sessionId]
    assert.deepEqual(address(prompts[0]), address(prompts[1]))
    assert.notDeepEqual(address(prompts[0]), address(prompts[2]))
    assert.equal(records.get(second.sessionId).cliSessionId, prompts[2].params.sessionId)
    assert.equal(traceRows.filter(c => c.method === 'session/new').length, 2)
  } finally {
    await adapter?.dispose()
    await ctx.fiber.dispose()
    db.close()
  }
})
