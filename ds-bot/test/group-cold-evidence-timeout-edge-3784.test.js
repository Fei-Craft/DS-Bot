import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

function waitForSignal(ms, signal, message = 'session evidence read aborted') {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(message))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error(message))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function makeHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-3784-edge-'))
  const workspaces = new Map()
  const agents = new Map()
  const sessions = new Map()
  const delivered = []
  const eventsBySession = new Map()
  const observationPlans = new Map()
  const observationCounts = new Map()
  const abortedObservations = []
  let activeObservations = 0
  let maxConcurrentObservations = 0
  let seqId = 0

  const sessionQuery = {
    async observeSession(sessionId, options = {}) {
      activeObservations += 1
      if (activeObservations > maxConcurrentObservations) maxConcurrentObservations = activeObservations
      try {
        const attempt = observationCounts.get(sessionId) ?? 0
        observationCounts.set(sessionId, attempt + 1)
        const plan = observationPlans.get(sessionId)
        const step = Array.isArray(plan) ? plan[Math.min(attempt, plan.length - 1)] : plan
        const delayMs = step?.delayMs ?? 0
        if (delayMs > 0) {
          try {
            await waitForSignal(delayMs, options.signal, 'session observation was aborted')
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
      } finally {
        activeObservations -= 1
      }
    },
  }

  const persistencePlans = new Map()
  const persistenceCalls = []
  const abortedPersistenceReads = []
  const sessionPersistence = {
    async open(sessionId, mode, options = {}) {
      persistenceCalls.push({ kind: 'open', sessionId, signal: options.signal })
      const plan = persistencePlans.get(sessionId)
      const openDelayMs = plan?.openDelayMs ?? 0
      if (openDelayMs > 0) {
        try {
          await waitForSignal(openDelayMs, options.signal, 'persisted session open was aborted')
        } catch (error) {
          abortedPersistenceReads.push({ kind: 'open', sessionId })
          throw error
        }
      } else if (options.signal?.aborted) {
        abortedPersistenceReads.push({ kind: 'open', sessionId })
        throw new Error('persisted session open was aborted')
      }
      if (plan?.openError !== undefined) throw plan.openError
      return {
        read: async (from, to, readOptions = {}) => {
          persistenceCalls.push({ kind: 'read', sessionId, signal: readOptions.signal })
          const readDelayMs = plan?.readDelayMs ?? 0
          if (readDelayMs > 0) {
            try {
              await waitForSignal(readDelayMs, readOptions.signal, 'persisted session read was aborted')
            } catch (error) {
              abortedPersistenceReads.push({ kind: 'read', sessionId })
              throw error
            }
          } else if (readOptions.signal?.aborted) {
            abortedPersistenceReads.push({ kind: 'read', sessionId })
            throw new Error('persisted session read was aborted')
          }
          if (plan?.readError !== undefined) throw plan.readError
          const events = plan?.events ?? eventsBySession.get(sessionId) ?? []
          return { events: [...events] }
        },
        close: async () => {},
      }
    },
  }

  const sessionsService = {
    get: id => sessions.get(id),
    flush: async () => true,
  }
  const ctx = fakeContext({
    services: {
      sessionQuery,
      sessionPersistence,
      agents,
      sessions: sessionsService,
    },
  })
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
    sessions: sessionsService,
    agents,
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
    getMaxConcurrentObservations: () => maxConcurrentObservations,
    persistencePlans,
    persistenceCalls,
    abortedPersistenceReads,
    roomSid: 'room-3784',
  }
}

