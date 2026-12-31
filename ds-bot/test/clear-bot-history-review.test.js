// Regression tests for the review keys a chat clear retires: only the cleared
// chat parts go, so the fresh part and live background tasks keep their long-term
// memory reviews, while deleting the Bot still retires every session it owned.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { baseTeam, dmEvents, openHost } from './clear-bot-history-helpers.js'

const settle = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, message) {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message)
    await settle(10)
  }
}

function installReviewModel(ctx, requests) {
  Object.assign(ctx.llm, {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'v4' }],
    resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }),
    async* stream(request) {
      requests.push(request)
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ changes: [] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
}

function chatEvents(text, firstSeq = 0) {
  return [
    { seq: firstSeq, time: 2000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { seq: firstSeq + 1, time: 2001, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } },
  ]
}

function cursorsOf(home) {
  const path = join(home, 'memory', 'reviewed.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
}

test('clearing memory retires only the cleared chat review keys, while deleteBot retires them all', async (t) => {
  const h = openHost(t, {
    team: baseTeam({ mainBotIds: ['b2'] }),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'task-1': dmEvents('task1', 300) },
  })
  const { rt } = h
  await rt.load()
  const calls = []
  const origForget = rt.forgetBotReview
  rt.forgetBotReview = (ids) => {
    calls.push([...ids])
    return origForget(ids)
  }
  const archiveCalls = []
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = (botId, options) => {
    archiveCalls.push({ botId, options })
    return origArchive(botId, options)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  const cleared = new Set(calls.flat())
  assert.deepEqual([...cleared].sort(), ['dm-1', 'dm-2'], 'only the cleared chat parts retire')
  const clearOptions = archiveCalls.at(-1)?.options
  assert.deepEqual([...clearOptions.reviewSessions].sort(), ['dm-1', 'dm-2'], 'the archive retires only the cleared chat parts')
  for (const live of [freshId, 'task-1', 'task-2', 'g-b1-1', 'b1']) {
    assert.equal(cleared.has(live), false, `${live} keeps its review key`)
    assert.equal(clearOptions.reviewSessions.includes(live), false, `${live} keeps its review key in the archive`)
  }

  archiveCalls.length = 0
  await rt.deleteBot('b1')
  assert.equal(archiveCalls.length, 1)
  assert.equal(archiveCalls[0].botId, 'b1')
  assert.equal(archiveCalls[0].options, undefined, 'deleteBot keeps the default full retirement')
})

test('the fresh part and live task sessions keep reviewing after a memory clear', async (t) => {
  const team = baseTeam()
  team.bots.b1.model = 'deepseek/v4'
  team.bots.b1.tasks = [{ id: 't1', title: 'Live task', status: 'done', sessionId: 'task-1', segments: [] }]
  const h = openHost(t, {
    team,
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'task-1': dmEvents('task1', 300) },
  })
  const { rt, ctx, agents } = h
  const requests = []
  installReviewModel(ctx, requests)
  rt.config.memoryReviewDelayMs = 0
  rt.config.memoryReviewRetryMs = 10
  await rt.load()

  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  rt.state.bots.b1.tasks[0].status = 'running'
  await rt.save()
  agents.get(freshId).session.events.push(...chatEvents('Please remember the launch is Friday'))

  ctx.emit('agent/status', { agent: { id: freshId }, status: 'idle' })
  await waitFor(() => requests.length >= 1, 'the fresh part review never ran')
  await waitFor(() => cursorsOf(h.home)[`chat:${freshId}`] !== undefined, 'the fresh part review wrote no cursor')

  ctx.emit('agent/status', { agent: { id: 'task-1' }, status: 'idle' })
  await waitFor(() => requests.length >= 2, 'the live task session review never ran')
  await waitFor(() => cursorsOf(h.home)['chat:task-1'] !== undefined, 'the live task review wrote no cursor')

  ctx.emit('agent/status', { agent: { id: 'dm-1' }, status: 'idle' })
  await settle(150)
  assert.equal(requests.length, 2, 'a cleared part stays dropped')
  assert.equal(cursorsOf(h.home)['chat:dm-1'], undefined)
})

test('a no-memory clear wakes the Bot task review, not a group review', async (t) => {
  const team = baseTeam()
  team.bots.b1.model = 'deepseek/v4'
  team.bots.b1.tasks = [{ id: 't1', title: 'Live task', status: 'done', sessionId: 'task-1', segments: [] }]
  team.rooms.r1.seq = 5
  team.rooms.r1.log = [{ seq: 4, who: 'User', text: 'Group line for review' }, { seq: 5, who: 'User', text: 'Another group line' }]
  const h = openHost(t, {
    team,
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'task-1': dmEvents('task1', 300), 'g-b1-1': [] },
  })
  const { rt, ctx } = h
  const requests = []
  installReviewModel(ctx, requests)
  rt.config.memoryReviewDelayMs = 0
  rt.config.memoryReviewRetryMs = 10
  rt.config.memoryReviewCatchupDelayMs = 1e9
  await rt.load()
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  await waitFor(() => cursorsOf(h.home)['chat:task-1'] !== undefined, 'the task review was not woken by the clear')
  await settle(50)
  assert.ok(requests.length >= 1, 'the woken task review called the model')
  assert.equal(cursorsOf(h.home)['group:r1'], undefined, 'the group review is not part of this wake')
})
