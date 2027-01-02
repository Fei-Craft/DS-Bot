// Regression tests for review keys a chat clear dropped: once forgetBotReview
// retires a key, a review that was waiting on the model, a retry timer armed
// before the drop, or a re-enqueue after the drop must never read the retired
// session again — no second model call, no memory write, no cursor resurrection.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const RETRY_MS = 60

function start({ home = mkdtempSync(join(tmpdir(), 'ds-bot-review-drop-')), history = {}, replies = [], config = {} } = {}) {
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : await replies.shift()
        if (next instanceof Error) throw next
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        const records = history[sessionId] ?? []
        const seq = (records.at(-1)?.event?.seq ?? 0) + 1
        return { agent: { id: sessionId, session: { id: sessionId, seq } } }
      },
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(record => beforeSeq === undefined || record.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, memoryReview: true, memoryReviewDelayMs: 0, memoryReviewCatchupDelayMs: 1e9, ...config })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, requests, warnings, stop }
}

const settle = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

async function reviewed(r) {
  for (let round = 0; round < 2_000; round += 1) {
    if ((await r.call('state', {})).value.memoryReviews === 0) return
    await settle(10)
  }
  throw new Error('memory review did not settle')
}

const chatLog = () => [
  { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember the launch is Friday' }] } } },
  { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
]

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('a retry timer armed before the drop never reads the retired session again', async (t) => {
  const r = start({
    history: { b2: chatLog() },
    replies: async () => new Error('model timeout'),
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())
  await r.call('state', {})
  r.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  const deadline = Date.now() + 15_000
  while (!r.warnings.some(line => line.includes('memory review of') && line.includes(' failed: '))) {
    if (Date.now() >= deadline) throw new Error(`the review did not fail: ${r.warnings.join('\n')}`)
    await settle(10)
  }
  assert.equal(r.requests.length, 1)
  r.rt.forgetBotReview(['b2'])
  const calls = r.requests.length
  await sleep(RETRY_MS * 4)
  await reviewed(r)
  assert.equal(r.requests.length, calls, 'a dropped key must not re-arm its retry or review again')
  const cursors = existsSync(join(r.home, 'memory', 'reviewed.json'))
    ? JSON.parse(readFileSync(join(r.home, 'memory', 'reviewed.json'), 'utf8'))
    : {}
  assert.equal(cursors['chat:b2'], undefined, 'a dropped key must not get its cursor back')
})

test('a review in flight when its key is dropped writes nothing after the model answers', async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const r = start({
    history: { b2: chatLog() },
    replies: async () => {
      calls += 1
      await gate
      return JSON.stringify({ changes: [{ op: 'add', text: 'stale finding from the cleared chat' }] })
    },
    config: { memoryReviewRetryMs: RETRY_MS },
  })
  t.after(() => r.stop())
  await r.call('state', {})
  r.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  const deadline = Date.now() + 15_000
  while (calls === 0) {
    if (Date.now() >= deadline) throw new Error('the review never reached the model')
    await settle(10)
  }
  r.rt.forgetBotReview(['b2'])
  release()
  await reviewed(r)
  await sleep(RETRY_MS * 4)
  await reviewed(r)
  assert.equal(r.requests.length, 1, 'the dropped key must not review again after the model answered')
  const memoryPath = join(r.home, 'memory', 'bots', 'b2', 'MEMORY.md')
  assert.equal(existsSync(memoryPath), false, 'findings from a cleared chat must not reach the memory')
  const cursors = existsSync(join(r.home, 'memory', 'reviewed.json'))
    ? JSON.parse(readFileSync(join(r.home, 'memory', 'reviewed.json'), 'utf8'))
    : {}
  assert.equal(cursors['chat:b2'], undefined, 'a dropped key must not get its cursor back')
})

test('a review that fails after the drop is not re-armed by noteFailure', async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const r = start({
    history: { b2: chatLog() },
    replies: async () => {
      calls += 1
      await gate
      throw new Error('model timeout')
    },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())
  await r.call('state', {})
  r.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  const deadline = Date.now() + 15_000
  while (calls === 0) {
    if (Date.now() >= deadline) throw new Error('the review never reached the model')
    await settle(10)
  }
  r.rt.forgetBotReview(['b2'])
  release()
  await reviewed(r)
  const callsAfterDrop = r.requests.length
  await sleep(RETRY_MS * 4)
  await reviewed(r)
  assert.equal(r.requests.length, callsAfterDrop, 'a failed review of a dropped key must not re-arm a retry')
})
