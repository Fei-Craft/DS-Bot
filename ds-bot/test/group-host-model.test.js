import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
  return { rt, ctx, home, selected, stop }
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
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })
  assert.deepEqual(reply, {
    ok: true, value: { ref: 'deepseek/v4-flash', effort: null, revision: rt.state.revision },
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

test('a group model that loses its API key falls back to a usable route', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listProviders = () => [{ id: 'deepseek' }, { id: 'other' }]
  ctx.llm.listModels = async provider => provider === 'deepseek' ? [{ id: 'v4-flash' }] : [{ id: 'vision' }]
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })).ok, true)
  rt.missingKeys = async () => new Set(['deepseek'])
  rt.dropCatalog()
  selected.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(selected, [`${room.id}:other/vision`])
  assert.equal(rt.roomOf(room.id).model, 'deepseek/v4-flash')
})

test('a thinking level picked for the group is saved and applied to its own Session', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'high', name: 'High' }] } })
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  selected.length = 0
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: 'High' })
  assert.deepEqual(reply, {
    ok: true, value: { ref: 'deepseek/v4-flash', effort: 'high', revision: rt.state.revision },
  })
  assert.equal(rt.roomOf(room.id).effort, 'high')
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-flash:high`])
  // The model's own level stays when a later pick names no level.
  selected.length = 0
  await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: null })
  assert.equal(rt.roomOf(room.id).effort, undefined)
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-flash`])
})

test('a member model write can return the roster revision needed to acknowledge it', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  const before = rt.state.revision
  const reply = await rt.channelCall('update-bot', { id: 'a', model: 'deepseek/v4-pro', withRevision: true })
  assert.equal(reply.ok, true)
  assert.equal(reply.value.model, 'deepseek/v4-pro')
  assert.ok(reply.value.revision > before)
  assert.equal(reply.value.revision, rt.state.revision)
})

test('an explicit off pick supersedes the group route’s old off refusal', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } })
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const ref = 'deepseek/v4-flash'
  rt.state.effortRefusals = { [ref]: { at: Date.now(), fingerprint: null } }
  assert.notEqual(rt.offRefusalOf('deepseek', 'v4-flash'), undefined)
  selected.length = 0
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref, effort: 'off' })).ok, true)
  assert.deepEqual(selected, [`${room.id}:${ref}:off`])
  assert.equal(rt.state.effortRefusals[ref], undefined)
})

test('a refused Session selection leaves the previously saved model and level in place', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'high' }] } })
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: 'high' })).ok, true)
  const selectModel = ctx.sessionController.selectModel
  ctx.sessionController.selectModel = async (selection) => {
    if (selection.model === 'v4-pro') throw Object.assign(new Error('Model unavailable'), { code: 'session/model-unavailable' })
    return selectModel(selection)
  }
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro', effort: null })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.message, 'Model unavailable')
  assert.equal(rt.roomOf(room.id).model, 'deepseek/v4-flash')
  assert.equal(rt.roomOf(room.id).effort, 'high')
  selected.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(selected, [])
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

test('a group whose deletion is in progress cannot accept a model pick', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const { promise: archiving, resolve: started } = Promise.withResolvers()
  const { promise: hold, resolve: release } = Promise.withResolvers()
  ctx.workspaceRegistry.archiveSession = async () => { started(); await hold }
  const deletion = rt.deleteRoom(room.id)
  try {
    await archiving
    assert.ok(rt.roomOf(room.id))
    selected.length = 0
    const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })
    assert.equal(reply.error.code, 'bot/not-found')
    assert.deepEqual(selected, [])
  } finally {
    release()
    await deletion
  }
})

test('a group deleted during the model save does not report success', async (t) => {
  const { rt, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const save = rt.save
  rt.save = async (options) => {
    await save(options)
    if (options?.syncRename && options.beforeCommit) await rt.deleteRoom(room.id)
  }
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })
  assert.equal(reply.error.code, 'bot/not-found')
  assert.equal(rt.roomOf(room.id), undefined)
})