function installColdRoom(h, { roomId = 'r3784', parts, memberCount = 1, mode = 'admin' } = {}) {
  const { rt } = h
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const bots = { [admin.id]: admin }
  const members = [admin.id]
  const sessions = { [admin.id]: 'm-b1-3784' }
  for (let index = 2; index <= memberCount; index += 1) {
    const id = `b${index}`
    bots[id] = { id, name: `Member${index}`, role: 'Member', sessionId: `${id}-own` }
    members.push(id)
    sessions[id] = `m-${id}-3784`
  }
  rt.state.bots = bots
  rt.state.mainBotId = admin.id

  const room = {
    id: roomId,
    name: 'BigHistoryColdRoom',
    sessionId: h.roomSid,
    ...(parts === undefined ? {} : { parts }),
    admin: admin.id,
    mode,
    members,
    sessions,
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  return { admin, room, book: `group-${room.id}`, members }
}

function installLiveSession(h, sessionId, events) {
  const session = { id: sessionId, snapshotEvents: () => [...events] }
  const agent = {
    id: sessionId,
    status: 'idle',
    session,
    inbox: { nextTurn: [], nextStep: [], remove: () => false },
    followup: () => {},
    whenIdle: async () => {},
  }
  h.ctx.agents.set(sessionId, agent)
  return agent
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

test('confirmRoomNativeUserMessagePersisted shares one >2s persistence read and confirms the native room line (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const text = '原生房间消息确认'
  const now = Date.now()
  const roomEvents = [{
    seq: 1,
    type: 'user/message',
    time: now,
    data: {
      id: 'msg-native-room',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: 'rpc-native-room' },
    },
  }]
  h.eventsBySession.set(h.roomSid, roomEvents)
  installLiveSession(h, h.roomSid, roomEvents)
  await queuePendingUserMessage(h.rt, book, {
    text,
    rpcId: 'rpc-native-room',
    messageId: 'msg-native-room',
  })
  h.persistencePlans.set(h.roomSid, { readDelayMs: 2250, events: roomEvents })

  const startedAt = Date.now()
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  const elapsed = Date.now() - startedAt

  assert.ok(elapsed >= 2000, 'the real persistence read must take over 2s')
  assert.ok(
    h.rt.ledger.records(book).some(record => record.event === 'supersede' && record.targetSeq === 1),
    'the slow persistence read must still confirm and supersede the native room line',
  )
  const calls = h.persistenceCalls.filter(call => call.sessionId === h.roomSid)
  const open = calls.find(call => call.kind === 'open')
  const read = calls.find(call => call.kind === 'read')
  assert.ok(open && read, 'the persistence open and read must both run')
  assert.equal(open.signal, read.signal, 'open and read must share one budget signal')
})

test('confirmLiveMemberReceiptsPersisted shares one >2s persistence read and closes the member receipt (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const memberSid = 'm-b1-3784'
  const text = '慢盘成员回执确认'
  const now = Date.now()
  const memberEvents = [{
    seq: 1,
    type: 'user/message',
    time: now,
    data: {
      content: [{ type: 'text', text }],
      source: {
        kind: 'bot',
        role: 'room',
        roomId: room.id,
        ledgerDispatchSeqs: [1],
        roomMessageIdentities: ['rpc:rpc-live-member', 'msg:msg-live-member'],
      },
    },
  }]
  h.eventsBySession.set(memberSid, memberEvents)
  installLiveSession(h, memberSid, memberEvents)
  await queuePendingUserMessage(h.rt, book, {
    text,
    rpcId: 'rpc-live-member',
    messageId: 'msg-live-member',
  })
  h.persistencePlans.set(memberSid, { readDelayMs: 2250, events: memberEvents })

  await h.rt.recoverPendingRoomLedgerDispatches(room.id)

  assert.equal(h.delivered.length, 0, 'an already-received member line must not be redelivered')
  assert.ok(
    h.rt.ledger.records(book).some(record => (
      record.event === 'dispatched' && record.targetSeq === 1 && record.botId === admin.id
    )),
    'the slow persistence read must confirm and close the member receipt',
  )
  const calls = h.persistenceCalls.filter(call => call.sessionId === memberSid)
  const open = calls.find(call => call.kind === 'open')
  const read = calls.find(call => call.kind === 'read')
  assert.ok(open && read, 'the persistence open and read must both run')
  assert.equal(open.signal, read.signal, 'open and read must share one budget signal')
})

test('a fast persistence open failure falls back to session evidence within the shared budget (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const text = '持久化打开失败后的证据兜底'
  const now = Date.now()
  const roomEvents = [{
    seq: 1,
    type: 'user/message',
    time: now,
    data: {
      id: 'msg-native-fallback',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: 'rpc-native-fallback' },
    },
  }]
  h.eventsBySession.set(h.roomSid, roomEvents)
  installLiveSession(h, h.roomSid, roomEvents)
  await queuePendingUserMessage(h.rt, book, {
    text,
    rpcId: 'rpc-native-fallback',
    messageId: 'msg-native-fallback',
  })
  h.persistencePlans.set(h.roomSid, { openError: new Error('session persistence unavailable') })

  await h.rt.recoverPendingRoomLedgerDispatches(room.id)

  assert.ok(
    h.rt.ledger.records(book).some(record => record.event === 'supersede' && record.targetSeq === 1),
    'the fast open failure must fall back to sessionQuery evidence and still confirm the line',
  )
  assert.ok((h.observationCounts.get(h.roomSid) ?? 0) >= 1, 'the fallback must use the real session evidence reader')
})

