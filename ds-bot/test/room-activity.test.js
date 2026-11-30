import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { createLiveReasoning } from '../src/host/live-reasoning.js'
import { speakingInfoOf } from '../src/host/room-activity.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

// A high surrogate without its low half (or a low without a high) renders as a
// replacement character; a cut must never leave one behind.
const hasLoneSurrogate = (text) => {
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(at + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      at += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

test('only speaking members carry an activity, a summary and an absolute start', () => {
  const round = { slots: [{ id: 'a', status: 'speaking' }, { id: 'b', status: 'waiting' }, { id: 'c', status: 'speaking' }] }
  const room = { sessions: { a: 'ga', c: 'gc' } }
  const work = [{ botId: 'a', since: 1000, tool: 'bash' }, { botId: 'c', switching: true, folder: true, since: 2000 }]
  const text = { ga: 'first line\nsecond line', gc: '' }
  assert.deepEqual(speakingInfoOf(round, room, work, id => text[id] ?? ''), {
    a: { activity: 'shell', thinking: 'first line', since: 1000 },
    c: { activity: 'switch-folder', thinking: '', since: 2000 },
  })
  // A member speaking before its live work entry exists still has a start.
  const alone = { slots: [{ id: 'd', status: 'speaking', speakingSince: 3000 }] }
  assert.deepEqual(speakingInfoOf(alone, { sessions: {} }, [], () => ''), {
    d: { activity: 'thinking', thinking: '', since: 3000 },
  })
  // The summary is the first line, cut to 40 code points.
  const long = { slots: [{ id: 'e', status: 'speaking' }] }
  const clipped = speakingInfoOf(long, { sessions: { e: 'ge' } }, [], () => '看'.repeat(60))
  assert.equal(Array.from(clipped.e.thinking).length, 40)
  assert.equal(clipped.e.thinking.includes('\uFFFD'), false)
})

test('the reasoning buffer keeps one step, caps its size, and forgets on clear', () => {
  const live = createLiveReasoning({ max: 10 })
  live.delta('s', 'abcdefghijklm')
  assert.equal(live.of('s'), 'abcdefghij')
  live.start('s')
  assert.equal(live.of('s'), '')
  live.delta('s', 'x')
  assert.equal(live.of('s'), 'x')
  live.clear('s')
  assert.equal(live.of('s'), '')
  assert.equal(live.of(undefined), '')
})

test('the 2000 cap cuts by code point, not inside an emoji', () => {
  const live = createLiveReasoning()
  live.delta('s', `${'a'.repeat(1999)}👩‍💻tail`)
  const kept = live.of('s')
  assert.equal(Array.from(kept).length, 2000)
  assert.equal(hasLoneSurrogate(kept), false)
  assert.equal(kept.includes('\uFFFD'), false)
  // The same cut from a different entry point (two deltas) is still safe.
  const split = createLiveReasoning()
  split.delta('t', 'a'.repeat(1999))
  split.delta('t', '👩‍💻')
  assert.equal(Array.from(split.of('t')).length, 2000)
  assert.equal(hasLoneSurrogate(split.of('t')), false)
})

async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-room-activity-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
    rooms: { room: { id: 'room', name: 'Desk', members: ['chief'], sessions: { chief: 'room-chief' }, admin: 'chief', mode: 'everyone', log: [], seq: 0, seen: {} } },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    revision: 1,
  }))
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => { route = options; return register(options) }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async id => ({ agent: { id, session: { id }, followup() {}, cancel() {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  return {
    ctx,
    rt,
    route,
    stop: async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('room-progress names each speaker and serves its whole reasoning on request', async (t) => {
  const { ctx, rt, route, stop } = await setup()
  t.after(stop)
  rt.roomProgress.set('call-1', { roomId: 'room', slots: [{ id: 'chief', status: 'speaking', speakingSince: 7 }], from: 0 })
  for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
    listener({ agent: { id: 'room-chief' }, frame: { type: 'start', attemptId: 'a2' } })
    listener({ agent: { id: 'room-chief' }, frame: { type: 'chunk', attemptId: 'a2', chunk: { type: 'reasoning-delta', text: '先读规格\n再改代码' } } })
  }
  const call = async payload => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'room-progress', payload }) }))).json()
  const listed = await call({ roomId: 'room' })
  assert.equal(Array.isArray(listed.value), true)
  assert.deepEqual(listed.value[0].speaking, ['chief'])
  assert.equal(listed.value[0].speakingInfo.chief.activity, 'thinking')
  assert.equal(listed.value[0].speakingInfo.chief.thinking, '先读规格')
  assert.equal(listed.value[0].speakingInfo.chief.since, 7)
  const full = await call({ roomId: 'room', thinkingOf: 'chief' })
  assert.equal(full.value.thinking, '先读规格\n再改代码')
})

test('thinkingOf answers at most 2000 code points even when the step runs longer', async (t) => {
  const { ctx, rt, route, stop } = await setup()
  t.after(stop)
  rt.roomProgress.set('call-2', { roomId: 'room', slots: [{ id: 'chief', status: 'speaking' }], from: 0 })
  const long = `${'字'.repeat(2499)}👩‍💻`
  for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
    listener({ agent: { id: 'room-chief' }, frame: { type: 'start', attemptId: 'a3' } })
    listener({ agent: { id: 'room-chief' }, frame: { type: 'chunk', attemptId: 'a3', chunk: { type: 'reasoning-delta', text: long } } })
  }
  const call = async payload => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'room-progress', payload }) }))).json()
  const full = await call({ roomId: 'room', thinkingOf: 'chief' })
  const text = full.value.thinking
  assert.equal(Array.from(text).length, 2000)
  assert.equal(text.includes('\uFFFD'), false)
  assert.equal(hasLoneSurrogate(text), false)
})

test('reasoning is readable while the turn runs and empty after turn/end', async (t) => {
  const { ctx, rt, stop } = await setup()
  t.after(stop)
  assert.equal(typeof rt.liveReasoningOf, 'function')
  for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
    listener({ agent: { id: 'chief' }, frame: { type: 'start', attemptId: 'a1' } })
    listener({ agent: { id: 'chief' }, frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'reasoning-delta', text: '先看仓库结构\n再动手' } } })
  }
  assert.match(rt.liveReasoningOf('chief'), /^先看仓库结构/)
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'chief' }, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } })
  }
  assert.equal(rt.liveReasoningOf('chief'), '')
})

test('reasoning text is never written to disk or logged', () => {
  const dir = join(PLUGIN, 'src/host')
  for (const name of readdirSync(dir).filter(file => file.endsWith('.js'))) {
    const lines = readFileSync(join(dir, name), 'utf8').split('\n')
    lines.forEach((line, at) => {
      if (!/reasoning/i.test(line)) return
      assert.doesNotMatch(line, /save\(|writeFile|appendFile|console\.(log|error|warn)/, `${name}:${at + 1}: ${line.trim()}`)
    })
  }
})