test('saving a group model is atomic with its witness, and a failed save restores the Session', async (t) => {
  const { rt, ctx, home, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'high' }] } })
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const flash = 'deepseek/v4-flash'
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: flash, effort: 'high' })).ok, true)
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const prior = saved()
  const save = rt.save
  rt.save = async (options) => {
    if (!options?.required) return save(options)
    return save({ ...options, beforeCommit: () => { throw Object.assign(new Error('disk write failed'), { code: 'EIO' }) } })
  }
  selected.length = 0
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro', effort: null })
  assert.equal(reply.ok, false)
  assert.equal(rt.roomOf(room.id).model, flash)
  assert.equal(rt.roomOf(room.id).effort, 'high')
  assert.deepEqual(rt.state.sessionModelSelections[room.id], prior.sessionModelSelections[room.id])
  assert.deepEqual(saved(), prior)
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-pro`, `${room.id}:${flash}:high`])
})

test('a failed group model save restores the prior effort with no cached selection for a live Session', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'high' }] } })
  const { id } = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: id, ref: 'deepseek/v4-flash', effort: 'high' })).ok, true)
  ctx.emit('agent/disposed', { agent: { id } })
  ctx.sessions.get = sessionId => sessionId === id ? { id } : undefined
  const save = rt.save
  rt.save = async (options) => {
    if (options?.required) throw new Error('disk write failed')
    return save(options)
  }
  selected.length = 0
  assert.equal((await rt.channelCall('room-model', { roomId: id, ref: 'deepseek/v4-pro', effort: null })).ok, false)
  assert.deepEqual(selected, [`${id}:deepseek/v4-pro`, `${id}:deepseek/v4-flash:high`])
})

test('overlapping room picks inherit effort from the earlier committed pick', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'high' }] } })
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const save = rt.save
  const { promise: saving, resolve: started } = Promise.withResolvers()
  const { promise: held, resolve: release } = Promise.withResolvers()
  rt.save = async (options) => {
    if (options?.required) { started(); await held }
    return save(options)
  }
  selected.length = 0
  const first = rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: 'high' })
  await saving
  const second = rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro' })
  release()
  const firstReply = await first
  assert.equal(firstReply.ok, true)
  const secondReply = await second
  assert.deepEqual(secondReply, { ok: true, value: { ref: 'deepseek/v4-pro', effort: 'high', revision: rt.state.revision } })
  assert.ok(firstReply.value.revision < secondReply.value.revision)
  assert.deepEqual(selected, [`${room.id}:deepseek/v4-flash:high`, `${room.id}:deepseek/v4-pro:high`])
})

test('deletion during DSH selection still restores the profile default and refuses the pick', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const previous = { provider: 'deepseek', model: 'v4-flash' }
  let profile = previous
  const get = ctx.get
  ctx.get = name => name === 'agentDefaultModel' ? {
    currentSelection: () => profile,
    saveSelection: async (selection) => { profile = selection },
  } : get(name)
  ctx.sessionController.selectModel = async ({ provider, model }) => {
    profile = { provider, model }
    await rt.deleteRoom(room.id)
  }
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro' })
  assert.equal(reply.error.code, 'bot/not-found')
  assert.deepEqual(profile, previous)
  assert.equal(rt.state.sessionModelSelections?.[room.id], undefined)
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

test('a text-only group pick saves on the room without pinning the group Session off an image-capable route', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listProviders = () => [{ id: 'deepseek' }, { id: 'other' }]
  ctx.llm.listModels = async (provider) => provider === 'deepseek'
    ? [{ id: 'text-only', name: 'text-only' }]
    : [{ id: 'vision', name: 'vision' }]
  ctx.llm.resolveModelInfo = async (provider, model) => (
    provider === 'deepseek' && model === 'text-only'
      ? { inputModalities: ['text'], reasoning: { efforts: [{ id: 'high' }] } }
      : { inputModalities: ['text', 'image'] }
  )
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  rt.dropCatalog()
  selected.length = 0
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/text-only', effort: 'high' })
  assert.equal(reply.ok, true)
  assert.equal(reply.value.ref, 'deepseek/text-only')
  assert.equal(reply.value.effort, 'high')
  assert.equal(rt.roomOf(room.id).model, 'deepseek/text-only')
  assert.equal(rt.roomOf(room.id).effort, 'high')
  // DSH validates the text-only pick (and effort), then the group's own DSH Session stays
  // on the image-capable route so group image uploads keep working.
  assert.deepEqual(selected, [`${room.id}:deepseek/text-only:high`, `${room.id}:other/vision`])
  selected.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(selected, [])
})

test('a refused text-only group pick is rejected even when an image-capable fallback route exists', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listProviders = () => [{ id: 'deepseek' }, { id: 'other' }]
  ctx.llm.listModels = async (provider) => provider === 'deepseek'
    ? [{ id: 'text-only', name: 'text-only' }]
    : [{ id: 'vision', name: 'vision' }]
  ctx.llm.resolveModelInfo = async (provider, model) => (
    provider === 'deepseek' && model === 'text-only'
      ? { inputModalities: ['text'], reasoning: { efforts: [{ id: 'high' }] } }
      : { inputModalities: ['text', 'image'] }
  )
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'other/vision' })).ok, true)
  const selectModel = ctx.sessionController.selectModel
  ctx.sessionController.selectModel = async (selection) => {
    if (selection.model === 'text-only') throw Object.assign(new Error('Model unavailable'), { code: 'session/model-unavailable' })
    return selectModel(selection)
  }
  rt.dropCatalog()
  selected.length = 0
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/text-only', effort: 'high' })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.message, 'Model unavailable')
  assert.equal(rt.roomOf(room.id).model, 'other/vision')
  assert.equal(rt.roomOf(room.id).effort, undefined)
  assert.deepEqual(selected, [])
})

test('switching a group model without effort drops an unsupported previous room.effort', async (t) => {
  const { rt, ctx, selected, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'plain' }]
  ctx.llm.resolveModelInfo = async (_provider, model) => (
    model === 'v4-flash' ? { reasoning: { efforts: [{ id: 'high' }] } } : {}
  )
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash', effort: 'high' })).ok, true)
  assert.equal(rt.roomOf(room.id).effort, 'high')
  selected.length = 0
  const switched = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/plain' })
  assert.deepEqual(switched, {
    ok: true, value: { ref: 'deepseek/plain', effort: null, revision: rt.state.revision },
  })
  assert.equal(rt.roomOf(room.id).model, 'deepseek/plain')
  assert.equal(rt.roomOf(room.id).effort, undefined)
  assert.deepEqual(selected, [`${room.id}:deepseek/plain`])
})

test('setRoomModel commit writes to the live room object if state.rooms was replaced before save', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const save = rt.save
  let replaced = false
  rt.save = async (options) => {
    if (options?.required && !replaced) {
      replaced = true
      rt.state.rooms[room.id] = { ...rt.state.rooms[room.id] }
    }
    return save(options)
  }
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro' })
  assert.equal(reply.ok, true)
  assert.equal(rt.roomOf(room.id).model, 'deepseek/v4-pro')
})

// A group pick mutates the live Session through `agent.model.select` before it persists the
// room. A later flush or guard failure must still roll the Session back to its previous route.
function roomAgentSelects(ctx) {
  const picked = []
  const agents = new Map()
  ctx.llm.resolveCallConfig = async selection => selection
  ctx.sessionController.resolveAgent = async (sessionId) => {
    let agent = agents.get(sessionId)
    if (agent === undefined) {
      agent = {
        id: sessionId,
        session: { id: sessionId },
        model: { select: selection => picked.push(`${selection.provider}/${selection.model}`) },
      }
      agents.set(sessionId, agent)
    }
    return { agent }
  }
  return picked
}

test('a group model pick whose Session flush fails after agent.model.select rolls the live Session back', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  const picked = roomAgentSelects(ctx)
  const flush = ctx.sessions.flush
  ctx.sessions.flush = async (session) => {
    if (picked.at(-1) === 'deepseek/v4-pro') throw new Error('flush failed')
    return flush(session)
  }
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })).ok, true)
  picked.length = 0
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro' })
  assert.equal(reply.ok, false)
  assert.match(reply.error.message, /flush failed/)
  assert.equal(rt.roomOf(room.id).model, 'deepseek/v4-flash')
  assert.deepEqual(picked, ['deepseek/v4-pro', 'deepseek/v4-flash'])
  picked.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(picked, [])
})

test('a failed group model rollback keeps the live group Session queued for the next sync', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  const picked = roomAgentSelects(ctx)
  const flush = ctx.sessions.flush
  let failing = false
  ctx.sessions.flush = async (session) => {
    if (failing) throw new Error('flush failed')
    return flush(session)
  }
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })).ok, true)
  picked.length = 0
  failing = true
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro' })
  assert.equal(reply.ok, false)
  assert.equal(rt.roomOf(room.id).model, 'deepseek/v4-flash')
  assert.deepEqual(picked, ['deepseek/v4-pro', 'deepseek/v4-flash'])
  failing = false
  picked.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(picked, ['deepseek/v4-flash'])
})

test('a group model pick whose post-select guard fails rolls the live Session back', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [{ id: 'v4-flash' }, { id: 'v4-pro' }]
  const picked = roomAgentSelects(ctx)
  const readOnly = rt.readOnly
  let lockedLeft = 0
  rt.readOnly = () => {
    if (lockedLeft > 0) {
      lockedLeft -= 1
      return 'The Bot team is open in another dsh.'
    }
    return readOnly()
  }
  const flush = ctx.sessions.flush
  ctx.sessions.flush = async (session) => {
    await flush(session)
    // Another dsh takes the team file while the pick is being selected: the guard after the
    // selection now refuses the group, even though the live Session was already switched.
    if (picked.at(-1) === 'deepseek/v4-pro') lockedLeft = 2
  }
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal((await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-flash' })).ok, true)
  picked.length = 0
  const reply = await rt.channelCall('room-model', { roomId: room.id, ref: 'deepseek/v4-pro' })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'bot/read-only')
  assert.equal(rt.roomOf(room.id).model, 'deepseek/v4-flash')
  assert.deepEqual(picked, ['deepseek/v4-pro', 'deepseek/v4-flash'])
  picked.length = 0
  await rt.syncRoomSessions()
  assert.deepEqual(picked, [])
})

test('update-bot compare-and-set rejects stale batch model writes during concurrent single-member edit', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)
  ctx.llm.listModels = async () => [
    { id: 'v4-flash', name: 'v4-flash' },
    { id: 'v4-pro', name: 'v4-pro' },
  ]
  ctx.llm.resolveModelInfo = async () => ({
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
  })
  rt.dropCatalog()
  // Start a single-member edit on Bot b that stalls inside applyModel after mutating live bot.model.
  let releaseApply
  const applyStarted = new Promise(resolve => {
    const origApply = rt.applyModel
    rt.applyModel = async (bot, ...rest) => {
      if (bot.id === 'b' && bot.model === 'deepseek/v4-pro') {
        resolve()
        await new Promise(done => { releaseApply = done })
      }
      return origApply(bot, ...rest)
    }
  })
  const singleEdit = rt.channelCall('update-bot', { id: 'b', model: 'deepseek/v4-pro' })
  await applyStarted
  assert.equal(rt.botOf('b').model, 'deepseek/v4-pro', 'live bot already reflects concurrent single-member edit')

  // A concurrent group batch still carrying the pre-edit snapshot (v4-flash) fails atomically with bot/conflict.
  const staleBatch = await rt.channelCall('update-bot', {
    id: 'b',
    model: 'deepseek/v4-flash',
    effort: 'high',
    withRevision: true,
    expectedModel: 'deepseek/v4-flash',
    expectedEffort: null,
  })
  assert.equal(staleBatch.ok, false)
  assert.equal(staleBatch.error.code, 'bot/conflict')
  assert.equal(rt.botOf('b').model, 'deepseek/v4-pro', 'stale batch write must not overwrite concurrent edit')

  releaseApply()
  assert.equal((await singleEdit).ok, true)
  assert.equal(rt.botOf('b').model, 'deepseek/v4-pro')
})

test('ensureGroupMemberSession awaits pending retryModel before waking an existing group member Session', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-retry-model-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let failGroupSelectOnce = true
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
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
      selectModel: async ({ sessionId, provider, model }) => {
        if (failGroupSelectOnce && sessionId === groupMemberSid && model === 'v4-pro') {
          failGroupSelectOnce = false
          throw new Error('transient group session lock')
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let groupMemberSid
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const ensuredFirst = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  groupMemberSid = ensuredFirst.id
  assert.ok(selected.includes(`${groupMemberSid}:deepseek/v4-flash`))

  // Switch Bot b's model while its group member Session transiently fails selection.
  await rt.updateBot('b', { model: 'deepseek/v4-pro' })
  assert.equal(selected.includes(`${groupMemberSid}:deepseek/v4-pro`), false, 'initial group selection failed transiently')

  // Next wake in the group must synchronously await retryModel and apply v4-pro before returning.
  const ensuredSecond = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(ensuredSecond.id, groupMemberSid)
  assert.equal(selected.includes(`${groupMemberSid}:deepseek/v4-pro`), true, `expected retried group model selection, got: ${selected.join(', ')}`)
})

test('ensureGroupMemberSession retries only the target group session and is not blocked by an unrelated private session failure', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-isolated-retry-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let dmSelectCalls = 0
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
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
      selectModel: async ({ sessionId, provider, model }) => {
        if (sessionId === 'b' && model === 'v4-pro') {
          dmSelectCalls += 1
          throw new Error('corrupt private DM session')
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const ensuredFirst = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  const groupMemberSid = ensuredFirst.id

  // Switching Bot b fails on its private DM session ('b') while succeeding on its group session.
  await assert.rejects(() => rt.updateBot('b', { model: 'deepseek/v4-pro' }), /corrupt private DM session/)
  assert.equal(selected.includes(`${groupMemberSid}:deepseek/v4-pro`), true)
  const dmAttemptsBeforeGroupWake = dmSelectCalls

  // Next group wake must succeed without re-attempting the failing private DM session.
  const ensuredSecond = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(ensuredSecond.id, groupMemberSid)
  assert.equal(dmSelectCalls, dmAttemptsBeforeGroupWake, 'group wake must not retry unrelated private session failures')
})

test('concurrent updateBot model switch supersedes an in-flight session-scoped retryModel without reverting the group session', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-retry-race-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let failProOnce = true
  let holdResolveInfo
  let resolveHeldInfo
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
      resolveModelInfo: async (_provider, model) => {
        if (holdResolveInfo && model === 'v4-pro') {
          holdResolveInfo = false
          await new Promise(resolve => { resolveHeldInfo = resolve })
        }
        return {}
      },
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
      selectModel: async ({ sessionId, provider, model }) => {
        if (failProOnce && sessionId === groupMemberSid && model === 'v4-pro') {
          failProOnce = false
          throw new Error('transient group error on v4-pro')
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let groupMemberSid
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  // Step 1: Switch Bot b to v4-pro; group session transiently fails so sessionRetry holds v4-pro.
  await rt.updateBot('b', { model: 'deepseek/v4-pro', effort: undefined })
  assert.equal(selected.filter(item => item.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // Step 2: Start a group retryModel pass that suspends mid-flight on resolveModelInfo for v4-pro.
  rt.botOf('b').effort = 'high'
  holdResolveInfo = true
  const staleRetry = rt.retryModel('b', groupMemberSid)
  while (resolveHeldInfo === undefined) await new Promise(resolve => setImmediate(resolve))

  // Step 3: Concurrently switch Bot b to v4-max; applyModel updates the group session to v4-max.
  await rt.updateBot('b', { model: 'deepseek/v4-max', effort: null })
  assert.equal(selected.filter(item => item.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)

  // Step 4: Release the stale retryModel pass; it must NOT revert groupMemberSid back to v4-pro.
  resolveHeldInfo()
  await staleRetry
  assert.equal(selected.filter(item => item.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)
})

test('session-scoped retryModel cleans up sessionRetry and stops retrying when selectModel throws session/not-found', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-retry-missing-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let failMode = 'none'
  let groupSelectAttempts = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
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
      selectModel: async ({ sessionId, model }) => {
        if (sessionId === groupMemberSid && model === 'v4-pro') {
          groupSelectAttempts += 1
          if (failMode === 'transient') throw new Error('transient group session lock')
          if (failMode === 'missing') throw Object.assign(new Error('Session not found'), { code: 'session/not-found' })
        }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  // Record a pending retry on the group member session via a transient failure.
  failMode = 'transient'
  await rt.updateBot('b', { model: 'deepseek/v4-pro' })
  assert.equal(groupSelectAttempts, 1)

  // Now the group member session is gone on disk: retryModel must catch session/not-found
  // and clear sessionRetry so subsequent retryModel calls do not keep spinning.
  failMode = 'missing'
  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2)

  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2, 'deleted group session must be cleared from sessionRetry after session/not-found')
})

test('session-scoped retryModel settles sessionRetry even when DSH emits model/selection session/event during selectModel', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-retry-event-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let failOnce = true
  let groupSelectAttempts = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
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
      selectModel: async ({ sessionId, provider, model }) => {
        if (sessionId === groupMemberSid && model === 'v4-pro') {
          groupSelectAttempts += 1
          if (failOnce) {
            failOnce = false
            throw new Error('transient group session lock')
          }
          // Mirror real DSH emitting `session/event` (`model/selection`) during selectModel.
          for (const listener of ctx.listeners.get('session/event') ?? []) {
            listener({ id: sessionId }, { type: 'model/selection', data: { provider, model } })
          }
        }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  await rt.updateBot('b', { model: 'deepseek/v4-pro' })
  assert.equal(groupSelectAttempts, 1)

  // Healing retryModel must succeed AND settle sessionRetry despite the self-emitted model/selection event.
  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2)

  // Subsequent retryModel must be a no-op because sessionRetry was settled.
  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2, 'sessionRetry must be settled after healing retryModel succeeds')
})

test('initial selectSessionModel failure when creating a new group member session records sessionRetry and heals on next wake', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-init-retry-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: {
      ...TEAM.bots,
      b: { ...TEAM.bots.b, model: 'deepseek/v4-pro' },
    },
  }))
  const ctx = fakeContext()
  let sessions = 0
  let failFirstMemberSelect = true
  const applied = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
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
      selectModel: async ({ sessionId, provider, model }) => {
        if (failFirstMemberSelect && model === 'v4-pro') {
          failFirstMemberSelect = false
          throw new Error('transient lock during initial group member session create')
        }
        applied.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })

  // First wake creates member b's group session, but initial selectSessionModel transiently fails.
  const first = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(applied.includes(`${first.id}:deepseek/v4-pro`), false)

  // Next wake must retry and apply deepseek/v4-pro to the persisted group session.
  const second = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(second.id, first.id)
  assert.equal(applied.includes(`${first.id}:deepseek/v4-pro`), true, 'next wake must heal initial group session model failure via sessionRetry')
})

test('fresh group-member part whose selectSessionModel transiently fails records sessionRetry and heals on next wake', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-part-retry-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: {
      ...TEAM.bots,
      b: { ...TEAM.bots.b, model: 'deepseek/v4-pro', appliedModel: 'deepseek/v4-pro' },
    },
  }))
  const ctx = fakeContext()
  let sessions = 0
  let failFreshPartOnce = false
  const applied = []
  const makeFakeAgent = sessionId => ({
    id: sessionId,
    status: 'idle',
    inbox: { nextStep: [], nextTurn: [] },
    session: {
      id: sessionId,
      snapshotEvents: () => [],
      deriveMessages: () => [],
      requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4-pro' } }),
    },
    whenIdle: async () => {},
    runMaintenance: fn => fn(new AbortController().signal),
    abort() {},
    send() {},
    steer() {},
    followup() {},
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: makeFakeAgent(sessionId) }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (failFreshPartOnce && model === 'v4-pro') {
          failFreshPartOnce = false
          throw new Error('transient lock during fresh group part selectModel')
        }
        applied.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })

  const initial = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(applied.includes(`${initial.id}:deepseek/v4-pro`), true)

  // Rotate the group member to a fresh part while the fresh part's selectModel fails once.
  failFreshPartOnce = true
  await rt.recoverNewPart('b', initial.id, { manual: true, clean: true })
  const freshId = room.sessions.b
  assert.notEqual(freshId, initial.id, 'part rotation must commit a fresh group member session')
  assert.equal(applied.includes(`${freshId}:deepseek/v4-pro`), false, 'initial selectModel on fresh part failed')

  // Next group wake must automatically heal freshId via sessionRetry.
  const woken = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(woken.id, freshId)
  assert.equal(applied.includes(`${freshId}:deepseek/v4-pro`), true, 'next wake must heal failed fresh-part selectModel via sessionRetry')
})

test('session-scoped retryModel waits for an overlapping applyModel pass to update the group session instead of returning early on stale model', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-retry-apply-barrier-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let failGroupProOnce = true
  let holdRetryResolveInfo = false
  let releaseRetryResolveInfo
  let holdDmSelect = false
  let dmSelectEntered
  let releaseDmSelect
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
      resolveModelInfo: async (_provider, model) => {
        if (holdRetryResolveInfo && model === 'v4-pro') {
          holdRetryResolveInfo = false
          await new Promise(resolve => { releaseRetryResolveInfo = resolve })
        }
        return {}
      },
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
      selectModel: async ({ sessionId, provider, model }) => {
        if (failGroupProOnce && sessionId === groupMemberSid && model === 'v4-pro') {
          failGroupProOnce = false
          throw new Error('transient group lock on v4-pro')
        }
        if (holdDmSelect && sessionId === 'b') {
          holdDmSelect = false
          dmSelectEntered?.()
          await new Promise(resolve => { releaseDmSelect = resolve })
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  // (a) Group session fails transiently on v4-pro so sessionRetry holds a pending retry.
  await rt.updateBot('b', { model: 'deepseek/v4-pro', effort: undefined })
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // Start session-scoped retryModel('b', groupMemberSid) and pause it mid-flight on resolveModelInfo
  // (after capturing expectedWriteGen, before selectSessionModel).
  rt.botOf('b').effort = 'high'
  holdRetryResolveInfo = true
  let retryResolved = false
  const retryP = rt.retryModel('b', groupMemberSid).then(() => { retryResolved = true })
  while (releaseRetryResolveInfo === undefined) await new Promise(resolve => setImmediate(resolve))

  // Concurrently run Bot-wide applyModel (e.g. from updateBot or turn/start retryModel('b'))
  // which advances writeGeneration(groupMemberSid) up front and blocks on slow DM session 'b'.
  holdDmSelect = true
  const dmEnteredP = new Promise(resolve => { dmSelectEntered = resolve })
  const applyP = rt.applyModel(rt.botOf('b'), { force: true })
  await dmEnteredP

  // Resume retryModel while applyModel is still stuck on slow DM 'b' (groupMemberSid still on v4-flash!).
  releaseRetryResolveInfo()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)
  assert.equal(retryResolved, false, 'retryModel barrier must NOT resolve early while applyModel has not yet switched groupMemberSid')

  // Release slow DM 'b' -> applyModel updates groupMemberSid to v4-pro -> retryModel resolves after!
  releaseDmSelect()
  await Promise.all([applyP, retryP])
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-pro`)

  // (b) Even when sessionRetry is empty, a concurrent updateBot/applyModel pass stuck on slow DM 'b'
  //     must still make retryModel('b', groupMemberSid) wait until groupMemberSid switches to v4-max.
  holdDmSelect = true
  releaseDmSelect = undefined
  const dmEntered2P = new Promise(resolve => { dmSelectEntered = resolve })
  const updateP = rt.updateBot('b', { model: 'deepseek/v4-max' })
  await dmEntered2P

  let barrier2Resolved = false
  const barrier2P = rt.retryModel('b', groupMemberSid).then(() => { barrier2Resolved = true })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-pro`)
  assert.equal(barrier2Resolved, false, 'retryModel barrier must wait for in-flight updateBot/applyModel to update groupMemberSid')

  releaseDmSelect()
  await Promise.all([updateP, barrier2P])
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)
})

test('editBot arms retryModel and clears failover before awaiting save or post-save hooks so concurrent group retries never run on stale model', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-editbot-retry-gap-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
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
      selectModel: async ({ sessionId, provider, model }) => {
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  const clearedFailover = []
  rt.clearSessionQuotaFailover = sessionId => clearedFailover.push(sessionId)

  // (a) Pause editBot right inside await rt.save() (AFTER mutating bot.model, BEFORE applyModel):
  //     concurrent retryModel('b', groupMemberSid) must see the armed retry and switch immediately!
  const origSave = rt.save.bind(rt)
  let savePaused = false
  const saveEntered = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  rt.save = async (...args) => {
    if (!savePaused) {
      savePaused = true
      saveEntered.resolve()
      await releaseSave.promise
    }
    return origSave(...args)
  }

  const updateP = rt.updateBot('b', { model: 'deepseek/v4-pro' })
  await saveEntered.promise
  assert.ok(clearedFailover.includes(groupMemberSid), 'clearSessionQuotaFailover must run before awaiting save')

  await rt.retryModel('b', groupMemberSid)
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-pro`,
    'concurrent retryModel during editBot save await must switch groupMemberSid to v4-pro immediately',
  )

  releaseSave.resolve()
  await updateP

  // (b) If a post-save hook (permissionRestarts) throws AFTER rt.save() committed bot.model = v4-max
  //     and BEFORE applyModel() runs, retryModel('b', groupMemberSid) must still apply v4-max!
  clearedFailover.length = 0
  const permFail = Promise.withResolvers()
  rt.prepareBotPermission = async () => ({
    refresh: async () => {},
    apply: () => permFail.promise,
    dispose: () => {},
  })
  const origSaveAfter = rt.save.bind(rt)
  rt.save = async (...args) => {
    const res = await origSaveAfter(...args)
    permFail.reject(new Error('simulated post-save permission restart failure'))
    return res
  }
  await assert.rejects(
    () => rt.updateBot('b', { permission: 'full', model: 'deepseek/v4-max' }),
    /simulated post-save permission restart failure/,
  )
  assert.ok(clearedFailover.includes(groupMemberSid), 'clearSessionQuotaFailover must run before post-save hooks')
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-pro`)

  await rt.retryModel('b', groupMemberSid)
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-max`,
    'retryModel after a failed post-save editBot hook must still switch groupMemberSid to v4-max',
  )
})

