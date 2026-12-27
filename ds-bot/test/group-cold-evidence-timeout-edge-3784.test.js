import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { HISTORY_TIMEOUT_MS } from '../src/host/constants.js'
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
        if (typeof step?.wait === 'function') {
          try {
            await step.wait(options.signal)
          } catch (error) {
            abortedObservations.push(sessionId)
            throw error
          }
        } else if (delayMs > 0) {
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

function installColdRoom(h, { roomId = 'r3784', parts, segments, memberCount = 1, mode = 'admin' } = {}) {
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
    ...(segments === undefined ? {} : { segments }),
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
  // Make successful deliveries durable so that a tail retry can distinguish
  // the already consumed prefix from the newly appended line.
  const deliver = h.rt.deliver
  h.rt.deliver = async args => {
    const events = h.eventsBySession.get(args.sessionId) ?? []
    events.push({
      type: 'user/message', seq: events.length + 1, time: Date.now(),
      data: {
        content: [{ type: 'text', text: args.text }],
        source: { kind: 'bot', role: 'room', roomId: args.roomId, ledgerDispatchSeqs: args.ledgerDispatchSeqs },
      },
    })
    h.eventsBySession.set(args.sessionId, events)
    return deliver(args)
  }
  const firstText = '在途恢复的第一条消息'
  const secondText = '在途恢复期间追加的第二条消息'
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: firstText,
    rpcId: 'rpc-tail-1',
    messageId: 'msg-tail-1',
  })
  h.observationPlans.set(h.roomSid, { delayMs: 50, source: 'prepared' })
  const releaseMember = deferred()
  h.observationPlans.set(room.sessions[admin.id], { wait: () => releaseMember.promise, source: 'prepared' })

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => (h.observationCounts.get(room.sessions[admin.id]) ?? 0) >= 1,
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

  releaseMember.resolve()
  assert.equal(await first, 1, 'only the checked prefix can open on this pass')
  assert.equal(
    h.observationCounts.get(h.roomSid) ?? 0,
    1,
    'the checked prefix must not require a second synchronous cold room read',
  )
  // The suffix arrived after the member snapshot. It must not leak into the
  // first prompt, even if the next attempt to read room evidence fails.
  h.observationPlans.set(h.roomSid, { error: new Error('transient room evidence failure') })
  await waitFor(
    () => h.delivered.length > 0 && h.observationCounts.get(h.roomSid) >= 2,
    2000,
    'checked prefix delivery and a scheduled tail recheck',
  )
  assert.deepEqual(h.delivered.map(item => item.ledgerDispatchSeqs), [[1]])
  assert.ok(h.delivered[0].text.includes(firstText))
  assert.ok(!h.delivered[0].text.includes(secondText))
  h.observationPlans.set(h.roomSid, { source: 'prepared' })
  await waitFor(() => h.delivered.length >= 2, 2500, 'automatic dispatch after evidence recovers')
  await Promise.all(h.rt.roomRounds(room.id))
  assert.deepEqual(h.delivered.map(item => [item.toId, item.ledgerDispatchSeqs]), [[admin.id, [1]], [admin.id, [2]]])
  assert.ok(h.delivered[1].text.includes(secondText))
  await h.rt.ledger.written(book)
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

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function scaleHistoryAbortTimeout(t, scaledMs) {
  const originalTimeout = AbortSignal.timeout
  const calls = []
  AbortSignal.timeout = (ms) => {
    calls.push(ms)
    return originalTimeout.call(AbortSignal, ms === HISTORY_TIMEOUT_MS ? scaledMs : ms)
  }
  t.after(() => {
    AbortSignal.timeout = originalTimeout
  })
  return calls
}

test('untimed round.abort.signal in roomTurn still enforces HISTORY_TIMEOUT_MS on member receipt reads (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const memberSid = 'm-b1-3784'
  const text = '活跃轮次槽位无超时父信号仍需 20s 上限'
  await queuePendingUserMessage(h.rt, book, { text, rpcId: 'rpc-round-timeout', messageId: 'msg-round-timeout' })
  // Pass 1 (recovery precheck): member read returns immediately so startRound opens a live round.
  // Pass 2 (inside roomTurn, where only the untimed round.abort.signal is passed): stall for 5s.
  h.observationPlans.set(h.roomSid, { delayMs: 0, source: 'prepared' })
  h.observationPlans.set(memberSid, [
    { delayMs: 0, source: 'prepared' },
    { delayMs: 5000, source: 'prepared' },
  ])
  const timeoutCalls = scaleHistoryAbortTimeout(t, 120)

  const startedAt = Date.now()
  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(opened >= 1, 'recovery must open the dispatch round')
  await waitFor(
    () => h.abortedObservations.includes(memberSid),
    1500,
    'roomTurn member receipt read to abort at HISTORY_TIMEOUT_MS',
  )
  await waitFor(
    () => !h.rt.roomActive(room.id),
    1500,
    'the live round to settle after failing closed on timeout',
  )

  assert.ok(Date.now() - startedAt < 2000, 'roomTurn must abort promptly instead of waiting indefinitely on untimed round.abort.signal')
  assert.ok(
    timeoutCalls.includes(HISTORY_TIMEOUT_MS),
    'evidenceReadSignal must compose HISTORY_TIMEOUT_MS even when parentSignal is an untimed AbortSignal',
  )
  assert.equal(h.delivered.length, 0, 'timed-out member receipt check in roomTurn must fail closed without re-delivering')
})

test('lazy member segment prewarm stops at the active segment when all pending receipts hit (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const oldSeg1 = 'm-b1-old-1'
  const oldSeg2 = 'm-b1-old-2'
  const { admin, room, book } = installColdRoom(h, {
    segments: {
      b1: [
        { sessionId: oldSeg1, endedAt: 1_733_000_000_000 },
        { sessionId: oldSeg2, endedAt: 1_733_100_000_000 },
      ],
    },
  })
  const memberSid = room.sessions[admin.id]
  const now = Date.now()
  h.eventsBySession.set(memberSid, [{
    seq: 1,
    type: 'user/message',
    time: now,
    data: {
      content: [{ type: 'text', text: '已在当前分段消费' }],
      source: {
        kind: 'bot',
        role: 'room',
        roomId: room.id,
        ledgerDispatchSeqs: [1],
        roomMessageIdentities: ['rpc:rpc-lazy-hit', 'msg:msg-lazy-hit'],
      },
    },
  }])
  h.observationPlans.set(oldSeg1, { delayMs: 5000, source: 'prepared' })
  h.observationPlans.set(oldSeg2, { delayMs: 5000, source: 'prepared' })
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: '已在当前分段消费',
    rpcId: 'rpc-lazy-hit',
    messageId: 'msg-lazy-hit',
  })

  await h.rt.recoverPendingRoomLedgerDispatches(room.id)

  assert.equal(h.delivered.length, 0, 'an already-consumed receipt must not be redelivered')
  assert.ok(
    h.rt.ledger.records(book).some(record => record.event === 'dispatched' && record.targetSeq === 1 && record.botId === admin.id),
    'the receipt from the active segment must close the pending line',
  )
  assert.equal(h.observationCounts.get(oldSeg2) ?? 0, 0, 'newer archived segment must not be read when active segment already resolves all seqs')
  assert.equal(h.observationCounts.get(oldSeg1) ?? 0, 0, 'older archived segment must not be read when active segment already resolves all seqs')
})

test('lazy member segment prewarm probes older segments only until every pending seq is resolved (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const oldestSeg = 'm-b1-oldest'
  const recentSeg = 'm-b1-recent'
  const { admin, room, book } = installColdRoom(h, {
    segments: {
      b1: [
        { sessionId: oldestSeg, endedAt: 1_733_000_000_000 },
        { sessionId: recentSeg, endedAt: 1_733_100_000_000 },
      ],
    },
  })
  const memberSid = room.sessions[admin.id]
  const now = Date.now()
  h.eventsBySession.set(memberSid, [{
    seq: 1,
    type: 'user/message',
    time: now,
    data: {
      content: [{ type: 'text', text: '新消息在活跃段' }],
      source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [2] },
    },
  }])
  h.eventsBySession.set(recentSeg, [{
    seq: 1,
    type: 'user/message',
    time: now - 1000,
    data: {
      content: [{ type: 'text', text: '旧消息在最近归档段' }],
      source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [1] },
    },
  }])
  h.observationPlans.set(oldestSeg, { delayMs: 5000, source: 'prepared' })
  await queuePendingUserMessage(h.rt, book, { seq: 1, text: '旧消息在最近归档段', rpcId: 'rpc-seg-1', messageId: 'msg-seg-1' })
  await queuePendingUserMessage(h.rt, book, { seq: 2, text: '新消息在活跃段', rpcId: 'rpc-seg-2', messageId: 'msg-seg-2' })

  await h.rt.recoverPendingRoomLedgerDispatches(room.id)

  assert.equal(h.observationCounts.get(memberSid), 1, 'active segment must be read once')
  assert.equal(h.observationCounts.get(recentSeg), 1, 'recent archived segment must be read once to resolve seq 1')
  assert.equal(h.observationCounts.get(oldestSeg) ?? 0, 0, 'oldest archived segment must not be read once all pending seqs are resolved')
  assert.ok(
    h.rt.ledger.records(book).some(record => record.event === 'dispatched' && record.targetSeq === 1 && record.botId === admin.id),
    'seq 1 receipt from recent archived segment must be marked dispatched',
  )
  assert.ok(
    h.rt.ledger.records(book).some(record => record.event === 'dispatched' && record.targetSeq === 2 && record.botId === admin.id),
    'seq 2 receipt from active segment must be marked dispatched',
  )
})

