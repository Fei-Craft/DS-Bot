import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// #1310: a group's own Session never asks the model, but DSH resolves its selection before
// every step. A Session left on a model the provider no longer serves failed with
// UNKNOWN_MODEL, whatever the members ran on.
const TEAM = {
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1, model: 'deepseek/v4-flash' },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2, model: 'deepseek/v4-flash' },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: { defaultBotModel: 'deepseek/v4-flash' },
  revision: 0,
}

async function start() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-host-model-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [{ id: 'v4-flash', name: 'v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model, reasoningEffort }) => { selected.push(`${sessionId}:${provider}/${model}${reasoningEffort === undefined ? '' : `:${reasoningEffort}`}`) },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const stop = async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, ctx, selected, stop }
}

test('a new group chat\'s own Session is put on the team default model', async (t) => {
  const { rt, selected, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.ok(selected.includes(`${room.id}:deepseek/v4-flash`), `selections: ${selected.join(', ')}`)
})

// #1300: the model of a group's own Session is the user's pick, saved on the group, so a
// later sync applies it again instead of deriving another route.
test("a group chat's own model is saved on the group and survives a later sync", async (t) => {
  const { rt, selected, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  selected.length = 0
  assert.deepEqual(await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' }), {
    ok: true, value: { ref: 'deepseek/v4-flash', effort: null },
  })
  assert.equal(rt.roomOf(room.id).model, 'deepseek/v4-flash')
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-flash`])
  selected.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(selected, [])
})

test('a group model the provider stops serving leaves the group on the derived route again', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })
  ctx.llm.listModels = async () => [{ id: 'v4-pro', name: 'v4-pro' }]
  rt.dropCatalog()
  selected.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-pro`])
})

test('a thinking level picked for the group is saved and applied to its own Session', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'high', name: 'High' }] } })
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  selected.length = 0
  assert.deepEqual(await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: 'High' }), {
    ok: true, value: { ref: 'deepseek/v4-flash', effort: 'high' },
  })
  assert.equal(rt.roomOf(room.id).effort, 'high')
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-flash:high`])
  // The model's own level stays when a later pick names no level.
  selected.length = 0
  await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: null })
  assert.equal(rt.roomOf(room.id).effort, undefined)
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-flash`])
})

test('a local agent route is refused for a group, and one stored earlier is ignored', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listProviders = () => [{ id: 'deepseek' }, { id: 'local-claude-code' }]
  ctx.llm.listModels = async (provider) => (provider === 'local-claude-code' ? [{ id: 'default', name: 'Default' }] : [{ id: 'v4-flash', name: 'v4-flash' }])
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  rt.isLocalAgentRef = ref => String(ref ?? '').startsWith('local-')
  rt.dropCatalog()
  selected.length = 0
  const refused = await rt.channelCall('room-model', { roomId: room.id, ref: 'local-claude-code/default' })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'bot/invalid')
  assert.equal(rt.roomOf(room.id).model, undefined)
  assert.deepEqual(selected, [])
  // A ref stored before the check is ignored instead of pinning the group to a CLI.
  const live = rt.roomOf(room.id)
  live.model = 'local-claude-code/default'
  selected.length = 0
  await rt.selectRoomSession(rt.sessionOfRoom(live), live, { force: true })
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-flash`])
})

test('a group deleted while its model resolves is never written to', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  selected.length = 0
  const listModels = ctx.llm.listModels
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let held = false
  ctx.llm.listModels = async (provider) => {
    if (held) return listModels(provider)
    held = true
    await gate
    return listModels(provider)
  }
  const pending = rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })
  for (let tick = 0; tick < 1000 && !held; tick += 1) await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(held, true, 'the model lookup must be in flight')
  await rt.deleteRoom(room.id)
  release()
  const reply = await pending
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'bot/not-found')
  assert.equal(rt.roomOf(room.id), undefined)
  assert.deepEqual(selected.filter(entry => entry.startsWith(`${room.id}:`)), [])
})

test('the group model endpoint refuses a bad pick before it writes anything', async (t) => {
  const { rt, selected, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  selected.length = 0
  assert.deepEqual(await rt.channelCall('room-model', { roomId: 'gone', ref: 'deepseek/v4-flash' }), {
    ok: false, error: { code: 'bot/not-found', message: 'Unknown group chat', details: {} },
  })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: '  ' })).error.code, 'bot/invalid')
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/gone' })).error.code, 'bot/refused')
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: 'max' })).error.code, 'bot/refused')
  assert.equal(rt.roomOf(room.id).model, undefined)
  assert.equal(rt.roomOf(room.id).effort, undefined)
  assert.deepEqual(selected, [])
})
