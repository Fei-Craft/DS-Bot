import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/permissions.js'

const PRESETS = { 'workspace-write': {}, 'danger-full-access': {} }
const SESSION_ONLY = ['auto']

function runtime({ presets = true, auto = false, fail = false, hold = false, more = [] } = {}) {
  const writes = []
  const releases = []
  const bots = {}
  const adoptListeners = new Set()
  const control = { fail }
  const names = [...Object.keys(PRESETS), ...more]
  const service = {
    catalog: () => ({ options: [...names, ...(auto ? SESSION_ONLY : [])].map(value => ({ value, name: value })), defaultOptions: [], defaultPreset: 'workspace-write' }),
    resolve: (name) => { if (!names.includes(name) && !(auto && SESSION_ONLY.includes(name))) throw new Error(`permission: unknown preset "${name}"`); return PRESETS[name] },
    // `fail` is true, a predicate on the Session, or a Session name.
    set: (session, name) => { if (control.fail === true || (typeof control.fail === 'function' && control.fail(session)) || control.fail === session) throw new Error('permission: rejected'); writes.push(`${session}=${name}`) },
  }
  const ctx = { get: name => (presets && name === 'permissionPresets' ? service : undefined) }
  const rt = {
    ctx,
    chatOf: id => `${id}-chat`,
    groupSessionsOf: id => [`${id}-group`],
    groupOwners: new Map(),
    roomOf: () => undefined,
    botOf: id => bots[id],
    onAdopted: (listener) => { adoptListeners.add(listener); return () => adoptListeners.delete(listener) },
    resolveAgent: sessionId => (hold ? new Promise((resolve, reject) => releases.push({ sessionId, resolve, reject })) : Promise.resolve({ session: sessionId })),
    warn() {},
  }
  install(rt)
  const fireAdopted = () => { for (const listener of adoptListeners) listener() }
  // With `hold`, every Session's agent resolves only when its index here is settled,
  // so an earlier request can be made to apply after a later one.
  const settle = async (index) => {
    const [{ sessionId, resolve }] = releases.splice(index, 1)
    resolve({ session: sessionId })
    await new Promise(done => setImmediate(done))
  }
  const drop = async (index) => {
    const [{ reject }] = releases.splice(index, 1)
    reject(new Error('permission: session went away'))
    await new Promise(done => setImmediate(done))
  }
  // Settles the newest release of one Session, so a test can choose which request writes.
  const settleAt = async (sessionId) => {
    const at = releases.findLastIndex(release => release.sessionId === sessionId)
    assert.notEqual(at, -1, `no pending resolve for ${sessionId}`)
    const [{ resolve }] = releases.splice(at, 1)
    resolve({ session: sessionId })
    await new Promise(done => setImmediate(done))
  }
  return { rt, writes, releases, bots, settle, settleAt, drop, control, fireAdopted }
}

test('a Bot\'s preset is set on its chat and its group Sessions', async () => {
  const { rt, writes } = runtime()
  const bot = { id: 'b1', name: 'Ada' }
  await rt.setPermission(bot, 'danger-full-access')
  assert.equal(bot.permission, 'danger-full-access')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-group=danger-full-access'])
})

test('a fresh Session gets the Bot\'s preset, and a Bot without one keeps the default', async () => {
  const { rt, writes } = runtime()
  await rt.applyPermission({ id: 'b1' }, 'fresh')
  await rt.applyPermission({ id: 'b1', permission: 'workspace-write' }, 'fresh')
  assert.deepEqual(writes, ['fresh=workspace-write'])
})

test('an unknown preset is refused and the Bot keeps its own', async () => {
  const { rt, writes } = runtime()
  const bot = { id: 'b1', permission: 'workspace-write' }
  await assert.rejects(rt.setPermission(bot, 'everything'), /unknown preset/)
  assert.equal(bot.permission, 'workspace-write')
  assert.deepEqual(writes, [])
})

test('the catalog lists the presets DSH offers, or nothing without the presets service', () => {
  assert.deepEqual(runtime().rt.permissionCatalog(), { options: [{ value: 'workspace-write', name: 'workspace-write' }, { value: 'danger-full-access', name: 'danger-full-access' }], defaultPreset: 'workspace-write' })
  assert.equal(runtime({ presets: false }).rt.permissionCatalog(), undefined)
})