test('member read timeout after stage-1 scan completes does not re-add pendingColdRoomReconstructions (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const memberSid = room.sessions[admin.id]
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: '阶段一已扫完但成员超时',
    rpcId: 'rpc-stage1-done',
    messageId: 'msg-stage1-done',
  })
  h.observationPlans.set(h.roomSid, { delayMs: 5, source: 'prepared' })
  h.observationPlans.set(memberSid, { delayMs: 5000, source: 'prepared' })
  scaleHistoryAbortTimeout(t, 120)

  const firstOpened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(firstOpened, 0, 'member timeout must defer the first recovery pass')
  assert.ok(h.abortedObservations.includes(memberSid), 'member observation must abort on recovery budget timeout')

  // Close seq 1 and enqueue seq 2 while the room agent is running (which skips stage-1 scan).
  // If the prior member timeout had falsely added room.id to pendingColdRoomReconstructions,
  // minBlockedNativeOriginTime = -Infinity would block seq 2 from dispatching.
  h.rt.ledger.append(book, { event: 'dispatched', targetSeq: 1, all: true, time: Date.now() })
  const nextText = '阶段一已完成不应误触发冷重构队头屏障'
  h.rt.ledger.append(book, {
    seq: 2,
    who: 'User',
    text: nextText,
    rpcId: 'rpc-stage2-unblocked',
    messageId: 'msg-stage2-unblocked',
    dispatch: 'pending',
    time: Date.now(),
  })
  await h.rt.ledger.written(book)
  h.observationPlans.set(memberSid, { delayMs: 5, source: 'prepared' })
  const runningRoomAgent = installLiveSession(h, h.roomSid, [])
  runningRoomAgent.status = 'running'

  const secondOpened = await h.rt.recoverPendingRoomLedgerDispatches(room.id, runningRoomAgent)
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(nextText)),
    2000,
    'seq 2 to dispatch without being blocked by a stale cold reconstruction barrier',
  )
  assert.ok(secondOpened >= 1, 'subsequent recovery with running room agent must dispatch seq 2')
})

test('extraRefSessions timeout short-circuits immediately before legacy pruning or member reads (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const oldSid = 'room-3784-old-ref-timeout'
  const { admin, room, book } = installColdRoom(h, {
    parts: [{ sessionId: oldSid, endedAt: 1_733_000_000_000 }],
  })
  const memberSid = room.sessions[admin.id]
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: '归档引用分片超时需立即短路',
    hasReferences: true,
    rpcId: 'rpc-ref-timeout',
    messageId: 'msg-ref-timeout',
    eventSeq: 1,
    eventSession: oldSid,
    originTime: Date.now(),
  })
  h.observationPlans.set(h.roomSid, { delayMs: 5, source: 'prepared' })
  h.observationPlans.set(oldSid, { delayMs: 5000, source: 'prepared' })
  h.observationPlans.set(memberSid, { delayMs: 0, source: 'prepared' })
  scaleHistoryAbortTimeout(t, 120)

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)

  assert.equal(opened, 0, 'timed-out extraRefSessions read must defer without opening a round')
  assert.ok(h.abortedObservations.includes(oldSid), 'extraRefSessions read must abort on shared budget timeout')
  assert.equal(
    h.observationCounts.get(memberSid) ?? 0,
    0,
    'recovery must short-circuit after extraRefSessions timeout instead of proceeding to member receipt reads',
  )
  assert.equal(
    h.rt.ledger.records(book).some(record => record.event === 'dispatched' || record.event === 'supersede'),
    false,
    'aborted extraRefSessions read must not prune or settle pending ledger rows with partial eventsBySession',
  )
})

test('coalesced caller carrying a live agent scans and dispatches its orphaned native turn (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room } = installColdRoom(h)
  const gate = deferred()
  h.observationPlans.set(h.roomSid, [
    { wait: () => gate.promise, source: 'prepared' },
    { delayMs: 0, source: 'prepared' },
  ])

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => (h.observationCounts.get(h.roomSid) ?? 0) >= 1,
    1000,
    'first cold recovery to enter read phase',
  )

  const orphanText = '合并调用方携带的活跃 agent 孤儿原生消息'
  const orphanEvents = [{
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: {
      id: 'msg-coalesced-agent',
      content: [{ type: 'text', text: orphanText }],
      source: { kind: 'user', rpcId: 'rpc-coalesced-agent' },
    },
  }]
  // Do not register in ctx.agents so delivery proves existing.agent was propagated from the coalesced caller.
  const liveRoomAgent = {
    id: h.roomSid,
    status: 'idle',
    session: { id: h.roomSid, snapshotEvents: () => [...orphanEvents] },
    inbox: { nextTurn: [], nextStep: [], remove: () => false },
    followup: () => {},
    whenIdle: async () => {},
  }
  h.persistencePlans.set(h.roomSid, { events: orphanEvents })

  const second = h.rt.recoverPendingRoomLedgerDispatches(room.id, liveRoomAgent)
  await delay(30)
  assert.equal(h.observationCounts.get(h.roomSid), 1, 'caller arriving during cold read must coalesce onto the in-flight recovery without starting a parallel scan')
  gate.resolve()

  await Promise.all([first, second])
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(orphanText)),
    2000,
    'orphaned native turn from the coalesced live agent to be reconstructed and dispatched',
  )
})

test('when allowRerun becomes false during a non-read gap, coalesced callers await nextPromise before resolving (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const memberSid = room.sessions[admin.id]
  const now = Date.now()
  // Seq 1 is already consumed by member b1 so pass 1 marks it dispatched and awaits rt.ledger.written (reads === 0).
  h.eventsBySession.set(memberSid, [{
    seq: 1,
    type: 'user/message',
    time: now,
    data: {
      content: [{ type: 'text', text: '已消费的 seq 1' }],
      source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [1] },
    },
  }])
  await queuePendingUserMessage(h.rt, book, { seq: 1, text: '已消费的 seq 1', rpcId: 'rpc-handover-1', messageId: 'msg-handover-1' })

  const gateRead1 = deferred()
  const gateRead2 = deferred()
  const gateWritten = deferred()
  let writtenPaused = false
  const origWritten = h.rt.ledger.written.bind(h.rt.ledger)
  h.rt.ledger.written = async (targetBook) => {
    await origWritten(targetBook)
    if (
      !writtenPaused
      && targetBook === book
      && h.rt.ledger.records(book).some(record => record.event === 'dispatched' && record.targetSeq === 1)
    ) {
      writtenPaused = true
      await gateWritten.promise
    }
  }
  h.observationPlans.set(h.roomSid, [
    { wait: () => gateRead1.promise, source: 'prepared' },
    { wait: () => gateRead2.promise, source: 'prepared' },
    { delayMs: 0, source: 'prepared' },
  ])

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => (h.observationCounts.get(h.roomSid) ?? 0) === 1,
    1000,
    'pass 1 cold read to start',
  )

  const text2 = '合并后由 nextPromise 接力恢复的 seq 2'
  h.rt.ledger.append(book, {
    seq: 2,
    who: 'User',
    text: text2,
    rpcId: 'rpc-handover-2',
    messageId: 'msg-handover-2',
    dispatch: 'pending',
    time: Date.now(),
  })
  await origWritten(book)
  const coalescedX = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  let coalescedSettled = false
  coalescedX.finally(() => { coalescedSettled = true })
  await delay(30)
  assert.equal(h.observationCounts.get(h.roomSid), 1, 'caller X must coalesce onto entry A during reads > 0 without starting a second scan')

  // Finish pass 1 cold reads so entry A reaches reads === 0 at rt.ledger.written.
  gateRead1.resolve()
  await waitFor(() => writtenPaused, 1500, 'entry A to pause in reads === 0 ledger.written')

  // Caller B arrives during reads === 0, spawning entry B and setting entry A allowRerun = false / nextPromise = B.
  const callerB = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => (h.observationCounts.get(h.roomSid) ?? 0) === 2,
    1500,
    'entry B to start its cold read',
  )

  // Release entry A's ledger.written; entry A must await entry B instead of waking caller X early.
  gateWritten.resolve()
  await delay(100)
  assert.equal(coalescedSettled, false, 'coalesced caller X must not resolve before nextPromise (entry B) finishes')

  gateRead2.resolve()
  await Promise.all([first, callerB])
  assert.equal(coalescedSettled, true)
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text2)),
    2000,
    'entry B to dispatch seq 2 before waking coalesced caller X',
  )
})

