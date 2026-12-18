import test from 'node:test'
import assert from 'node:assert/strict'
import { install as installBotTasks } from '../src/host/bot-tasks.js'
import { install as installChannel } from '../src/host/channel.js'
import { install as installDshAdapter } from '../src/host/dsh-adapter.js'
import { SESSION_OBSERVATION_ABORT_MESSAGE, errorCode, isSessionObservationAbort } from '../src/host/errors.js'
import { hostText, installLocale } from '../src/client/i18n.js'
import '../src/client/locales/all.js'
import { fakeContext } from './fake-ctx.js'

function makeBotTasksHarness({ bots = {}, rooms = {}, readSessionEvidence, agents, sessions } = {}) {
  const ctx = fakeContext({
    services: {
      ...(agents ? { agents } : {}),
      ...(sessions ? { sessions } : {}),
    },
  })
  const chatOwners = new Map()
  const roomOwners = new Map()
  const pastOwners = new Map()
  for (const bot of Object.values(bots)) {
    chatOwners.set(bot.sessionId ?? bot.id, bot.id)
    for (const seg of bot.segments ?? []) {
      if (seg?.sessionId) pastOwners.set(seg.sessionId, { botId: bot.id })
    }
  }
  for (const room of Object.values(rooms)) {
    roomOwners.set(room.sessionId ?? room.id, room.id)
    for (const part of room.parts ?? []) {
      const sid = typeof part === 'string' ? part : part?.sessionId
      if (sid) pastOwners.set(sid, { roomId: room.id })
    }
    if (room.segments && !Array.isArray(room.segments)) {
      for (const [botId, list] of Object.entries(room.segments)) {
        for (const seg of list ?? []) {
          if (seg?.sessionId) pastOwners.set(seg.sessionId, { botId, roomId: room.id })
        }
      }
    }
  }
  const rt = {
    ctx,
    home: '/tmp',
    state: { bots, rooms },
    chatOwners,
    roomOwners,
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners,
    botOf: id => bots[id],
    roomOf: id => rooms[id],
    chatOf: id => bots[id]?.sessionId ?? id,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    readSessionEvidence,
    warn: () => {},
  }
  installBotTasks(rt)
  return { ctx, rt }
}

test('findAdmittedForSend does not scan member private room.segments[botId] while still scanning room.parts', async () => {
  const scanned = []
  const room = {
    id: 'room-1',
    sessionId: 'room-1-cur',
    parts: [{ sessionId: 'room-1-part-1' }],
    segments: {
      botA: [{ sessionId: 'member-botA-seg-1' }, { sessionId: 'member-botA-seg-2' }],
      botB: [{ sessionId: 'member-botB-seg-1' }],
    },
  }
  const { ctx, rt } = makeBotTasksHarness({
    rooms: { 'room-1': room },
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      if (sid.startsWith('member-')) {
        throw new Error(`unexpected scan of private member segment ${sid}`)
      }
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    },
  })

  const res = await rt.findAdmittedForSend({
    ref: 'room-1',
    sessionId: 'room-1-cur',
    requestId: 'req-retry-1',
    callerSupplied: true,
    freshAttempt: false,
  })
  assert.deepEqual(res, { admitted: false })
  assert.deepEqual(scanned, ['room-1-cur', 'room-1-part-1'])

  // Opt-in `includeMemberSegments: true` (used by IM stale card-action receipt lookup)
  // still finds receipts stored on a group member's active or rotated cold segment.
  const memberScanned = []
  const roomWithCardReceipt = {
    id: 'room-1',
    sessionId: 'room-1-cur',
    parts: [{ sessionId: 'room-1-part-1' }],
    sessions: { botA: 'member-botA-cur' },
    segments: {
      botA: [{ sessionId: 'member-botA-seg-1' }],
    },
  }
  const h2 = makeBotTasksHarness({
    rooms: { 'room-1': roomWithCardReceipt },
    readSessionEvidence: async (sid) => {
      memberScanned.push(sid)
      if (sid === 'member-botA-seg-1') {
        return {
          status: 'ok',
          persisted: true,
          source: 'persisted',
          events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'im:tg:card-1' } } }],
        }
      }
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    },
  })
  const cardHit = await h2.rt.findAdmittedForSend({
    ref: 'room-1',
    refs: ['room-1'],
    requestId: 'im:tg:card-1',
    callerSupplied: true,
    targetOnly: true,
    includeMemberSegments: true,
  })
  assert.equal(cardHit.admitted, true)
  assert.equal(cardHit.durable, true)
  assert.equal(cardHit.sessionId, 'member-botA-seg-1')
  assert.ok(memberScanned.includes('member-botA-cur'))
  assert.ok(memberScanned.includes('member-botA-seg-1'))
  await h2.ctx.dispose()
  await ctx.dispose()
})

