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