test('budget timeout without new work exits on one pass, while timeout with new work reruns with a fresh budget (#3784)', async (t) => {
  // (a) Timeout with neither new live agent nor new pending work must not spin extra passes.
  {
    const h = makeHarness(t)
    await h.rt.load()
    const { room, book } = installColdRoom(h)
    await queuePendingUserMessage(h.rt, book, {
      seq: 1,
      text: '首轮超时且无新工作的消息 1',
      rpcId: 'rpc-no-spin-1',
      messageId: 'msg-no-spin-1',
    })
    h.observationPlans.set(h.roomSid, { delayMs: 5000, source: 'prepared' })
    const timeoutCalls = scaleHistoryAbortTimeout(t, 120)
    const startedAt = Date.now()
    const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
    const elapsed = Date.now() - startedAt
    assert.equal(opened, 0, 'timed-out recovery without new work must return 0 and defer to background retry')
    assert.equal(h.observationCounts.get(h.roomSid), 1, 'timeout without new work must not start another synchronous pass')
    assert.ok(elapsed < 1000, `must exit within one budget instead of stacking budgets (took ${elapsed}ms)`)
    assert.ok(timeoutCalls.includes(HISTORY_TIMEOUT_MS), 'must allocate HISTORY_TIMEOUT_MS budget via AbortSignal.timeout')
  }

  // (b) Timeout with new persisted work merged during the timed-out pass must rerun with a fresh budget.
  {
    const h = makeHarness(t)
    await h.rt.load()
    const { room, book } = installColdRoom(h)
    await queuePendingUserMessage(h.rt, book, {
      seq: 1,
      text: '首轮超时的消息 1',
      rpcId: 'rpc-fresh-pass-1',
      messageId: 'msg-fresh-pass-1',
    })
    h.observationPlans.set(h.roomSid, [
      { delayMs: 5000, source: 'prepared' },
      { delayMs: 5, source: 'prepared' },
    ])
    scaleHistoryAbortTimeout(t, 150)
    const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
    await waitFor(() => (h.observationCounts.get(h.roomSid) ?? 0) === 1, 1000, 'first pass cold read to start')
    h.rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: '超时期间新落盘的消息 2',
      rpcId: 'rpc-fresh-pass-2',
      messageId: 'msg-fresh-pass-2',
      dispatch: 'pending',
      time: Date.now(),
    })
    await h.rt.ledger.written(book)
    const coalesced = h.rt.recoverPendingRoomLedgerDispatches(room.id)
    await Promise.all([first, coalesced])
    assert.ok(
      (h.observationCounts.get(h.roomSid) ?? 0) >= 2,
      'timeout with new pending work must run a bounded tail pass with a fresh budget',
    )
  }
})

test('#3784 Margo-1: sessionPersistence EIO without observeSession never treats member receipts as persisted', async (t) => {
  for (const fallback of [
    { status: 'not_found', persisted: false, source: 'unknown' },
    { status: 'unavailable' },
  ]) {
    const h = makeHarness(t)
    await h.rt.load()
    const { admin, room, book } = installColdRoom(h)
    const memberSid = room.sessions[admin.id]
    await queuePendingUserMessage(h.rt, book, {
      seq: 1,
      text: '持久化 EIO 不应误判为已消费',
      rpcId: 'rpc-m1-eio',
      messageId: 'msg-m1-eio',
    })
    installLiveSession(h, memberSid, [{
      seq: 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        content: [{ type: 'text', text: 'receipt' }],
        source: { kind: 'bot', role: 'room', roomId: room.id, idempotencyKey: `room-ledger:${room.id}:1:${admin.id}` },
      },
    }])
    // Host has sessionPersistence.open (throwing EIO) and NO sessionQuery.observeSession.
    const origGet = h.ctx.get.bind(h.ctx)
    h.ctx.get = name => name === 'sessionQuery' ? {} : origGet(name)
    const eio = Object.assign(new Error('EIO: disk read failed'), { code: 'EIO' })
    h.persistencePlans.set(memberSid, { openError: eio })
    h.rt.readSessionEvidence = async (sid) => {
      if (sid === h.roomSid) return { status: 'ok', persisted: true, events: [] }
      return fallback
    }
    const warnings = []
    const origWarn = h.rt.warn
    h.rt.warn = (...args) => {
      warnings.push(args.map(arg => arg instanceof Error ? arg.message : String(arg)).join(' '))
      origWarn?.(...args)
    }

    const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 0, `fallback=${fallback.status} must not treat failed persistence as consumed`)
    assert.equal(
      h.rt.ledger.records(book).some(record => record.event === 'dispatched' && record.targetSeq === 1 && record.botId === admin.id),
      false,
      `fallback=${fallback.status} must never write dispatched without persisted evidence`,
    )
    assert.ok(
      warnings.some(line => line.includes('EIO: disk read failed')),
      `fallback=${fallback.status} must preserve persistenceError instead of degrading to unknown`,
    )
  }
})

test('#3784 Margo-2: timeout in member receipt or archived segment while room agent is running does not set -Infinity barrier', async (t) => {
  for (const mode of ['member-receipt-timeout', 'archived-segment-timeout']) {
    const h = makeHarness(t)
    await h.rt.load()
    const oldSid = 'room-3784-m2-old-part'
    const { admin, room, book } = installColdRoom(h, mode === 'archived-segment-timeout'
      ? { parts: [{ sessionId: oldSid, endedAt: 1_733_000_000_000 }] }
      : {})
    const memberSid = room.sessions[admin.id]
    await queuePendingUserMessage(h.rt, book, {
      seq: 1,
      text: `活跃轮次超时 (${mode})`,
      ...(mode === 'archived-segment-timeout' ? { hasReferences: true, eventSeq: 1, eventSession: oldSid, originTime: Date.now() } : {}),
      rpcId: `rpc-m2-${mode}`,
      messageId: `msg-m2-${mode}`,
    })
    const runningRoomAgent = installLiveSession(h, h.roomSid, [])
    runningRoomAgent.status = 'running'
    if (mode === 'archived-segment-timeout') {
      h.observationPlans.set(oldSid, { delayMs: 5000, source: 'prepared' })
      h.observationPlans.set(memberSid, { delayMs: 5, source: 'prepared' })
    } else {
      h.observationPlans.set(memberSid, { delayMs: 5000, source: 'prepared' })
    }
    scaleHistoryAbortTimeout(t, 120)

    const firstOpened = await h.rt.recoverPendingRoomLedgerDispatches(room.id, runningRoomAgent)
    assert.equal(firstOpened, 0, `${mode}: timeout must defer recovery`)
    assert.ok(
      h.abortedObservations.includes(mode === 'archived-segment-timeout' ? oldSid : memberSid),
      `${mode}: timed-out read must abort on shared budget`,
    )

    // Close seq 1 and append seq 2 while room agent is STILL running.
    // A poisoned pendingColdRoomReconstructions entry would impose minBlockedNativeOriginTime = -Infinity and block seq 2.
    h.rt.ledger.append(book, { event: 'dispatched', targetSeq: 1, all: true, time: Date.now() })
    const nextText = `活跃轮次未误加冷重构屏障 (${mode})`
    h.rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: nextText,
      rpcId: `rpc-m2-next-${mode}`,
      messageId: `msg-m2-next-${mode}`,
      dispatch: 'pending',
      time: Date.now(),
    })
    await h.rt.ledger.written(book)
    h.observationPlans.set(memberSid, { delayMs: 5, source: 'prepared' })
    if (mode === 'archived-segment-timeout') h.observationPlans.set(oldSid, { delayMs: 5, source: 'prepared' })

    const secondOpened = await h.rt.recoverPendingRoomLedgerDispatches(room.id, runningRoomAgent)
    await waitFor(
      () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(nextText)),
      2000,
      `${mode}: seq 2 must dispatch while room agent stays running`,
    )
    assert.ok(secondOpened >= 1, `${mode}: seq 2 must not be blocked by pendingColdRoomReconstructions`)
  }
})

test('#3784 Margo-3: mid-pass pending row handled in final snapshot does not trigger a redundant second cold pass', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const memberSid = room.sessions[admin.id]
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: '首轮已入室消息',
    rpcId: 'rpc-m3-1',
    messageId: 'msg-m3-1',
  })
  const roomEvents = [{
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: {
      id: 'msg-m3-1',
      content: [{ type: 'text', text: '首轮已入室消息' }],
      source: { kind: 'user', rpcId: 'rpc-m3-1' },
    },
  }]
  h.eventsBySession.set(h.roomSid, roomEvents)
  h.observationPlans.set(h.roomSid, { delayMs: 5, source: 'prepared' })
  h.observationPlans.set(memberSid, { delayMs: 5, source: 'prepared' })
  // Append seq 2 right when supersedeRoomLedgerLine persists seq 1's supersede record
  // (after entry.baseline and the initial cold scan, before rawBeforeMemberCheck and final snapshot).
  const midPassText = '同轮内建并派发的消息'
  let injected = false
  const origWritten = h.rt.ledger.written.bind(h.rt.ledger)
  h.rt.ledger.written = async (targetBook) => {
    await origWritten(targetBook)
    if (
      !injected
      && targetBook === book
      && h.rt.ledger.records(book).some(record => record.event === 'supersede' && record.targetSeq === 1)
    ) {
      injected = true
      h.rt.ledger.append(book, {
        seq: 2,
        who: 'User',
        text: midPassText,
        rpcId: 'rpc-m3-2',
        messageId: 'msg-m3-2',
        dispatch: 'pending',
        time: Date.now(),
      })
      await origWritten(targetBook)
    }
  }

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(opened >= 1, 'recovery must dispatch in the same pass')
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(midPassText)),
    2000,
    'mid-pass seq 2 to be dispatched in the same pass',
  )
  assert.equal(injected, true, 'supersedeRoomLedgerLine must have run before dispatch')
  assert.equal(
    h.observationCounts.get(h.roomSid),
    1,
    'pending row already checked and dispatched in the final snapshot must not trigger a second cold room read pass',
  )
})