test('rapid consecutive model switches (A -> B -> C) prevent an earlier in-flight applyModel pass from clearing sessionRetry or reverting group sessions to B', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-apply-epoch-abc-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let pauseDmPro = false
  const dmProEntered = Promise.withResolvers()
  const releaseDmPro = Promise.withResolvers()
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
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
      selectModel: async ({ sessionId, provider, model }) => {
        if (pauseDmPro && sessionId === 'b' && model === 'v4-pro') {
          pauseDmPro = false
          dmProEntered.resolve()
          await releaseDmPro.promise
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // 1) Start switching Bot b from A (v4-flash) -> B (v4-pro), pausing Pass 1 on DM session 'b'
  //    before Pass 1 reaches groupMemberSid.
  pauseDmPro = true
  const updateB = rt.updateBot('b', { model: 'deepseek/v4-pro' })
  await dmProEntered.promise

  // 2) Before Pass 1 finishes, switch Bot b again from B (v4-pro) -> C (v4-max), pausing Pass 2
  //    inside rt.save() (AFTER roster.js armed sessionRetry for C, BEFORE Pass 2 calls applyModel).
  const origSave = rt.save.bind(rt)
  let pauseSaveMax = true
  const saveMaxEntered = Promise.withResolvers()
  const releaseSaveMax = Promise.withResolvers()
  rt.save = async (...args) => {
    if (pauseSaveMax && rt.botOf('b')?.model === 'deepseek/v4-max') {
      pauseSaveMax = false
      saveMaxEntered.resolve()
      await releaseSaveMax.promise
    }
    return origSave(...args)
  }
  const updateC = rt.updateBot('b', { model: 'deepseek/v4-max' })
  await saveMaxEntered.promise

  // 3) Release Pass 1 (v4-pro): Pass 1 MUST see bot.model !== startModel, skip writing stale v4-pro
  //    to groupMemberSid, preserve C's sessionRetry barrier, and NOT overwrite bot.appliedModel to v4-pro!
  releaseDmPro.resolve()
  await updateB
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).includes(`${groupMemberSid}:deepseek/v4-pro`),
    false,
    'superseded Pass 1 must NOT write stale v4-pro to groupMemberSid',
  )
  assert.notEqual(rt.botOf('b').appliedModel, 'deepseek/v4-pro', 'superseded Pass 1 must NOT overwrite bot.appliedModel with stale v4-pro')

  // 4) While Pass 2 is STILL paused in rt.save(), concurrent retryModel('b', groupMemberSid) must
  //    still see C's sessionRetry barrier intact and switch groupMemberSid to v4-max immediately!
  await rt.retryModel('b', groupMemberSid)
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-max`,
    'group retryModel must see C barrier preserved and switch to v4-max',
  )

  // 5) Release Pass 2 -> final state stays cleanly on v4-max.
  releaseSaveMax.resolve()
  await updateC
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)
  assert.equal(rt.botOf('b').appliedModel, 'deepseek/v4-max')
})

test('retryModel re-loops and applies the model when sessionRetry record is replaced for the same model/effort before applyModel starts', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-retry-record-replace-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let rt
  let replaceRetryOnce = false
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => {
        if (replaceRetryOnce) {
          replaceRetryOnce = false
          // Replace the sessionRetry record object with a new record for the exact same
          // (model, effort) without advancing writeGeneration or entering inFlightApplyModels.
          rt.noteSessionModelRetry('b', groupMemberSid, true)
        }
        return [
          { id: 'v4-flash', name: 'v4-flash' },
          { id: 'v4-pro', name: 'v4-pro' },
        ]
      },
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
      selectModel: async ({ sessionId, provider, model }) => {
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // Mutate bot.model to v4-pro and arm sessionRetry (simulating editBot before applyModel starts).
  rt.botOf('b').model = 'deepseek/v4-pro'
  rt.noteSessionModelRetry('b', groupMemberSid, false)
  rt.dropCatalog()
  replaceRetryOnce = true

  await rt.retryModel('b', groupMemberSid)
  assert.equal(replaceRetryOnce, false, 'test hook must have replaced sessionRetry record during desiredModel')
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-pro`,
    'retryModel must re-loop and apply v4-pro when sessionRetry record identity is replaced for the same model/effort',
  )
})