test('findAdmittedForSend skips cold disk scan on freshAttempt while preserving live dedupe and full retry/IM/API dedupe', async () => {
  const scanned = []
  const bot = {
    id: 'bot-1',
    sessionId: 'bot-1-cur',
    segments: [{ sessionId: 'bot-1-old-1' }, { sessionId: 'bot-1-old-2' }],
  }
  const abortErr = Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
  const { ctx, rt } = makeBotTasksHarness({
    bots: { 'bot-1': bot },
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      if (sid === 'bot-1-old-2') return { status: 'error', error: abortErr }
      if (sid === 'bot-1-old-1') {
        return {
          status: 'ok',
          persisted: true,
          source: 'persisted',
          events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-on-disk' } } }],
        }
      }
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    },
  })

  // 1. Brand-new first-attempt composer send does NOT scan cold historical segments on disk,
  //    so a slow/aborted historical segment cannot block or fail a fresh send.
  const freshRes = await rt.findAdmittedForSend({
    ref: 'bot-1',
    sessionId: 'bot-1-cur',
    requestId: 'req-brand-new',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.deepEqual(freshRes, { admitted: false })
  assert.deepEqual(scanned, [])

  // 2. Live/in-memory duplicates are STILL caught even when freshAttempt is true.
  rt.noteAdmittedRpc?.('bot-1-cur', 'req-in-memory', { durable: true, userMessage: true })
  const dupRes = await rt.findAdmittedForSend({
    ref: 'bot-1',
    sessionId: 'bot-1-cur',
    requestId: 'req-in-memory',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(dupRes.admitted, true)
  assert.deepEqual(scanned, [])

  // 3. A retry (`freshAttempt: false`) still runs cold dedupe and throws on transient scoped read error.
  await assert.rejects(
    () => rt.findAdmittedForSend({
      ref: 'bot-1',
      sessionId: 'bot-1-cur',
      requestId: 'req-missing',
      callerSupplied: true,
      freshAttempt: false,
    }),
    err => err === abortErr,
  )
  assert.ok(scanned.includes('bot-1-cur'))
  assert.ok(scanned.includes('bot-1-old-2'))

  // 4. IM and API requestIds NEVER skip cold dedupe even if `freshAttempt: true` is passed.
  scanned.length = 0
  await assert.rejects(
    () => rt.findAdmittedForSend({
      ref: 'bot-1',
      sessionId: 'bot-1-cur',
      requestId: 'im:telegram:123',
      callerSupplied: true,
      freshAttempt: true,
      targetOnly: true,
    }),
    err => err === abortErr,
  )
  assert.ok(scanned.length > 0)
  await ctx.dispose()
})

test('dsh-adapter readSessionEvidence coalesces concurrent cold observeSession calls and keeps flight alive while any waiter remains', async () => {
  let observeCalls = 0
  let disposedCount = 0
  let observedSignals = []
  let releaseObservation
  const gate = new Promise((resolve) => { releaseObservation = resolve })

  const ctx = fakeContext({
    services: {
      sessionQuery: {
        observeSession: async (sessionId, options) => {
          observeCalls += 1
          observedSignals.push(options.signal)
          await gate
          if (options.signal?.aborted) {
            throw Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
          }
          return {
            source: 'prepared',
            header: { id: sessionId },
            events: [{ seq: 0, type: 'user/message', data: { content: 'hello' } }],
            [Symbol.dispose]() { disposedCount += 1 },
          }
        },
      },
    },
  })

  const rt = { ctx, config: {}, state: { bots: {}, rooms: {} }, warn: () => {} }
  installDshAdapter(rt)

  // Start two concurrent cold reads for the same session with independent AbortControllers.
  const c1 = new AbortController()
  const c2 = new AbortController()
  const p1 = rt.readSessionEvidence('cold-shared-1', c1.signal, { preferPersisted: true })
  const p2 = rt.readSessionEvidence('cold-shared-1', c2.signal, { preferPersisted: true })

  assert.equal(observeCalls, 1, 'concurrent cold reads must coalesce into a single observeSession call')

  // Waiter 1 times out / aborts; the shared underlying observation must stay alive for Waiter 2.
  c1.abort(new Error('short timeout'))
  const r1 = await p1
  assert.equal(r1.status, 'error')
  assert.equal(r1.error?.code, 'SESSION_QUERY_ABORTED')
  assert.equal(observedSignals[0].aborted, false, 'shared flight must not abort while Waiter 2 is still waiting')

  releaseObservation()
  const r2 = await p2
  assert.equal(r2.status, 'ok')
  assert.equal(r2.persisted, true)
  assert.equal(r2.events.length, 1)
  assert.equal(disposedCount, 1)

  // When the ONLY waiter aborts, the underlying flight aborts immediately.
  let releaseSecond
  const gate2 = new Promise((resolve) => { releaseSecond = resolve })
  ctx.get('sessionQuery').observeSession = async (sessionId, options) => {
    observeCalls += 1
    observedSignals.push(options.signal)
    await gate2
    if (options.signal?.aborted) {
      throw Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
    }
    return { source: 'prepared', header: { id: sessionId }, events: [], [Symbol.dispose]() {} }
  }
  const c3 = new AbortController()
  const p3 = rt.readSessionEvidence('cold-shared-2', c3.signal, { preferPersisted: true })
  assert.equal(observeCalls, 2)
  c3.abort(new Error('sole waiter aborted'))
  const r3 = await p3
  assert.equal(r3.status, 'error')
  assert.equal(r3.error?.code, 'SESSION_QUERY_ABORTED')
  assert.equal(observedSignals[1].aborted, true, 'underlying flight must abort immediately once all waiters abort')
  releaseSecond()
  await ctx.dispose()
})

test('errors.js and i18n.js map SESSION_QUERY_ABORTED cleanly to bot/unavailable and localized user copy', async () => {
  const direct = Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
  const wrapped = Object.assign(new Error('failed'), { cause: direct })
  const bare = new Error('session observation was aborted')

  assert.equal(isSessionObservationAbort(direct), true)
  assert.equal(isSessionObservationAbort(wrapped), true)
  assert.equal(isSessionObservationAbort(bare), true)
  assert.equal(errorCode(direct), 'bot/unavailable')
  assert.equal(errorCode(wrapped), 'bot/unavailable')
  assert.equal(errorCode(bare), 'bot/unavailable')

  let active = 'en'
  const listeners = new Set()
  const registered = new Map()
  const fakeLocale = {
    getLocale: () => ({ active, locales: [] }),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    addLanguage: () => {},
    register: (ns, lang, dict) => {
      const key = `${String(lang).toLowerCase()}:${ns}`
      registered.set(key, { ...(registered.get(key) ?? {}), ...dict })
    },
    bind: (ns) => (key) => {
      const dict = registered.get(`${active.toLowerCase()}:${ns}`)
      return dict && Object.hasOwn(dict, key) ? dict[key] : key
    },
  }
  const uninstall = installLocale(fakeLocale)
  try {
    assert.equal(hostText('session observation was aborted'), SESSION_OBSERVATION_ABORT_MESSAGE)
    assert.equal(hostText(SESSION_OBSERVATION_ABORT_MESSAGE), SESSION_OBSERVATION_ABORT_MESSAGE)

    active = 'zh'
    assert.equal(hostText('session observation was aborted'), '读取会话历史超时，请重试。')
    assert.equal(hostText(SESSION_OBSERVATION_ABORT_MESSAGE), '读取会话历史超时，请重试。')

    for (const lang of ['ja', 'ko', 'es', 'fr', 'de']) {
      active = lang
      const translated = hostText('session observation was aborted')
      assert.notEqual(translated, 'session observation was aborted', `${lang} must translate raw observation abort`)
      assert.notEqual(translated, SESSION_OBSERVATION_ABORT_MESSAGE, `${lang} must localize timeout message`)
    }
  } finally {
    uninstall()
  }
})

test('channel.js threads freshAttempt on send and maps SESSION_QUERY_ABORTED to bot/unavailable with friendly copy', async () => {
  const ctx = fakeContext()
  const failures = []
  const calls = []
  let nextSendError = null
  const rt = {
    ctx,
    config: {},
    state: { bots: { b1: { id: 'b1', sessionId: 'b1-s1' } }, rooms: {} },
    chatOwners: new Map([['b1-s1', 'b1']]),
    roomOwners: new Map(),
    pastOwners: new Map(),
    live: new Map(),
    readOnly: () => undefined,
    botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
    roomOf: () => undefined,
    chatOf: () => 'b1-s1',
    load: async () => {},
    refresh: async () => {},
    snapshot: () => ({}),
    phoneServe: () => {},
    noteFailure: entry => failures.push(entry),
    ensureCapabilities: async () => {},
    findAdmittedForSend: async (args) => {
      calls.push(args)
      if (nextSendError) throw nextSendError
      return { admitted: false }
    },
    confirmSessionFlushed: async () => true,
    warn: () => {},
  }
  ctx.sessionController = {
    prompt: async () => ({ accepted: true }),
  }
  installChannel(rt)

  // 1. Fresh send threads freshAttempt: true
  const okRes = await rt.channelCall('send', { sessionId: 'b1', text: '重启了', requestId: 'req-fresh-1', fresh: true })
  assert.equal(okRes.ok, true, JSON.stringify(okRes))
  assert.equal(calls.at(-1).freshAttempt, true)

  // 2. Non-fresh retry keeps freshAttempt: false
  const retryRes = await rt.channelCall('send', { sessionId: 'b1', text: '重启了', requestId: 'req-retry-2' })
  assert.equal(retryRes.ok, true)
  assert.equal(calls.at(-1).freshAttempt, false)

  // 3. SESSION_QUERY_ABORTED maps cleanly to bot/unavailable + friendly message + warn diagnostic
  nextSendError = Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
  const failRes = await rt.channelCall('send', { sessionId: 'b1', text: '重启了', requestId: 'req-fail-3' })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.error.code, 'bot/unavailable')
  assert.equal(failRes.error.message, SESSION_OBSERVATION_ABORT_MESSAGE)
  assert.ok(failures.some(f => f.code === 'SESSION_QUERY_ABORTED' && f.level === 'warn'))

  await ctx.dispose()
})