test('P1 R2: live agent merged during a timed-out Pass 1 is not dropped and runs Pass 2 with fresh budget (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room } = installColdRoom(h)
  const orphanText = '超时首轮之后由 live agent 补跑恢复的孤儿消息'
  const orphanEvents = [{
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: { id: 'msg-live-p1', content: [{ type: 'text', text: orphanText }], source: { kind: 'user', rpcId: 'rpc-live-p1' } },
  }]
  // Pass 1 stalls on room cold read until budget aborts; Pass 2 returns fast from persistence.
  h.observationPlans.set(h.roomSid, [
    { delayMs: 5000, source: 'prepared' },
    { delayMs: 0, source: 'prepared' },
  ])
  h.persistencePlans.set(h.roomSid, { events: orphanEvents })
  scaleHistoryAbortTimeout(t, 150)

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(() => (h.observationCounts.get(h.roomSid) ?? 0) === 1, 1000, 'pass 1 cold read to start')

  const liveRoomAgent = {
    id: h.roomSid,
    status: 'idle',
    session: { id: h.roomSid, snapshotEvents: () => [...orphanEvents] },
    inbox: { nextTurn: [], nextStep: [], remove: () => false },
    followup: () => {},
    whenIdle: async () => {},
  }
  const second = h.rt.recoverPendingRoomLedgerDispatches(room.id, liveRoomAgent)
  const results = await Promise.all([first, second])

  // Must have run Pass 2 synchronously with the merged live agent before resolving (not dropped to a later timer).
  assert.ok(
    results.some(n => n >= 1),
    `live agent merged during timed-out Pass 1 must be recovered by Pass 2 with a fresh pass signal (got ${results})`,
  )
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(orphanText)),
    2000,
    'delivery of the live agent native message from Pass 2',
  )
})

test('P2 R2 (seq filter): superseded/dispatched/closed rows arriving mid-pass do not trigger redundant Pass 2 cold read (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: '基线 seq 1',
    rpcId: 'rpc-seqfilter-base',
    messageId: 'msg-seqfilter-base',
  })
  h.eventsBySession.set(h.roomSid, [{
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: { content: [{ type: 'text', text: '基线 seq 1' }], source: { kind: 'user', rpcId: 'rpc-seqfilter-base' } },
  }])
  let injected = false
  h.observationPlans.set(h.roomSid, {
    wait: async () => {
      if (injected) return
      injected = true
      // Arrive after baseline snapshot, then close/supersede before Pass 1 finishes.
      h.rt.ledger.append(book, { seq: 2, who: 'User', text: '中途被取代 seq 2', rpcId: 'rpc-mid-sup', messageId: 'msg-mid-sup', dispatch: 'pending', time: Date.now() })
      h.rt.ledger.append(book, { event: 'supersede', targetSeq: 2, time: Date.now() })
      h.rt.ledger.append(book, { seq: 3, who: 'User', text: '中途已派发 seq 3', rpcId: 'rpc-mid-disp', messageId: 'msg-mid-disp', dispatch: 'pending', time: Date.now() })
      h.rt.ledger.append(book, { event: 'dispatched', targetSeq: 3, all: true, time: Date.now() })
      await h.rt.ledger.written(book)
    },
    source: 'prepared',
  })

  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(injected, true)
  assert.equal(
    h.observationCounts.get(h.roomSid),
    1,
    'persistedPendingRoomLedgerSeqs must exclude superseded and dispatched seqs so hasNewPending stays false',
  )
  assert.equal(h.delivered.some(item => String(item.text ?? '').includes('中途被取代 seq 2')), false)
})

test('P2 R2 (seenPendingSeqs): mid-pass row evaluated into held member receipts is not rechecked in a redundant Pass 2 (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const memberSid = room.sessions.b1
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: '基线 seq 1',
    rpcId: 'rpc-held-base',
    messageId: 'msg-held-base',
  })
  let injected = false
  // Make member session cold evidence unreadable so member check returns unknown -> held.size > 0.
  h.observationPlans.set(memberSid, { delayMs: 0, error: new Error('member disk unreadable'), source: 'prepared' })
  h.persistencePlans.set(memberSid, { readError: new Error('member persistence EIO') })
  h.observationPlans.set(h.roomSid, {
    wait: async () => {
      if (injected) return
      injected = true
      h.rt.ledger.append(book, { seq: 2, who: 'User', text: '中途到达但成员证据 unknown 的行', rpcId: 'rpc-mid-held', messageId: 'msg-mid-held', dispatch: 'pending', time: Date.now() })
      await h.rt.ledger.written(book)
    },
    source: 'prepared',
  })

  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(injected, true)
  assert.equal(
    h.observationCounts.get(h.roomSid),
    1,
    'a seq evaluated in Pass 1 (even into held/unknown member receipts) must be in seenPendingSeqs and not force synchronous Pass 2',
  )
})

test('P2 R2 (non-read flush gap): caller arriving during sessions.flush coalesces onto in-flight recovery (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const memberSid = room.sessions.b1
  const receiptEvent = {
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: {
      content: [{ type: 'text', text: '已消费 seq 1' }],
      source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [1], idempotencyKey: `room-ledger:${room.id}:1:b1` },
    },
  }
  installLiveSession(h, memberSid, [receiptEvent])
  h.persistencePlans.set(memberSid, { events: [receiptEvent] })
  await queuePendingUserMessage(h.rt, book, { seq: 1, text: '已消费 seq 1', rpcId: 'rpc-flush-gap', messageId: 'msg-flush-gap' })

  const flushGate = deferred()
  const flushEntered = deferred()
  let flushedOnce = false
  const origFlush = h.ctx.sessions.flush
  h.ctx.sessions.flush = async (session) => {
    if (!flushedOnce && session?.id === memberSid) {
      flushedOnce = true
      flushEntered.resolve()
      await flushGate.promise
    }
    return typeof origFlush === 'function' ? origFlush(session) : true
  }

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await flushEntered.promise
  const roomReadsAtFlush = h.observationCounts.get(h.roomSid) ?? 0
  const coalesced = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  flushGate.resolve()
  await Promise.all([first, coalesced])

  assert.equal(flushedOnce, true, 'recovery must have entered sessions.flush non-read gap')
  assert.equal(
    h.observationCounts.get(h.roomSid),
    roomReadsAtFlush,
    'caller arriving during sessions.flush must coalesce onto in-flight cold scan rather than starting a duplicate room read',
  )
})

test('P2 R2 (shared member semaphore): parallel room recoveries share the 4-permit member read cap (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  // Two independent rooms each spawn up to 4 member-read workers; without a shared semaphore up to 8 member reads overlap.
  const seed = installColdRoom(h, { roomId: 'r3784-sem-seed', memberCount: 6, mode: 'everyone' }).room
  const bots = {}
  const mkRoom = (id, sid, tag) => {
    const members = [0, 1, 2, 3, 4, 5].map(i => `b-${tag}-${i}`)
    const sessions = Object.fromEntries(members.map((m, idx) => [m, `sem-${tag}-s${idx}`]))
    for (const m of members) bots[m] = { id: m, name: m, role: 'Member', sessionId: `${m}-own` }
    return { ...seed, id, sessionId: sid, members, sessions, admin: members[0], mode: 'everyone' }
  }
  const rA = mkRoom('r3784-sem-a', 'room-sid-sem-a', 'A')
  const rB = mkRoom('r3784-sem-b', 'room-sid-sem-b', 'B')
  h.rt.state.bots = bots
  h.rt.state.mainBotId = rA.admin
  h.rt.state.rooms = { [rA.id]: rA, [rB.id]: rB }
  h.rt.indexSessions?.()
  installLiveSession(h, rA.sessionId, [])
  installLiveSession(h, rB.sessionId, [])

  for (const r of [rA, rB]) {
    await queuePendingUserMessage(h.rt, `group-${r.id}`, {
      seq: 1,
      text: '@all 并行房间成员冷读共享信号量',
      rpcId: `rpc-sem-${r.id}`,
      messageId: `msg-sem-${r.id}`,
    })
    for (const sid of Object.values(r.sessions)) {
      h.observationPlans.set(sid, { delayMs: 60, source: 'prepared' })
    }
  }

  await Promise.all([
    h.rt.recoverPendingRoomLedgerDispatches(rA.id),
    h.rt.recoverPendingRoomLedgerDispatches(rB.id),
  ])
  assert.ok(h.getMaxConcurrentObservations() >= 2, 'parallel recoveries should overlap some member reads')
  assert.ok(h.getMaxConcurrentObservations() <= 4, `shared member read semaphore must cap concurrent member reads at 4 (got ${h.getMaxConcurrentObservations()})`)
})

