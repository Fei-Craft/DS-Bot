import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(15)
  }
  assert.fail(`timed out waiting for ${label}`)
}

function waitForObservation(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('session observation was aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('session observation was aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function makeHarness(t) {
  const home = mkdtempSync(join(process.cwd(), '.dsbot-3784-edge-'))
  const workspaces = new Map()
  const agents = new Map()
  const sessions = new Map()
  const delivered = []
  const eventsBySession = new Map()
  const observationPlans = new Map()
  const observationCounts = new Map()
  const abortedObservations = []
  let seqId = 0

  const sessionQuery = {
    async observeSession(sessionId, options = {}) {
      const attempt = observationCounts.get(sessionId) ?? 0
      observationCounts.set(sessionId, attempt + 1)
      const plan = observationPlans.get(sessionId)
      const step = Array.isArray(plan) ? plan[Math.min(attempt, plan.length - 1)] : plan
      const delayMs = step?.delayMs ?? 0
      if (delayMs > 0) {
        try {
          await waitForObservation(delayMs, options.signal)
        } catch (error) {
          abortedObservations.push(sessionId)
          throw error
        }
      } else if (options.signal?.aborted) {
        abortedObservations.push(sessionId)
        throw new Error('session observation was aborted')
      }
      if (step?.error !== undefined) throw step.error
      const events = eventsBySession.get(sessionId) ?? []
      return {
        source: step?.source ?? 'prepared',
        events: [...events],
        [Symbol.dispose]() {},
      }
    },
  }

  const ctx = fakeContext({ services: { sessionQuery } })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const ws = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++seqId}` }),
      resolveAgent: async (sessionId) => {
        let agent = agents.get(sessionId)
        if (!agent) {
          const evs = []
          const session = { id: sessionId, snapshotEvents: () => [...evs] }
          agent = {
            id: sessionId,
            status: 'idle',
            session,
            inbox: { nextTurn: [], nextStep: [], remove: () => false },
            followup: () => {},
            whenIdle: async () => {},
            _events: evs,
          }
          agents.set(sessionId, agent)
          sessions.set(sessionId, session)
        }
        return { agent }
      },
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async () => ({ events: [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      get: id => sessions.get(id),
      flush: async () => true,
    },
    agents,
    sessionPersistence: {
      open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
    },
  })

  const rt = createRuntime(ctx, { home })
  rt.deliver = async (args) => {
    delivered.push(args)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  return {
    ctx,
    rt,
    delivered,
    eventsBySession,
    observationPlans,
    observationCounts,
    abortedObservations,
    roomSid: 'room-3784',
  }
}

function installColdRoom(h, { roomId = 'r3784', parts } = {}) {
  const { rt } = h
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const room = {
    id: roomId,
    name: 'BigHistoryColdRoom',
    sessionId: h.roomSid,
    ...(parts === undefined ? {} : { parts }),
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-3784' },
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  return { admin, room, book: `group-${room.id}` }
}

async function queuePendingUserMessage(rt, book, record) {
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    dispatch: 'pending',
    time: Date.now(),
    ...record,
  })
  await rt.ledger.written(book)
}

test('cold recovery re-reads room evidence after a live-preferred observation and completes past 2s (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const text = '二次读取历史后派发的新指令'
  await queuePendingUserMessage(h.rt, book, { text, rpcId: 'rpc-3784-second', messageId: 'msg-3784-second' })
  // First observation is live-preferred/unpersisted, forcing the room-ledger recovery to
  // read persisted evidence again; that second read takes 2.25s.
  h.observationPlans.set(h.roomSid, [
    { delayMs: 10, source: 'live' },
    { delayMs: 2250, source: 'prepared' },
  ])

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    3000,
    'dispatch after the second cold evidence read',
  )

  assert.ok(opened >= 1, 'the second persisted read must open the pending dispatch round')
  assert.ok(h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)))
})

test('slow archived source-session evidence still resolves references and dispatches the pending line (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const oldSid = 'room-3784-old-part'
  const { admin, room, book } = installColdRoom(h, {
    parts: [{ sessionId: oldSid, endedAt: 1_733_000_000_000 }],
  })
  const now = Date.now()
  const text = '需要旧会话引用快照的消息'
  await queuePendingUserMessage(h.rt, book, {
    text,
    hasReferences: true,
    rpcId: 'rpc-3784-ref',
    messageId: 'msg-3784-ref',
    eventSeq: 1,
    eventSession: oldSid,
    originTime: now,
  })
  h.eventsBySession.set(oldSid, [
    {
      seq: 1,
      type: 'user/message',
      time: now,
      data: {
        id: 'msg-3784-ref',
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: 'rpc-3784-ref' },
      },
    },
    {
      seq: 2,
      type: 'user/message',
      time: now + 1,
      data: {
        id: 'ref-3784-1',
        content: [{ type: 'text', text: 'Quoted context from the archived room session' }],
        source: { kind: 'session-reference', references: [{ label: 'Chief' }] },
      },
    },
  ])
  h.observationPlans.set(oldSid, { delayMs: 2250, source: 'prepared' })

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    3000,
    'dispatch after the archived source-session read',
  )

  assert.ok(opened >= 1, 'a readable archived source session must not leave references missing')
  assert.ok(h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)))
})

test('slow cold member-session evidence does not hold a pending dispatch as unknown (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const text = '慢成员回执读取不能阻塞新指令'
  await queuePendingUserMessage(h.rt, book, { text, rpcId: 'rpc-3784-member', messageId: 'msg-3784-member' })
  h.observationPlans.set('m-b1-3784', { delayMs: 2250, source: 'prepared' })

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    3000,
    'dispatch after the slow member receipt read',
  )

  assert.ok(opened >= 1, 'unknown member receipts must resolve once the persisted read completes')
  assert.ok(h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)))
})

test('disposing the group host immediately cancels an in-flight cold evidence read (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  await queuePendingUserMessage(h.rt, book, { text: 'dispose cancellation probe', rpcId: 'rpc-3784-dispose', messageId: 'msg-3784-dispose' })
  h.observationPlans.set(h.roomSid, { delayMs: 8000, source: 'prepared' })

  const recovery = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => (h.observationCounts.get(h.roomSid) ?? 0) >= 1,
    1000,
    'the cold evidence observation to start',
  )

  const startedAt = Date.now()
  const disposing = h.ctx.dispose()
  const outcome = await Promise.race([
    recovery.then(value => ({ kind: 'resolved', value })),
    delay(1500).then(() => ({ kind: 'timeout' })),
  ])
  await disposing

  assert.notEqual(outcome.kind, 'timeout', 'dispose must abort the in-flight evidence read instead of waiting for its 20s budget')
  assert.ok(Date.now() - startedAt < 1500, 'recovery must settle promptly after dispose')
  assert.ok(h.abortedObservations.includes(h.roomSid), 'the real session observation must receive the dispose abort signal')
})

test('concurrent cold recoveries deliver the new user message exactly once (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const text = '并发冷恢复只应派发一次'
  await queuePendingUserMessage(h.rt, book, { text, rpcId: 'rpc-3784-concurrent', messageId: 'msg-3784-concurrent' })
  h.observationPlans.set(h.roomSid, { delayMs: 2250, source: 'prepared' })

  const [first, second] = await Promise.all([
    h.rt.recoverPendingRoomLedgerDispatches(room.id),
    h.rt.recoverPendingRoomLedgerDispatches(room.id),
  ])
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    3000,
    'the concurrent cold recovery to deliver the message',
  )
  await delay(150)

  const matching = h.delivered.filter(item => item.toId === admin.id && String(item.text ?? '').includes(text))
  assert.equal(matching.length, 1, 'concurrent recovery must not double-dispatch the same pending ledger line')
  assert.ok(first >= 1 || second >= 1, 'one of the concurrent recoveries must open the dispatch round')
})

test('stopping a cold room waits for slow session evidence instead of aborting at 2s (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room } = installColdRoom(h)
  h.observationPlans.set(h.roomSid, { delayMs: 2250, source: 'prepared' })

  await h.rt.stopRoomWork(room.id)

  assert.equal(
    h.abortedObservations.includes(h.roomSid),
    false,
    'the stop cold-boundary read must use the history budget, not abort a 2.25s evidence read',
  )
})
