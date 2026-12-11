import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { REPLY_KIND, SOURCE_KIND, STEER_CUT } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

function mockCtx({ extraBots = {}, exchangeTurns = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-3325-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    revision: 1,
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'dm-chief', color: 'blue', role: 'Lead', segments: [] },
      worker: { id: 'worker', name: 'Worker', sessionId: 'dm-worker', color: 'green', role: 'Helper', segments: [] },
      ...extraBots,
    },
    rooms: {},
    exchanges: [],
    exchangeTurns,
    questions: {},
    views: {},
    prefs: {},
  }))
  const promptCalls = []
  const sessionEvents = []
  const agent = {
    id: 'dm-chief',
    status: 'running',
    inbox: { nextStep: [], nextTurn: [], append() {}, prepend() {}, remove: () => false },
    session: {
      id: 'dm-chief',
      header: { id: 'dm-chief', cwd: '/team' },
      seq: 0,
      requestHeader: () => ({ config: {} }),
      snapshotEvents: () => [...sessionEvents],
    },
    cancel() {},
    send() {},
    followup() {},
    steer() {},
  }
  const agents = new Map([['dm-chief', agent]])
  const ctx = fakeContext()
  const origGet = ctx.get
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: '/team' }),
      list: () => [{ id: 'w1', path: '/team' }],
      resolveByPath: async () => undefined,
      create: async (p) => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 'dm-chief' }),
      resolveAgent: async (id) => ({ agent: agents.get(id) ?? agent }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
      prompt: async (req) => {
        promptCalls.push(req)
        sessionEvents.push({
          type: 'user/message',
          seq: sessionEvents.length + 1,
          data: { id: req.requestId, content: req.content, source: { kind: 'user', rpcId: req.requestId } },
        })
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
    get: name => (name === 'agents' ? agents : origGet(name)),
  })
  const emit = async (sessionId, type, data, seq) => {
    const sess = agents.get(sessionId)?.session ?? { id: sessionId }
    const event = {
      type,
      data,
      time: Date.now(),
      ...(Number.isInteger(seq) ? { seq } : {}),
    }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) await listener(sess, event)
    }
    await new Promise(resolve => setTimeout(resolve, 0))
    return event
  }
  return { home, ctx, agent, emit, promptCalls }
}

test('#3325: human user message joining a hidden Bot-request turn unmarks exchangeTurns and keeps reply visible on displayItems + feed with turn stamped', async (t) => {
  const { home, ctx, agent, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  let unsub
  t.after(async () => {
    unsub?.()
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()
  rt.deliver = async () => {}

  const feedEvents = []
  unsub = rt.subscribeFeed((event, data) => { feedEvents.push({ event, data }) })

  const dm = 'dm-chief'
  // Turn 1 opens with a hidden Bot-to-Bot request, then a human follow-up lands in the same turn.
  await emit(dm, 'turn/start', { turn: 1 }, 1)
  await emit(dm, 'user/message', {
    turn: 1,
    content: [{ type: 'text', text: '[Work #W1 from Worker]\ncheck status' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-req-1', senderName: 'Worker' },
  }, 2)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), true, 'peer request initially marks turn hidden')

  await emit(dm, 'user/message', {
    turn: 1,
    content: [{ type: 'text', text: '第三十五条……修还是停' }],
    source: { kind: 'user' },
  }, 3)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), false, 'human user message must unmark exchangeTurns immediately')

  const assistantEv = await emit(dm, 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '修，先把根因补齐。' }] },
  }, 4)
  await emit(dm, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, 5)

  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), false, 'turn remains visible after turn/end')
  const items = rt.displayItems(dm, [assistantEv], agent.session)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'bot')
  assert.equal(items[0].text, '修，先把根因补齐。')
  assert.equal(items[0].turn, 1, 'displayItems stamps event.data.turn onto single-event bot items')

  const liveBotMsgs = feedEvents.filter(e => e.event === 'message' && e.data?.sessionId === dm && e.data?.item?.kind === 'bot')
  assert.equal(liveBotMsgs.length, 1, 'live feed publishes the user-visible assistant reply')
  assert.equal(liveBotMsgs[0].data.item.turn, 1, 'live feed message carries real turn number instead of drifting onto a synthetic turn')
  assert.equal(liveBotMsgs[0].data.item.text, '修，先把根因补齐。')
})