test('Margo medium R2: native, extraRefSessions and member stages get independent budgets without cross-pass native cache (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const oldSid = 'room-3784-old-ref-starve'
  const { admin, room, book } = installColdRoom(h, { parts: [{ sessionId: oldSid, endedAt: 1_733_000_000_000 }] })
  const memberSid = room.sessions.b1
  const text = '归档慢读不应拖垮成员预算且重试不重刷已完成的 native'
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text,
    rpcId: 'rpc-stage-budget',
    messageId: 'msg-stage-budget',
    eventSession: oldSid,
  })
  // Pass 1: native succeeds (120ms), archived extraRef stalls (5000ms) and times out at 220ms stage budget.
  // Pass 2: native is read fresh under its own budget (10ms) rather than serving a cross-pass snapshot.
  h.observationPlans.set(h.roomSid, [
    { delayMs: 120, source: 'prepared' },
    { delayMs: 10, source: 'prepared' },
  ])
  h.observationPlans.set(oldSid, [
    { delayMs: 5000, source: 'prepared' },
    { delayMs: 0, source: 'prepared' },
  ])
  h.observationPlans.set(memberSid, { delayMs: 10, source: 'prepared' })
  scaleHistoryAbortTimeout(t, 220)

  const firstOpened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(firstOpened, 0, 'extraRef timeout in pass 1 must defer without partial dispatch')
  assert.ok(h.abortedObservations.includes(oldSid), 'extraRef read must abort on its own stage budget')
  assert.equal(h.observationCounts.get(h.roomSid), 1, 'pass 1 must complete one native scan')

  const secondOpened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(secondOpened >= 1, 'retry must complete and open dispatch once archived/member stages have fresh budgets')
  assert.equal(h.observationCounts.get(h.roomSid), 2, 'retry must re-read current native evidence rather than reuse a cross-pass snapshot')
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    2000,
    'delivery after retry with fresh native scan and fresh stage budgets',
  )
})

test('Aria R2b (native freshness): new native user/message between retry passes must be re-read to supersede ledger seq (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const oldSid = 'room-3784-old-ref-freshness'
  const { room, book } = installColdRoom(h, { parts: [{ sessionId: oldSid, endedAt: 1_733_000_000_000 }] })
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text: '账本待派发消息 seq 1（重试前已落盘 native）',
    rpcId: 'rpc-r2b-stale-native',
    messageId: 'msg-r2b-stale-native',
    eventSession: oldSid,
  })

  // Pass 1: native reads [] and post-native extraRef stage times out, deferring the pass.
  h.observationPlans.set(h.roomSid, { delayMs: 5, source: 'prepared' })
  h.observationPlans.set(oldSid, [
    { delayMs: 5000, source: 'prepared' },
    { delayMs: 0, source: 'prepared' },
  ])
  scaleHistoryAbortTimeout(t, 150)

  const firstOpened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(firstOpened, 0, 'pass 1 must defer on extraRef timeout')
  assert.equal(h.observationCounts.get(h.roomSid), 1, 'pass 1 must have read native once')

  // Before retry, the native user/message lands on the same roomSid while ledger records stay unchanged.
  h.eventsBySession.set(h.roomSid, [{
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: {
      id: 'msg-r2b-stale-native',
      content: [{ type: 'text', text: '账本待派发消息 seq 1（重试前已落盘 native）' }],
      source: { kind: 'user', rpcId: 'rpc-r2b-stale-native' },
    },
  }])
  const recordsBeforeRetry = h.rt.ledger.records(book).length

  await h.rt.recoverPendingRoomLedgerDispatches(room.id)

  assert.ok(
    (h.observationCounts.get(h.roomSid) ?? 0) >= 2,
    `retry must re-read room native evidence rather than reuse stale pass-1 snapshot (counts=${h.observationCounts.get(h.roomSid)})`,
  )
  assert.ok(h.rt.ledger.records(book).length > recordsBeforeRetry, 'ledger must record native reconciliation on retry')
  assert.equal(
    h.rt.ledger.records(book).some(r => r.event === 'supersede' && r.targetSeq === 1),
    true,
    'native user/message already persisted on roomSid must supersede pending ledger seq 1 on retry',
  )
  assert.equal(
    h.delivered.some(item => String(item.text ?? '').includes('账本待派发消息 seq 1')),
    false,
    'seq 1 must not be dispatched again once its native user/message is already persisted',
  )
})

test('Margo R2b (single-pass budgets): native, extraRef and member stages each over 0.5x budget still complete in one pass (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const oldSid = 'room-3784-old-ref-single-pass'
  const { admin, room, book } = installColdRoom(h, { parts: [{ sessionId: oldSid, endedAt: 1_733_000_000_000 }] })
  const memberSid = room.sessions.b1
  const text = '三个阶段各用六成预算累计超单阶段预算仍须单轮一次通过'
  await queuePendingUserMessage(h.rt, book, {
    seq: 1,
    text,
    rpcId: 'rpc-single-pass-stages',
    messageId: 'msg-single-pass-stages',
    eventSession: oldSid,
  })
  h.observationPlans.set(h.roomSid, { delayMs: 180, source: 'prepared' })
  h.observationPlans.set(oldSid, { delayMs: 180, source: 'prepared' })
  h.observationPlans.set(memberSid, { delayMs: 180, source: 'prepared' })
  scaleHistoryAbortTimeout(t, 300)

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(opened >= 1, `independent stage budgets must finish in a single pass without timeout deferral (opened=${opened})`)
  assert.equal(h.abortedObservations.includes(h.roomSid), false, 'native stage must not abort')
  assert.equal(h.abortedObservations.includes(oldSid), false, 'extraRef stage must not abort')
  assert.equal(h.abortedObservations.includes(memberSid), false, 'member stage must not abort')
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    2000,
    'delivery from single-pass staged recovery',
  )
})

test('Aria R2b (allowRerun before timeout): timed-out entry A with needMore awaits entry B nextPromise instead of starting concurrent Pass 2 (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const memberSid = room.sessions[admin.id]
  // Seq 1 already consumed by member b1 so pass 1 marks it dispatched and pauses in reads === 0 ledger.written.
  h.eventsBySession.set(memberSid, [{
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: {
      content: [{ type: 'text', text: '已消费的 seq 1' }],
      source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [1] },
    },
  }])
  await queuePendingUserMessage(h.rt, book, { seq: 1, text: '已消费的 seq 1', rpcId: 'rpc-r2b-seq1', messageId: 'msg-r2b-seq1' })

  const gateWritten = deferred()
  const gateBRead = deferred()
  let writtenPaused = false
  const origWritten = h.rt.ledger.written.bind(h.rt.ledger)
  h.rt.ledger.written = async (targetBook) => {
    await origWritten(targetBook)
    if (
      !writtenPaused
      && targetBook === book
      && h.rt.ledger.records(book).some(record => record.event === 'dispatched' && record.targetSeq === 1)
    ) {
      writtenPaused = true
      await gateWritten.promise
    }
  }
  h.observationPlans.set(h.roomSid, [
    { delayMs: 5, source: 'prepared' },
    { wait: () => gateBRead.promise, source: 'prepared' },
    { delayMs: 5, source: 'prepared' },
  ])
  scaleHistoryAbortTimeout(t, 200)

  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  let firstSettled = false
  first.finally(() => { firstSettled = true }).catch(() => {})
  try {
    await waitFor(() => writtenPaused, 1500, 'entry A to reach non-read ledger.written gap')
    assert.equal(h.observationCounts.get(h.roomSid), 1, 'entry A pass 1 must have read room native once')

    // Append new pending seq 2 during entry A pass so entry A has needMore=true (hadReads=true, ledger changed).
    h.rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: '超时缝隙新落盘的 seq 2',
      rpcId: 'rpc-r2b-seq2',
      messageId: 'msg-r2b-seq2',
      dispatch: 'pending',
      time: Date.now(),
    })
    await origWritten(book)

    // Let pass 1 budget (200ms) expire while entry A is parked in the non-read ledger.written gap.
    await delay(260)
    // Caller B arrives during reads === 0 and spawns entry B (setting entry A allowRerun=false, nextPromise=B).
    const callerB = h.rt.recoverPendingRoomLedgerDispatches(room.id)
    await waitFor(
      () => (h.observationCounts.get(h.roomSid) ?? 0) === 2,
      1000,
      'entry B to start its own cold room read',
    )

    // Release entry A's ledger.written; A must NOT start a concurrent timed-out Pass 2 and must await B.
    gateWritten.resolve()
    await delay(80)
    assert.equal(
      h.observationCounts.get(h.roomSid),
      2,
      'timed-out entry A with allowRerun=false must not start its own Pass 2 while entry B is in flight',
    )
    assert.equal(firstSettled, false, 'entry A promise must await entry B nextPromise before resolving')

    gateBRead.resolve()
    await Promise.all([first, callerB])
  } finally {
    gateWritten.resolve()
    gateBRead.resolve()
  }
})