test('aborting an in-flight sessionPersistence handle read short-circuits without a second evidence read (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const text = '句柄读取中止短路'
  const now = Date.now()
  const roomEvents = [{
    seq: 1,
    type: 'user/message',
    time: now,
    data: {
      id: 'msg-native-abort',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: 'rpc-native-abort' },
    },
  }]
  h.eventsBySession.set(h.roomSid, roomEvents)
  installLiveSession(h, h.roomSid, roomEvents)
  await queuePendingUserMessage(h.rt, book, {
    text,
    rpcId: 'rpc-native-abort',
    messageId: 'msg-native-abort',
  })
  h.persistencePlans.set(h.roomSid, { readDelayMs: 8000, events: roomEvents })

  const recovery = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => h.persistenceCalls.some(call => call.kind === 'read' && call.sessionId === h.roomSid),
    1000,
    'the persistence handle read to start',
  )
  const startedAt = Date.now()
  const disposing = h.ctx.dispose()
  const outcome = await Promise.race([
    recovery.then(value => ({ kind: 'resolved', value })),
    delay(1500).then(() => ({ kind: 'timeout' })),
  ])
  await disposing

  assert.notEqual(outcome.kind, 'timeout', 'dispose must abort the in-flight handle read')
  assert.ok(Date.now() - startedAt < 1500, 'recovery must settle promptly after the abort')
  assert.ok(
    h.abortedPersistenceReads.some(call => call.kind === 'read' && call.sessionId === h.roomSid),
    'the real handle read must receive the abort signal',
  )
  assert.equal(
    h.observationCounts.get(h.roomSid) ?? 0,
    0,
    'an aborted handle read must not trigger a second readSessionEvidence fallback',
  )
})

test('concurrent cold recoveries coalesce into one observeSession scan (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const text = '并发调用只扫一次冷会话'
  await queuePendingUserMessage(h.rt, book, { text, rpcId: 'rpc-coalesce', messageId: 'msg-coalesce' })
  h.observationPlans.set(h.roomSid, { delayMs: 300, source: 'prepared' })

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => (h.observationCounts.get(h.roomSid) ?? 0) >= 1,
    1000,
    'the first cold room scan to start',
  )
  const second = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.all([first, second])
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    3000,
    'delivery from the coalesced cold recovery',
  )

  assert.equal(
    h.observationCounts.get(h.roomSid),
    1,
    'two concurrent recoveries must share one cold observeSession scan',
  )
})

test('new persisted pending ledger work during a recovery triggers a tail recheck and dispatch (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const firstText = '在途恢复的第一条消息'
  const secondText = '在途恢复期间追加的第二条消息'
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: firstText,
    rpcId: 'rpc-tail-1',
    messageId: 'msg-tail-1',
  })
  h.observationPlans.set(h.roomSid, { delayMs: 50, source: 'prepared' })
  h.observationPlans.set('m-b1-3784', { delayMs: 400, source: 'prepared' })

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => (h.observationCounts.get('m-b1-3784') ?? 0) >= 1,
    2000,
    'the first pass member receipt read to start',
  )
  h.rt.ledger.append(book, {
    seq: 2,
    who: 'User',
    text: secondText,
    rpcId: 'rpc-tail-2',
    messageId: 'msg-tail-2',
    dispatch: 'pending',
    time: Date.now(),
  })
  await h.rt.ledger.written(book)

  await first
  assert.ok(
    (h.observationCounts.get(h.roomSid) ?? 0) >= 2,
    'the tail recheck must run after the first recovery pass completes',
  )
  // The first pass may have scheduled a delayed retry. A later retry must not be
  // required to dispatch the line appended while that pass was in flight.
  h.observationPlans.set(h.roomSid, { error: new Error('late recovery retry must not be needed') })
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(secondText)),
    1500,
    'tail recheck dispatch of the newly appended pending line',
  )
})

test('cold member receipts are read with bounded concurrency under one recovery budget (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book, members } = installColdRoom(h, { memberCount: 7, mode: 'everyone' })
  const text = '@all 多成员冷回执有限并发'
  await queuePendingUserMessage(h.rt, book, { text, rpcId: 'rpc-multi-member', messageId: 'msg-multi-member' })
  for (const botId of members) {
    h.observationPlans.set(room.sessions[botId], [
      { delayMs: 2250, source: 'prepared' },
      { delayMs: 0, source: 'prepared' },
    ])
  }

  const startedAt = Date.now()
  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  const elapsed = Date.now() - startedAt
  await waitFor(
    () => members.every(botId => h.delivered.some(item => (
      item.toId === botId && String(item.text ?? '').includes(text)
    ))),
    4000,
    'delivery to every cold member',
  )

  assert.ok(opened >= 1, 'the multi-member recovery must open the dispatch round')
  assert.ok(elapsed < 10000, `bounded concurrent reads must finish far below the serial 7 x 2.25s total (took ${elapsed}ms)`)
  assert.ok(h.getMaxConcurrentObservations() >= 2, `member receipt reads must run concurrently (max ${h.getMaxConcurrentObservations()})`)
  assert.ok(h.getMaxConcurrentObservations() <= 4, `member receipt reads must stay within the concurrency cap (max ${h.getMaxConcurrentObservations()})`)
  assert.equal(h.abortedObservations.length, 0, 'the shared recovery budget must cover every member read')
})
