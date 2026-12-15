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
  const home = mkdtempSync(join(tmpdir(), 'dsbot-3784-'))
  const workspaces = new Map()
  const agents = new Map()
  const sessions = new Map()
  const delivered = []
  const observationDelays = new Map()
  const persistenceDelays = new Map()
  const memberEvents = new Map()
  let roomEvents = []
  let seqId = 0

  const sessionQuery = {
    async observeSession(sessionId, options = {}) {
      const ms = observationDelays.get(sessionId)
      if (ms !== undefined) {
        await waitForSignal(ms, options.signal, 'session observation was aborted')
      }
      const events = sessionId === 'room-3784'
        ? roomEvents
        : (memberEvents.get(sessionId) ?? [])
      return { source: 'prepared', events: [...events], [Symbol.dispose]() {} }
    },
  }

  const sessionPersistence = {
    async open(sessionId, mode, options = {}) {
      const ms = persistenceDelays.get(sessionId)?.openMs
      if (ms !== undefined) await waitForSignal(ms, options.signal, 'persisted session open was aborted')
      return {
        read: async (from, to, readOptions = {}) => {
          const readMs = persistenceDelays.get(sessionId)?.readMs
          if (readMs !== undefined) await waitForSignal(readMs, readOptions.signal, 'persisted session read was aborted')
          else if (readOptions.signal?.aborted) throw new Error('persisted session read was aborted')
          return { events: [] }
        },
        close: async () => {},
      }
    },
  }

  const ctx = fakeContext({ services: { sessionQuery, sessionPersistence } })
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
    observationDelays,
    persistenceDelays,
    memberEvents,
    setRoomEvents: (events) => { roomEvents = events },
    roomSid: 'room-3784',
  }
}

function installColdRoom(h) {
  const { rt } = h
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const room = {
    id: 'r3784',
    name: 'BigHistoryColdRoom',
    sessionId: h.roomSid,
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

  const book = `group-${room.id}`
  return { admin, room, book }
}

function queueNewUserMessage(rt, room, book, text, rpcId, messageId) {
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text,
    rpcId,
    messageId,
    dispatch: 'pending',
    time: Date.now(),
  })
  return rt.ledger.written(book)
}

test('cold-start room evidence slower than 2s still dispatches a newly sent user message (#3784)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const text = '给主bot的新指令：今天先检查构建结果'

  // The user has just sent this message. It is durably queued as dispatch:pending
  // (the "发送中" state) before cold-start recovery reads the room's persisted history.
  await queueNewUserMessage(h.rt, room, book, text, 'rpc-3784-slow', 'msg-3784-slow')
  // Reading the persisted room session takes ~2.25s for a large history: just past the
  // 2s cold-evidence deadline while still far below the normal history timeout.
  h.observationDelays.set(h.roomSid, 2250)

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    3000,
    'cold-start dispatch of the new user message',
  )

  assert.ok(opened >= 1, 'recovery must open a dispatch round once the persisted history read completes')
  assert.ok(
    h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    'the new user message must reach the main Bot instead of staying pending behind cold reconstruction',
  )
})

test('cold-start room evidence faster than 2s continues to dispatch a new user message (guard)', async (t) => {
  const h = makeHarness(t)
  await h.rt.load()
  const { admin, room, book } = installColdRoom(h)
  const text = '快读历史下的新指令'

  await queueNewUserMessage(h.rt, room, book, text, 'rpc-3784-fast', 'msg-3784-fast')
  h.observationDelays.set(h.roomSid, 25)

  const opened = await h.rt.recoverPendingRoomLedgerDispatches(room.id)
  await waitFor(
    () => h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    2000,
    'fast cold-start dispatch of the new user message',
  )

  assert.ok(opened >= 1, 'fast persisted evidence must still open the dispatch round')
  assert.ok(
    h.delivered.some(item => item.toId === admin.id && String(item.text ?? '').includes(text)),
    'the new user message must reach the main Bot',
  )
})