test('Aria R2b (permit queue abort): member read queued behind full 4-permit semaphore exits immediately on signal abort (#3784)', async (t) => {
  const h = makeHarness(t)
  // Leave a cold slot for B's native read while A holds all four member permits.
  h.rt.config.coldRoomEvidenceConcurrency = 5
  await h.rt.load()
  const roomA = installColdRoom(h, { roomId: 'r3784-perm-a', memberCount: 5, mode: 'everyone' }).room
  roomA.sessionId = 'room-sid-perm-a'
  const roomB = installColdRoom(h, { roomId: 'r3784-perm-b', memberCount: 5, mode: 'everyone' }).room
  roomB.sessionId = 'room-sid-perm-b'
  h.rt.state.rooms = { [roomA.id]: roomA, [roomB.id]: roomB }
  h.rt.indexSessions?.()

  const gateA = deferred()
  let aHolding = 0
  for (const sid of Object.values(roomA.sessions)) {
    h.observationPlans.set(sid, {
      wait: async () => {
        aHolding += 1
        await gateA.promise
      },
      source: 'prepared',
    })
  }
  await queuePendingUserMessage(h.rt, `group-${roomA.id}`, {
    seq: 1,
    text: '@all 甲房间占满四个成员读许可',
    rpcId: 'rpc-perm-a',
    messageId: 'msg-perm-a',
  })
  await queuePendingUserMessage(h.rt, `group-${roomB.id}`, {
    seq: 1,
    text: '@all 乙房间成员读在排队中必须随预算中止退出',
    rpcId: 'rpc-perm-b',
    messageId: 'msg-perm-b',
  })

  try {
    const recoveryA = h.rt.recoverPendingRoomLedgerDispatches(roomA.id)
    await waitFor(() => aHolding >= 4, 2000, 'room A to hold all 4 member read permits')
    assert.equal(aHolding, 4, 'room A must hold exactly 4 member read permits before scaling timeout')

    // Room B native cold read returns immediately so room B actually reaches and queues on member permits.
    h.observationPlans.set(roomB.sessionId, { delayMs: 0, source: 'prepared' })

    // Scale only after room A has acquired its permits (room A keeps its 20s budgets; room B gets 150ms).
    scaleHistoryAbortTimeout(t, 150)
    const startedAt = Date.now()
    const recoveryB = h.rt.recoverPendingRoomLedgerDispatches(roomB.id)
    await waitFor(
      () => (h.observationCounts.get(roomB.sessionId) ?? 0) >= 1,
      1000,
      'room B native cold read to complete before member permit queue',
    )
    const outcome = await Promise.race([
      recoveryB.then(() => 'settled'),
      delay(2000).then(() => 'still-blocked'),
    ])
    assert.equal(
      outcome,
      'settled',
      'room B recovery must exit as soon as its member budget aborts instead of waiting for room A permits',
    )
    assert.equal(
      h.observationCounts.get(roomB.sessionId),
      1,
      'room B must have completed its native cold read exactly once and reached the member read semaphore queue',
    )
    assert.ok(Date.now() - startedAt < 1500, 'queued permit waiters must reject on abort without draining holder permits')
    gateA.resolve()
    await Promise.all([recoveryA, recoveryB])

    // Aborted queued waiters must not leak permit slots: a fresh room B recovery with room A gone runs cleanly.
    h.observationPlans.set(h.roomSid, { delayMs: 0, source: 'prepared' })
    const beforeCounts = Object.values(roomB.sessions).map(sid => h.observationCounts.get(sid) ?? 0)
    await h.rt.recoverPendingRoomLedgerDispatches(roomB.id)
    const afterCounts = Object.values(roomB.sessions).map(sid => h.observationCounts.get(sid) ?? 0)
    assert.ok(
      afterCounts.some((n, i) => n > beforeCounts[i]),
      'after holders release, a fresh room B recovery must still be able to run member reads (no leaked permits)',
    )
  } finally {
    gateA.resolve()
  }
})

// Expire just the selected history budget at an actual stage boundary, without
// making the result depend on how fast the test machine can read a session.
function controlHistoryBudgets(t) {
  const timers = []
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms !== HISTORY_TIMEOUT_MS) return timeout.call(AbortSignal, ms)
    const controller = new AbortController()
    timers.push(controller)
    return controller.signal
  })
  return timers
}

async function pendingWithReceipt(t) {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const member = room.sessions.b1
  const receipt = {
    seq: 1,
    type: 'user/message',
    time: Date.now(),
    data: {
      content: [{ type: 'text', text: 'consumed' }],
      source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [1] },
    },
  }
  h.eventsBySession.set(member, [receipt])
  await queuePendingUserMessage(h.rt, book, { text: 'consumed', rpcId: 'rpc-consumed', messageId: 'msg-consumed' })
  return { h, room, book, member, receipt }
}

test('#3784 R3: a completed native read expiring during member lookup does not schedule a cold retry', async t => {
  const { h, room, member } = await pendingWithReceipt(t)
  const budgets = controlHistoryBudgets(t)
  h.observationPlans.set(member, { wait: () => budgets[0].abort() })
  const timers = t.mock.method(globalThis, 'setTimeout')
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(h.observationCounts.get(member), 1)
  assert.equal(timers.mock.calls.filter(call => call.arguments[1] === 200).length, 0, 'no retry after a clean receipt')
})

test('#3784 R3: a new pending row during member lookup gets a fresh native read on reentry', async t => {
  const { h, room, book, member } = await pendingWithReceipt(t)
  const budgets = controlHistoryBudgets(t)
  h.observationPlans.set(member, [{ wait: async () => {
    budgets[0].abort()
    await queuePendingUserMessage(h.rt, book, { seq: 2, text: 'next', rpcId: 'rpc-next', messageId: 'msg-next' })
  } }, {}])
  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'a stale native deadline must not block the second row')
  await waitFor(() => h.delivered.length === 1, 1000, 'delivery of the new row')
  await Promise.all(h.rt.roomRounds(room.id))
  assert.match(h.delivered[0].text, /next/)
})

test('#3784 R3: a coalesced agent from the previous room part is discarded on rerun', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room } = installColdRoom(h)
  const old = installLiveSession(h, h.roomSid, [])
  h.ctx.agents.delete(h.roomSid)
  const snapshots = t.mock.method(old.session, 'snapshotEvents')
  const gate = deferred()
  h.observationPlans.set(h.roomSid, { wait: () => gate.promise })
  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(() => h.observationCounts.has(h.roomSid), 1000, 'native read')
  const second = h.rt.recoverPendingRoomLedgerDispatches(room.id, old)
  room.sessionId = 'room-3784-next'
  h.rt.indexSessions?.()
  const third = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  gate.resolve()
  await Promise.all([first, second, third])
  assert.equal(snapshots.mock.callCount(), 0, 'old session must not supply the new part')
  assert.equal(h.observationCounts.get(room.sessionId), 1)
})

test('#3784 R3: a live native message arriving during the first member flush is recovered before callers return', async t => {
  const { h, room, member, receipt, book } = await pendingWithReceipt(t)
  const events = []
  installLiveSession(h, h.roomSid, events)
  installLiveSession(h, member, [receipt])
  h.persistencePlans.set(member, { events: [receipt] })
  const gate = deferred()
  const entered = deferred()
  const flush = h.ctx.sessions.flush
  h.ctx.sessions.flush = async session => {
    if (session.id === member) {
      entered.resolve()
      await gate.promise
    }
    return flush?.(session) ?? true
  }
  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await entered.promise
  events.push({
    seq: 1, type: 'user/message', time: Date.now(),
    data: { id: 'msg-during-flush', content: [{ type: 'text', text: 'during flush' }], source: { kind: 'user', rpcId: 'rpc-during-flush' } },
  })
  h.persistencePlans.set(h.roomSid, { events })
  const second = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  gate.resolve()
  await Promise.all([first, second])
  assert.ok(h.rt.ledger.records(book).some(row => row.rpcId === 'rpc-during-flush'), 'new native turn must reach the ledger')
  await waitFor(() => h.delivered.length === 1, 1000, 'native turn from the flush gap')
  await Promise.all(h.rt.roomRounds(room.id))
  assert.match(h.delivered[0].text, /during flush/)
})

test('#3784 R3: member timeout waits for the write of a confirmed receipt', async t => {
  const { h, room, book } = await pendingWithReceipt(t)
  const budgets = controlHistoryBudgets(t)
  const ledger = h.rt.ledger
  const append = ledger.append.bind(ledger)
  const written = ledger.written.bind(ledger)
  let marked = false
  let flushed = false
  ledger.append = (target, row) => {
    const result = append(target, row)
    if (target === book && row.event === 'dispatched' && row.targetSeq === 1) {
      marked = true
      for (const budget of budgets.slice(1)) budget.abort()
    }
    return result
  }
  ledger.written = async target => {
    await written(target)
    if (target === book && marked) flushed = true
  }
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(marked, true)
  assert.equal(flushed, true, 'a timeout cannot return ahead of the receipt write')
})

test('#3784 R3: a part switch during ledger lookup must use the new reference snapshot', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const old = installLiveSession(h, h.roomSid, [])
  const next = 'room-3784-new-part'
  const text = 'referenced line'
  const now = Date.now()
  const source = { kind: 'user', rpcId: 'rpc-new-part' }
  await queuePendingUserMessage(h.rt, book, {
    text, messageId: 'msg-new-part', rpcId: source.rpcId, hasReferences: true, eventSession: next, eventSeq: 1, originTime: now,
  })
  h.eventsBySession.set(next, [
    { seq: 1, type: 'user/message', time: now, data: { id: 'msg-new-part', content: [{ type: 'text', text }], source } },
    { seq: 2, type: 'user/message', time: now + 1, data: {
      id: 'quote', content: [{ type: 'text', text: 'context' }],
      source: { kind: 'session-reference', references: [{ label: 'Chief' }] },
    } },
  ])
  const hasBook = h.rt.ledger.hasBookAsync.bind(h.rt.ledger)
  h.rt.ledger.hasBookAsync = async key => {
    if (key === book && room.sessionId !== next) {
      room.sessionId = next
      h.rt.indexSessions?.()
    }
    return hasBook(key)
  }
  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id, old)
  assert.equal(room.sessionId, next)
  assert.equal(opened, 1, 'valid references from the new part must remain dispatchable')
  await Promise.all(h.rt.roomRounds(room.id))
  assert.equal(h.delivered.length, 1)
})