test('#3325: STEER_CUT carry onto next turn never re-marks exchangeTurns even when a pending peer request arrives mid-cut', async (t) => {
  const { home, ctx, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()
  rt.deliver = async () => {}

  const dm = 'dm-chief'
  await emit(dm, 'turn/start', { turn: 1 }, 1)
  await emit(dm, 'user/message', {
    turn: 1,
    content: [{ type: 'text', text: '[Work #W2 from Worker]\nrun job' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-req-2', senderName: 'Worker' },
  }, 2)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), true)

  rt.markSteerCut(dm)
  await emit(dm, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: STEER_CUT } } }, 3)

  // Another peer request lands as pending before turn 2 starts.
  await emit(dm, 'user/message', {
    content: [{ type: 'text', text: '[Work #W3 from Worker]\nfollow up' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-req-3', senderName: 'Worker' },
  }, 4)

  await emit(dm, 'turn/start', { turn: 2 }, 5)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(2), false, 'STEER_CUT continuation with userInput must not mark turn 2 hidden')
  await emit(dm, 'assistant/message', {
    turn: 2,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '收到，继续处理。' }] },
  }, 6)
  await emit(dm, 'turn/end', { turn: 2, reason: { kind: 'completed' } }, 7)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(2), false, 'turn 2 stays visible after completion')
})

test('#3325: turn/end silent-turn auto-hide and displayItems never suppress a reply when a human user spoke in the turn', async (t) => {
  const { home, ctx, agent, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const dm = 'dm-chief'
  await emit(dm, 'turn/start', { turn: 4 }, 10)
  await emit(dm, 'user/message', {
    turn: 4,
    content: [{ type: 'text', text: '[Reply from Worker]\ndone' }],
    source: { kind: SOURCE_KIND, role: 'reply', senderSessionId: 'worker', exchangeId: 'x-rep-4', senderName: 'Worker' },
  }, 11)
  await emit(dm, 'user/message', {
    turn: 4,
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  }, 12)
  const silentLookingReply = await emit(dm, 'assistant/message', {
    turn: 4,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'pass' }] },
  }, 13)
  assert.equal(rt.displayItems(dm, [silentLookingReply], agent.session).length, 1, 'live displayItems must not suppress reply on userInput turn')

  await emit(dm, 'turn/end', { turn: 4, reason: { kind: 'completed' } }, 14)
  assert.equal(Boolean(rt.state.exchangeTurns[dm]?.includes(4)), false, 'turn/end must not mark a user-input turn hidden')
})