test('superseded retryModel whose guard flips false during selectOnAgent skips agent.model.select, fallback selectModel, and state overwrite', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-select-on-agent-guard-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let rt
  const agentSelectCalls = []
  const controllerSelectCalls = []
  let currentGroupSelection = { provider: 'deepseek', model: 'v4-flash' }
  const pauseProResolve = Promise.withResolvers()
  const releaseProResolve = Promise.withResolvers()
  let pausedOnce = false

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
      resolveCallConfig: async (sel) => {
        if (!pausedOnce && sel.model === 'v4-pro') {
          pausedOnce = true
          pauseProResolve.resolve()
          await releaseProResolve.promise
        }
        return sel
      },
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: { id: sessionId },
          followup() {},
          model: {
            current: () => (sessionId === groupMemberSid ? currentGroupSelection : undefined),
            select: (sel) => {
              agentSelectCalls.push(`${sessionId}:${sel.provider}/${sel.model}`)
              if (sessionId === groupMemberSid) currentGroupSelection = { ...sel }
            },
          },
        },
      }),
      selectModel: async ({ sessionId, provider, model }) => {
        controllerSelectCalls.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  agentSelectCalls.length = 0
  controllerSelectCalls.length = 0

  // Start retryModel targeting v4-pro; pause inside selectOnAgent's await resolveCallConfig.
  rt.botOf('b').model = 'deepseek/v4-pro'
  rt.noteSessionModelRetry('b', groupMemberSid, true)
  const retryP = rt.retryModel('b', groupMemberSid)
  await pauseProResolve.promise

  // While selectOnAgent is awaiting resolveCallConfig for v4-pro, supersede bot.model to v4-max.
  rt.botOf('b').model = 'deepseek/v4-max'
  rt.noteSessionModelRetry('b', groupMemberSid, true)
  releaseProResolve.resolve()
  await retryP

  assert.equal(
    agentSelectCalls.includes(`${groupMemberSid}:deepseek/v4-pro`),
    false,
    'superseded selectOnAgent must NOT call agent.model.select with stale v4-pro',
  )
  assert.deepEqual(
    controllerSelectCalls,
    [],
    'superseded selectOnAgent must return { superseded: true } instead of falling back to sessionController.selectModel',
  )
  assert.equal(
    agentSelectCalls.at(-1),
    `${groupMemberSid}:deepseek/v4-max`,
    'retryModel must re-loop and apply the newer v4-max selection',
  )
  assert.equal(rt.state.sessionModelSelections?.[groupMemberSid]?.resolved?.model, 'v4-max')
})