test('#3784 R3: repeated archive timeouts with new callers stop after two immediate reruns', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const archived = 'room-3784-archive'
  const { room, book } = installColdRoom(h, { parts: [{ sessionId: archived, endedAt: Date.now() }] })
  const agent = installLiveSession(h, h.roomSid, [])
  await queuePendingUserMessage(h.rt, book, { text: 'pending', eventSession: archived, rpcId: 'archive', messageId: 'msg-archive' })
  const budgets = controlHistoryBudgets(t)
  const joined = []
  h.observationPlans.set(archived, { wait: () => {
    if (joined.length < 3) joined.push(h.rt.recoverPendingRoomLedgerDispatches(room.id, agent))
    budgets.at(-1).abort()
  } })
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.all(joined)
  assert.equal(h.observationCounts.get(archived), 3, 'archive timeouts must count toward the rerun limit')
})

test('#3784 R3: a rejected native read cannot fall through to a newly live session on timeout', async t => {
  const { h, room, member } = await pendingWithReceipt(t)
  const budgets = controlHistoryBudgets(t)
  const read = h.rt.readSessionEvidence
  h.rt.readSessionEvidence = async (sid, signal, options) => {
    if (sid !== h.roomSid) return read(sid, signal, options)
    installLiveSession(h, h.roomSid, [])
    budgets[0].abort()
    throw signal.reason
  }
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(h.observationCounts.get(member) ?? 0, 0)
})

test('#3784 R3: a native read timeout cannot fall through to a newly live session in the same pass', async t => {
  const { h, room, member } = await pendingWithReceipt(t)
  const budgets = controlHistoryBudgets(t)
  h.observationPlans.set(h.roomSid, { wait: () => {
    installLiveSession(h, h.roomSid, [])
    budgets[0].abort()
  } })
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(h.observationCounts.get(member) ?? 0, 0, 'a native timeout must defer member reads')
})

test('#3784 R3: a late agent from an archived part cannot replace a coalesced current agent', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room } = installColdRoom(h)
  const live = installLiveSession(h, h.roomSid, [])
  h.ctx.agents.delete(h.roomSid)
  const stale = installLiveSession(h, 'archived', [])
  const currentReads = t.mock.method(live.session, 'snapshotEvents')
  const staleReads = t.mock.method(stale.session, 'snapshotEvents')
  const gate = deferred()
  h.observationPlans.set(h.roomSid, { wait: () => gate.promise })
  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(() => h.observationCounts.has(h.roomSid), 1000, 'cold read before the handoff')
  const current = h.rt.recoverPendingRoomLedgerDispatches(room.id, live)
  const late = h.rt.recoverPendingRoomLedgerDispatches(room.id, stale)
  gate.resolve()
  await Promise.all([first, current, late])
  assert.equal(staleReads.mock.callCount(), 0)
  assert.ok(currentReads.mock.callCount() > 0, 'the current agent must still run')
})

for (const reject of [false, true]) {
  test(`#3784: a running room bounds timed-out native reads that ${reject ? 'reject' : 'return an error'}`, async t => {
    const { h, room } = await pendingWithReceipt(t)
    const budgets = controlHistoryBudgets(t)
    const agent = { id: h.roomSid, status: 'running' }
    const joined = []
    let reads = 0
    h.rt.readSessionEvidence = async (sid, signal) => {
      assert.equal(sid, h.roomSid)
      reads++
      if (reads <= 3) joined.push(h.rt.recoverPendingRoomLedgerDispatches(room.id, agent))
      budgets.at(-1).abort()
      if (reject) throw signal.reason
      return { status: 'error', error: signal.reason }
    }
    await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
    await Promise.all(joined)
    assert.equal(reads, 3, 'defer after the initial attempt and two reruns')
  })
}

// Hold a real non-read gap, so that a second recovery may finish independently.
test('#3784 R4: a superseded part switch still retries work persisted after the newer pass', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const agent = installLiveSession(h, h.roomSid, [])
  const entered = deferred()
  const release = deferred()
  const hasBook = h.rt.ledger.hasBookAsync.bind(h.rt.ledger)
  let paused = false
  h.rt.ledger.hasBookAsync = async key => {
    if (key === book && !paused) {
      paused = true
      entered.resolve()
      await release.promise
    }
    return hasBook(key)
  }
  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await entered.promise
  await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await queuePendingUserMessage(h.rt, book, { text: 'later', rpcId: 'rpc-later', messageId: 'later' })
  room.sessionId = 'new-room-part'
  const timers = t.mock.method(globalThis, 'setTimeout')
  release.resolve()
  await first
  assert.ok(timers.mock.calls.some(call => call.arguments[1] === 200), 'stale successor left pending work without a retry')
  await waitFor(() => h.delivered.length === 1, 2000, 'scheduled recovery in the new part')
  await Promise.all(h.rt.roomRounds(room.id))
  assert.equal(h.delivered.length, 1)
})

test('#3784 R4: synchronous native observation reentry waits for the shared result', async t => {
  const { h, room } = await pendingWithReceipt(t)
  const gate = deferred()
  let joined
  let settled = false
  h.observationPlans.set(h.roomSid, { wait: () => {
    joined = h.rt.recoverPendingRoomLedgerDispatches(room.id).then(value => {
      settled = true
      return value
    })
    return gate.promise
  } })
  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(() => joined !== undefined, 1000, 'synchronous reentry')
  const early = settled
  gate.resolve()
  const result = await first
  assert.equal(early, false)
  assert.equal(await joined, result)
})

test('#3784 R4: status fallback shares the four member read permits across rooms', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room } = installColdRoom(h)
  const rooms = Array.from({ length: 6 }, (_, i) => ({
    ...room, id: 'fallback-' + i, sessionId: 'room-' + i, sessions: { b1: 'member-' + i }, log: [],
  }))
  h.rt.state.rooms = Object.fromEntries(rooms.map(r => [r.id, r]))
  for (const r of rooms) {
    installLiveSession(h, r.sessionId, [])
    h.observationPlans.set(r.sessions.b1, { error: new Error('member read failed') })
    await queuePendingUserMessage(h.rt, 'group-' + r.id, { text: r.id, rpcId: r.id, messageId: r.id })
  }
  const gate = deferred()
  let active = 0
  let peak = 0
  const calls = new Set()
  h.rt.queryDeliveryStatus = async sid => {
    calls.add(sid)
    active += 1
    peak = Math.max(peak, active)
    await gate.promise
    active -= 1
    return { status: 'unknown' }
  }
  const runs = rooms.map(r => h.rt.recoverPendingRoomLedgerDispatches(r.id))
  await waitFor(() => active >= 4, 1500, 'the first four status probes')
  gate.resolve()
  await Promise.all(runs)
  assert.equal(calls.size, 6)
  assert.equal(peak, 4)
})

test('#3784 R4: a current member fallback gets priority over older segments', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h, { segments: { b1: [{ sessionId: 'archive', endedAt: 1 }] } })
  await queuePendingUserMessage(h.rt, book, { text: 'current', rpcId: 'now', messageId: 'current' })
  h.observationPlans.set(room.sessions.b1, { error: new Error('EIO') })
  const order = []
  h.observationPlans.set('archive', { wait: () => { order.push('archive') } })
  h.rt.queryDeliveryStatus = async sid => {
    order.push(sid)
    return { status: 'unknown' }
  }
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(order[0], room.sessions.b1)
})

test('#3784 R4: no second persistence attempt after member EIO without an independent observer', async t => {
  const { h, room, book, member, receipt } = await pendingWithReceipt(t)
  installLiveSession(h, h.roomSid, [])
  installLiveSession(h, member, [receipt])
  const get = h.ctx.get.bind(h.ctx)
  h.ctx.get = name => name === 'sessionQuery' ? {} : get(name)
  h.persistencePlans.set(member, { openError: new Error('EIO') })
  const reader = t.mock.method(h.rt, 'readSessionEvidence')
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(h.persistenceCalls.filter(c => c.sessionId === member).length, 1)
  assert.equal(h.rt.ledger.records(book).some(r => r.event === 'dispatched'), false)
  assert.equal(reader.mock.calls.filter(c => c.arguments[0] === member).length, 0)
})

test('#3784 R4: no second evidence read after native EIO without an independent observer', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const line = { text: 'native', rpcId: 'native-rpc', messageId: 'native-id' }
  await queuePendingUserMessage(h.rt, book, line)
  installLiveSession(h, h.roomSid, [{ type: 'user/message', seq: 1, time: Date.now(), data: {
    id: line.messageId, content: [{ type: 'text', text: line.text }], source: { kind: 'user', rpcId: line.rpcId },
  } }])
  const get = h.ctx.get.bind(h.ctx)
  h.ctx.get = name => name === 'sessionQuery' ? {} : get(name)
  h.persistencePlans.set(h.roomSid, { readError: new Error('EIO') })
  const reader = t.mock.method(h.rt, 'readSessionEvidence')
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(h.persistenceCalls.some(c => c.kind === 'read' && c.sessionId === h.roomSid))
  assert.equal(h.rt.ledger.records(book).some(r => r.event === 'supersede'), false)
  assert.equal(reader.mock.calls.filter(c => c.arguments[0] === h.roomSid).length, 0)
})