test('#3325: multi-event displayItems keeps human-input turns visible even if persisted exchangeTurns contains that turn, while pure Bot turns stay hidden', async (t) => {
  const { home, ctx } = mockCtx({ exchangeTurns: { 'dm-chief': [5, 6] } })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const pageEvents = [
    { type: 'turn/start', seq: 100, time: 1000, data: { turn: 5 } },
    { type: 'user/message', seq: 101, time: 1001, data: { turn: 5, content: [{ type: 'text', text: '[Work #W5 from Worker]\nping' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x5', senderName: 'Worker' } } },
    { type: 'user/message', seq: 102, time: 1002, data: { turn: 5, content: [{ type: 'text', text: 'Demo 转发谁做' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 103, time: 1003, data: { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Demo 转发由我来跟进。' }] } } },
    { type: 'turn/end', seq: 104, time: 1004, data: { turn: 5, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 105, time: 1010, data: { turn: 6 } },
    { type: 'user/message', seq: 106, time: 1011, data: { turn: 6, content: [{ type: 'text', text: '[Work #W6 from Worker]\ninternal only' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x6', senderName: 'Worker' } } },
    { type: 'assistant/message', seq: 107, time: 1012, data: { turn: 6, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'internal reply' }] } } },
    { type: 'turn/end', seq: 108, time: 1013, data: { turn: 6, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 109, time: 1020, data: { turn: 7 } },
    { type: 'user/message', seq: 110, time: 1021, data: { turn: 7, content: [{ type: 'text', text: '{"questions":[{"id":"q1","question":"Pick"}],"answers":[{"id":"q1","selected":["A"]}]}' }], source: { kind: REPLY_KIND } } },
    { type: 'assistant/message', seq: 111, time: 1022, data: { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '收到选择 A。' }] } } },
    { type: 'turn/end', seq: 112, time: 1023, data: { turn: 7, reason: { kind: 'completed' } } },
  ]
  rt.state.exchangeTurns['dm-chief'] = [5, 6, 7]

  const items = rt.displayItems('dm-chief', pageEvents)
  const botTexts = items.filter(item => item.kind === 'bot').map(item => item.text)
  assert.deepEqual(botTexts, ['Demo 转发由我来跟进。', '收到选择 A。'], 'turns 5 and 7 with human input render; pure Bot turn 6 stays hidden')
})

test('#3325: isHiddenBotWorkTurn covers room turns and channel.send degrades steer to queue when a hidden peer request is pending before turn/start', async (t) => {
  const { home, ctx, emit, promptCalls } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  assert.equal(rt.isHiddenBotWorkTurn('chief', { kind: SOURCE_KIND, role: 'room', exchangeId: 'r1' }), true)

  // Peer request arrives before turn/start (recorded in live.pending).
  await emit('dm-chief', 'user/message', {
    content: [{ type: 'text', text: '[Work #W9 from Worker]\ncheck' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-pending', senderName: 'Worker' },
  }, 1)

  const res = await rt.channelCall('send', {
    sessionId: 'chief',
    text: '继续',
    mode: 'steer',
    requestId: 'req-steer-3325',
  })
  assert.equal(res.ok, true, `send failed: ${JSON.stringify(res)}`)
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].mode, 'queue', 'pending hidden peer request must degrade user steer to queue')
})

test('#3325: pre-turn/start DSH batch with both Bot request and human user/message keeps the turn visible in turns.js and displayItems', async (t) => {
  const { home, ctx, agent, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()
  rt.deliver = async () => {}

  const dm = 'dm-chief'
  // DSH 0.2.2-rc.5 emits claimed user/message events before turn/start with no data.turn.
  await emit(dm, 'user/message', {
    content: [{ type: 'text', text: '[Work #W10 from Worker]\ncheck' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-pre-10', senderName: 'Worker' },
  }, 1)
  await emit(dm, 'user/message', {
    content: [{ type: 'text', text: '把结果直接发我' }],
    source: { kind: 'user' },
  }, 2)
  await emit(dm, 'turn/start', { turn: 10 }, 3)

  assert.equal(Boolean(rt.state.exchangeTurns[dm]?.includes(10)), false, 'turn 10 with pre-turn/start human input must not be marked hidden')
  const replyEv = await emit(dm, 'assistant/message', {
    turn: 10,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '好的，直接发给你。' }] },
  }, 4)
  assert.equal(rt.displayItems(dm, [replyEv], agent.session).length, 1, 'live displayItems renders reply for pre-turn/start human turn')
  await emit(dm, 'turn/end', { turn: 10, reason: { kind: 'completed' } }, 5)
  assert.equal(Boolean(rt.state.exchangeTurns[dm]?.includes(10)), false, 'turn 10 remains visible after turn/end')

  // Multi-event displayItems pre-scan must also track pre-turn/start human input after turn/end
  // without leaking into the previous closed pure-Bot turn.
  rt.state.exchangeTurns[dm] = [9, 10]
  const pageEvents = [
    { type: 'turn/start', seq: 10, time: 1000, data: { turn: 9 } },
    { type: 'user/message', seq: 11, time: 1001, data: { content: [{ type: 'text', text: '[Work #W9 from Worker]\nquiet' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x9', senderName: 'Worker' } } },
    { type: 'assistant/message', seq: 12, time: 1002, data: { turn: 9, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hidden turn 9 reply' }] } } },
    { type: 'turn/end', seq: 13, time: 1003, data: { turn: 9, reason: { kind: 'completed' } } },
    { type: 'user/message', seq: 14, time: 2000, data: { content: [{ type: 'text', text: '[Work #W10 from Worker]\ncheck' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-pre-10', senderName: 'Worker' } } },
    { type: 'user/message', seq: 15, time: 2001, data: { content: [{ type: 'text', text: '把结果直接发我' }], source: { kind: 'user' } } },
    { type: 'turn/start', seq: 16, time: 2002, data: { turn: 10 } },
    { type: 'assistant/message', seq: 17, time: 2003, data: { turn: 10, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好的，直接发给你。' }] } } },
    { type: 'turn/end', seq: 18, time: 2004, data: { turn: 10, reason: { kind: 'completed' } } },
  ]
  const pageBotTexts = rt.displayItems(dm, pageEvents).filter(item => item.kind === 'bot').map(item => item.text)
  assert.deepEqual(pageBotTexts, ['好的，直接发给你。'], 'pre-turn/start human input un-hides turn 10 without un-hiding closed Bot turn 9')
})