test('Auto review is not offered or kept as a Bot\'s preset', async () => {
  const { rt, writes } = runtime({ auto: true })
  assert.deepEqual(rt.permissionCatalog().options.map(option => option.value), ['workspace-write', 'danger-full-access'])
  const bot = { id: 'b1' }
  await assert.rejects(rt.setPermission(bot, 'auto'), /one Session only/)
  assert.equal(bot.permission, undefined)
  assert.deepEqual(writes, [])
})

test('a preset the Bot\'s own chat refuses is not kept', async () => {
  const { rt } = runtime({ fail: true })
  const bot = { id: 'b1', permission: 'workspace-write' }
  await assert.rejects(rt.setPermission(bot, 'danger-full-access'), /rejected/)
  assert.equal(bot.permission, 'workspace-write')
})

test('the last preset asked for wins when two Bot changes overlap', async () => {
  const { rt, writes, releases, settle } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada' }
  const first = rt.setPermission(bot, 'workspace-write')
  const second = rt.setPermission(bot, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(1) // the later request applies to the chat, then to the group Session
  await settle(1)
  while (releases.length) await settle(0) // the earlier request writes nothing more
  await first
  await second
  assert.equal(bot.permission, 'danger-full-access')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-group=danger-full-access'])
})

test('a failed change does not roll back a newer one that already applied', async () => {
  const { rt, releases, settle, drop } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada', permission: 'workspace-write' }
  // Two windows ask for the same preset; the newer applies everywhere first.
  const first = rt.setPermission(bot, 'danger-full-access')
  const second = rt.setPermission(bot, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(1) // the newer request applies to the chat, then to the group Session
  await settle(1)
  await second
  const refused = assert.rejects(first, /went away/)
  await drop(0) // the older request's apply resolves only now, and fails
  await refused
  assert.equal(bot.permission, 'danger-full-access')
})

test('a failed change rolls back to the last applied preset, not to a failed request', async () => {
  const { rt, releases, settle, drop, control } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada', permission: 'workspace-write' }
  const first = rt.setPermission(bot, 'danger-full-access')
  const second = rt.setPermission(bot, 'danger-full-access')
  const firstFails = assert.rejects(first, /went away/)
  await drop(0) // the superseded request fails and leaves the field to the newer one
  await firstFails
  control.fail = true
  const secondFails = assert.rejects(second, /rejected/)
  while (releases.length) await settle(0) // the newest one fails too and rolls back
  await secondFails
  assert.equal(bot.permission, 'workspace-write')
})

test('a superseded change leaves no Session on a preset that lost', async () => {
  const { rt, writes, releases, settle, control } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada' }
  const first = rt.setPermission(bot, 'workspace-write')
  await settle(0) // the older request sets the chat, then waits on the group Session
  const second = rt.setPermission(bot, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(0) // the older request's group apply resolves: a newer one owns it now
  control.fail = true
  const refused = assert.rejects(second, /rejected/)
  await settle(0) // the newer request's chat apply fails and rolls the field back
  control.fail = false
  while (releases.length) await settle(0) // the rollback puts the restored preset back
  await refused
  await first
  assert.equal(bot.permission, 'workspace-write')
  assert.deepEqual(writes, ['b1-chat=workspace-write', 'b1-chat=workspace-write', 'b1-group=workspace-write'])
})

test('the last preset asked for wins when two group changes overlap', async () => {
  const { rt, writes, releases, bots, settle } = runtime({ hold: true })
  bots.b1 = { id: 'b1', name: 'Ada' }
  bots.b2 = { id: 'b2', name: 'Ben' }
  const room = { name: 'Ops', sessions: { b1: 's1', b2: 's2' } }
  const first = rt.setRoomPermission(room, 'workspace-write')
  const second = rt.setRoomPermission(room, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(1) // the later request reaches s1, then s2, before the earlier one does
  await settle(1)
  await settle(0) // the superseded request stops before writing or resolving the next member
  await first
  await second
  assert.equal(room.permission, 'danger-full-access')
  assert.deepEqual(writes, ['s1=danger-full-access', 's2=danger-full-access'])
  assert.equal(releases.length, 0)
})

test('a change that fails on one active task puts the sessions already changed back', async () => {
  // The Bot had no preset of its own: the chat takes the wider one, then the active task
  // refuses it. Rolling the field back alone would leave the chat wide while the user is
  // told the Bot is strict again.
  const { rt, writes, releases, settle, control } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  const change = rt.setPermission(bot, 'danger-full-access')
  const refused = assert.rejects(change, /rejected/)
  await settle(0) // the chat takes the wider preset
  control.fail = session => session === 'b1-task'
  await settle(0) // the active task refuses it, so the change rolls back
  control.fail = false
  while (releases.length) await settle(0) // the chat, that task and the group go back
  await refused
  assert.equal(bot.permission, undefined)
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-chat=workspace-write', 'b1-task=workspace-write', 'b1-group=workspace-write'])
})

test('a rollback that is still applying does not write over a newer, stricter request', async () => {
  // The older request widens the Bot and fails on an active task. Its rollback waits on
  // the chat's agent; a newer, stricter request applies to that chat meanwhile. The
  // rollback's write must not land on it: the Bot and that Session would disagree.
  const { rt, writes, releases, settle, settleAt, control } = runtime({ hold: true, more: ['read-only'] })
  const bot = { id: 'b1', name: 'Ada', permission: 'workspace-write', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  const first = rt.setPermission(bot, 'danger-full-access')
  const firstFails = assert.rejects(first, /rejected/)
  await settle(0) // the chat takes the wider preset
  control.fail = 'b1-task'
  await settle(0) // the active task refuses it, so the rollback starts
  assert.deepEqual(releases.map(release => release.sessionId), ['b1-chat'])
  control.fail = false
  const second = rt.setPermission(bot, 'read-only')
  await settleAt('b1-chat') // the newer request takes the chat
  await settleAt('b1-task') // and the active task
  await settleAt('b1-group')
  await second
  await settleAt('b1-chat') // the older rollback's first write resolves only now
  await firstFails
  assert.equal(bot.permission, 'read-only')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-chat=read-only', 'b1-task=read-only', 'b1-group=read-only'])
})

test('a Bot\'s preset reaches a group task Session whose room asked for a preset before', async () => {
  // The room once had a permission request, later cleared: roomRequests keeps a
  // marker while room.permission is gone. A task Session not in the snapshot would
  // read the marker as a newer room request and never get the Bot's new preset.
  const { rt, writes, bots } = runtime()
  const room = { id: 'r1', name: 'Ops', sessions: {} }
  bots.b1 = { id: 'b1', name: 'Ada', tasks: [{ id: 't1', sessionId: 'b1-task', roomId: 'r1', status: 'running' }] }
  rt.roomOf = id => id === 'r1' ? room : undefined
  rt.taskOwners = new Map([['b1-task', { botId: 'b1', taskId: 't1', roomId: 'r1' }]])
  await rt.setRoomPermission(room, 'workspace-write')
  await rt.setRoomPermission(room, null)
  writes.length = 0
  await rt.setPermission(bots.b1, 'danger-full-access')
  assert.equal(bots.b1.permission, 'danger-full-access')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-group=danger-full-access', 'b1-task=danger-full-access'])
})

test('a stricter preset reaches active background tasks too', async () => {
  // Active background tasks must not keep the old, wider preset after the user was told
  // the Bot was made stricter.
  const { rt, writes } = runtime()
  const bot = { id: 'b1', name: 'Ada', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  await rt.setPermission(bot, 'workspace-write')
  assert.equal(bot.permission, 'workspace-write')
  assert.deepEqual(writes, ['b1-chat=workspace-write', 'b1-task=workspace-write', 'b1-group=workspace-write'])
})

test('prepareBotPermission tracks newly staged sessions and updates the live Bot object across store reload (#2561)', async () => {
  const { rt, writes, bots, releases, settle } = runtime({ hold: true })
  const oldBot = { id: 'b1', name: 'Ada', permission: 'workspace-write', tasks: [] }
  bots.b1 = oldBot

  const prepared = await rt.prepareBotPermission(oldBot, 'danger-full-access')
  const refreshing = prepared.refresh()
  assert.equal(releases.length, 1)

  // Simulate store.adopt() replacing bots.b1 with a fresh object that has an active task,
  // and a fresh part calling applyPermission(liveBot, 'b1-fresh') while prepare is in flight.
  const newBot = { id: 'b1', name: 'Ada', permission: 'workspace-write', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  bots.b1 = newBot
  const applyingFresh = rt.applyPermission(newBot, 'b1-fresh')

  while (releases.length) await settle(0)
  await refreshing
  await applyingFresh

  // First apply() detects the newly staged & task sessions, refresh() prepares them, second apply() commits.
  assert.equal(prepared.apply(), undefined)
  const refreshing2 = prepared.refresh()
  while (releases.length) await settle(0)
  await refreshing2
  const restarts = prepared.apply()
  assert.ok(restarts !== undefined)
  await restarts
  prepared.dispose()

  assert.equal(newBot.permission, 'danger-full-access')
  assert.equal(oldBot.permission, 'workspace-write', 'stale pre-reload Bot instance must not absorb the write')
  assert.ok(writes.includes('b1-chat=danger-full-access'))
  assert.ok(writes.includes('b1-group=danger-full-access'))
  assert.ok(writes.includes('b1-task=danger-full-access'))
  assert.ok(writes.includes('b1-fresh=danger-full-access'))
})

test('overlapping setRoomPermission calls supersede cleanly when store replaces the room object (#2561)', async () => {
  const { rt, writes, bots, releases, settle } = runtime({ hold: true })
  bots.b1 = { id: 'b1', name: 'Ada' }
  bots.b2 = { id: 'b2', name: 'Ben' }
  let liveRoom = { id: 'r1', name: 'Ops', sessions: { b1: 's1', b2: 's2' } }
  rt.roomOf = id => (id === 'r1' ? liveRoom : undefined)

  const first = rt.setRoomPermission(liveRoom, 'workspace-write')
  assert.equal(releases.length, 1)
  // Simulate store.adopt() replacing the room instance before a newer change arrives.
  liveRoom = { id: 'r1', name: 'Ops', permission: 'workspace-write', sessions: { b1: 's1', b2: 's2' } }
  const second = rt.setRoomPermission(liveRoom, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(1) // newer request applies s1, then s2
  await settle(1)
  await settle(0) // older request must see it was superseded via room.id and write nothing
  await first
  await second

  assert.equal(liveRoom.permission, 'danger-full-access')
  assert.deepEqual(writes, ['s1=danger-full-access', 's2=danger-full-access'])
})

test('onAdopted reconciles request.applied so partial rollback never escalates a tightened Bot (#2561)', async () => {
  const { rt, writes, bots, releases, settle, control, fireAdopted } = runtime({ hold: true, more: ['read-only'] })
  const oldBot = { id: 'b1', name: 'Ada', permission: 'danger-full-access', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  bots.b1 = oldBot
  rt.groupSessionsOf = () => []

  const prepared = await rt.prepareBotPermission(oldBot, 'workspace-write')
  const refreshing = prepared.refresh()
  assert.equal(releases.length, 1)

  // External adopt tightens b1 to read-only while prepare is in flight.
  bots.b1 = { id: 'b1', name: 'Ada', permission: 'read-only', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  fireAdopted()

  while (releases.length) await settle(0)
  await refreshing

  // b1-chat writes workspace-write, then b1-task fails: rollback must restore b1-chat to read-only, never danger-full-access.
  control.fail = session => session === 'b1-task'
  assert.throws(() => prepared.apply(bots.b1), /rejected/)
  prepared.dispose()

  assert.equal(bots.b1.permission, 'read-only')
  assert.deepEqual(writes, ['b1-chat=workspace-write', 'b1-chat=read-only'])

  // Single failing session must not receive a bogus rollback write onto itself.
  writes.length = 0
  bots.b1 = { id: 'b1', name: 'Ada', permission: 'read-only', tasks: [] }
  fireAdopted()
  control.fail = false
  const prepared2 = await rt.prepareBotPermission(bots.b1, 'workspace-write')
  const refreshing2 = prepared2.refresh()
  while (releases.length) await settle(0)
  await refreshing2
  control.fail = session => session === 'b1-chat'
  assert.throws(() => prepared2.apply(bots.b1), /rejected/)
  prepared2.dispose()
  assert.deepEqual(writes, [])
})

test('setRoomPermission computes local-agent CLI restart from live adopted room permission and forgetRoomPermissions cleans up (#2561)', async () => {
  const { rt, writes, bots, releases, settle } = runtime({ hold: true, more: ['read-only'] })
  const closed = []
  rt.closeLocalAgentSession = async (sid) => { closed.push(sid) }
  rt.localAgentLaunchPreset = sid => (sid === 't1-sid' ? 'workspace-write' : undefined)
  bots.b1 = { id: 'b1', name: 'Ada', tasks: [{ id: 't1', sessionId: 't1-sid', roomId: 'r1', status: 'running' }] }
  let liveRoom = { id: 'r1', name: 'Ops', members: ['b1'], sessions: { b1: 'g1' } }
  rt.roomOf = id => (id === 'r1' ? liveRoom : undefined)

  const running = rt.setRoomPermission(liveRoom, 'workspace-write')
  assert.equal(releases.length, 1) // awaiting g1
  await settle(0) // finishes g1, enters task loop and suspends inside resolveAgent('t1-sid') with pre-adopt workspace-write
  assert.equal(releases.length, 1)
  // Simulate store.adopt() narrowing room permission to read-only WHILE resolveAgent('t1-sid') is in flight.
  liveRoom = { id: 'r1', name: 'Ops', permission: 'read-only', members: ['b1'], sessions: { b1: 'g1' } }
  await settle(0) // finishes t1-sid
  await running

  assert.deepEqual(writes, ['g1=workspace-write', 't1-sid=read-only'])
  assert.ok(closed.includes('t1-sid'), 'task CLI launched with workspace-write must restart when adopted room narrows during resolveAgent')
  assert.equal(rt.forgetRoomPermissions('r1'), true)
  assert.equal(rt.forgetRoomPermissions('r1'), false)
})

test('non-staged setPermission stops on forgetBotPermissions/onAdopted delete and reconciles own sessions after mid-call adopt (#2561)', async () => {
  // 1. Deletion via onAdopted stops in-flight non-staged setPermission from writing stale Bot Sessions.
  const run1 = runtime({ hold: true, more: ['read-only'] })
  run1.bots.b1 = { id: 'b1', name: 'Ada', permission: 'read-only', tasks: [] }
  const pDel = run1.rt.setPermission(run1.bots.b1, 'danger-full-access', false)
  assert.equal(run1.releases.length, 1)
  delete run1.bots.b1
  run1.fireAdopted()
  while (run1.releases.length) await run1.settle(0)
  await pDel
  assert.deepEqual(run1.writes, [])

  // 2. Adopt landing between own() and groups() reconciles own() so chat and group never split presets.
  const run2 = runtime({ hold: true, more: ['read-only'] })
  run2.bots.b1 = { id: 'b1', name: 'Ada', permission: 'read-only', tasks: [] }
  const pAdopt = run2.rt.setPermission(run2.bots.b1, 'danger-full-access', false)
  assert.equal(run2.releases.length, 1) // own b1-chat
  await run2.settle(0) // writes b1-chat=danger-full-access, then starts b1-group
  assert.equal(run2.releases.length, 1) // b1-group
  run2.bots.b1 = { id: 'b1', name: 'Ada', permission: 'read-only', tasks: [] }
  run2.fireAdopted()
  while (run2.releases.length) await run2.settle(0)
  await pAdopt
  assert.deepEqual(run2.writes, ['b1-chat=danger-full-access', 'b1-group=read-only', 'b1-chat=read-only'])
})

test('non-staged setPermission reaches group tasks added after start in a previously cleared room (#2561)', async () => {
  const { rt, writes, bots, releases, settle } = runtime({ hold: true, more: ['read-only'] })
  const room = { id: 'r1', name: 'Ops', members: ['b1'], sessions: { b1: 'b1-group' } }
  bots.b1 = { id: 'b1', name: 'Ada', tasks: [] }
  rt.roomOf = id => (id === 'r1' ? room : undefined)
  rt.groupOwners = new Map([['b1-group', { roomId: 'r1', botId: 'b1' }]])
  rt.taskOwners = new Map()

  // Seed roomRequests.get('r1') with a cleared room permission.
  const p1 = rt.setRoomPermission(room, 'workspace-write')
  while (releases.length) await settle(0)
  await p1
  const p2 = rt.setRoomPermission(room, null)
  while (releases.length) await settle(0)
  await p2
  writes.length = 0

  // Start non-staged setPermission; while awaiting own chat, adopt adds an active group task in r1.
  const updating = rt.setPermission(bots.b1, 'read-only', false)
  assert.equal(releases.length, 1)
  bots.b1 = { id: 'b1', name: 'Ada', permission: 'read-only', tasks: [{ id: 't2', sessionId: 'b1-task-2', roomId: 'r1', status: 'running' }] }
  rt.taskOwners.set('b1-task-2', { botId: 'b1', taskId: 't2', roomId: 'r1' })

  while (releases.length) await settle(0)
  await updating

  assert.deepEqual(writes, ['b1-chat=read-only', 'b1-group=read-only', 'b1-task-2=read-only'])
})