// Exercise the real inbox drain. A failed append leaves the user copy available
// for reconstruction when a later session event hands it back to the room.
async function failInboxWrite(h, room, agent, book) {
  const post = { text: 'handover', messageId: 'failed-inbox', rpcId: 'failed-rpc', eventSession: agent.id }
  const ledger = h.rt.ledger
  const append = ledger.append.bind(ledger)
  const written = ledger.written.bind(ledger)
  let missed = false
  let failed = false
  ledger.append = (key, row) => {
    if (key === book && row.rpcId === post.rpcId && !failed) {
      missed = true
      return
    }
    return append(key, row)
  }
  ledger.written = key => {
    if (missed && key === book) {
      missed = false
      failed = true
      return Promise.reject(new Error('inbox write failed'))
    }
    return written(key)
  }
  agent.inbox = { nextStep: [], nextTurn: [{
    id: post.messageId, source: { kind: 'user', rpcId: post.rpcId },
    content: [{ type: 'text', text: post.text }],
  }], remove: () => false }
  await h.rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, {
    agent, callId: 'inbox-write', signal: new AbortController().signal, concludeTurn() {},
  })
  await Promise.all(h.rt.roomRounds(room.id))
  ledger.append = append
  ledger.written = written
  agent.inbox.nextTurn = []
  assert.ok(failed, 'drain must reach the simulated write failure')
  return post
}

test('#3784 R4: a failed handover before the first member scan is recovered before return', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h, { roomId: h.roomSid })
  const agent = installLiveSession(h, h.roomSid, [])
  const hasBook = h.rt.ledger.hasBookAsync.bind(h.rt.ledger)
  let post
  let paused = false
  h.rt.ledger.hasBookAsync = async key => {
    if (key === book && !paused) {
      paused = true
      post = await failInboxWrite(h, room, agent, book)
      h.rt.roomInbox.set(room.id, [post])
      const seq = room.seq + 1
      await queuePendingUserMessage(h.rt, book, { seq, text: 'consumed', rpcId: 'other', messageId: 'other' })
      room.seq = seq
      h.eventsBySession.set(room.sessions.b1, [{ type: 'user/message', seq: 1, time: Date.now(), data: {
        content: [{ type: 'text', text: 'consumed' }],
        source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [seq] },
      } }])
    }
    return hasBook(key)
  }
  await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  assert.ok(post)
  assert.equal(h.rt.ledger.records(book).filter(r => r.rpcId === post.rpcId && r.dispatch === 'pending').length, 1)
})

test('#3784 R4: a detached inbox reconstruction has its own native read budget', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h, { roomId: h.roomSid })
  const events = []
  const agent = installLiveSession(h, h.roomSid, events)
  const post = await failInboxWrite(h, room, agent, book)
  const line = { text: 'first', rpcId: 'first', messageId: 'first', seq: room.seq + 1 }
  await queuePendingUserMessage(h.rt, book, line)
  room.seq = line.seq
  events.push({ type: 'user/message', seq: 1, time: Date.now(), data: {
    id: line.messageId, source: { kind: 'user', rpcId: line.rpcId }, content: [{ type: 'text', text: line.text }],
  } })
  h.eventsBySession.set(h.roomSid, events)
  const budgets = controlHistoryBudgets(t)
  const persistence = h.ctx.get('sessionPersistence')
  const open = persistence.open.bind(persistence)
  let detachedSignal
  persistence.open = async (sid, mode, options) => {
    if (sid === agent.id) {
      if (!h.rt.ledger.records(book).some(r => r.event === 'supersede')) h.rt.roomInbox.set(room.id, [post])
      else if (!detachedSignal) {
        detachedSignal = options.signal
        budgets[0].abort()
      }
    }
    return open(sid, mode, options)
  }
  await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await waitFor(() => detachedSignal !== undefined, 1000, 'detached native confirmation')
  assert.equal(detachedSignal.aborted, false, 'detached confirmation inherited the parent deadline')
})


test('#3784 R4: later member reads of an older pass remain joinable after a faster pass exits', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const agent = installLiveSession(h, h.roomSid, [])
  const lookup = deferred()
  const resume = deferred()
  const hasBook = h.rt.ledger.hasBookAsync.bind(h.rt.ledger)
  let lookups = 0
  h.rt.ledger.hasBookAsync = async key => {
    if (key === book && ++lookups === 1) {
      lookup.resolve()
      await resume.promise
    }
    return hasBook(key)
  }
  const first = h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await lookup.promise
  await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await queuePendingUserMessage(h.rt, book, { text: 'late', rpcId: 'late', messageId: 'late' })
  const gate = deferred()
  h.observationPlans.set(room.sessions.b1, { wait: () => gate.promise, error: new Error('EIO') })
  h.rt.queryDeliveryStatus = async () => ({ status: 'unknown' })
  resume.resolve()
  await waitFor(() => h.observationCounts.has(room.sessions.b1), 1000, 'older pass member read')
  const before = lookups
  const joined = h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await new Promise(resolve => setImmediate(resolve))
  const duringRead = lookups
  gate.resolve()
  await Promise.all([first, joined])
  assert.equal(duringRead, before, 'a third caller repeated the ledger scan')
})

test('#3784 R4: unchanged live agent retries do not spin on unreadable member evidence', async t => {
  const { h, room, member } = await pendingWithReceipt(t)
  const agent = installLiveSession(h, h.roomSid, [])
  const joined = []
  h.rt.queryDeliveryStatus = async () => ({ status: 'unknown' })
  h.observationPlans.set(member, { wait: () => {
    if (joined.length < 4) joined.push(h.rt.recoverPendingRoomLedgerDispatches(room.id, agent))
  }, error: new Error('EIO') })
  await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await Promise.all(joined)
  assert.equal(h.observationCounts.get(member), 1)
})

test('#3784: a running room shares a native deadline across matching ledger rows', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room, book } = installColdRoom(h)
  const events = []
  for (const seq of [1, 2]) {
    const text = 'native-' + seq
    const rpcId = 'rpc-' + seq
    await queuePendingUserMessage(h.rt, book, { seq, text, rpcId, messageId: text })
    events.push({ type: 'user/message', seq, time: Date.now(), data: {
      id: text, content: [{ type: 'text', text }], source: { kind: 'user', rpcId },
    } })
  }
  const agent = installLiveSession(h, h.roomSid, events)
  agent.status = 'running'
  const budgets = controlHistoryBudgets(t)
  let reads = 0
  h.ctx.get('sessionPersistence').open = async () => ({
    read: async () => {
      reads++
      for (const budget of budgets) budget.abort()
      throw new Error('aborted')
    },
  })
  await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  assert.equal(reads, 1, 'the second row must not start another read after the native deadline')
  assert.equal(h.rt.ledger.records(book).some(r => r.event === 'supersede'), false)
})

test('#3784 R4: repeated live native persistence timeouts have bounded immediate retries', async t => {
  const h = makeHarness(t)
  await h.rt.load()
  const { room } = installColdRoom(h)
  const agent = installLiveSession(h, h.roomSid, [{
    type: 'user/message', seq: 1, time: Date.now(), data: {
      id: 'timeout', content: [{ type: 'text', text: 'timeout' }], source: { kind: 'user', rpcId: 'rpc-timeout' },
    },
  }])
  const budgets = controlHistoryBudgets(t)
  const joined = []
  let reads = 0
  h.ctx.get('sessionPersistence').open = async () => ({
    read: async () => {
      reads++
      if (reads <= 3) joined.push(h.rt.recoverPendingRoomLedgerDispatches(room.id, agent))
      budgets.at(-1).abort()
      throw new Error('aborted')
    },
  })
  await h.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await Promise.all(joined)
  assert.equal(reads, 3)
})

test('#3784 R4: switching to read-only during member prefetch prevents new ledger marks', async t => {
  const { h, room, book, member } = await pendingWithReceipt(t)
  const original = h.rt.readOnly
  const append = t.mock.method(h.rt.ledger, 'append')
  h.observationPlans.set(member, { wait: () => { h.rt.readOnly = () => 'lost write lease' } })
  try {
    await h.rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(h.observationCounts.get(member), 1)
    assert.equal(append.mock.calls.some(c => c.arguments[0] === book && c.arguments[1].event === 'dispatched'), false)
  } finally {
    h.rt.readOnly = original
  }
})

test('#3784 R4: taking the cold read baseline does not synchronously open an evicted ledger', async t => {
  const { h, room, book } = await pendingWithReceipt(t)
  for (let i = 0; i < 35; i++) {
    const other = 'group-filler-' + i
    h.rt.ledger.append(other, { seq: 1, who: 'User', text: 'filler', time: Date.now() })
    await h.rt.ledger.written(other)
  }
  assert.equal(h.rt.ledger.isCached(book), false, 'evict room ledger first')
  const records = h.rt.ledger.records.bind(h.rt.ledger)
  let coldOpens = 0
  h.rt.ledger.records = key => {
    if (key === book && !h.rt.ledger.isCached(key)) coldOpens++
    return records(key)
  }
  await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(records(book).some(r => r.event === 'dispatched'))
  assert.equal(coldOpens, 0)
})
