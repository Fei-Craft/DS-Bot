import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installChannel } from '../src/host/channel.js'
import { install as installPermissions } from '../src/host/permissions.js'
import { remoteState } from '../src/host/phone.js'

function setup(t, {
  botPermission,
  roomPermission,
  withRoom = false,
  readOnly = false,
  saveFail = false,
  onSave = null,
} = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-full-access-')))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh-home')
  const ws = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const listeners = new Map()
  const routes = {}
  const dispose = []
  const sessionPresets = new Map()
  const closedCli = []
  let liveNotified = 0

  const agents = new Map([
    ['b1', { id: 'b1', session: { id: 'b1', header: { id: 'b1', cwd: ws } } }],
    ['b2', { id: 'b2', session: { id: 'b2', header: { id: 'b2', cwd: ws } } }],
    ['g-b1', { id: 'g-b1', session: { id: 'g-b1', header: { id: 'g-b1', cwd: ws } } }],
    ['classic-1', { id: 'classic-1', session: { id: 'classic-1', header: { id: 'classic-1', cwd: ws } } }],
    ['classic-sub-1', { id: 'classic-sub-1', session: { id: 'classic-sub-1', header: { id: 'classic-sub-1', cwd: ws, origin: 'subagent', parentSession: 'classic-1' } } }],
  ])

  const bots = {
    b1: {
      id: 'b1',
      sessionId: 'b1',
      name: 'Helper',
      role: 'Assistant',
      instructions: '',
      createdAt: 1,
      ...(botPermission !== undefined ? { permission: botPermission } : {}),
    },
    b2: {
      id: 'b2',
      sessionId: 'b2',
      name: 'Peer',
      role: 'Assistant',
      instructions: '',
      createdAt: 2,
    },
  }
  const rooms = withRoom
    ? {
        r1: {
          id: 'r1',
          sessionId: 'r1-own',
          name: 'Design',
          workDir: ws,
          members: ['b1'],
          sessions: { b1: 'g-b1' },
          ...(roomPermission !== undefined ? { permission: roomPermission } : {}),
        },
      }
    : {}

  const PRESETS = new Set(['read-only', 'workspace-write', 'danger-full-access'])
  const services = {
    agents: { get: id => agents.get(id) },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ws }) },
    permissionPresets: {
      catalog: () => ({
        defaultPreset: 'workspace-write',
        options: [
          { value: 'read-only', name: 'Read only' },
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'danger-full-access', name: 'Full access' },
        ],
      }),
      resolve: (name) => {
        if (!PRESETS.has(name)) throw new Error(`Unknown preset: ${name}`)
        return { value: name }
      },
      current: session => sessionPresets.get(session.id) ?? 'workspace-write',
      set: (session, name) => {
        if (!PRESETS.has(name)) throw new Error(`Unknown preset: ${name}`)
        sessionPresets.set(session.id, name)
      },
    },
  }

  const runChain = (name, arg) => {
    const list = listeners.get(name) ?? []
    let i = 0
    const next = () => {
      const fn = list[i++]
      return fn ? fn(arg, next) : 'unavailable'
    }
    return Promise.resolve(next())
  }
  services.approval = { request: req => runChain('approval/request', req) }

  const ctx = {
    logger: { warn() {}, info() {} },
    get: name => services[name],
    reflect: { get: name => services[name] },
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { dispose.push(fn()) },
    systemPrompt: { section: () => () => {} },
    workspaceRegistry: { get: id => (id === 'ws-1' ? { id: 'ws-1', path: ws } : undefined) },
    connection: { fetch: { register: (opts) => { routes[opts.path] = opts; return () => {} } } },
  }

  let saved = 0
  let shouldFailSave = saveFail
  const rt = {
    ctx,
    home,
    dshHome,
    config: {},
    readOnly: () => (readOnly ? 'This window is read-only. Close the other DS Bot window to make changes here.' : undefined),
    phoneServe: () => {},
    state: { version: 1, revision: 1, workspaceId: 'ws-1', bots, rooms, prefs: {} },
    chatOwners: new Map([['b1', 'b1'], ['b2', 'b2']]),
    groupOwners: new Map(withRoom ? [['g-b1', { roomId: 'r1', botId: 'b1' }]] : []),
    pastOwners: new Map(),
    botOf: id => bots[id],
    roomOf: id => rooms[id],
    agentOf: id => (id === 'classic-1' ? { id: 'classic-1' } : undefined),
    selfOf: id => (id === 'b1' || id === 'b2' ? id : undefined),
    chatOf: id => (id === 'b1' || id === 'b2' ? id : undefined),
    groupSessionsOf: id => (withRoom && id === 'b1' ? ['g-b1'] : []),
    resolveAgent: async id => agents.get(id),
    closeLocalAgentSession: async (sessionId, reason) => { closedCli.push({ sessionId, reason }) },
    notifyLive: () => { liveNotified += 1 },
    bootstrap: async () => {},
    prepareStateCatalog: async () => {},
    catalog: async () => [],
    cachedCatalog: () => [],
    cachedDefault: () => null,
    loadSecrets: async () => {},
    secretStoreStatus: () => ({}),
    secretsView: () => [],
    activityView: () => ({}),
    roomWorkView: () => ({}),
    memoryNews: () => ({}),
    memoryReviews: () => [],
    learningView: () => ({}),
    learningSettledView: () => ({}),
    connectorsView: () => ({}),
    capabilityStatusesView: () => ({}),
    phoneView: () => ({}),
    load: async () => {},
    refresh: async () => {},
    save: async (opts) => {
      if (onSave) await onSave(opts)
      if (shouldFailSave) throw new Error('disk full')
      saved += 1
    },
    warn() {},
    stateView: () => ({}),
    workView: () => ({}),
  }

  installPermissions(rt)
  installApprovals(rt)
  installChannel(rt)

  // Keep fallback DSH approval handler open until aborted (matching real DSH waiter).
  ctx.on('approval/request', req => new Promise((resolve) => {
    req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
  }))

  t.after(() => {
    for (const fn of dispose) fn?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  return {
    rt,
    bots,
    rooms,
    agents,
    sessionPresets,
    closedCli,
    get saved() { return saved },
    get liveNotified() { return liveNotified },
    setSaveFail: value => { shouldFailSave = value },
    requestApproval: req => runChain('approval/request', req),
  }
}

test('standard tool approvals expose fullAccess for Bot, Group, and Classic sessions and omit it when already full or on privacy/browser/folder gates', async (t) => {
  const env = setup(t, { botPermission: 'workspace-write', withRoom: true, roomPermission: 'workspace-write' })

  // Bot approval -> scope: bot
  const pBot = env.requestApproval({ agent: env.agents.get('b1'), toolName: 'bash', callId: 'c1', reason: 'Run command' })
  // Group approval (room has explicit permission) -> scope: group
  const pGroup = env.requestApproval({ agent: env.agents.get('g-b1'), toolName: 'bash', callId: 'c2', reason: 'Run group command' })
  // Classic Agent approval -> scope: session
  const pClassic = env.requestApproval({ agent: env.agents.get('classic-1'), toolName: 'bash', callId: 'c3', reason: 'Run classic command' })
  // Privacy gate -> NO fullAccess
  const pPrivacy = env.requestApproval({ agent: env.agents.get('b1'), toolName: 'bash', callId: 'c4', reason: 'Private path', privacy: true })
  // Browser action gate -> NO fullAccess
  const pBrowser = env.rt.requestActionApproval(
    { agent: env.agents.get('b1'), toolName: 'browser_click', callId: 'c5', reason: 'Click buy' },
    { kind: 'browser' },
  )
  // Folder change gate -> NO fullAccess
  const pFolder = env.rt.requestActionApproval(
    { agent: env.agents.get('b1'), toolName: 'change_folder', callId: 'c6', reason: 'Change folder' },
    { kind: 'folder' },
  )

  const open = env.rt.approvalsView()
  const byToolReason = reason => open.find(entry => entry.reason === reason)
  assert.deepEqual(byToolReason('Run command').fullAccess, { scope: 'bot', targetId: 'b1', scopeName: 'Helper' })
  assert.deepEqual(byToolReason('Run group command').fullAccess, { scope: 'group', targetId: 'r1', scopeName: 'Design' })
  assert.deepEqual(byToolReason('Run classic command').fullAccess, { scope: 'session', targetId: 'classic-1' })
  assert.equal(byToolReason('Private path').fullAccess, undefined)
  assert.equal(byToolReason('Click buy').fullAccess, undefined)
  assert.equal(byToolReason('Change folder').fullAccess, undefined)

  // Refuses 'full' on privacy/browser/folder gates.
  for (const r of ['Private path', 'Click buy', 'Change folder']) {
    assert.throws(
      () => env.rt.answerApproval(byToolReason(r).id, 'full'),
      err => err?.code === 'bot/refused',
    )
    env.rt.answerApproval(byToolReason(r).id, 'reject')
  }
  for (const r of ['Run command', 'Run group command', 'Run classic command']) {
    env.rt.answerApproval(byToolReason(r).id, 'reject')
  }
  await Promise.all([pBot, pGroup, pClassic, pPrivacy, pBrowser, pFolder])

  // Bot already on danger-full-access -> NO fullAccess offered.
  env.bots.b1.permission = 'danger-full-access'
  const pAlready = env.requestApproval({ agent: env.agents.get('b1'), toolName: 'bash', callId: 'c7', reason: 'Already full' })
  const alreadyEntry = env.rt.approvalsView().find(e => e.reason === 'Already full')
  assert.equal(alreadyEntry.fullAccess, undefined)
  env.rt.answerApproval(alreadyEntry.id, 'allow')
  assert.equal(await pAlready, 'allowed-once')
})

test('answerApproval(id, full) upgrades Bot to danger-full-access without restarting CLI, settles same-Bot approvals, and leaves other Bots open', async (t) => {
  const env = setup(t, { botPermission: 'workspace-write' })

  const p1 = env.requestApproval({ agent: env.agents.get('b1'), toolName: 'bash', callId: 'c1', reason: 'First b1' })
  const p2 = env.requestApproval({ agent: env.agents.get('b1'), toolName: 'write', callId: 'c2', reason: 'Second b1' })
  const pOther = env.requestApproval({ agent: env.agents.get('b2'), toolName: 'bash', callId: 'c3', reason: 'Other b2' })

  const open = env.rt.approvalsView()
  const first = open.find(e => e.reason === 'First b1')
  const other = open.find(e => e.reason === 'Other b2')

  await env.rt.answerApproval(first.id, 'full')
  assert.equal(await p1, 'allowed-once')
  assert.equal(await p2, 'allowed-once')
  assert.equal(env.bots.b1.permission, 'danger-full-access')
  assert.equal(env.sessionPresets.get('b1'), 'danger-full-access')
  assert.equal(env.closedCli.length, 0, 'upgrading to full access mid-approval must not kill live local-agent CLI')
  assert.equal(env.saved, 1)

  // Other Bot's approval remains open.
  assert.deepEqual(env.rt.approvalsView().map(e => e.id), [other.id])
  env.rt.answerApproval(other.id, 'reject')
  assert.equal(await pOther, 'rejected')
})

test('answerApproval(id, full) upgrades Group permission and Classic Agent subagent session cleanly', async (t) => {
  const env = setup(t, { botPermission: 'workspace-write', withRoom: true, roomPermission: 'workspace-write' })

  const pGroup1 = env.requestApproval({ agent: env.agents.get('g-b1'), toolName: 'bash', callId: 'g1', reason: 'Group 1' })
  const pGroup2 = env.requestApproval({ agent: env.agents.get('g-b1'), toolName: 'write', callId: 'g2', reason: 'Group 2' })
  const group1 = env.rt.approvalsView().find(e => e.reason === 'Group 1')

  await env.rt.answerApproval(group1.id, 'full')
  assert.equal(await pGroup1, 'allowed-once')
  assert.equal(await pGroup2, 'allowed-once')
  assert.equal(env.rooms.r1.permission, 'danger-full-access')
  assert.equal(env.sessionPresets.get('g-b1'), 'danger-full-access')
  assert.equal(env.closedCli.length, 0)

  // Classic Agent subagent upgrades both parent session and child session and notifies live.
  const pSub = env.requestApproval({ agent: env.agents.get('classic-sub-1'), toolName: 'bash', callId: 's1', reason: 'Subagent cmd' })
  await new Promise(resolve => setTimeout(resolve, 20))
  const subEntry = env.rt.approvalsView().find(e => e.reason === 'Subagent cmd')
  assert.deepEqual(subEntry.fullAccess, { scope: 'session', targetId: 'classic-1' })

  await env.rt.answerApproval(subEntry.id, 'full')
  assert.equal(await pSub, 'allowed-once')
  assert.equal(env.sessionPresets.get('classic-1'), 'danger-full-access')
  assert.equal(env.sessionPresets.get('classic-sub-1'), 'danger-full-access')
  assert.equal(env.liveNotified >= 1, true)
})

test('answerApproval(id, full) rolls back Bot/Group permission on save failure or mid-save cancellation', async (t) => {
  const envFail = setup(t, { botPermission: 'workspace-write', saveFail: true })
  const pFail = envFail.requestApproval({ agent: envFail.agents.get('b1'), toolName: 'bash', callId: 'f1', reason: 'Save fail' })
  const failEntry = envFail.rt.approvalsView()[0]

  await assert.rejects(() => envFail.rt.answerApproval(failEntry.id, 'full'), /disk full/)
  assert.equal(envFail.bots.b1.permission, 'workspace-write')
  assert.equal(envFail.sessionPresets.get('b1'), 'workspace-write')
  // Entry stays open so user can still reject/allow once.
  assert.equal(envFail.rt.approvalsView().length, 1)
  envFail.rt.answerApproval(failEntry.id, 'reject')
  assert.equal(await pFail, 'rejected')

  // Mid-save abort must roll back rather than silently persisting danger-full-access.
  const ac = new AbortController()
  let abortDuringSave = true
  const envCancel = setup(t, {
    botPermission: 'workspace-write',
    onSave: async () => {
      if (abortDuringSave) {
        abortDuringSave = false
        ac.abort()
      }
    },
  })
  const pCancel = envCancel.requestApproval({ agent: envCancel.agents.get('b1'), toolName: 'bash', callId: 'c-abort', reason: 'Cancel mid-save', signal: ac.signal })
  const cancelEntry = envCancel.rt.approvalsView()[0]

  await assert.rejects(
    () => envCancel.rt.answerApproval(cancelEntry.id, 'full'),
    err => err?.code === 'bot/stale',
  )
  assert.equal(await pCancel, 'cancelled')
  assert.equal(envCancel.bots.b1.permission, 'workspace-write')
  assert.equal(envCancel.sessionPresets.get('b1'), 'workspace-write')
})

test('remote channel, phone state, remote service, and read-only window strip fullAccess and refuse choice full', async (t) => {
  const env = setup(t, { botPermission: 'workspace-write' })
  const p = env.requestApproval({ agent: env.agents.get('b1'), toolName: 'bash', callId: 'r1', reason: 'Remote check' })
  const open = env.rt.approvalsView()
  assert.ok(open[0].fullAccess)

  // channelCall remote strips fullAccess and refuses choice: 'full'.
  const remoteRes = await env.rt.channelCall('state', { since: 1 }, undefined, true)
  assert.equal(remoteRes.ok, true)
  assert.equal(remoteRes.value.work.approvals[0].fullAccess, undefined)

  const remoteAns = await env.rt.channelCall('approval-answer', { id: open[0].id, choice: 'full' }, undefined, true)
  assert.equal(remoteAns.ok, false)
  assert.equal(remoteAns.error.code, 'bot/refused')
  assert.equal(remoteAns.error.message, 'Full access is available on the computer')

  // phone.js remoteState strips fullAccess.
  const stripped = remoteState({ work: { approvals: open } })
  assert.equal(stripped.work.approvals[0].fullAccess, undefined)

  env.rt.answerApproval(open[0].id, 'reject')
  assert.equal(await p, 'rejected')

  // Read-only window refuses choice: 'full'.
  const envRo = setup(t, { botPermission: 'workspace-write', readOnly: true })
  const pRo = envRo.requestApproval({ agent: envRo.agents.get('b1'), toolName: 'bash', callId: 'ro1', reason: 'RO check' })
  const roEntry = envRo.rt.approvalsView()[0]
  const roRes = await envRo.rt.channelCall('approval-answer', { id: roEntry.id, choice: 'full' }, undefined, false)
  assert.equal(roRes.ok, false)
  assert.equal(roRes.error.code, 'bot/read-only')
  envRo.rt.answerApproval(roEntry.id, 'reject')
  assert.equal(await pRo, 'rejected')
})

test('P1-1: group rollback on save failure and mid-save abort restores both room.permission and live member sessions', async (t) => {
  // 1. Group save failure rollback must restore member session presets too (not early-return in setRoomPermission).
  const envFail = setup(t, { botPermission: 'workspace-write', withRoom: true, roomPermission: 'workspace-write', saveFail: true })
  const pFail = envFail.requestApproval({ agent: envFail.agents.get('g-b1'), toolName: 'bash', callId: 'gf1', reason: 'Group save fail' })
  const entry = envFail.rt.approvalsView()[0]

  await assert.rejects(() => envFail.rt.answerApproval(entry.id, 'full'), /disk full/)
  assert.equal(envFail.rooms.r1.permission, 'workspace-write')
  assert.equal(envFail.sessionPresets.get('g-b1'), 'workspace-write', 'live member session must be rolled back from danger-full-access')
  assert.equal(envFail.rt.approvalsView().length, 1)
  envFail.rt.answerApproval(entry.id, 'reject')
  assert.equal(await pFail, 'rejected')

  // 2. Group mid-save abort rollback must also restore live member sessions.
  const ac = new AbortController()
  let abortDuringSave = true
  const envCancel = setup(t, {
    botPermission: 'workspace-write',
    withRoom: true,
    roomPermission: 'workspace-write',
    onSave: async () => {
      if (abortDuringSave) {
        abortDuringSave = false
        ac.abort()
      }
    },
  })
  const pCancel = envCancel.requestApproval({ agent: envCancel.agents.get('g-b1'), toolName: 'bash', callId: 'gc1', reason: 'Group cancel mid-save', signal: ac.signal })
  const cancelEntry = envCancel.rt.approvalsView()[0]

  await assert.rejects(
    () => envCancel.rt.answerApproval(cancelEntry.id, 'full'),
    err => err?.code === 'bot/stale',
  )
  assert.equal(await pCancel, 'cancelled')
  assert.equal(envCancel.rooms.r1.permission, 'workspace-write')
  assert.equal(envCancel.sessionPresets.get('g-b1'), 'workspace-write')
})

test('P1-2: refuses silent scope widening when room.permission is added after card opened, and refreshes card descriptor', async (t) => {
  // Card opens while room has NO explicit permission -> fullAccess targets Bot b1.
  const env = setup(t, { botPermission: 'workspace-write', withRoom: true })
  const events = []
  const off = env.rt.onApproval((kind, data) => events.push({ kind, data }))
  t.after(off)

  const p = env.requestApproval({ agent: env.agents.get('g-b1'), toolName: 'bash', callId: 'sc1', reason: 'Scope drift check' })
  const initial = env.rt.approvalsView()[0]
  assert.deepEqual(initial.fullAccess, { scope: 'bot', targetId: 'b1', scopeName: 'Helper' })

  // User adds a group permission override in settings while the card is still open.
  env.rooms.r1.permission = 'read-only'

  await assert.rejects(
    () => env.rt.answerApproval(initial.id, 'full'),
    err => err?.code === 'bot/stale' && /Permission scope changed/.test(err.message),
  )
  // Neither Bot nor Group was silently escalated!
  assert.equal(env.bots.b1.permission, 'workspace-write')
  assert.equal(env.rooms.r1.permission, 'read-only')
  assert.notEqual(env.sessionPresets.get('g-b1'), 'danger-full-access')

  // Card descriptor refreshed to group scope and emitted updated event.
  const updated = env.rt.approvalsView()[0]
  assert.deepEqual(updated.fullAccess, { scope: 'group', targetId: 'r1', scopeName: 'Design' })
  assert.ok(events.some(e => e.kind === 'updated' && e.data?.fullAccess?.scope === 'group'))

  // Re-answering after seeing updated scope now succeeds on group scope.
  await env.rt.answerApproval(updated.id, 'full')
  assert.equal(await p, 'allowed-once')
  assert.equal(env.rooms.r1.permission, 'danger-full-access')
  assert.equal(env.bots.b1.permission, 'workspace-write')
})

test('P2-1 & P2-4: Bot rollback preserves unset permission field and closed classic session rejects cleanly as bot/stale', async (t) => {
  // Bot starts with NO explicit permission property.
  const envUnset = setup(t, { saveFail: true })
  assert.equal(Object.hasOwn(envUnset.bots.b1, 'permission'), false)
  const pUnset = envUnset.requestApproval({ agent: envUnset.agents.get('b1'), toolName: 'bash', callId: 'u1', reason: 'Unset rollback' })
  const unsetEntry = envUnset.rt.approvalsView()[0]

  await assert.rejects(() => envUnset.rt.answerApproval(unsetEntry.id, 'full'), /disk full/)
  assert.equal(Object.hasOwn(envUnset.bots.b1, 'permission'), false, 'rollback must not freeze defaultPreset onto bot.permission')
  assert.equal(envUnset.sessionPresets.get('b1'), 'workspace-write')
  envUnset.rt.answerApproval(unsetEntry.id, 'reject')
  assert.equal(await pUnset, 'rejected')

  // Closed Classic Agent session throws bot/stale instead of bare TypeError.
  const envClosed = setup(t)
  const pClassic = envClosed.requestApproval({ agent: envClosed.agents.get('classic-1'), toolName: 'bash', callId: 'cl1', reason: 'Closed classic' })
  const classicEntry = envClosed.rt.approvalsView()[0]
  envClosed.agents.delete('classic-1')

  await assert.rejects(
    () => envClosed.rt.answerApproval(classicEntry.id, 'full'),
    err => err?.code === 'bot/stale',
  )
  envClosed.rt.answerApproval(classicEntry.id, 'reject')
  assert.equal(await pClassic, 'rejected')
})