test('explicit text-only group pick succeeds cleanly when current shared provider catalog fails, without partial disk saves on refusal', async (t) => {
  const { rt, ctx, home, selected, stop } = await start()
  t.after(stop)
  let deepseekDown = false
  let otherHasVision = false
  let refuseOtherText = false
  const sessionModels = new Map()
  ctx.llm.listProviders = () => [{ id: 'deepseek' }, { id: 'other' }]
  ctx.llm.listModels = async (provider) => {
    if (provider === 'deepseek') {
      if (deepseekDown) throw new Error('deepseek catalog unavailable')
      return [{ id: 'v4-flash', name: 'v4-flash', inputModalities: ['text', 'image'] }]
    }
    return otherHasVision
      ? [
          { id: 'text-only', name: 'Text Only', inputModalities: ['text'] },
          { id: 'vision', name: 'Vision', inputModalities: ['text', 'image'] },
        ]
      : [{ id: 'text-only', name: 'Text Only', inputModalities: ['text'] }]
  }
  ctx.llm.resolveModelInfo = async (_provider, model) => (
    model === 'text-only' ? { inputModalities: ['text'] } : { inputModalities: ['text', 'image'] }
  )
  const origSelect = ctx.sessionController.selectModel
  ctx.sessionController.selectModel = async (sel) => {
    if (refuseOtherText && sel.provider === 'other' && sel.model === 'text-only') {
      throw Object.assign(new Error('Refused by session'), { code: 'session/model-unavailable' })
    }
    sessionModels.set(sel.sessionId, { provider: sel.provider, model: sel.model })
    return origSelect(sel)
  }
  ctx.sessionController.resolveAgent = async (sessionId) => ({
    agent: {
      id: sessionId,
      session: {
        id: sessionId,
        requestHeader: () => {
          const cur = sessionModels.get(sessionId)
          return cur ? { config: cur } : undefined
        },
      },
      followup() {},
    },
  })

  // Both members (a, b) and the group Session start on shared provider 'deepseek'.
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.equal(sessionModels.get(room.id)?.provider, 'deepseek')

  // Provider 'deepseek' stops listing models.
  deepseekDown = true
  rt.dropCatalog()
  selected.length = 0

  // 1. Background sync still defers while the room Session is already aligned to the failed shared provider.
  await rt.syncRoomSessions()
  assert.deepEqual(selected, [], 'background sync must still defer on failed shared provider')
  assert.equal(rt.roomOf(room.id).model, undefined)

  // 2. If an explicit text-only pick is refused by DSH, neither live room nor saved state.json changes.
  refuseOtherText = true
  const savedBeforeRefusal = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const refused = await rt.channelCall('room-model', { roomId: room.id, ref: 'other/text-only' })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.message, 'Refused by session')
  assert.equal(rt.roomOf(room.id).model, undefined, 'live room.model must stay unchanged on refused pick')
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[room.id].model,
    savedBeforeRefusal.rooms[room.id].model,
    'state.json must not persist room.model when explicit pick fails',
  )
  refuseOtherText = false

  // 3. With no healthy image-capable route, an explicit healthy text-only pick switches to other/text-only cleanly.
  selected.length = 0
  const okTextOnly = await rt.channelCall('room-model', { roomId: room.id, ref: 'other/text-only' })
  assert.equal(okTextOnly.ok, true, JSON.stringify(okTextOnly))
  assert.equal(okTextOnly.value.ref, 'other/text-only')
  assert.equal(rt.roomOf(room.id).model, 'other/text-only')
  assert.deepEqual(selected, [`${room.id}:other/text-only`])
  const savedAfterTextOnly = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(savedAfterTextOnly.rooms[room.id].model, 'other/text-only')
  assert.deepEqual(savedAfterTextOnly.sessionModelSelections[room.id]?.resolved, { provider: 'other', model: 'text-only' })

  // 4. When another healthy image-capable model exists (other/vision) while deepseek is still down and the
  //    room Session is on deepseek, picking other/text-only validates other/text-only, applies other/vision
  //    to preserve group image uploads, and saves other/text-only cleanly on disk.
  sessionModels.set(room.id, { provider: 'deepseek', model: 'v4-flash' })
  otherHasVision = true
  rt.dropCatalog()
  selected.length = 0
  const okWithVision = await rt.channelCall('room-model', { roomId: room.id, ref: 'other/text-only' })
  assert.equal(okWithVision.ok, true, JSON.stringify(okWithVision))
  assert.equal(rt.roomOf(room.id).model, 'other/text-only')
  assert.deepEqual(selected, [`${room.id}:other/text-only`, `${room.id}:other/vision`])
  const savedAfterVision = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(savedAfterVision.rooms[room.id].model, 'other/text-only')
  assert.deepEqual(savedAfterVision.sessionModelSelections[room.id]?.resolved, { provider: 'other', model: 'vision' })
})

test('readCatalog pre-fetches reasoning efforts for room.model even when no Bot uses it, and read-only resolveCallConfig validates text-only room picks without mutating live Session twice', async (t) => {
  const { rt, ctx, stop } = await start()
  t.after(stop)

  const agentSelects = []
  const resolveCalls = []
  let refuseTextOnlyConfig = false
  const agents = new Map()
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      let current = { provider: 'visionp', model: 'vision-chat' }
      agents.set(id, {
        id,
        session: { id, requestHeader: () => ({ config: current }) },
        model: {
          current: () => current,
          select: (sel) => {
            agentSelects.push(`${id}:${sel.provider}/${sel.model}`)
            current = { ...sel }
          },
        },
        followup() {},
      })
    }
    return agents.get(id)
  }

  ctx.agents = { get: id => ensureAgent(id) }
  ctx.sessions = { flush: async () => true }
  ctx.sessionController.resolveAgent = async (sessionId) => ({ agent: ensureAgent(sessionId) })
  ctx.llm.listProviders = () => [
    { id: 'visionp', name: 'Vision Provider' },
    { id: 'textp', name: 'Text Provider' },
  ]
  ctx.llm.listModels = async (provider) => {
    if (provider === 'visionp') return [{ id: 'vision-chat', name: 'Vision Chat', inputModalities: ['text', 'image'] }]
    return [{ id: 'reasoner', name: 'Reasoner', inputModalities: ['text'] }]
  }
  ctx.llm.resolveModelInfo = async (provider, model) => {
    if (provider === 'textp' && model === 'reasoner') {
      return {
        id: 'reasoner',
        inputModalities: ['text'],
        reasoning: {
          defaultEffort: 'medium',
          efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
        },
      }
    }
    return { id: 'vision-chat', inputModalities: ['text', 'image'] }
  }
  ctx.llm.resolveCallConfig = async (sel) => {
    resolveCalls.push(`${sel.provider}/${sel.model}${sel.reasoningEffort ? `:${sel.reasoningEffort}` : ''}`)
    if (refuseTextOnlyConfig && sel.provider === 'textp' && sel.model === 'reasoner') {
      throw Object.assign(new Error('Text model refused by config'), { code: 'session/model-unavailable' })
    }
    return {}
  }

  // Create a group whose members run on visionp/vision-chat (no Bot uses textp/reasoner).
  rt.state.bots.a.model = 'visionp/vision-chat'
  rt.state.bots.b.model = 'visionp/vision-chat'
  const room = await rt.createRoom({ name: 'Team', members: ['a', 'b'] })

  // 1. When resolveCallConfig rejects the text-only pick, agent.model.select is NEVER called.
  agentSelects.length = 0
  resolveCalls.length = 0
  refuseTextOnlyConfig = true
  const rejected = await rt.channelCall('room-model', { roomId: room.id, ref: 'textp/reasoner', effort: 'high' })
  assert.equal(rejected.ok, false)
  assert.deepEqual(agentSelects, [], 'refused text-only pick must not mutate live group Session')

  // 2. When resolveCallConfig accepts the text-only pick, live group Session is mutated ONLY ONCE
  //    (directly to image-capable visionp/vision-chat, never first to textp/reasoner).
  refuseTextOnlyConfig = false
  agentSelects.length = 0
  resolveCalls.length = 0
  const accepted = await rt.channelCall('room-model', { roomId: room.id, ref: 'textp/reasoner', effort: 'high' })
  assert.equal(accepted.ok, true, JSON.stringify(accepted))
  assert.ok(resolveCalls.includes('textp/reasoner:high'), 'text-only pick and effort must be validated via resolveCallConfig')
  assert.deepEqual(agentSelects, [`${room.id}:visionp/vision-chat`], 'live group Session must be mutated strictly once for the final image-capable route')
  assert.equal(rt.roomOf(room.id).model, 'textp/reasoner')
  assert.equal(rt.roomOf(room.id).effort, 'high')

  // 3. readCatalog() pre-fetches reasoning efforts for room.model ('textp/reasoner') even though no Bot uses it.
  rt.dropCatalog()
  const entries = await rt.catalog({ fresh: true })
  const roomModelEntry = entries.find(e => e.ref === 'textp/reasoner')
  assert.ok(roomModelEntry?.reasoning?.efforts?.some(e => e.id === 'high'), 'readCatalog must pre-fetch reasoning efforts for room.model')
})
