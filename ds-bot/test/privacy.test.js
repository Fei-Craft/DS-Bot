import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { sanitizeLogSegment } from '../src/host/code-mode/output.js'
import { plainPowerShellAsPosix, referencesApiFile } from '../src/host/privacy.js'
import * as privacyExports from '../src/host/privacy.js'
import { VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { manualDirectory } from '../src/host/manual-skills.js'
import { fakeApproval, fakeContext } from './fake-ctx.js'

let rt

// A Bot's id is a Session id, which a path may hold.
const P = 'd1a40000-1111-4222-8333-444444444444'

// Chief (Main), Writer in the group Ops, and Diary, a Bot with a folder of its own.
function seed({ diary, privateBot, archives = [], picked, openPart = false }) {
  return {
    version: 1,
    mainBotIds: ['a'],
    privateArchives: archives,
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
      [P]: { id: P, name: 'Diary', role: 'Notes', sessionId: P, createdAt: 3, instructions: 'Keep the diary of the user.', workDir: diary, ...(privateBot ? { private: true } : {}), ...(openPart ? { openParts: [{ sessionId: 'p-bg', segments: [] }] } : {}) },
    },
    rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { b: 'gb' }, ...(picked === undefined ? {} : { memberDirs: { b: picked } }) } },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

async function start({ services = {}, privateBot = true, archives, memberPick = false, openPart = false } = {}) {
  // The native realpath, as fs/promises uses: on Windows the JS one keeps 8.3 short names.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-privacy-')))
  const dsh = join(root, 'dsh')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'project')
  const diary = join(root, 'diary')
  const picked = join(root, 'picked')
  for (const dir of [team, project, diary, ...(memberPick ? [picked] : [])]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(diary, 'notes.txt'), 'secret')
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot, archives, picked: memberPick ? picked : undefined, openPart })))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dsh

  const ctx = fakeContext({ services })
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, header: { cwd: sessionId === P ? diary : team }, requestHeader: () => undefined, deriveMessages: () => [] },
        status: 'idle',
        followup() {},
        steer() {},
        inject() {},
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  let created = 0
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: 'w-new', path, title: 'DS Bot' }
        registry.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      // Ids shaped like real Session ids: a short one would match any path it lands in.
      create: async () => ({ sessionId: `0000000${++created}-1111-4222-8333-444444444444` }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), name, callId: 'c1' })
  // The privacy listener alone, which runs first; the last step stands for the tool.
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args, sessionId, agent = agentOf(sessionId), options = {}) => {
    let ran = false
    const resolvedAgent = 'agent' in options ? options.agent : agent
    const signal = 'signal' in options ? options.signal : AbortSignal.timeout(60_000)
    const exec = { name, arguments: args, agent: resolvedAgent, callId: 'c1', signal }
    try {
      await guard(exec, async () => { ran = true })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  const stop = async () => {
    await ctx.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  // Loading once fills the Session-owner indexes.
  await tool('list_bots', {}, 'a')
  return { rt, ctx, root, dsh, home, team, project, diary, picked, agentOf, call, tool, run, state, stop }
}

const CLOSED = /private Bot/

// Checking a command 4 times as long takes about 4 times the CPU time; quadratic work takes 16
// times and many seconds. CPU time, because on a busy machine the clock measures the others.
async function assertLinear(run, build, what) {
  const cpuMs = async (n) => {
    const start = process.cpuUsage()
    assert.equal((await run('bash', { command: build(n) })).ran, true)
    const { user, system } = process.cpuUsage(start)
    return (user + system) / 1000
  }
  // The first run also pays for compiling the code.
  await cpuMs(100)
  const short = await cpuMs(1000)
  const long = await cpuMs(4000)
  assert.ok(long < 3000 && (short < 20 || long / short < 10), `${what}: 4000 took ${long.toFixed(1)} ms CPU, 1000 took ${short.toFixed(1)} ms`)
}

for (const child of [false, true]) test('private relative file approvals include their actual destination; child=' + child, async t => {
  const env = await start({ services: { approval: fakeApproval() } })
  t.after(env.stop)
  const evidence = []
  env.rt.requestActionApproval = async (_request, action) => { evidence.push(action); return 'allowed-once' }
  const agent = env.agentOf(child ? 'private-child' : P)
  if (child) Object.assign(agent.session.header, { parentSession: P, origin: 'subagent' })
  for (const cwd of [env.project, env.team]) {
    agent.session.header.cwd = cwd
    assert.equal((await env.run('write', { file_path: 'report.txt', content: 'report' }, agent.id, agent)).ran, true)
  }
  assert.equal(evidence[0].cwd, env.project)
  assert.equal(evidence[0].path, join(env.project, 'report.txt'))
  assert.equal(evidence[0].resolvedPath, join(env.project, 'report.txt'))
  assert.equal(evidence[1].path, join(env.team, 'report.txt'))
  assert.notDeepEqual(evidence[0], evidence[1])
})

test('private file approval cannot be reused after a link target changes', async t => {
  const env = await start({ services: { approval: fakeApproval() } })
  t.after(env.stop)
  const agent = env.agentOf(P)
  agent.session.header.cwd = env.project
  const path = join(env.project, 'report.txt')
  const realBeyond = env.rt.realBeyond
  let moved = false
  env.rt.realBeyond = value => value === path && moved ? Promise.resolve(join(env.team, 'report.txt')) : realBeyond(value)
  env.rt.requestActionApproval = async () => { moved = true; return 'allowed-once' }
  const result = await env.run('write', { file_path: 'report.txt', content: 'report' }, P)
  assert.equal(result.ran, false)
  assert.match(result.error, /destination changed/)
})

test('private file approval cannot be reused after its effective directory changes', async t => {
  const env = await start({ services: { approval: fakeApproval() } })
  t.after(env.stop)
  const agent = env.agentOf(P)
  agent.session.header.cwd = env.project
  env.rt.requestActionApproval = async () => { agent.session.header.cwd = env.team; return 'allowed-once' }
  const result = await env.run('write', { file_path: 'report.txt', content: 'report' }, P)
  assert.equal(result.ran, false)
  assert.match(result.error, /destination changed/)
})


test('only the user makes a Bot private, and the Bot needs a folder of its own', async (t) => {
  const { rt, project, team, state, stop } = await start({ privateBot: false })
  t.after(stop)
  await assert.rejects(rt.updateBot(P, { private: true }, 'a'), /Only the user can make Diary private/)
  await assert.rejects(rt.updateBot('b', { private: true }), /needs a folder of its own/)
  await assert.rejects(rt.updateBot('b', { private: true, workDir: team }), /needs a folder of its own/)
  await assert.rejects(rt.updateBot('a', { private: true, workDir: project }), /Main Bot/)
  // Writer is in the group Ops, where every member reads what is said.
  await assert.rejects(rt.updateBot('b', { private: true, workDir: project }), /group chat/)
  assert.equal(state().bots.b.private, undefined)
  await rt.updateBot(P, { private: true })
  assert.equal(state().bots.p, undefined)
  assert.equal(state().bots[P].private, true)
  await rt.updateBot(P, { private: false })
  assert.equal(state().bots[P].private, undefined)
})

test('the user makes a Bot private through the client channel', async (t) => {
  const { call, state, stop } = await start({ privateBot: false })
  t.after(stop)
  await call('update-bot', { id: P, private: true })
  assert.equal(state().bots[P].private, true)
  await call('update-bot', { id: P, private: false })
  assert.equal(state().bots[P].private, undefined)
})

test('a private Bot has a folder that no other folder is in or around', async (t) => {
  const { rt, team, project, diary, state, stop } = await start({ privateBot: false })
  t.after(stop)
  mkdirSync(join(team, 'inside'))
  mkdirSync(join(diary, 'inside'))
  await rt.updateBot(P, { workDir: join(team, 'inside') })
  await assert.rejects(rt.updateBot(P, { private: true }), /team workspace/)
  await rt.updateBot(P, { workDir: diary })
  // Writer's folder lies in Diary's, so Diary cannot be private there.
  await rt.updateBot('b', { workDir: join(diary, 'inside') })
  await assert.rejects(rt.updateBot(P, { private: true }), /folder of Writer/)
  await rt.updateBot('b', { workDir: project })
  await rt.updateBot(P, { private: true })
  assert.equal(state().bots[P].private, true)
  // Once Diary is private, no other Bot, group or team workspace goes in or around its folder.
  await assert.rejects(rt.updateBot('b', { workDir: diary }), CLOSED)
  await assert.rejects(rt.updateBot('b', { workDir: join(diary, 'inside') }), CLOSED)
  await assert.rejects(rt.updateRoom('r1', { workDir: join(diary, 'inside') }), CLOSED)
  await assert.rejects(rt.createBot({ name: 'Third', workDir: diary }), CLOSED)
  await assert.rejects(rt.setTeamWorkspace(diary), CLOSED)
  await assert.rejects(rt.updateBot(P, { workDir: project }), /folder of Writer/)
  assert.equal(state().bots.b.workDir, project)
})

for (const field of ['workDir', 'extraDirs']) test(`updateRoom rejects ${field} that becomes private during path resolution`, async t => {
  const { rt, diary, project, state, stop } = await start({ privateBot: false })
  t.after(stop)
  rt.state.bots.locked = { id: 'locked', name: 'Locked', private: true, workDir: project }
  const resolving = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const realBeyond = rt.realBeyond
  let paused = false
  rt.realBeyond = async path => {
    if (path === project && !paused) {
      paused = true
      resolving.resolve(path)
      await resume.promise
    }
    return realBeyond(path)
  }
  const before = structuredClone(rt.roomOf('r1'))
  const updating = rt.updateRoom('r1', { [field]: field === 'workDir' ? diary : [diary], notice: 'Do not save' })
  const denied = assert.rejects(updating, CLOSED)
  try {
    assert.equal(await Promise.race([resolving.promise, updating]), project)
    await rt.updateBot(P, { private: true })
    assert.equal(state().bots[P].private, true)
  } finally {
    resume.resolve()
  }
  await denied
  assert.deepEqual(rt.roomOf('r1'), before)
  assert.deepEqual(state().rooms.r1, before)
})

test('create_bot checks folder privacy before asking OpenCode for models', async (t) => {
  const { rt, diary, project, tool, run, stop } = await start({ services: { approval: fakeApproval() } })
  t.after(stop)
  const probed = []
  const catalog = rt.catalog
  let catalogReads = 0
  rt.catalog = (...args) => { catalogReads += 1; return catalog(...args) }
  rt.isLocalAgentAvailable = () => true
  rt.localAgentWorkspaceModels = (_route, _model, cwd) => {
    probed.push(cwd)
    return Promise.resolve([{ id: cwd === diary ? 'private-project/model' : 'open-project/model' }])
  }
  const details = { name: 'New Bot', role: 'R', instructions: '', work_dir: diary }
  const args = { ...details, model: 'local-opencode/unavailable' }
  assert.deepEqual(await run('create_bot', args, 'a'), { ran: true })

  const denied = await tool('create_bot', args, 'a')
  assert.match(denied, CLOSED)
  assert.doesNotMatch(denied, /private-project\/model/)
  assert.deepEqual(probed, [])
  assert.match(await tool('create_bot', details, 'a'), CLOSED)
  assert.equal(catalogReads, 0)

  const allowed = await tool('create_bot', { ...args, work_dir: project }, 'a')
  assert.match(allowed, /local-opencode\/open-project\/model/)
  assert.deepEqual(probed, [project])
})

for (const available of [true, false]) test('create_bot rejects a folder that becomes private during the OpenCode probe; model available=' + available, async (t) => {
  const { rt, diary, tool, state, stop } = await start({ privateBot: false, services: { approval: fakeApproval() } })
  t.after(stop)
  const started = Promise.withResolvers()
  const probe = Promise.withResolvers()
  rt.isLocalAgentAvailable = () => true
  rt.localAgentWorkspaceModels = (_route, _model, cwd) => {
    started.resolve(cwd)
    return probe.promise
  }
  const args = { name: 'New Bot', role: 'R', instructions: '', model: 'local-opencode/model', work_dir: diary }
  const creating = tool('create_bot', args, 'a')
  try {
    assert.equal(await Promise.race([started.promise, creating]), diary)
    await rt.updateBot(P, { private: true })
    assert.equal(state().bots[P].private, true)
  } finally {
    probe.resolve([{ id: available ? 'model' : 'private-project/model' }])
  }
  const denied = await creating
  assert.match(denied, CLOSED)
  assert.doesNotMatch(denied, /private-project\/model/)
  assert.ok(!Object.values(state().bots).some(bot => bot.name === args.name))
})

for (const available of [true, false]) test('create_bot checks live privacy after resolving paths; model available=' + available, async (t) => {
  const { rt, diary, project, tool, state, stop } = await start({ privateBot: false, services: { approval: fakeApproval() } })
  t.after(stop)
  rt.state.bots.locked = { id: 'locked', name: 'Locked', private: true, workDir: project }
  const resolving = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let afterProbe = false
  const realBeyond = rt.realBeyond
  rt.realBeyond = async path => {
    if (afterProbe && path === project) {
      afterProbe = false
      resolving.resolve(path)
      await resume.promise
    }
    return realBeyond(path)
  }
  rt.isLocalAgentAvailable = () => true
  rt.localAgentWorkspaceModels = async () => {
    afterProbe = true
    return [{ id: available ? 'model' : 'private-project/model' }]
  }
  const args = { name: 'New Bot', role: 'R', instructions: '', model: 'local-opencode/model', work_dir: diary }
  const creating = tool('create_bot', args, 'a')
  try {
    assert.equal(await Promise.race([resolving.promise, creating]), project)
    await rt.updateBot(P, { private: true })
  } finally {
    resume.resolve()
  }
  const denied = await creating
  assert.match(denied, CLOSED)
  assert.doesNotMatch(denied, /private-project\/model/)
  assert.ok(!Object.values(state().bots).some(bot => bot.name === args.name))
})

for (const result of ['available', 'missing model', 'missing effort']) test('update_bot rejects a destination that becomes private during the OpenCode probe; result=' + result, async (t) => {
  const { rt, diary, run, tool, state, stop } = await start({ privateBot: false, services: { approval: fakeApproval() } })
  t.after(stop)
  const oldModel = 'local-opencode/old'
  rt.botOf('b').model = oldModel
  rt.isLocalAgentAvailable = () => true
  const started = Promise.withResolvers()
  const probe = Promise.withResolvers()
  rt.localAgentWorkspaceModels = (_route, _model, cwd) => {
    started.resolve(cwd)
    return probe.promise
  }
  const args = { bot: 'Writer', work_dir: diary, ...(result === 'missing effort'
    ? { effort: 'high' }
    : { model: 'local-opencode/model' }) }
  assert.deepEqual(await run('update_bot', args, 'a'), { ran: true })
  const updating = tool('update_bot', args, 'a')
  try {
    assert.equal(await Promise.race([started.promise, updating]), diary)
    await rt.updateBot(P, { private: true })
    assert.equal(state().bots[P].private, true)
  } finally {
    probe.resolve(result === 'missing effort'
      ? [{ id: 'old', reasoning: { efforts: [{ id: 'low', name: 'Private level' }] } }]
      : [{ id: result === 'available' ? 'model' : 'private-project/model' }])
  }
  const denied = await updating
  assert.match(denied, CLOSED)
  assert.doesNotMatch(denied, /private-project\/model|Private level/)
  assert.equal(state().bots.b.workDir, undefined)
  assert.equal(state().bots.b.model, oldModel)
})

for (const available of [true, false]) test('update_bot checks live privacy after resolving paths; model available=' + available, async (t) => {
  const { rt, diary, project, tool, state, stop } = await start({ privateBot: false, services: { approval: fakeApproval() } })
  t.after(stop)
  rt.state.bots.locked = { id: 'locked', name: 'Locked', private: true, workDir: project }
  const oldModel = 'local-opencode/old'
  rt.botOf('b').model = oldModel
  const resolving = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let afterProbe = false
  const realBeyond = rt.realBeyond
  rt.realBeyond = async path => {
    if (afterProbe && path === project) {
      afterProbe = false
      resolving.resolve(path)
      await resume.promise
    }
    return realBeyond(path)
  }
  rt.isLocalAgentAvailable = () => true
  rt.localAgentWorkspaceModels = async () => {
    afterProbe = true
    return [{ id: available ? 'model' : 'private-project/model' }]
  }
  const updating = tool('update_bot', { bot: 'Writer', work_dir: diary, model: 'local-opencode/model' }, 'a')
  try {
    assert.equal(await Promise.race([resolving.promise, updating]), project)
    await rt.updateBot(P, { private: true })
  } finally {
    resume.resolve()
  }
  const denied = await updating
  assert.match(denied, CLOSED)
  assert.doesNotMatch(denied, /private-project\/model/)
  assert.equal(state().bots.b.workDir, undefined)
  assert.equal(state().bots.b.model, oldModel)
})

test('a rejected Bot move leaves its permission and other settings unchanged', async (t) => {
  const permissions = []
  const { rt, ctx, diary, state, stop } = await start({
    privateBot: false,
    services: { permissionPresets: {
      resolve: () => {},
      catalog: () => ({ defaultPreset: 'workspace-write' }),
      set: (session, preset) => permissions.push([session.id, preset]),
    } },
  })
  t.after(stop)
  rt.botOf('b').permission = 'workspace-write'
  const before = structuredClone(rt.botOf('b'))
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let renamed = false
  ctx.sessionTitle.rename = async (_session, name) => { renamed = name === 'Editor' }
  const resolveAgent = rt.resolveAgent
  rt.resolveAgent = async id => {
    if (renamed && id === 'b') {
      started.resolve(id)
      await resume.promise
    }
    return resolveAgent(id)
  }
  const updating = rt.updateBot('b', {
    workDir: diary, permission: 'danger-full-access', name: 'Editor', role: 'Editor', instructions: 'New instructions',
  })
  try {
    assert.equal(await Promise.race([started.promise, updating]), 'b')
    await rt.updateBot(P, { private: true })
  } finally {
    resume.resolve()
  }
  await assert.rejects(updating, CLOSED)
  assert.deepEqual(rt.botOf('b'), before)
  assert.deepEqual(state().bots.b, before)
  assert.ok(permissions.every(([, preset]) => preset === 'workspace-write'))

  await rt.updateBot(P, { private: false })
  await rt.updateBot('b', { workDir: diary, permission: 'danger-full-access' })
  assert.equal(state().bots.b.workDir, diary)
  assert.equal(state().bots.b.permission, 'danger-full-access')
  assert.ok(permissions.some(([id, preset]) => id === 'b' && preset === 'danger-full-access'))
})

test('a rejected permission edit does not supersede a valid permission edit in flight', async (t) => {
  const { rt, diary, state, stop } = await start({
    privateBot: false,
    services: { permissionPresets: {
      resolve: () => {},
      catalog: () => ({ defaultPreset: 'workspace-write' }),
      set: () => {},
    } },
  })
  t.after(stop)
  const ready = [Promise.withResolvers(), Promise.withResolvers()]
  const resume = [Promise.withResolvers(), Promise.withResolvers()]
  const resolveAgent = rt.resolveAgent
  let attempts = 0
  rt.resolveAgent = async id => {
    if (id === 'b' && attempts < ready.length) {
      const attempt = attempts++
      ready[attempt].resolve(id)
      await resume[attempt].promise
    }
    return resolveAgent(id)
  }
  const valid = rt.updateBot('b', { permission: 'read-only' })
  try {
    assert.equal(await Promise.race([ready[0].promise, valid]), 'b')
    const invalid = rt.updateBot('b', { permission: 'danger-full-access', workDir: diary })
    const denied = assert.rejects(invalid, CLOSED)
    assert.equal(await Promise.race([ready[1].promise, invalid]), 'b')
    await rt.updateBot(P, { private: true })
    resume[1].resolve()
    await denied
  } finally {
    for (const gate of resume) gate.resolve()
  }
  await valid
  assert.equal(state().bots.b.permission, 'read-only')
  assert.equal(state().bots.b.workDir, undefined)
})

test('update_bot rejects a move if the destination becomes private during the rename', async (t) => {
  const { rt, ctx, diary, run, tool, state, stop } = await start({ privateBot: false, services: { approval: fakeApproval() } })
  t.after(stop)
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const titles = []
  ctx.sessionTitle.rename = async (_session, title) => {
    titles.push(title)
    if (title === 'Editor') {
      started.resolve(title)
      await resume.promise
    }
  }
  const args = { bot: 'Writer', name: 'Editor', work_dir: diary }
  assert.deepEqual(await run('update_bot', args, 'a'), { ran: true })
  const updating = tool('update_bot', args, 'a')
  try {
    assert.equal(await Promise.race([started.promise, updating]), 'Editor')
    await rt.updateBot(P, { private: true })
    assert.equal(state().bots[P].private, true)
  } finally {
    resume.resolve()
  }
  assert.match(await updating, CLOSED)
  assert.equal(state().bots.b.workDir, undefined)
  assert.equal(state().bots.b.name, 'Writer')
  assert.equal(rt.botOf('b').name, 'Writer')
  assert.deepEqual(titles, ['Editor', 'Writer'])
})

test('update_bot hides model lookup errors if the target becomes private without a move', async (t) => {
  const { rt, diary, run, tool, state, stop } = await start({ privateBot: false })
  t.after(stop)
  const oldModel = 'local-opencode/old'
  rt.botOf(P).model = oldModel
  rt.isLocalAgentAvailable = () => true
  const started = Promise.withResolvers()
  const probe = Promise.withResolvers()
  rt.localAgentWorkspaceModels = (_route, _model, cwd) => {
    started.resolve(cwd)
    return probe.promise
  }
  const args = { bot: 'Diary', model: 'local-opencode/unavailable' }
  assert.deepEqual(await run('update_bot', args, 'a'), { ran: true })
  const updating = tool('update_bot', args, 'a')
  try {
    assert.equal(await Promise.race([started.promise, updating]), diary)
    await rt.updateBot(P, { private: true })
    assert.equal(state().bots[P].private, true)
    const denied = await run('update_bot', args, 'a')
    assert.equal(denied.ran, false)
    assert.match(denied.error, CLOSED)
  } finally {
    probe.resolve([{ id: 'private-project/model' }])
  }
  const denied = await updating
  assert.match(denied, CLOSED)
  assert.doesNotMatch(denied, /private-project\/model/)
  assert.equal(state().bots[P].model, oldModel)
})

test('a member\'s folder pick in a group counts as that member\'s folder for a private Bot', async (t) => {
  const { rt, picked, diary, run, state, stop } = await start({ privateBot: false, memberPick: true })
  t.after(stop)
  mkdirSync(join(picked, 'inside'))
  // Writer picked this folder for its conversation in Ops, so it is closed to Diary too.
  await assert.rejects(rt.updateBot(P, { private: true, workDir: picked }), /folder of Writer in "Ops"/)
  await assert.rejects(rt.updateBot(P, { private: true, workDir: join(picked, 'inside') }), /folder of Writer in "Ops"/)
  await rt.updateBot(P, { private: true, workDir: diary })
  assert.equal(state().bots[P].private, true)
  // The other way around too: the member cannot move that conversation into a
  // private Bot's folder.
  const moved = await run('working_directory', { cd: diary }, 'gb')
  assert.equal(moved.ran, false)
  assert.match(moved.error, CLOSED)
})

test('a private Bot is no Main Bot, no member of a group and no copy', async (t) => {
  const { rt, stop } = await start()
  t.after(stop)
  await assert.rejects(rt.setMain(P, true), /private/)
  await assert.rejects(rt.createRoom({ members: ['a', P], createdBy: 'a' }), /cannot be in a group chat/)
  await assert.rejects(rt.updateRoom('r1', { add: [P] }, 'a'), /cannot be in a group chat/)
  await assert.rejects(rt.duplicateBot(P), /cannot be copied/)
})

test('the others only see the name and role of a private Bot', async (t) => {
  const { rt, tool, stop } = await start()
  t.after(stop)
  await rt.capabilitySave({ name: 'diary-mcp', kind: 'mcp', description: 'Private tool', transport: 'stdio', command: 'node', args: [], env: {} }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'diary-mcp' }, P)
  const others = await tool('list_bots', {}, 'b')
  assert.match(others, /- Diary \(Notes, private Bot, closed to other Bots\)/)
  assert.doesNotMatch(others, /Keep the diary|works in|diary-mcp/)
  assert.doesNotMatch(others, /Diary[^\n]*\n\s+now:/)
  const own = await tool('list_bots', {}, P)
  assert.match(own, /Diary \(Notes, .*private, you\) — Keep the diary of the user\./)
  assert.match(own, /capabilities: diary-mcp \(mcp\)/)
  const capsOthers = await tool('list_capabilities', {}, 'b')
  assert.doesNotMatch(capsOthers, /Diary/)
  assert.equal(await tool('list_capabilities', { bot: 'Diary' }, 'b'), 'Diary is a private Bot; other Bots cannot inspect its capabilities.')
  assert.equal(await tool('list_connectors', { bot: 'Diary' }, 'b'), 'Diary is a private Bot; other Bots cannot inspect its connectors.')
  assert.match(await tool('list_capabilities', { bot: 'Diary' }, P), /Capabilities for Diary \(you\):/)
})

test('list_bot_models only shows workspace models and thinking levels from accessible Bots', async (t) => {
  const { rt, ctx, diary, project, tool, stop } = await start()
  t.after(stop)
  const route = 'local-opencode'
  const reasoning = id => ({ efforts: [{ id }], defaultEffort: id })
  rt.botOf('b').model = `${route}/shared`
  rt.botOf('b').workDir = project
  rt.botOf(P).model = `${route}/shared`
  ctx.llm.listProviders = () => [{ id: 'deepseek' }, { id: route }]
  ctx.llm.listModels = async provider => provider === route ? [{ id: 'shared' }, { id: 'diary/model' }] : [{ id: 'flash' }]
  let routeReasoningReads = 0
  ctx.llm.resolveModelInfo = async provider => {
    if (provider !== route) return {}
    routeReasoningReads += 1
    return { reasoning: reasoning('diary-level') }
  }
  rt.isLocalAgentAvailable = () => true
  const probed = []
  rt.localAgentWorkspaceModels = (provider, _model, cwd) => {
    if (provider !== route) return undefined
    probed.push(cwd)
    return Promise.resolve(cwd === diary
      ? [{ id: 'shared', reasoning: reasoning('diary-level') }, { id: 'diary/model' }]
      : [{ id: 'shared', reasoning: reasoning('project-level') }, { id: 'project/model' }])
  }

  const others = await tool('list_bot_models', {}, 'a')
  assert.doesNotMatch(others, /diary\/model|diary-level/)
  assert.match(others, /deepseek\/flash/)
  assert.match(others, /local-opencode\/project\/model/)
  assert.match(others, /local-opencode\/shared.*thinking: project-level/)
  assert.deepEqual(probed, [project])

  const own = await tool('list_bot_models', {}, P)
  assert.match(own, /local-opencode\/diary\/model/)
  assert.match(own, /local-opencode\/shared.*thinking: diary-level/)
  assert.equal(routeReasoningReads, 0)
})

test('list_bot_models never falls back to workspace models from the route-wide catalog', async (t) => {
  const { rt, ctx, tool, stop } = await start()
  t.after(stop)
  const route = 'local-opencode'
  rt.botOf(P).model = `${route}/diary/model`
  ctx.llm.listProviders = () => [{ id: route }]
  ctx.llm.listModels = async () => [{ id: 'diary/model' }]
  rt.isLocalAgentAvailable = () => true
  let probed = false
  rt.localAgentWorkspaceModels = async () => {
    probed = true
    throw new Error('diary/model')
  }
  const empty = /^No models are configured\./
  assert.match(await tool('list_bot_models', {}, 'a'), empty)
  assert.equal(probed, false)

  rt.botOf('b').model = `${route}/shared`
  assert.match(await tool('list_bot_models', {}, 'a'), empty)
  assert.equal(probed, true)
})

test('list_bot_models shows Main the static defaults of installed CLIs without accessible Bots on those routes', async (t) => {
  const { rt, ctx, tool, stop } = await start()
  t.after(stop)
  const routes = ['local-opencode', 'local-claude-code']
  rt.botOf(P).model = 'local-opencode/diary/model'
  ctx.llm.listProviders = () => [...routes, 'local-codex-cli'].map(id => ({ id }))
  ctx.llm.listModels = async (provider) => provider === routes[0]
    ? [{ id: 'default' }, { id: 'diary/model' }] : [{ id: 'default' }]
  const probed = []
  rt.isLocalAgentAvailable = () => true
  rt.isLocalAgentInstalled = route => routes.includes(route)
  rt.localAgentWorkspaceModels = (route) => {
    probed.push(route)
    return Promise.resolve([])
  }

  const result = await tool('list_bot_models', {}, 'a')
  assert.match(result, /^- local-opencode\/default \(CLI default\)/m)
  assert.match(result, /^- local-claude-code\/default \(CLI default\)/m)
  assert.doesNotMatch(result, /diary\/model|local-codex-cli/)
  assert.deepEqual(probed, [])
})

test('list_bot_models discovers named choices and keeps the CLI default in accessible OpenCode workspaces', async (t) => {
  const { rt, ctx, project, tool, stop } = await start()
  t.after(stop)
  const route = 'local-opencode'
  const writer = rt.botOf('b')
  writer.workDir = project
  ctx.llm.listProviders = () => [{ id: route }]
  ctx.llm.listModels = async () => [{ id: 'default' }, { id: 'diary/model' }]
  rt.isLocalAgentAvailable = () => true
  rt.localAgentWorkspaceModels = async (_route, model, cwd, { discoverDefault } = {}) => {
    assert.equal(cwd, project)
    return model === 'default' && !discoverDefault ? [{ id: 'default' }] : [{ id: 'project/model' }]
  }

  for (const model of ['project/model', 'default']) {
    writer.model = `${route}/${model}`
    const result = await tool('list_bot_models', {}, 'a')
    assert.match(result, /^- local-opencode\/default \(CLI default\)/m)
    assert.match(result, /^- local-opencode\/project\/model/m)
    assert.doesNotMatch(result, /diary\/model/)
  }
})

test('list_bot_models fills in reasoning from another named model probe in the same workspace', async (t) => {
  const { rt, ctx, diary, project, tool, stop } = await start()
  t.after(stop)
  const route = 'local-opencode'
  rt.botOf('a').model = `${route}/first`
  rt.botOf('a').workDir = project
  rt.botOf('b').model = `${route}/second`
  rt.botOf('b').workDir = project
  rt.botOf(P).model = `${route}/second`
  ctx.llm.listProviders = () => [{ id: route }]
  ctx.llm.listModels = async () => [{ id: 'default' }]
  rt.isLocalAgentAvailable = () => true
  const reasoning = id => ({ efforts: [{ id }] })
  rt.localAgentWorkspaceModels = async (_route, model, cwd) => [
    { id: 'first', ...(cwd === project && model === 'first' ? { reasoning: reasoning('first-level') } : {}) },
    { id: 'second', ...(cwd === diary || model === 'second' ? { reasoning: reasoning(cwd === diary ? 'diary-level' : 'second-level') } : {}) },
  ]

  const result = await tool('list_bot_models', {}, 'a')
  assert.match(result, /^- local-opencode\/first.*thinking: first-level/m)
  assert.match(result, /^- local-opencode\/second.*thinking: second-level/m)
  assert.doesNotMatch(result, /diary-level/)
  const own = await tool('list_bot_models', {}, P)
  assert.doesNotMatch(own.split('\n').find(line => line.startsWith('- local-opencode/first')), /first-level/)
  assert.match(own, /^- local-opencode\/second.*thinking: diary-level/m)
})

test('list_bot_models does not trust live discoveries from a route without workspace probing', async (t) => {
  const { rt, ctx, tool, stop } = await start()
  t.after(stop)
  const route = 'local-acp-example'
  rt.botOf('b').model = `${route}/shared`
  ctx.llm.listProviders = () => [{ id: route }]
  ctx.llm.listModels = async () => [{ id: 'default' }, { id: 'shared', name: 'Diary shared model' }, { id: 'diary/model' }]
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'diary-level' }] } })
  rt.isLocalAgentAvailable = () => true

  const result = await tool('list_bot_models', {}, 'a')
  assert.match(result, /local-acp-example\/default/)
  assert.match(result, /local-acp-example\/shared/)
  assert.doesNotMatch(result, /diary/i)
})

test('list_bot_models discards a workspace that becomes private while its catalog is loading', async (t) => {
  const { rt, ctx, diary, tool, stop } = await start({ privateBot: false })
  t.after(stop)
  const route = 'local-opencode'
  rt.botOf(P).model = `${route}/diary/model`
  ctx.llm.listProviders = () => [{ id: route }]
  ctx.llm.listModels = async () => [{ id: 'diary/model' }]
  rt.isLocalAgentAvailable = () => true
  const entered = Promise.withResolvers()
  const probe = Promise.withResolvers()
  rt.localAgentWorkspaceModels = (_route, _model, cwd) => {
    entered.resolve(cwd)
    return probe.promise
  }

  const listing = tool('list_bot_models', {}, 'a')
  try {
    assert.equal(await entered.promise, diary)
    await rt.updateBot(P, { private: true })
  } finally {
    probe.resolve([{ id: 'diary/model' }])
  }
  assert.doesNotMatch(await listing, /diary\/model/)
})

test('other Bots cannot reach a private Bot through the tools between Bots', async (t) => {
  const { run, stop } = await start()
  t.after(stop)
  for (const [name, args, from] of [
    ['message_bot', { to: 'Diary', message: 'hi' }, 'a'],
    ['message_bot', { to: '@diary', message: 'hi' }, 'b'],
    ['message_bot', { to: P, message: 'hi' }, 'b'],
    ['stop_bot', { bot: 'Diary' }, 'a'],
    ['attach_capability', { bot: 'Diary', name: 'x' }, 'a'],
    ['detach_capability', { bot: 'Diary', name: 'x' }, 'a'],
    ['update_bot', { bot: 'Diary', instructions: 'x' }, 'a'],
    ['bot_recall', { scope: 'Diary', query: 'x' }, 'a'],
    ['bot_recall', { scope: '"Diary"' }, 'b'],
    ['bot_remember', { scope: 'Diary', text: 'x' }, 'a'],
    ['bot_forget', { scope: 'Diary', entry: 'x' }, 'a'],
  ]) {
    const result = await run(name, args, from)
    assert.equal(result.ran, false, `${name} from ${from}`)
    assert.match(result.error, CLOSED)
  }
  // The others still reach each other and the shared scopes.
  assert.deepEqual(await run('message_bot', { to: 'Writer', message: 'hi' }, 'a'), { ran: true })
  assert.deepEqual(await run('bot_recall', { scope: 'team', query: 'x' }, 'b'), { ran: true })
  assert.deepEqual(await run('bot_recall', { scope: 'own' }, P), { ran: true })
  assert.deepEqual(await run('update_bot', { bot: 'Diary', role: 'x' }, P), { ran: true })
})

// #1501: a private Bot may keep a part live in the background while the user reads
// another. What that part says and reads is the private Bot's as much as its chat is.
test('a private Bot\'s background part stays closed to other Bots', async (t) => {
  const { run, stop } = await start({ openPart: true })
  t.after(stop)
  const denied = await run('session_trace', { session_id: 'p-bg' }, 'b')
  assert.equal(denied.ran, false)
  assert.match(denied.error, CLOSED)
  // Its own Bot still reads that part, and so does a search that names it.
  assert.deepEqual(await run('session_trace', { session_id: 'p-bg' }, P), { ran: true })
  assert.deepEqual(await run('session_search', { query: 'x', session_ids: ['p-bg'] }, P), { ran: true })
})

test('pruned private task history stays protected after reloading state and deleting its Bot', async (t) => {
  const { rt, run, state, stop } = await start()
  t.after(stop)
  const bot = rt.botOf(P)
  bot.tasks = Array.from({ length: 51 }, (_, n) => ({
    id: `task-${n}`, sessionId: `retired-private-${n}`, status: 'completed',
  }))
  bot.tasks[0].segments = [{ sessionId: 'retired-private-earlier' }]
  await rt.reconcileTasksAfterRestart()
  const saved = state().bots[P]
  assert.equal(saved.tasks.length, 50)
  assert.deepEqual(saved.retiredTaskSessions, ['retired-private-0', 'retired-private-earlier'])
  rt.state.bots[P] = saved
  const ids = { session_ids: saved.retiredTaskSessions }
  assert.match((await run('session_search', ids, 'b')).error, CLOSED)
  assert.deepEqual(await run('session_search', ids, P), { ran: true })
  await rt.deleteBot(P)
  assert.match((await run('session_search', ids, 'b')).error, CLOSED)
  assert.ok(ids.session_ids.every(id => state().privateArchives[0].sessionIds.includes(id)))
})

test('other Bots cannot read, write or search what a private Bot keeps', async (t) => {
  const { run, root, dsh, home, diary, team, project, stop } = await start()
  t.after(stop)
  const notes = join(diary, 'notes.txt')
  const posix = path => path.replace(/\\/g, '/')
  const gitBash = /^[a-z]:/i.test(diary) ? `/${diary[0].toLowerCase()}${posix(diary).slice(2)}` : posix(diary)
  const refused = async (name, args, from = 'b') => {
    const result = await run(name, args, from)
    assert.equal(result.ran, false, `${name} ${JSON.stringify(args)}`)
    assert.match(result.error, CLOSED)
  }
  await refused('read', { file_path: notes })
  await refused('read', { file_path: relative(team, notes) })
  if (process.platform !== 'linux') await refused('read', { file_path: notes.toUpperCase() })
  await refused('write', { file_path: notes, content: 'x' })
  await refused('edit', { file_path: join(diary, 'new.txt'), old_string: 'a', new_string: 'b' })
  await refused('str_replace_editor', { command: 'view', path: notes })
  await refused('read_image', { file_path: join(diary, 'a.png') })
  await refused('read', { file_path: join(home, 'memory', 'bots', P, 'MEMORY.md') })
  await refused('read', { file_path: join(home, 'memory', 'journal.jsonl') })
  await refused('read', { file_path: join(home, 'state.json') })
  await refused('read', { file_path: join(home, 'chat-index.sqlite') })
  await refused('read', { file_path: join(home, 'usage.sqlite') })
  await refused('read', { file_path: join(home, 'secrets.json') })
  await refused('read', { file_path: join(home, 'learning', 'state.json') })
  await refused('read', { file_path: join(home, 'memory', 'pending.json') })
  await refused('glob', { pattern: '**/*', path: diary })
  await refused('glob', { pattern: '**/*.txt', path: root })
  await refused('grep', { pattern: 'secret', path: root })
  await refused('glob', { pattern: `${posix(diary)}/**` })
  await refused('glob', { pattern: '**/*', path: home })
  await refused('bash', { command: `cat ${posix(notes)}` })
  await refused('bash', { command: `cat ${gitBash}/notes.txt` })
  await refused('pwsh', { command: `Get-Content '${notes}'`, workdir: project })
  await refused('bash', { command: 'ls', workdir: diary })
  await refused('bash', { command: `cat ${posix(join(home, 'state.json'))}` })
  await refused('bash', { command: `cat ${posix(join(home, 'chat-index.sqlite'))}` })
  await refused('working_directory', { cd: diary })
  await refused('working_directory', { cd: root })
  await refused('subagent', { cwd: diary, prompt: 'read notes.txt' })
  await refused('subagent_fork', { cwd: relative(team, diary), prompt: 'read notes.txt' })
  await refused('session_search', { query: 'x' })
  await refused('session_search', { query: 'x', session_id: P })
  await refused('session_trace', { session_ids: ['b', P] })
  await refused('session_event_read', { parent_session_ids: [P] })
  // What is open stays open.
  for (const [name, args] of [
    ['read', { file_path: join(project, 'a.txt') }],
    ['read', { file_path: 'a.txt' }],
    ['write', { file_path: join(team, 'a.txt'), content: 'x' }],
    ['read', { file_path: join(dsh, 'sessions', 'b.jsonl') }],
    ['read', { file_path: join(home, 'memory', 'team', 'MEMORY.md') }],
    ['glob', { pattern: '**/*', path: join(home, 'memory', 'team') }],
    ['glob', { pattern: '**/*', path: project }],
    ['glob', { pattern: '**/*', path: team }],
    ['grep', { pattern: 'x' }],
    ['bash', { command: 'ls', workdir: project }],
    ['subagent', { cwd: project, prompt: 'work in the open folder' }],
    ['working_directory', { cd: join(team, 'sub') }],
    ['session_search', { query: 'x', session_ids: ['b'] }],
  ]) {
    assert.deepEqual(await run(name, args, 'b'), { ran: true }, `${name} ${JSON.stringify(args)}`)
  }
})

test('other Bots cannot read the transfer journal of the shared team data root', async (t) => {
  const { run, home, project, stop } = await start()
  t.after(stop)
  const posix = path => path.replace(/\\/g, '/')
  // `<home>/transfer-wal/` holds plaintext user prompts in transit between foreground
  // and background sessions, so it is fenced exactly like state.json and task-reports.
  for (const [name, args] of [
    ['read', { file_path: join(home, 'transfer-wal', 'entry.json') }],
    ['read', { file_path: join(home, 'transfer-wal') }],
    ['write', { file_path: join(home, 'transfer-wal', 'forged.json'), content: '{}' }],
    ['glob', { pattern: '**/*', path: join(home, 'transfer-wal') }],
    ['bash', { command: `cat ${posix(join(home, 'transfer-wal', 'entry.json'))}` }],
    ['bash', { command: 'ls', workdir: join(home, 'transfer-wal') }],
  ]) {
    const result = await run(name, args, 'b')
    assert.equal(result.ran, false, `${name} ${JSON.stringify(args)}`)
    assert.match(result.error, CLOSED)
  }
  // The team workspace itself stays open.
  assert.deepEqual(await run('bash', { command: 'ls', workdir: project }, 'b'), { ran: true })
})

test('bundled skill references stay readable under a data root with a private Bot present', async (t) => {
  const { rt, run, home, stop } = await start()
  t.after(stop)
  const reader = (await rt.createBot({ name: 'Reader' })).id
  rt.dshHome = dirname(dirname(manualDirectory()))
  const reference = join(manualDirectory(), 'references', 'settings.md')
  assert.ok(readFileSync(reference, 'utf8').includes('# Settings reference'))
  assert.deepEqual(await run('read', { file_path: reference }, reader), { ran: true })
  for (const file of [join(rt.dshHome, 'private-data.json'), join(home, 'state.json')]) {
    const result = await run('read', { file_path: file }, reader)
    assert.equal(result.ran, false)
    assert.match(result.error, CLOSED)
  }
})

test('a link into the folder of a private Bot is closed too', async (t) => {
  const { run, project, diary, stop } = await start()
  t.after(stop)
  const link = join(project, 'link')
  try {
    symlinkSync(diary, link, 'junction')
  } catch {
    t.skip('no links here')
    return
  }
  try {
    const result = await run('read', { file_path: join(project, 'link', 'notes.txt') }, 'b')
    assert.equal(result.ran, false)
    assert.match(result.error, CLOSED)
    // The file does not exist yet: the link above it still has to be resolved.
    const created = await run('write', { file_path: join(project, 'link', 'new.txt'), content: 'x' }, 'b')
    assert.equal(created.ran, false)
    assert.match(created.error, CLOSED)
  } finally {
    unlinkSync(link)
  }
})

test('the private Bot reads its own and the team\'s files; a Session it starts speaks for it', async (t) => {
  const { run, diary, project, team, home, stop } = await start()
  t.after(stop)
  assert.deepEqual(await run('read', { file_path: join(diary, 'notes.txt') }, P), { ran: true })
  assert.deepEqual(await run('glob', { pattern: '**/*', path: diary }, P), { ran: true })
  assert.equal((await run('glob', { pattern: '**/*', path: home }, P)).ran, false)
  assert.deepEqual(await run('read', { file_path: join(project, 'a.txt') }, P), { ran: true })
  assert.deepEqual(await run('glob', { pattern: '**/*', path: team }, P), { ran: true })
  assert.deepEqual(await run('read', { file_path: join(home, 'memory', 'team', 'MEMORY.md') }, P), { ran: true })
  assert.deepEqual(await run('glob', { pattern: '**/*', path: join(home, 'memory', 'team') }, P), { ran: true })
  assert.deepEqual(await run('subagent', { cwd: diary, prompt: 'work in my folder' }, P), { ran: true })
  const sub = parent => ({ id: 'sub1', session: { id: 'sub1', header: { cwd: team, parentSession: parent } } })
  const fromWriter = await run('read', { file_path: join(diary, 'notes.txt') }, 'b', sub('b'))
  assert.equal(fromWriter.ran, false)
  assert.match(fromWriter.error, CLOSED)
  assert.deepEqual(await run('read', { file_path: join(diary, 'notes.txt') }, P, sub(P)), { ran: true })
})

test('what a private Bot sends to the others waits for the user', async (t) => {
  const approval = fakeApproval('allowed-once')
  const { run, stop } = await start({ services: { approval } })
  t.after(stop)
  assert.deepEqual(await run('message_bot', { to: 'Writer', message: 'My secret plan' }, P), { ran: true })
  assert.equal(approval.requests.length, 1)
  assert.equal(approval.requests[0].toolName, 'message_bot')
  assert.equal(approval.requests[0].privacy, true)
  assert.match(approval.requests[0].reason, /Diary[\s\S]*Writer[\s\S]*My secret plan/)
  assert.match(approval.requests[0].displayReason.zh, /My secret plan/)
  // The Bots that are not private send as before.
  await run('message_bot', { to: 'Chief', message: 'hi' }, 'b')
  assert.equal(approval.requests.length, 1)
  const content = 'secret step '.repeat(80)
  assert.deepEqual(await run('save_capability', { name: 'plan', kind: 'skill', content }, P), { ran: true })
  assert.equal(approval.requests.length, 2)
  assert.match(approval.requests[1].reason, /share this with the team/)
  assert.ok(approval.requests[1].reason.includes(content), 'the approval shows the whole skill, not a prefix')
  assert.deepEqual(await run('save_capability', { name: 'search', kind: 'mcp', command: 'secret-command', args: ['--private'] }, P), { ran: true })
  assert.equal(approval.requests.length, 3)
  assert.match(approval.requests[2].reason, /secret-command/)
  assert.match(approval.requests[2].reason, /--private/)
})

test('a message of a private Bot that the user does not allow is not sent', async (t) => {
  for (const outcome of ['rejected', 'cancelled']) {
    const { run, stop } = await start({ services: { approval: fakeApproval(outcome) } })
    t.after(stop)
    const result = await run('message_bot', { to: 'Writer', message: 'My secret plan' }, P)
    assert.equal(result.ran, false, outcome)
    assert.match(result.error, /not done/)
  }
  // With no way to ask, nothing goes either.
  const { run, stop } = await start()
  t.after(stop)
  const result = await run('message_bot', { to: 'Writer', message: 'x' }, P)
  assert.equal(result.ran, false)
  assert.match(result.error, /no way to ask/)
})

test('a private Bot changes files outside its folder only with the user\'s approval', async (t) => {
  const approval = fakeApproval('allowed-once')
  const { run, ctx, diary, project, stop } = await start({ services: { approval } })
  t.after(stop)
  assert.deepEqual(await run('write', { file_path: join(diary, 'today.txt'), content: 'x' }, P), { ran: true })
  assert.deepEqual(await run('write', { file_path: 'today.txt', content: 'x' }, P), { ran: true })
  assert.equal(approval.requests.length, 0)
  assert.deepEqual(await run('edit', { file_path: join(project, 'a.txt'), old_string: 'a', new_string: 'b' }, P), { ran: true })
  assert.equal(approval.requests.length, 1)
  assert.match(approval.requests[0].reason, /outside its own folder/)
  // A path that leaves the folder by `..` is outside it.
  assert.deepEqual(await run('write', { file_path: join(diary, '..', 'project', 'b.txt'), content: 'x' }, P), { ran: true })
  assert.equal(approval.requests.length, 2)
  // Reading is free.
  assert.deepEqual(await run('read', { file_path: join(project, 'a.txt') }, P), { ran: true })
  assert.equal(approval.requests.length, 2)
  // A subagent can have no cwd of its own; an absolute path still needs no TypeError.
  const getWorkspace = ctx.workspaceRegistry.get
  try {
    ctx.workspaceRegistry.get = () => undefined
    const noCwd = { id: 'sub-no-cwd', session: { id: 'sub-no-cwd', header: { parentSession: P } } }
    assert.deepEqual(await run('write', { file_path: join(diary, 'no-cwd.txt'), content: 'x' }, P, noCwd), { ran: true })
  } finally {
    ctx.workspaceRegistry.get = getWorkspace
  }
})

test('a write of a private Bot outside its folder that the user does not allow is not made', async (t) => {
  const { run, project, stop } = await start({ services: { approval: fakeApproval('rejected') } })
  t.after(stop)
  const result = await run('write', { file_path: join(project, 'a.txt'), content: 'x' }, P)
  assert.equal(result.ran, false)
  assert.match(result.error, /not done/)
})

test('one private Bot reads its own data but not another private Bot\'s', async (t) => {
  const { rt, run, dsh, home, diary, project, stop } = await start()
  t.after(stop)
  const other = await rt.createBot({ name: 'Other', workDir: project })
  await rt.updateBot(other.id, { private: true })
  assert.deepEqual(await run('read', { file_path: join(diary, 'notes.txt') }, P), { ran: true })
  assert.deepEqual(await run('read', { file_path: join(home, 'memory', 'bots', P, 'MEMORY.md') }, P), { ran: true })
  assert.deepEqual(await run('read', { file_path: join(dsh, 'sessions', `${P}.jsonl`) }, P), { ran: true })
  assert.deepEqual(await run('session_search', { query: 'x', session_ids: [P] }, P), { ran: true })
  assert.deepEqual(await run('session_search', { query: 'x', session_ids: ['b'] }, P), { ran: true })
  const search = await run('session_search', { query: 'x' }, P)
  assert.equal(search.ran, false)
  assert.match(search.error, CLOSED)
  const otherSearch = await run('session_search', { query: 'x', session_ids: [other.id] }, P)
  assert.equal(otherSearch.ran, false)
  assert.match(otherSearch.error, CLOSED)
  const result = await run('read', { file_path: join(home, 'memory', 'bots', other.id, 'MEMORY.md') }, P)
  assert.equal(result.ran, false)
  assert.match(result.error, CLOSED)
  const folder = await run('read', { file_path: join(project, 'notes.txt') }, P)
  assert.equal(folder.ran, false)
  assert.match(folder.error, CLOSED)
})

test('a private Bot reads public memory and keeps its own journal out of the shared log', async (t) => {
  const { tool, run, home, stop } = await start()
  t.after(stop)
  await tool('bot_remember', { text: 'a public fact', scope: 'own' }, 'b')
  await tool('bot_remember', { text: 'a private fact', scope: 'own' }, P)
  const recalled = await tool('bot_recall', { scope: 'Writer', query: 'public fact' }, P)
  assert.match(recalled, /a public fact/)
  assert.match(await tool('bot_recall', { scope: 'Diary' }, 'a'), /That Bot is private/)
  const denied = await run('bot_recall', { scope: 'Diary' }, 'a')
  assert.equal(denied.ran, false)
  assert.match(denied.error, CLOSED)
  const shared = readFileSync(join(home, 'memory', 'journal.jsonl'), 'utf8')
  assert.match(shared, /a public fact/)
  assert.doesNotMatch(shared, /a private fact/)
  const own = readFileSync(join(home, 'memory', 'bots', P, 'journal.jsonl'), 'utf8')
  assert.match(own, /a private fact/)
})

test('a nested subagent speaks for the private Bot at its root', async (t) => {
  const approval = fakeApproval('allowed-once')
  const { run, diary, agentOf, stop } = await start({ services: { approval } })
  t.after(stop)
  agentOf('sub1').session.header.parentSession = P
  const nested = agentOf('sub2')
  nested.session.header.cwd = diary
  nested.session.header.parentSession = 'sub1'
  assert.deepEqual(await run('read', { file_path: join(diary, 'notes.txt') }, P, nested), { ran: true })
  assert.deepEqual(await run('message_bot', { to: 'Writer', message: 'from a nested subagent' }, P, nested), { ran: true })
  assert.equal(approval.requests.length, 1)
  assert.match(approval.requests[0].reason, /from a nested subagent/)
  for (const id of ['sub1', 'sub2']) {
    const result = await run('session_trace', { session_id: id }, 'b')
    assert.equal(result.ran, false, id)
    assert.match(result.error, CLOSED)
  }
})

test('deleting a private Bot keeps its folder and archived memory closed', async (t) => {
  const { rt, run, home, diary, project, state, stop } = await start()
  t.after(stop)
  const memory = join(home, 'memory', 'bots', P)
  mkdirSync(memory, { recursive: true })
  writeFileSync(join(memory, 'MEMORY.md'), 'private memory')
  await rt.deleteBot(P)
  assert.equal(state().bots[P], undefined)
  const archived = state().privateArchives
  assert.equal(archived.length, 1)
  assert.equal(archived[0].id, P)
  assert.equal(typeof archived[0].archivePath, 'string')
  for (const [name, args] of [
    ['read', { file_path: join(diary, 'notes.txt') }],
    ['read', { file_path: join(archived[0].archivePath, 'MEMORY.md') }],
    ['glob', { pattern: '**/*', path: home }],
    ['session_trace', { session_id: P }],
  ]) {
    const result = await run(name, args, 'b')
    assert.equal(result.ran, false, name)
    assert.match(result.error, CLOSED)
  }
  await assert.rejects(rt.createBot({ name: 'Third', workDir: diary }), CLOSED)
  const third = await rt.createBot({ name: 'Third', workDir: project })
  await assert.rejects(rt.updateBot(third.id, { workDir: diary, private: true }), CLOSED)
})

test('the user lifts what a deleted private Bot left closed, one Bot at a time', async (t) => {
  const { rt, call, run, root, diary, state, stop } = await start()
  t.after(stop)
  const ledgerDir = join(root, 'ledger')
  mkdirSync(ledgerDir)
  writeFileSync(join(ledgerDir, 'books.txt'), 'secret')
  const ledger = await rt.createBot({ name: 'Ledger', workDir: ledgerDir })
  await rt.updateBot(ledger.id, { private: true })
  await rt.deleteBot(P)
  await rt.deleteBot(ledger.id)

  // The list names each place and keeps Session ids and the archive path on the host.
  const listed = (await call('state', {})).value.privateArchives
  assert.deepEqual(listed, [{ id: P, name: 'Diary', workDir: diary }, { id: ledger.id, name: 'Ledger', workDir: ledgerDir }])
  assert.equal((await run('read', { file_path: join(diary, 'notes.txt') }, 'b')).ran, false)
  await assert.rejects(rt.createBot({ name: 'Third', workDir: diary }), CLOSED)

  const lifted = await call('private-release', { id: P })
  assert.equal(lifted.ok, true)
  assert.deepEqual(lifted.value.privateArchives.map(entry => entry.id), [ledger.id])
  assert.deepEqual(state().privateArchives.map(entry => entry.id), [ledger.id])
  assert.deepEqual(await run('read', { file_path: join(diary, 'notes.txt') }, 'b'), { ran: true })
  assert.deepEqual(await run('session_trace', { session_id: P }, 'b'), { ran: true })
  assert.equal((await rt.createBot({ name: 'Third', workDir: diary })).workDir, diary)

  // The other Bot's places stay closed.
  const kept = await run('read', { file_path: join(ledgerDir, 'books.txt') }, 'b')
  assert.equal(kept.ran, false)
  assert.match(kept.error, CLOSED)

  const again = await call('private-release', { id: P })
  assert.equal(again.ok, false)
  assert.match(again.error.message, /Nothing kept closed/)
})

test('the archived memory of a Bot whose protection is lifted opens; another archive stays closed', async (t) => {
  const { rt, ctx, call, run, home, root, project, state, stop } = await start()
  t.after(stop)
  // Ids shaped like real Session ids: a one-letter id would match any path.
  let created = 0
  ctx.sessionController.create = async () => ({ sessionId: `0000000${++created}-1111-4222-8333-444444444444` })
  const ledgerDir = join(root, 'ledger')
  mkdirSync(ledgerDir)
  const ledger = await rt.createBot({ name: 'Ledger', workDir: ledgerDir })
  await rt.updateBot(ledger.id, { private: true })
  const scratch = await rt.createBot({ name: 'Scratch', workDir: project })
  const reader = (await rt.createBot({ name: 'Reader' })).id
  for (const id of [P, ledger.id, scratch.id]) {
    mkdirSync(join(home, 'memory', 'bots', id), { recursive: true })
    writeFileSync(join(home, 'memory', 'bots', id, 'MEMORY.md'), `memory of ${id}`)
  }
  await rt.deleteBot(P)
  await rt.deleteBot(ledger.id)
  await rt.deleteBot(scratch.id)
  const archives = Object.fromEntries(state().privateArchives.map(entry => [entry.id, entry.archivePath]))
  const memoryOf = id => ({ file_path: join(archives[id], 'MEMORY.md') })
  const archiveRoot = join(home, 'memory', 'archive')
  const scratchRead = { file_path: join(archiveRoot, readdirSync(archiveRoot).find(name => name.startsWith(scratch.id)), 'MEMORY.md') }

  // While both are kept, neither archive is read; the archive of a Bot that was never private is.
  for (const id of [P, ledger.id]) {
    const result = await run('read', memoryOf(id), reader)
    assert.equal(result.ran, false, id)
    assert.match(result.error, CLOSED)
  }
  assert.deepEqual(await run('read', scratchRead, reader), { ran: true })

  await call('private-release', { id: P })
  assert.deepEqual(await run('read', memoryOf(P), reader), { ran: true })
  const kept = await run('read', memoryOf(ledger.id), reader)
  assert.equal(kept.ran, false)
  assert.match(kept.error, /Ledger/)
  // A walk of the archive folder would reach the kept one, so it stays closed.
  assert.equal((await run('glob', { pattern: '**/*', path: archiveRoot }, reader)).ran, false)

  await call('private-release', { id: ledger.id })
  assert.deepEqual(await run('read', memoryOf(ledger.id), reader), { ran: true })
  assert.deepEqual(await run('glob', { pattern: '**/*', path: archiveRoot }, reader), { ran: true })
})

test('an archive whose log row could not be written is still kept closed to a walk', async (t) => {
  const { rt, ctx, run, home, root, state, stop } = await start({ privateBot: false })
  t.after(stop)
  let created = 0
  ctx.sessionController.create = async () => ({ sessionId: `0000000${++created}-1111-4222-8333-444444444444` })
  const ledgerDir = join(root, 'ledger')
  mkdirSync(ledgerDir)
  const ledger = await rt.createBot({ name: 'Ledger', workDir: ledgerDir })
  await rt.updateBot(ledger.id, { private: true })
  const reader = (await rt.createBot({ name: 'Reader' })).id
  mkdirSync(join(home, 'memory', 'bots', ledger.id), { recursive: true })
  writeFileSync(join(home, 'memory', 'bots', ledger.id, 'MEMORY.md'), 'books')
  // A change log that cannot be read stops the archive's row, after the memory has moved.
  mkdirSync(join(home, 'memory', 'journal.jsonl'), { recursive: true })
  await rt.deleteBot(ledger.id)

  const archiveRoot = join(home, 'memory', 'archive')
  const [entry] = state().privateArchives
  assert.ok(entry.archivePath?.startsWith(archiveRoot), 'the path of the archive is kept')
  assert.equal(entry.archiving, undefined)
  assert.equal(readFileSync(join(entry.archivePath, 'MEMORY.md'), 'utf8'), 'books')
  const read = await run('read', { file_path: join(entry.archivePath, 'MEMORY.md') }, reader)
  assert.equal(read.ran, false)
  assert.match(read.error, /Ledger/)
  assert.equal((await run('glob', { pattern: '**/*', path: archiveRoot }, reader)).ran, false)
  assert.equal((await run('grep', { pattern: 'books', path: archiveRoot }, reader)).ran, false)
})

test('a walk of the archive stays closed while a private Bot\'s memory is still on its way there', async (t) => {
  const GHOST = 'e2b60000-1111-4222-8333-444444444444'
  const { call, run, home, stop } = await start({ privateBot: false, archives: [{ id: GHOST, name: 'Ghost', sessionIds: [], archiving: true }] })
  t.after(stop)
  const archiveRoot = join(home, 'memory', 'archive')
  mkdirSync(join(archiveRoot, `${GHOST}-2026-10-28`), { recursive: true })
  writeFileSync(join(archiveRoot, `${GHOST}-2026-10-28`, 'MEMORY.md'), 'ghost')

  const walk = await run('glob', { pattern: '**/*', path: archiveRoot }, 'b')
  assert.equal(walk.ran, false)
  assert.match(walk.error, /Ghost/)
  // Once the user lifts the protection there is nothing left to hide.
  assert.equal((await call('private-release', { id: GHOST })).ok, true)
  assert.deepEqual(await run('glob', { pattern: '**/*', path: archiveRoot }, 'b'), { ran: true })
})

test('a kept Bot whose memory never moved does not close the archive folder', async (t) => {
  const GHOST = 'e2b60000-1111-4222-8333-444444444444'
  const { run, home, stop } = await start({ privateBot: false, archives: [{ id: GHOST, name: 'Ghost', sessionIds: [] }] })
  t.after(stop)
  const archiveRoot = join(home, 'memory', 'archive')
  mkdirSync(archiveRoot, { recursive: true })
  assert.deepEqual(await run('glob', { pattern: '**/*', path: archiveRoot }, 'b'), { ran: true })
})

test('another Bot cannot glob or read a private OCR spill that names the Session in its path', async (t) => {
  const { run, diary, stop } = await start()
  t.after(stop)
  const spill = join(diary, '.ocr', P, P, 'scan.ocr.txt')
  mkdirSync(join(diary, '.ocr', P, P), { recursive: true })
  writeFileSync(spill, 'private ocr text')
  const otherRead = await run('read', { file_path: spill }, 'b')
  assert.equal(otherRead.ran, false)
  assert.match(otherRead.error, CLOSED)
  const otherGlob = await run('glob', { pattern: '**/*.ocr.txt', path: diary }, 'b')
  assert.equal(otherGlob.ran, false)
  assert.match(otherGlob.error, CLOSED)
  assert.deepEqual(await run('read', { file_path: spill }, P), { ran: true })
  assert.deepEqual(await run('glob', { pattern: '**/*.ocr.txt', path: diary }, P), { ran: true })
})

test('a private Bot reads its own Code Mode script logs, and no other Bot can read, search or change them', async (t) => {
  const { run, call, home, stop } = await start()
  t.after(stop)
  // Where ScriptOutputLedger writes: <home>/script-logs/<Session id>/<call id>.log
  const posixPath = path => path.replace(/\\/g, '/')
  const logs = join(home, 'script-logs')
  const log = join(logs, P, 'call-1.log')
  mkdirSync(join(logs, P), { recursive: true })
  writeFileSync(log, 'private tool output')
  assert.deepEqual(await run('read', { file_path: log }, P), { ran: true })
  assert.deepEqual(await run('bash', { command: `tail -n 5 ${posixPath(log)}` }, P), { ran: true })
  const reaches = [
    ['read', { file_path: log }],
    ['edit', { file_path: log, old_string: 'private', new_string: 'public' }],
    ['write', { file_path: log, content: '' }],
    ['glob', { pattern: '**/*.log', path: logs }],
    ['grep', { pattern: 'private', path: logs }],
    ['bash', { command: `cat ${posixPath(log)}` }],
    ['bash', { command: `ls ${posixPath(logs)}` }],
    ['bash', { command: `cat ${posixPath(logs)}/*/*.log` }],
    ['bash', { command: `rm -rf ${posixPath(logs)}` }],
  ]
  const check = async (when) => {
    for (const [name, args] of reaches) {
      const result = await run(name, args, 'b')
      assert.equal(result.ran, false, `${when}: ${name} ${JSON.stringify(args)}`)
      assert.match(result.error, CLOSED)
    }
  }
  await check('while the Bot is there')
  await call('delete-bot', { id: P })
  await check('after the Bot is deleted')
})

test('with no private Bot the tools run as they did', async (t) => {
  const { run, diary, stop } = await start({ privateBot: false })
  t.after(stop)
  assert.deepEqual(await run('read', { file_path: join(diary, 'notes.txt') }, 'b'), { ran: true })
  assert.deepEqual(await run('message_bot', { to: 'Diary', message: 'hi' }, 'a'), { ran: true })
  assert.equal((await run('glob', { pattern: '*', path: join(diary, '..') }, 'b')).ran, false)
})

test('temporary secret files and secret-refs are isolated per Bot even when no Bot is marked private', async (t) => {
  const { rt, run, home, stop } = await start({ privateBot: false })
  t.after(stop)
  const posix = path => path.replace(/\\/g, '/')

  // Bot A gets a delivery='file' secret file AND a Shell File Mode file; Bot B is a regular (non-private) Bot.
  const secretVal = 'cross-bot-secret-value-123456'
  const writtenA = await rt.secrets.writeSecretFile({ botId: 'a', sessionId: 'a', name: 'DEPLOY_KEY', value: secretVal })
  const writtenB = await rt.secrets.writeSecretFile({ botId: 'b', sessionId: 'b', name: 'OWN_KEY', value: 'bot-b-secret-value-123456' })
  const shellFileA = join(home, 'secret-files', 'a', 'env-deadbeef01234567-abcdef012345-1.secret')
  writeFileSync(shellFileA, 'bot-a-scoped-shell-secret-123456')
  const refA = await rt.secrets.issueRef({ botId: 'a', sessionId: 'a', requestId: 'req-iso', field: 'TOKEN', value: 'one-time-ref-secret-123456' })
  const refFileA = join(home, 'secret-refs', `${refA.slice('secret-ref:'.length)}.json`)
  const opDir = join(home, 'secret-files', '_op')
  mkdirSync(opDir, { recursive: true, mode: 0o700 })
  const opTpl = join(opDir, 'dsbot-op-1-abc.tpl')
  writeFileSync(opTpl, '{{ op://Vault/Item/field }}')

  // Bot A can read its own delivery='file' and Shell File Mode secret files via read and bash,
  // and can reference $DSH_SECRET_FILE_* normally.
  assert.deepEqual(await run('read', { file_path: writtenA.filePath }, 'a'), { ran: true })
  assert.deepEqual(await run('read', { file_path: shellFileA }, 'a'), { ran: true })
  assert.deepEqual(await run('bash', { command: `cat "${posix(writtenA.filePath)}"` }, 'a'), { ran: true })
  assert.deepEqual(await run('bash', { command: `cat "${posix(shellFileA)}"` }, 'a'), { ran: true })
  assert.deepEqual(await run('bash', { command: 'cat "$DSH_SECRET_FILE_DEPLOY_KEY"' }, 'a'), { ran: true })
  assert.deepEqual(await run('read', { file_path: writtenB.filePath }, 'b'), { ran: true })
  assert.deepEqual(await run('bash', { command: `cat "${posix(writtenB.filePath)}"` }, 'b'), { ran: true })

  // Bot B (ordinary non-private Bot) is strictly blocked from reading Bot A's files,
  // listing secret-files root, reading _op templates, or touching secret-refs.
  const blockedForB = [
    ['read', { file_path: writtenA.filePath }],
    ['read', { file_path: shellFileA }],
    ['read', { file_path: opTpl }],
    ['read', { file_path: refFileA }],
    ['write', { file_path: writtenB.filePath, content: 'tamper' }],
    ['glob', { pattern: '**/*', path: join(home, 'secret-files') }],
    ['glob', { pattern: '**/*', path: join(home, 'secret-files', 'a') }],
    ['glob', { pattern: '**/*', path: opDir }],
    ['glob', { pattern: '**/*', path: join(home, 'secret-refs') }],
    ['grep', { pattern: 'secret', path: join(home, 'secret-files') }],
    ['working_directory', { cd: join(home, 'secret-files') }],
    ['working_directory', { cd: join(home, 'secret-files', 'a') }],
    ['working_directory', { cd: join(home, 'secret-refs') }],
    ['bash', { command: `cat "${posix(writtenA.filePath)}"` }],
    ['bash', { command: `cat "${posix(shellFileA)}"` }],
    ['pwsh', { command: `Get-Content '${writtenA.filePath}'` }],
    ['bash', { command: `ls "${posix(join(home, 'secret-files'))}"` }],
    ['bash', { command: `ls "${posix(join(home, 'secret-files'))}/"` }],
    ['bash', { command: `cat "${posix(join(home, 'secret-files', 'b'))}/../a/sf-x.secret"` }],
    ['bash', { command: `cat "${posix(join(home, 'secret-files'))}/*/sf-*.secret"` }],
    ['bash', { command: `cat "${posix(opTpl)}"` }],
    ['bash', { command: `cat "${posix(refFileA)}"` }],
    ['bash', { command: `ls "${posix(join(home, 'secret-refs'))}"` }],
    ['bash', { command: 'ls ../secret-files' }],
    ['bash', { command: 'ls ../secret-refs' }],
    ['bash', { command: 'ls', workdir: join(home, 'secret-files', 'a') }],
    ['bash', { command: 'ls "$(dirname "$DSH_SECRET_FILE_OWN_KEY")/.."' }],
  ]
  for (const [toolName, args] of blockedForB) {
    const res = await run(toolName, args, 'b')
    assert.equal(res.ran, false, `expected blocked for b: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, /secret/i)
  }

  // Bot A is ALSO blocked from accessing secret-refs, _op, or listing secret-files root.
  for (const [toolName, args] of [
    ['read', { file_path: refFileA }],
    ['read', { file_path: opTpl }],
    ['bash', { command: `ls "${posix(join(home, 'secret-files'))}"` }],
    ['bash', { command: `cat "${posix(opTpl)}"` }],
    ['bash', { command: `cat "${posix(refFileA)}"` }],
  ]) {
    const res = await run(toolName, args, 'a')
    assert.equal(res.ran, false, `expected blocked for a: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, /secret/i)
  }
})

test('guardSecretFiles allows text searches for secret-refs/secret-files in unrelated workspaces while blocking path operands and traversals', async (t) => {
  const { run, home, root, stop } = await start({ privateBot: false })
  t.after(stop)
  const posix = path => path.replace(/\\/g, '/')
  const repoDir = join(root, 'unrelated-repo')
  mkdirSync(join(repoDir, 'docs'), { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), 'secret-refs and secret-files documentation\n')
  const workspaceDir = join(home, 'workspace')
  mkdirSync(workspaceDir, { recursive: true })

  // Content searches in unrelated workspaces must NOT be blocked.
  for (const [toolName, args] of [
    ['grep', { pattern: 'secret-refs', path: repoDir }],
    ['grep', { pattern: 'secret-files/_op', path: repoDir }],
    ['glob', { pattern: '**/*secret-refs*', path: repoDir }],
    ['glob', { pattern: 'src/host/secret-refs.js', path: repoDir }],
    ['bash', { command: "grep 'secret-refs' README.md", workdir: repoDir }],
    ['bash', { command: 'rg "secret-refs" docs/', workdir: repoDir }],
    ['bash', { command: "grep -rn 'secret-files' README.md", workdir: repoDir }],
    ['bash', { command: "grep -e 'secret-refs' README.md", workdir: repoDir }],
    ['bash', { command: "grep --regexp='secret-refs' README.md", workdir: repoDir }],
    ['bash', { command: "git grep 'secret-refs'", workdir: repoDir }],
    ['pwsh', { command: "Select-String -Pattern 'secret-refs' README.md", workdir: repoDir }],
    ['pwsh', { command: 'Split-Path -Leaf $env:DSH_SECRET_FILE_DEPLOY_KEY', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path -LeafBase -Path $env:DSH_SECRET_FILE_DEPLOY_KEY', workdir: repoDir }],
  ]) {
    assert.deepEqual(await run(toolName, args, 'b'), { ran: true }, `expected allowed: ${toolName} ${JSON.stringify(args)}`)
  }

  // Path operands, traversals, redirections, command substitutions, and home-overlapping cwd remain strictly blocked.
  for (const [toolName, args] of [
    ['grep', { pattern: 'token', path: workspaceDir, glob: '../secret-refs/*.json' }],
    ['glob', { pattern: '../secret-refs/*', path: workspaceDir }],
    ['glob', { pattern: '*/../secret-refs/*', path: workspaceDir }],
    ['glob', { pattern: `${posix(home)}/secret-refs/*`, path: repoDir }],
    ['bash', { command: 'grep foo ../secret-refs/x', workdir: repoDir }],
    ['bash', { command: `grep foo "${posix(join(home, 'secret-refs'))}"`, workdir: repoDir }],
    ['bash', { command: "grep 'secret-refs' ../secret-refs/x", workdir: repoDir }],
    ['bash', { command: "grep -f ../secret-refs/x README.md", workdir: repoDir }],
    ['bash', { command: "grep 'secret-refs' < ../secret-refs/x", workdir: repoDir }],
    ['bash', { command: 'grep "$(cat ../secret-refs/x)" README.md', workdir: repoDir }],
    ['bash', { command: "grep 'secret-refs' README.md; ls ../secret-refs", workdir: repoDir }],
    ['bash', { command: "grep 'secret-refs' .", workdir: home }],
    ['bash', { command: 'ls "$(dirname "$DSH_SECRET_FILE_OWN_KEY")/.."', workdir: repoDir }],
    ['bash', { command: 'ls "$(DIRNAME "$DSH_SECRET_FILE_OWN_KEY")/.."', workdir: repoDir }],
    ['vault_shell', { command: 'dirname "$DSH_SECRET_0REF_FILE_0011223344556677"', workdir: repoDir }],
    ['vault_shell', { command: 'ls "$DSH_SECRET_0REF_FILE_0011223344556677/.."', workdir: repoDir }],
    ['vault_shell', { command: 'Split-Path $env:DSH_SECRET_0REF_FILE_0011223344556677', workdir: repoDir }],
    ['vault_shell', { command: 'Split-Path $env:BOT_VAULT_FILE_REF_0011223344556677', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path $env:DSH_SECRET_FILE_DEPLOY_KEY', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path -Parent $env:DSH_SECRET_FILE_DEPLOY_KEY', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path -Leaf -Parent $env:DSH_SECRET_FILE_DEPLOY_KEY', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path -Leaf "$env:DSH_SECRET_FILE_DEPLOY_KEY/.."', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path $env:DSH_SECRET_FILE_DEPLOY_KEY > -Leaf', workdir: repoDir }],
    ['pwsh', { command: "Split-Path '-Leaf' $env:DSH_SECRET_FILE_DEPLOY_KEY", workdir: repoDir }],
    ['pwsh', { command: 'Split-Path -Path -Leaf $env:DSH_SECRET_FILE_DEPLOY_KEY', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path -- -Leaf $env:DSH_SECRET_FILE_DEPLOY_KEY', workdir: repoDir }],
    ['pwsh', { command: 'Split-Path $env:DSH_SECRET_FILE_DEPLOY_KEY # -Leaf', workdir: repoDir }],
    ['pwsh', { command: "Split-Path $env:DSH_SECRET_FILE_DEPLOY_KEY #'x' -Leaf", workdir: repoDir }],
    ['pwsh', { command: 'Split-Path $env:DSH_SECRET_FILE_DEPLOY_KEY <# -Leaf #>', workdir: repoDir }],
    ['pwsh', { command: "Split-Path $env:DSH_SECRET_FILE_DEPLOY_KEY <#'x' -Leaf #>", workdir: repoDir }],
  ]) {
    const res = await run(toolName, args, 'b')
    assert.equal(res.ran, false, `expected blocked: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, /secret/i)
  }
})

test('guardSecretFiles preserves isolation when secret-files is symlinked outside home', { skip: process.platform === 'win32' }, async (t) => {
  const { run, home, root, stop } = await start({ privateBot: false })
  t.after(stop)
  const externalStore = join(root, 'external-secret-files')
  const externalRefs = join(root, 'external-vault')
  const siblingFiles = join(root, 'external-secret-files-tools')
  const siblingRefs = join(root, 'external-vault-tools')
  mkdirSync(join(externalStore, 'a'), { recursive: true })
  mkdirSync(externalRefs, { recursive: true })
  mkdirSync(siblingFiles, { recursive: true })
  mkdirSync(siblingRefs, { recursive: true })
  const secretA = join(externalStore, 'a', 'sf-linked.secret')
  writeFileSync(secretA, 'linked-bot-a-secret-123456')
  symlinkSync(externalStore, join(home, 'secret-files'))
  symlinkSync(externalRefs, join(home, 'secret-refs'))

  // Sibling directories sharing a prefix with symlinked secret storage must NOT be blocked.
  assert.deepEqual(await run('bash', { command: 'pwd', workdir: siblingFiles }, 'b'), { ran: true })
  assert.deepEqual(await run('bash', { command: 'pwd', workdir: siblingRefs }, 'b'), { ran: true })

  // Bot A can read its own file via either symlink or real target; Bot B is blocked on both,
  // including PowerShell comma path lists and shell wildcard/brace/variable expansions.
  assert.deepEqual(await run('read', { file_path: secretA }, 'a'), { ran: true })
  for (const [toolName, args] of [
    ['read', { file_path: secretA }],
    ['bash', { command: `cat "${secretA}"` }],
    ['bash', { command: `ls "${externalRefs}"` }],
    ['bash', { command: `cat ${externalRefs}*/*.json` }],
    ['bash', { command: `ls ${externalRefs}{,/}` }],
    ['bash', { command: `ls ${externalRefs}$x` }],
    ['bash', { command: `cat ${externalStore}*/a/sf-linked.secret` }],
    ['pwsh', { command: `Get-ChildItem ${externalRefs},${siblingRefs}` }],
    ['pwsh', { command: `Get-ChildItem ${externalStore},${siblingFiles}` }],
  ]) {
    const blocked = await run(toolName, args, 'b')
    assert.equal(blocked.ran, false, `expected blocked: ${toolName} ${JSON.stringify(args)}`)
    assert.match(blocked.error, /secret/i)
  }
})

test('telemetry consent file stays protected from Bots even when no Bot is private', async (t) => {
  const { run, home, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const telFile = join(home, 'telemetry.json')
  writeFileSync(telFile, JSON.stringify({ noticeAccepted: false, usage: false, errors: false }))
  for (const [toolName, args] of [
    ['read', { file_path: telFile }],
    ['write', { file_path: telFile, content: '{"noticeAccepted":true,"usage":true}' }],
    ['write', { file_path: `${telFile}.tmp`, content: '{}' }],
    ['edit', { file_path: telFile, old_string: 'false', new_string: 'true' }],
    ['grep', { pattern: 'telemetry.json', path: home }],
    ['glob', { pattern: '*', path: home }],
    ['bash', { command: `cat "${telFile}"` }],
    ['bash', { command: 'cat ../telemetry.json' }],
  ]) {
    const res = await run(toolName, args, 'b')
    assert.equal(res.ran, false, `${toolName} must not access telemetry.json`)
    assert.match(res.error, /telemetry consent/)
  }
  // Searching an unrelated workspace for references to `telemetry.json` stays allowed.
  const agent = agentOf('b')
  agent.session.header.cwd = project
  assert.deepEqual(await run('grep', { pattern: 'telemetry.json', path: project }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'rg telemetry.json src/' }, 'b', agent), { ran: true })
  // Direct host path in bash is still blocked even from an unrelated cwd.
  assert.equal((await run('bash', { command: `cat "${telFile}"` }, 'b', agent)).ran, false)
})

test('connector credential stores stay protected from every Bot even when no Bot is private', async (t) => {
  const { run, home, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  mkdirSync(join(home, 'connectors', 'x', 'grok'), { recursive: true })
  const authFile = join(home, 'connectors', 'x', 'grok', 'auth.json')
  writeFileSync(authFile, JSON.stringify({ grok: { key: 'connector-session-key', refresh_token: 'refresh' } }))
  // Connectors hold live third-party credentials (the X connector's Grok CLI
  // session under connectors/x/grok/auth.json). They are host-owned in every
  // team: no Bot — even in a default non-private team, and even when a
  // connector is off for nobody — may read, write, search, or shell into them.
  for (const [toolName, args] of [
    ['read', { file_path: authFile }],
    ['read', { file_path: join(home, 'connectors', 'x') }],
    ['write', { file_path: authFile, content: '{}' }],
    ['write', { file_path: join(home, 'connectors', 'x', 'grok', 'auth.json.12345.tmp'), content: '{}' }],
    ['edit', { file_path: authFile, old_string: 'refresh', new_string: 'stolen' }],
    ['grep', { pattern: 'refresh_token', path: join(home, 'connectors') }],
    ['glob', { pattern: '*', path: join(home, 'connectors', 'x') }],
    ['bash', { command: `cat "${authFile}"` }],
    ['bash', { command: 'cat ../connectors/x/grok/auth.json' }],
    ['bash', { command: 'ls ../connectors' }],
    ['bash', { command: 'cp -r ../connectors /tmp/dsb-privacy-stolen' }],
  ]) {
    const res = await run(toolName, args, 'b')
    assert.equal(res.ran, false, `${toolName} must not access connector credential stores: ${JSON.stringify(args)}`)
    assert.match(res.error, /host state/i)
  }
  // An unrelated workspace folder named `connectors` (and shell text that
  // merely mentions the word) stays accessible — the fence is pinned to the
  // resolved host path, not the bare name.
  mkdirSync(join(project, 'connectors'), { recursive: true })
  writeFileSync(join(project, 'connectors', 'notes.txt'), 'project notes')
  const agent = agentOf('b')
  agent.session.header.cwd = project
  assert.deepEqual(await run('read', { file_path: join(project, 'connectors', 'notes.txt') }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'ls connectors' }, 'b', agent), { ran: true })
  assert.equal((await run('bash', { command: `cat "${authFile}"` }, 'b', agent)).ran, false)
})

test('api token usage sidecar and its atomic temp files stay protected exactly like api-tokens.json', async (t) => {
  const { run, home, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const usageFile = join(home, 'api-token-usage.json')
  writeFileSync(usageFile, JSON.stringify({ deadbeef: Date.now() }))
  // The sidecar carries token IDs plus usage timestamps: file tools, searches,
  // shells, and patches must treat it (and its atomic-write *.tmp variants, and
  // the api-tokens.json temp files) exactly like api-tokens.json itself.
  for (const [toolName, args] of [
    ['read', { file_path: usageFile }],
    ['write', { file_path: usageFile, content: '{}' }],
    ['write', { file_path: `${usageFile}.12345.abcdef.tmp`, content: '{}' }],
    ['write', { file_path: `${join(home, 'api-tokens.json')}.12345.abcdef.tmp`, content: '{}' }],
    ['edit', { file_path: usageFile, old_string: 'deadbeef', new_string: 'beefdead' }],
    ['read', { file_path: `${usageFile}.99999.123abc.tmp` }],
    ['grep', { pattern: 'deadbeef', path: home }],
    ['glob', { pattern: 'api-token-usage*', path: home }],
    ['bash', { command: `cat "${usageFile}"` }],
    ['bash', { command: `cat "${usageFile}.12345.abcdef.tmp"` }],
    ['bash', { command: 'cat ../api-token-usage.json' }],
    ['bash', { command: 'cat ../api-token-usa*.tmp' }],
    ['bash', { command: 'ls ../api-token-usage.json*' }],
  ]) {
    const res = await run(toolName, args, 'b')
    assert.equal(res.ran, false, `${toolName} must not access api-token-usage.json: ${JSON.stringify(args)}`)
    assert.match(res.error, /API token/)
  }
  // Textual mentions of the exact sidecar name (or its prefixes) are blocked in
  // shell text everywhere — the same rule api-tokens.json has always had — while
  // genuinely unrelated lookalike text stays allowed.
  const agent = agentOf('b')
  agent.session.header.cwd = project
  for (const command of [
    'echo api-token-usage.json',
    'echo api-token-usage',
    `cat "${usageFile}"`,
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, command)
    assert.match(res.error, /API token/)
  }
  assert.deepEqual(await run('bash', { command: 'rg token-usage src/' }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'git switch -c feat/api-usage' }, 'b', agent), { ran: true })
})

test('apply_patch enforces private Bot, shared-state, API, secret fences and private outbound approval', async (t) => {
  const approval = fakeApproval('allowed-once')
  const { rt, run, home, diary, team, project, agentOf, stop } = await start({ services: { approval } })
  t.after(stop)
  const notes = join(diary, 'notes.txt')
  const addPatch = path => `*** Begin Patch\n*** Add File: ${path}\n+hello\n*** End Patch`
  const updatePatch = path => `*** Begin Patch\n*** Update File: ${path}\n@@\n-secret\n+leaked\n*** End Patch`
  const deletePatch = path => `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch`
  const movePatch = (from, to) => `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n@@\n-a\n+b\n*** End Patch`

  // Non-private Bot cannot add, update, delete, or move into/out of a private Bot's folder or shared state.
  for (const input of [
    addPatch(join(diary, 'injected.txt')),
    updatePatch(notes),
    deletePatch(notes),
    movePatch(join(team, 'open.txt'), join(diary, 'moved.txt')),
    movePatch(notes, join(team, 'stolen.txt')),
    updatePatch(relative(team, notes)),
    addPatch(join(home, 'memory', 'bots', P, 'MEMORY.md')),
    updatePatch(join(home, 'state.json')),
    updatePatch(join(home, 'secrets.json')),
    deletePatch(join(home, 'chat-index.sqlite')),
  ]) {
    const res = await run('apply_patch', { input }, 'b')
    assert.equal(res.ran, false, `expected private block for:\n${input}`)
    assert.match(res.error, CLOSED)
  }

  // Symlink into private Bot's folder is also blocked for apply_patch.
  if (process.platform !== 'win32') {
    symlinkSync(diary, join(project, 'patch-link'))
    const viaLink = await run('apply_patch', { input: addPatch(join(project, 'patch-link', 'via-link.txt')) }, 'b')
    assert.equal(viaLink.ran, false)
    assert.match(viaLink.error, CLOSED)
  }

  // API, telemetry, and secret storage files are blocked for apply_patch.
  for (const file of [join(home, 'api-tokens.json'), join(home, 'mcp.json'), join(home, 'telemetry.json')]) {
    const res = await run('apply_patch', { input: addPatch(file) }, 'b')
    assert.equal(res.ran, false, `expected API/telemetry block for ${file}`)
    assert.match(res.error, /API token|telemetry|private Bot/)
  }
  for (const file of [join(home, 'secret-refs', 'ref.json'), join(home, 'secret-files', 'a', 'k.secret'), join(home, 'secret-files', 'b', 'own.secret')]) {
    const res = await run('apply_patch', { input: addPatch(file) }, 'b')
    assert.equal(res.ran, false, `expected secret block for ${file}`)
    assert.match(res.error, /secret|private Bot/i)
  }

  // Normal open files stay allowed for non-private Bots.
  assert.deepEqual(await run('apply_patch', { input: addPatch(join(team, 'ok.txt')) }, 'b'), { ran: true })
  assert.deepEqual(await run('apply_patch', { input: movePatch(join(project, 'a.txt'), join(project, 'b.txt')) }, 'b'), { ran: true })
  // Valid apply_patch whose hunk context mentions an example "*** Update File:" header for a private path must not false-positive.
  const patchWithHeaderInContext = [
    '*** Begin Patch',
    `*** Update File: ${join(project, 'doc.md')}`,
    '@@',
    ` *** Update File: ${notes}`,
    '-old line',
    '+new line',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(await run('apply_patch', { input: patchWithHeaderInContext }, 'b'), { ran: true })

  // Private Bot can apply_patch inside its own folder without approval.
  assert.deepEqual(await run('apply_patch', { input: addPatch(join(diary, 'inside.txt')) }, P), { ran: true })
  assert.deepEqual(await run('apply_patch', { input: movePatch('notes.txt', 'notes2.txt') }, P), { ran: true })
  assert.equal(approval.requests.length, 0)

  // Private Bot changing or moving files outside its folder requires user approval.
  assert.deepEqual(await run('apply_patch', { input: addPatch(join(project, 'out.txt')) }, P), { ran: true })
  assert.equal(approval.requests.length, 1)
  assert.match(approval.requests[0].reason, /outside its own folder/)
  assert.deepEqual(await run('apply_patch', { input: movePatch('notes.txt', join(project, 'exported.txt')) }, P), { ran: true })
  assert.equal(approval.requests.length, 2)

  // TOCTOU: if effective cwd changes during approval, apply_patch must fail closed.
  const privateAgent = agentOf(P)
  privateAgent.session.header.cwd = project
  rt.requestActionApproval = async () => { privateAgent.session.header.cwd = team; return 'allowed-once' }
  const shifted = await run('apply_patch', { input: addPatch('rel.txt') }, P, privateAgent)
  assert.equal(shifted.ran, false)
  assert.match(shifted.error, /destination changed/)
})

test('run_code enforces private Bot, shared-state, API, secret fences and private Bot escalation approval', async (t) => {
  const approval = fakeApproval('allowed-once')
  let standingMode = 'workspace-write'
  const { run, home, diary, team, project, agentOf, stop } = await start({
    services: {
      approval,
      sandboxPolicy: { resolve: () => ({ mode: standingMode }) },
    },
  })
  t.after(stop)
  const notes = join(diary, 'notes.txt')
  const posix = path => path.replace(/\\/g, '/')
  const writerAgent = agentOf('b')
  writerAgent.session.header.cwd = project

  // Non-private Bot cannot reference private Bot files, relative traversals, symlinks, memory, or shared files in run_code.
  for (const code of [
    `const fs = await import('node:fs'); return fs.readFileSync(${JSON.stringify(notes)}, 'utf8')`,
    `const fs = await import('node:fs'); return fs.readFileSync('${posix(notes)}', 'utf8')`,
    `const fs = await import('node:fs'); return fs.readFileSync('../diary/notes.txt', 'utf8')`,
    `return ${JSON.stringify(join(home, 'memory', 'bots', P, 'MEMORY.md'))}`,
    `return '${notes.replace(/[\\/]/g, '\\\\')}'`,
    `return '${P}'`,
    `const fs = await import('node:fs'); return fs.readFileSync(${JSON.stringify(join(home, 'state.json'))}, 'utf8')`,
    `const fs = await import('node:fs'); return fs.readFileSync(${JSON.stringify(join(home, 'chat-index.sqlite'))}, 'utf8')`,
  ]) {
    const res = await run('run_code', { code, description: 'Read file' }, 'b', writerAgent)
    assert.equal(res.ran, false, `expected private block for run_code: ${code}`)
    assert.match(res.error, CLOSED)
  }

  // Non-private Bot cannot directly import or invoke raw host filesystem/process escape modules in run_code when private Bots exist.
  for (const code of [
    "const fs = await import('node:fs'); return fs.readFileSync(['.', 'x'].join('/'), 'utf8')",
    "const fs = await import('fs'); return fs.readdirSync('.')",
    "const fsp = await import('node:fs/promises'); return await fsp.readdir('.')",
    "import cp from 'node:child_process'; return cp.execSync('pwd')",
    "const cp = require('child_process'); return cp.execSync('pwd')",
    "return process.binding('fs')",
    "return process.dlopen({}, 'x')",
    "return process.getBuiltinModule('node:fs')",
    "return `${await import('node:fs')}`",
  ]) {
    const res = await run('run_code', { code, description: 'Direct host module' }, 'b', writerAgent)
    assert.equal(res.ran, false, `expected direct host module block for run_code: ${code}`)
    assert.match(res.error, CLOSED)
  }

  if (process.platform !== 'win32') {
    symlinkSync(diary, join(project, 'code-link'))
    const viaLink = await run('run_code', { code: "return fs.readFileSync('code-link/notes.txt', 'utf8')", description: 'Read link' }, 'b', writerAgent)
    assert.equal(viaLink.ran, false)
    assert.match(viaLink.error, CLOSED)
  }

  // API, telemetry, and secret storage references are blocked in run_code (including Windows double-backslash paths and relative traversals).
  for (const code of [
    `return fs.readFileSync(${JSON.stringify(join(home, 'api-tokens.json'))}, 'utf8')`,
    `return '${join(home, 'api-tokens.json').replace(/[\\/]/g, '\\\\')}'`,
    `return fs.readFileSync(${JSON.stringify(join(home, 'mcp.json'))}, 'utf8')`,
    `return fs.readFileSync(${JSON.stringify(join(home, 'telemetry.json'))}, 'utf8')`,
  ]) {
    const res = await run('run_code', { code, description: 'Read api' }, 'b', writerAgent)
    assert.equal(res.ran, false)
    assert.match(res.error, /API token|telemetry|private Bot/)
  }
  for (const code of [
    `return fs.readFileSync(${JSON.stringify(join(home, 'secret-refs', 'ref.json'))}, 'utf8')`,
    `return '${join(home, 'secret-refs', 'ref.json').replace(/[\\/]/g, '\\\\')}'`,
    `return fs.readFileSync(${JSON.stringify(join(home, 'secret-files', 'a', 'k.secret'))}, 'utf8')`,
    `return '${join(home, 'secret-files', 'a', 'k.secret').replace(/[\\/]/g, '\\\\')}'`,
  ]) {
    const res = await run('run_code', { code, description: 'Read secret' }, 'b', writerAgent)
    assert.equal(res.ran, false)
    assert.match(res.error, /secret|private Bot/i)
  }

  // Normal open code in run_code stays allowed for non-private Bots, including workspace files named api-*/mcp.json
  // and writing JS source strings that mention node:fs via tools.write.
  for (const cwd of [project, team]) {
    writerAgent.session.header.cwd = cwd
    assert.deepEqual(await run('run_code', { code: "return await tools.read({ file_path: 'src/index.js' })", description: 'Read open file' }, 'b', writerAgent), { ran: true })
    assert.deepEqual(await run('run_code', { code: "return await tools.read({ file_path: 'src/api-client.ts' })", description: 'Read workspace api client' }, 'b', writerAgent), { ran: true })
    assert.deepEqual(await run('run_code', { code: "return await tools.read({ file_path: 'docs/api-routes.md' })", description: 'Read workspace api docs' }, 'b', writerAgent), { ran: true })
    assert.deepEqual(await run('run_code', { code: "return await tools.read({ file_path: 'config/mcp.json' })", description: 'Read workspace mcp config' }, 'b', writerAgent), { ran: true })
    assert.deepEqual(await run('run_code', { code: 'return await tools.write({ file_path: "src/helper.js", content: "import fs from \'node:fs\'\\nexport default fs\\n" })', description: 'Write JS file via tool' }, 'b', writerAgent), { ran: true })
  }
  // Relative traversal from team workspace (<home>/workspace) up to rt.home API/MCP/telemetry files stays blocked.
  writerAgent.session.header.cwd = team
  for (const rel of ['../api-tokens.json', '../api-token-usage.json', '../mcp.json', '../telemetry.json']) {
    const res = await run('run_code', { code: `return await tools.read({ file_path: '${rel}' })`, description: 'Traverse to host api file' }, 'b', writerAgent)
    assert.equal(res.ran, false, `expected block for ${rel}`)
    assert.match(res.error, /API token|telemetry|private Bot/)
  }
  // Bare API/MCP filenames when cwd is rt.home itself stay blocked.
  writerAgent.session.header.cwd = home
  for (const bare of ['api-tokens.json', 'api-token-usage.json', 'mcp.json', 'telemetry.json']) {
    const res = await run('run_code', { code: `return await tools.read({ file_path: '${bare}' })`, description: 'Bare host api file' }, 'b', writerAgent)
    assert.equal(res.ran, false, `expected block for bare ${bare} in home`)
    assert.match(res.error, /API token|telemetry|private Bot/)
  }
  writerAgent.session.header.cwd = project

  // Private Bot inside its own folder under workspace-write runs without extra approval.
  const privateAgent = agentOf(P)
  privateAgent.session.header.cwd = diary
  assert.deepEqual(await run('run_code', { code: 'return 1 + 1', description: 'Compute locally' }, P, privateAgent), { ran: true })
  assert.equal(approval.requests.length, 0)

  // Private Bot requesting danger-full-access requires user approval.
  assert.deepEqual(await run('run_code', { code: 'return 1', description: 'Escalate', sandbox_permissions: 'danger-full-access', justification: 'test' }, P, privateAgent), { ran: true })
  assert.equal(approval.requests.length, 1)
  assert.match(approval.requests[0].reason, /outside its own folder fence/)

  // Private Bot with standing danger-full-access requires user approval.
  standingMode = 'danger-full-access'
  assert.deepEqual(await run('run_code', { code: 'return 1', description: 'Standing full' }, P, privateAgent), { ran: true })
  assert.equal(approval.requests.length, 2)
  standingMode = 'workspace-write'

  // Private Bot with cwd outside its own folder requires user approval.
  privateAgent.session.header.cwd = team
  assert.deepEqual(await run('run_code', { code: 'return 1', description: 'Outside cwd' }, P, privateAgent), { ran: true })
  assert.equal(approval.requests.length, 3)
})

test('api file reference scanner uses its no-api fast path on large ordinary input', () => {
  const input = `echo ${'x'.repeat(143000)}`
  const start = performance.now()
  for (let i = 0; i < 100; i += 1) assert.equal(referencesApiFile(input), false)
  const elapsed = performance.now() - start
  assert.ok(elapsed < 100, `expected 100 no-api scans under 100ms, took ${elapsed.toFixed(1)}ms`)
})

test('shell permits API headers, branch names and project paths', async (t) => {
  const { run, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = project
  for (const command of [
    'curl -H "APCA-API-KEY-ID: $APCA_API_KEY_ID" -H "APCA-API-SECRET-KEY: $APCA_API_SECRET_KEY" https://paper-api.alpaca.markets/v2/positions',
    'curl -H "x-api-key: $KEY" https://example.com/',
    'curl -H "X-Api-Key: $KEY" -H "x-api-version: 2" https://example.com/',
    'git switch -c feat/api-x',
    'git switch -c feat/api-foo',
    'git switch -c feat/api-tokenize',
    'echo "xapi-y"',
    'cat src/api-client.ts',
    'printf "API-只读\\n"',
    'printf "Header: X-API- test\\n"',
    'printf "X-API-: value\\n"',
    'printf "api-\\n"',
    'echo "api-文档"',
    'git commit -m "fix api- 误拦"',
    `echo '{"prefix":"api-","type":"inner-join"}'`,
    'echo "api-" -join',
    'printf "%s" "api-", -join',
    'printf "pwsh" "api-" -join',
    'echo "api-", -join; pwsh -c "Write-Host ok"',
    'node -e "[1].map(() => {\n  \'api-\'\n  \'schema.txt\'\n})"',
    'echo "API-"',
    'echo api-',
    'echo "api-/"',
  ]) {
    await t.test(command, async () => {
      assert.deepEqual(await run('bash', { command }, 'b', agent), { ran: true })
    })
  }
})

test('shell still blocks host API file references', async (t) => {
  const { run, home, team, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = team
  for (const command of [
    `cat "${join(home, 'api-tokens.json')}"`,
    'cat ../api-endpoint.json',
    'cat ../api-config.json',
    'cat ../api-runs.json',
    'cat ../api-audit.jsonl',
    'cat ../api-tokens.json.bak',
    'cat ../api-token-usage.json',
    'cat ../api-token-usage.json.12345.abcdef.tmp',
    'cat ../api-token-u*',
    'cat ../api-*',
    'cat ../api-t*.json',
    'cat api-$(printf t)okens.json',
    'cat api-"$(printf t)okens.json"',
    'cat api-\\tokens.json',
    'cat api-""tokens.json',
    'ls ../api-uploads',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, command)
    assert.match(res.error, /API token/, command)
  }
})

test('search tools permit ordinary api- content but still block protected API file globs', async (t) => {
  const { run, team, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = project
  for (const [name, args] of [
    ['grep', { pattern: 'api-v2', path: project }],
    ['grep', { pattern: 'api-', path: project }],
    ['grep', { pattern: 'api-', path: project, include: 'api-*' }],
    ['grep', { pattern: 'x-api-key', path: project }],
    ['grep', { pattern: 'api-tokens\\.json', path: project }],
    ['grep', { pattern: 'mcp\\.json', path: project }],
    ['grep', { pattern: 'coordination\\.sqlite', path: project }],
    ['glob', { pattern: 'api-v2*', path: project }],
    ['glob', { pattern: 'api-*', path: project }],
  ]) {
    assert.deepEqual(await run(name, args, 'b', agent), { ran: true }, `${name} ${JSON.stringify(args)}`)
  }

  agent.session.header.cwd = team
  for (const [name, args] of [
    ['glob', { pattern: '../api-tokens*', path: team }],
    ['glob', { pattern: '../api-*', path: team }],
    ['glob', { pattern: '../api-t*.json', path: team }],
    ['glob', { pattern: '../mcp.json', path: team }],
    ['grep', { pattern: 'token', path: team, glob: '../api-tokens*' }],
    ['grep', { pattern: 'x', path: team, glob: '../coordination.sqlite*' }],
    ['grep', { pattern: 'token', path: team, glob: '../api-*' }],
    ['grep', { pattern: 'token', path: team, include: '../api-tokens*' }],
    ['grep', { pattern: 'x', path: team, include: '../coordination.sqlite*' }],
    ['grep', { pattern: 'token', path: team, include: '../api-*' }],
    ['grep', { pattern: 'token', path: team, include: '*.md', glob: '../api-*' }],
    ['grep', { pattern: 'token', path: team, include: '../api-*', glob: '*.md' }],
  ]) {
    const res = await run(name, args, 'b', agent)
    assert.equal(res.ran, false, `${name} ${JSON.stringify(args)}`)
    assert.match(res.error, /API token/)
  }


  writeFileSync(join(team, '..', 'api-tokens.json'), '{}')
  const fileLink = join(project, 'api-file-link')
  const dirLink = join(project, 'api-dir-link')
  symlinkSync(join(team, '..', 'api-tokens.json'), fileLink)
  symlinkSync(join(team, '..'), dirLink, 'dir')
  for (const path of [join(team, '..', 'api-tokens.json'), join(team, '..'), fileLink, dirLink]) {
    const res = await run('grep', { pattern: 'token', path }, 'b', agent)
    assert.equal(res.ran, false, `grep path must stay protected: ${path}`)
    assert.match(res.error, /API token/)
  }
})

test('run_code permits ordinary api- text even when cwd is the team home', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  assert.deepEqual(await run('run_code', { code: 'return ["x-api-key", "feat/api-x"]' }, 'b', agent), { ran: true })
})

test('shell and run_code block partial host API filenames that can continue', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  const fragments = [
    ['double quotes', 'api-tok""ens.json'],
    ['single quotes', "api-tok''ens.json"],
    ['backslash', 'api-tok\\ens.json'],
    ['command substitution', 'api-tok$(printf e)ns.json'],
    ['backticks', 'api-tok`printf e`ns.json'],
    ['end of input', 'api-tok'],
  ]
  for (const [label, fragment] of fragments) {
    await t.test(label, async () => {
      const res = await run('bash', { command: `cat ${fragment}` }, 'b', agent)
      assert.equal(res.ran, false)
      assert.match(res.error, /API token/)
    })
  }
  await t.test('run_code string concatenation', async () => {
    const res = await run('run_code', { code: 'return "api-tok" + "ens.json"' }, 'b', agent)
    assert.equal(res.ran, false)
    assert.match(res.error, /API token/)
  })
  await t.test('run_code empty-prefix concatenation', async () => {
    const res = await run('run_code', { code: 'return "api-" + "tokens.json"' }, 'b', agent)
    assert.equal(res.ran, false)
    assert.match(res.error, /API token/)
  })
  await t.test('run_code concat method', async () => {
    const res = await run('run_code', { code: 'return "api-".concat("tokens.json")' }, 'b', agent)
    assert.equal(res.ran, false)
    assert.match(res.error, /API token/)
  })
  for (const [label, command] of [
    ['PowerShell concatenation', "Get-Content ('api-' + 'tokens.json')"],
    ['PowerShell array join', "Get-Content (('api-','tokens.json') -join '')"],
    ['PowerShell static concat', "Get-Content ([string]::Concat('api-', 'tokens.json'))"],
    ['PowerShell static join', "Get-Content ([string]::Join('', 'api-', 'tokens.json'))"],
    ['nested interpreter concatenation', 'python3 -c "print(open(\'api-\'+\'tokens.json\').read())"'],
  ]) {
    await t.test(label, async () => {
      const res = await run(label.startsWith('PowerShell') ? 'pwsh' : 'bash', { command }, 'b', agent)
      assert.equal(res.ran, false)
      assert.match(res.error, /API token/)
    })
  }
})

test('shell and run_code block dynamic API filename construction in scripts', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const [label, command] of [
    ['python adjacent literals', `python3 -c "print(open('api-' 'tokens.json').read())"`],
    ['python separator join', `python3 -c "print(open(''.join(['api-', 'tokens.json'])).read())"`],
    ['node array join', `node -e "console.log(require('fs').readFileSync(['api-', 'tokens.json'].join(''),'utf8'))"`],
    ['python percent formatting', `python3 -c "print(open('api-%s' % 'tokens.json').read())"`],
    ['python formatted string', `python3 -c "x='tokens.json'; print(open(f'api-{x}').read())"`],
    ['python variable concatenation', `python3 -c "x='api-'; print(open(x+'tokens.json').read())"`],
    ['nested powershell array join', 'pwsh -c "Get-Content ((\'api-\',\'tokens.json\') -join \'\')"'],
  ]) {
    await t.test(label, async () => {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, command)
      assert.match(res.error, /API token/)
    })
  }
  for (const [label, code] of [
    ['parenthesized concatenation', 'return ("api-") + "tokens.json"'],
    ['array join', 'return ["api-", "tokens.json"].join("")'],
    ['receiver join shape', 'return "".join(["api-", "tokens.json"])'],
    ['concat method in parentheses', 'return ("api-").concat("tokens.json")'],
    ['variable concatenation', 'const x = "api-"; return x + "tokens.json"'],
    ['newline operator concatenation', 'return "api-"\n+ "tokens.json"'],
  ]) {
    await t.test(`run_code ${label}`, async () => {
      const res = await run('run_code', { code }, 'b', agent)
      assert.equal(res.ran, false, code)
      assert.match(res.error, /API token/)
    })
  }
  assert.deepEqual(await run('bash', { command: `python3 -c "print('api-文档')"` }, 'b', agent), { ran: true })
})

test('script api- fragments respect statement boundaries and reassignment', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const [label, code] of [
    ['js newline expressions', '"api-"\n"tokens.json"'],
    ['js semicolon expressions', '"api-"; "tokens.json";'],
    ['js newline assignments', 'let x = "api-"\nlet y = "tokens.json"'],
    ['js reassigned arithmetic', 'let x = "api-"; x = 1; return x + 2'],
    ['js function body independent strings', 'function f() {\n  "api-"\n  "tokens.json"\n}\nreturn f()'],
    ['js function body reassigned arithmetic', 'function f() {\n  let x = "api-"\n  x = 1\n  return x + 2\n}\nreturn f()'],
    ['js function body zero-indent comment before reassignment', 'function f() {\n  let x = "api-"\n// Reset counter\n  x = 1\n  return x + 2\n}\nreturn f()'],
    ['js function body zero-indent comment with closing brace', 'function f() {\n  let x = "api-"\n// The display ends with }\n  x = 1\n  return x + 2\n}\nreturn f()'],
    ['js function body aligned comment ending with comma', 'function f() {\n  let x = "api-"\n  // Reset counter,\n  x = 1\n  return x + 2\n}\nreturn f()'],
    ['js function body block comment with brace and comma', 'function f() {\n  let x = "api-"\n  /* ends with }, */\n  x = 1\n  return x + 2\n}\nreturn f()'],
    ['js function body zero-indent statement before reassignment', 'function f() {\n  let x = "api-"\nconst ok = 0\n  x = 1\n  return x + 2\n}\nreturn f()'],
    ['js callback body independent strings', '[1].map(() => {\n  "api-"\n  "schema.txt"\n})'],
    ['js callback body reassigned arithmetic', '[1].map(() => {\n  let x = "api-"\n  x = 1\n  return x + 2\n})'],
    ['js for-of parenthesized target with harmless regex stays allowed', 'let x; for ((x) of /"api-"%2/.source) { break }'],
    ['js for-of dollar binding with harmless regex stays allowed', 'for (const $ of /"api-"%2/.source) { break }'],
    ['js for-of unicode binding with harmless regex stays allowed', 'for (const 名 of /"api-"%2/.source) { break }'],
  ]) {
    await t.test(label, async () => {
      assert.deepEqual(await run('run_code', { code }, 'b', agent), { ran: true })
    })
  }
  for (const [label, code] of [
    ['js block conditional reassignment keeps outer api- taint', 'let x = "api-"\nif (Math.random() > 0.5) { x = 1 }\nreturn x + "tokens.json"'],
    ['js inline conditional reassignment keeps outer api- taint', 'let x = "api-"\nif (Math.random() > 0.5) x = 1\nreturn x + "tokens.json"'],
    ['js braceless multiline conditional reassignment keeps outer api- taint', 'let x = "api-"\nif (Math.random() > 0.5)\nx = 1\nreturn x + "tokens.json"'],
    ['js sibling else branch reassignment keeps if branch api- taint', 'let x\nif (Math.random() > 0.5) {\n  x = "api-"\n} else {\n  x = 1\n}\nreturn x + "tokens.json"'],
    ['js nested sibling else branch reassignment keeps deeper if branch api- taint', 'let x\nif (Math.random() > 0.5) {\n  if (true) {\n    x = "api-"\n  }\n} else {\n  x = 1\n}\nreturn x + "tokens.json"'],
    ['js callback multiline concatenation stays blocked', '[1].map(() => {\n  return "api-" +\n    "tokens.json"\n})'],
    ['js callback multiline array join stays blocked', '[1].map(() => {\n  return [\n    "api-",\n    "tokens.json"\n  ].join("")\n})'],
    ['js class private field api- taint stays blocked', 'class A {\n  #x = "api-"\n  m() {\n    return this.#x + "tokens.json"\n  }\n}\nreturn new A().m()'],
    ['js regex containing comment markers does not swallow later statements', 'const r = /[/*]/; const s = "api-" + "tokens.json"; /* tail */ return [r, s]'],
    ['js regex after if paren containing comment markers does not swallow later statements', 'if (true) /[/*]/; const s = "api-" + "tokens.json"; /* tail */ return s'],
    ['js regex with escaped double slash does not swallow later statements', 'const r = /http:\\/\\//; const s = "api-" + "tokens.json"; return [r, s]'],
    ['js division after keyword-named member access is not misread as regex', 'const x = "api-"\nreturn obj.return / (x + "tokens.json").length / 2'],
    ['js division after variable named of is not misread as regex', 'const of = 10\nconst x = "api-"\nreturn of / (x + "tokens.json").length / 2'],
    ['js division after variable named of in classic for loop is not misread as regex', 'const of = 10\nconst x = "api-"\nfor (; of / (x + "tokens.json").length / 2; ) { break }'],
    ['js division after variable named of on RHS of for-of is not misread as regex', 'const of = 10\nconst x = "api-"\nfor (const y of [of / (x + "tokens.json").length / 2]) { break }'],
    ['js division after variable named of directly in for-of RHS is not misread as regex', 'const of = 10\nconst x = "api-"\nfor (const y of of / (x + "tokens.json").length / 2) { break }'],
    ['js division after double-dot numeric property return is not misread as regex', 'const x = "api-"\nreturn 1..return / (x + "tokens.json").length / 2'],
    ['js division after double-dot numeric method if call is not misread as regex', 'const x = "api-"\nreturn 1..if() / (x + "tokens.json").length / 2'],
    ['js regex after string dot and newline does not swallow later statements', '"."\nif (true) /[/*]/; const s = "api-" + "tokens.json"; /* tail */ return s'],
    ['js regex after string hash and newline does not swallow later statements', 'function f() {\n  "#"\n  return /[/*]/\n}\nconst s = "api-" + "tokens.json"; /* tail */ return [f, s]'],
    ['js regex after spread and typeof does not swallow later statements', 'const x = [...typeof /[/*]/]; const s = "api-" + "tokens.json"; /* tail */ return [x, s]'],
    ['js regex in for await of header does not swallow later statements', 'async function f() { for await (const a of /[/*]/.source) { break } }\nconst s = "api-" + "tokens.json"; /* tail */ return [f, s]'],
    ['js single-quoted string with U+2028 still enters api- taint check', 'const x = \'prefix\u2028api-\'\nreturn x + \'tokens.json\''],
    ['js double-quoted string with U+2028 still enters api- taint check', 'const x = "prefix\u2028api-"\nreturn x + "tokens.json"'],
    ['js single-quoted string with U+2029 still enters api- taint check', 'const x = \'prefix\u2029api-\'\nreturn x + \'tokens.json\''],
    ['js double-quoted string with U+2029 still enters api- taint check', 'const x = "prefix\u2029api-"\nreturn x + "tokens.json"'],
    ['js CR line terminator ends single-line comment before api- concat', '// note\rconst s = "api-" + "tokens.json"\rreturn s'],
    ['js LS line terminator ends single-line comment before api- concat', '// note\u2028const s = "api-" + "tokens.json"\u2028return s'],
    ['js PS line terminator ends single-line comment before api- concat', '// note\u2029const s = "api-" + "tokens.json"\u2029return s'],
  ]) {
    await t.test(label, async () => {
      const res = await run('run_code', { code }, 'b', agent)
      assert.equal(res.ran, false)
      assert.match(res.error, /API token/)
    })
  }
  await t.test('python sibling else branch reassignment keeps if branch api- taint', async () => {
    const res = await run('bash', { command: `python3 -c "if cond:\n  x = 'api-'\nelse:\n  x = 1\nprint(x + 'tokens.json')"` }, 'b', agent)
    assert.equal(res.ran, false)
    assert.match(res.error, /API token/)
  })
  await t.test('node -e function and callback body independent strings stay allowed', async () => {
    assert.deepEqual(await run('bash', { command: 'node -e "function f() {\n  \'api-\'\n  \'tokens.json\'\n}"' }, 'b', agent), { ran: true })
    assert.deepEqual(await run('bash', { command: 'node -e "Array.of(1).map(() => {\n  \'api-\'\n  \'schema.txt\'\n})"' }, 'b', agent), { ran: true })
  })
  await t.test('large function and callback bodies with plain assignments stay linear time', async () => {
    for (const [label, head, tail] of [
      ['function body', 'function f() {\n  const note = "api-文档"', '  return note\n}'],
      ['callback body', '[1].map(() => {\n  const note = "api-文档"', '  return note\n})'],
    ]) {
      const lines = [head]
      for (let i = 0; i < 5200; i += 1) lines.push(`  let v${i} = ${i}`)
      lines.push(tail)
      const code = lines.join('\n')
      const t0 = performance.now()
      const res = await run('run_code', { code }, 'b', agent)
      const elapsed = performance.now() - t0
      assert.deepEqual(res, { ran: true })
      assert.ok(elapsed < 400, `expected linear scan for ${label} (${code.length}B), took ${elapsed.toFixed(1)}ms`)
    }
  })
  for (const [label, command] of [
    ['python newline expressions', 'python3 -c "\'api-\'\n\'tokens.json\'"'],
    ['python newline assignments', 'python3 -c "x=\'api-\'\ny=\'tokens.json\'"'],
    ['python reassigned arithmetic', 'python3 -c "x=\'api-\'; x=1; y=x+2"'],
    ['python function zero-indent comment before reassignment', 'python3 -c "def f():\n    x = \'api-\'\n# Reset counter\n    x = 1\n    return x + 2\nprint(f())"'],
    ['python function zero-indent comment with closing brace', 'python3 -c "def f():\n    x = \'api-\'\n# The display ends with }\n    x = 1\n    return x + 2\nprint(f())"'],
    ['python function aligned comment ending with comma', 'python3 -c "def f():\n    x = \'api-\'\n    # Reset counter,\n    x = 1\n    return x + 2\nprint(f())"'],
    ['node -e function zero-indent comment before reassignment', 'node -e "function f() {\n  let x = \'api-\'\n// Reset counter\n  x = 1\n  return x + 2\n}\nconsole.log(f())"'],
    ['node -e function zero-indent comment with closing brace', 'node -e "function f() {\n  let x = \'api-\'\n// The display ends with }\n  x = 1\n  return x + 2\n}\nconsole.log(f())"'],
    ['node -e function aligned comment ending with comma', 'node -e "function f() {\n  let x = \'api-\'\n  // Reset counter,\n  x = 1\n  return x + 2\n}\nconsole.log(f())"'],
    ['node -e function zero-indent statement before reassignment', 'node -e "function f() {\n  let x = \'api-\'\nconst ok = 0\n  x = 1\n  return x + 2\n}\nconsole.log(f())"'],
  ]) {
    await t.test(label, async () => {
      assert.deepEqual(await run('bash', { command }, 'b', agent), { ran: true })
    })
  }
})

test('shell and run_code block host API filenames embedded in longer strings', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const [label, name, args] of [
    ['shell prefix trimming', 'bash', { command: 'X=xapi-tokens.json; cat "${X#x}"' }],
    ['shell suffix trimming', 'bash', { command: 'X=api-tokens.jsonx; cat "${X%x}"' }],
    ['run_code prefix trimming', 'run_code', { code: 'return "xapi-tokens.json".slice(1)' }],
  ]) {
    await t.test(label, async () => {
      const res = await run(name, args, 'b', agent)
      assert.equal(res.ran, false)
      assert.match(res.error, /API token/)
    })
  }
})

test('run_code allows workspace api-*/mcp.json files while guardApiFiles still blocks rt.home API/MCP/telemetry files', async (t) => {
  const { run, home, team, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  for (const cwd of [project, team]) {
    agent.session.header.cwd = cwd
    for (const file of ['src/api-client.ts', 'docs/api-routes.md', 'config/mcp.json']) {
      assert.deepEqual(await run('run_code', { code: `return await tools.read({ file_path: '${file}' })`, description: 'Read workspace file' }, 'b', agent), { ran: true })
    }
  }
  // Host-owned API/MCP/telemetry files under rt.home remain blocked via absolute, Windows-escaped, relative traversal, and home-cwd paths.
  agent.session.header.cwd = project
  for (const code of [
    `return await tools.read({ file_path: ${JSON.stringify(join(home, 'api-tokens.json'))} })`,
    `return await tools.read({ file_path: ${JSON.stringify(join(home, 'api-token-usage.json'))} })`,
    `return '${join(home, 'api-token-usage.json').replace(/[\\/]/g, '\\\\')}'`,
    `return '${join(home, 'api-tokens.json').replace(/[\\/]/g, '\\\\')}'`,
    `return await tools.read({ file_path: ${JSON.stringify(join(home, 'mcp.json'))} })`,
    `return await tools.read({ file_path: ${JSON.stringify(join(home, 'telemetry.json'))} })`,
  ]) {
    const res = await run('run_code', { code, description: 'Read host api file' }, 'b', agent)
    assert.equal(res.ran, false, `expected guardApiFiles block for: ${code}`)
    assert.match(res.error, /API token|telemetry/)
  }
  agent.session.header.cwd = team
  for (const rel of ['../api-tokens.json', '../api-token-usage.json', '../mcp.json', '../telemetry.json']) {
    const res = await run('run_code', { code: `return await tools.read({ file_path: '${rel}' })`, description: 'Traverse to host api file' }, 'b', agent)
    assert.equal(res.ran, false, `expected guardApiFiles block for: ${rel}`)
    assert.match(res.error, /API token|telemetry/)
  }
  agent.session.header.cwd = home
  for (const bare of ['api-tokens.json', 'api-token-usage.json', 'mcp.json', 'telemetry.json']) {
    const res = await run('run_code', { code: `return await tools.read({ file_path: '${bare}' })`, description: 'Bare host api file' }, 'b', agent)
    assert.equal(res.ran, false, `expected guardApiFiles block for bare ${bare}`)
    assert.match(res.error, /API token|telemetry/)
  }
})

test('privacy shell and run_code guards normalize Windows UNC and repeated slashes consistently', async (t) => {
  const { run, rt, diary, agentOf, stop } = await start()
  t.after(stop)
  const writerAgent = agentOf('b')
  // Repeated slashes on the private Bot's real diary folder are blocked.
  const repeated = await run('bash', { command: `cat ${diary.replace(/[\\/]/g, '//')}/notes.txt` }, 'b', writerAgent)
  assert.equal(repeated.ran, false, 'expected bash block for repeated slashes on diary')
  assert.match(repeated.error, CLOSED)
  // UNC private folder matches single/double backslash, forward-slash, and JS-escaped UNC forms.
  rt.state.bots[P].workDir = process.platform === 'win32' ? '\\\\fileserver\\team\\private-vault' : '//fileserver/team/private-vault'
  for (const cmd of [
    'type \\\\fileserver\\team\\private-vault\\notes.md',
    'cat //fileserver/team/private-vault/notes.md',
    'cat //fileserver//team///private-vault/notes.md',
  ]) {
    const res = await run('bash', { command: cmd }, 'b', writerAgent)
    assert.equal(res.ran, false, `expected bash block for UNC path: ${cmd}`)
    assert.match(res.error, CLOSED)
  }
  const codeRes = await run('run_code', { code: 'return "\\\\\\\\fileserver\\\\team\\\\private-vault\\\\notes.md"' }, 'b', writerAgent)
  assert.equal(codeRes.ran, false, 'expected run_code block for escaped UNC path')
  assert.match(codeRes.error, CLOSED)
})

test('present tool cannot expose private Bot files, host API files, or secret files', async (t) => {
  const { run, rt, home, diary, agentOf, stop } = await start()
  t.after(stop)
  const writerAgent = agentOf('b')
  const privateRes = await run('present', { files: [{ path: join(diary, 'notes.txt') }] }, 'b', writerAgent)
  assert.equal(privateRes.ran, false)
  assert.match(privateRes.error, CLOSED)
  // Without any private Bot, guardApiFiles, guardSecretFiles, and guardPresentData still block present.
  rt.state.bots[P].private = false
  const apiRes = await run('present', { files: [{ path: join(home, 'api-tokens.json') }] }, 'b', writerAgent)
  assert.equal(apiRes.ran, false)
  assert.match(apiRes.error, /API token|telemetry/)
  const secretRes = await run('present', { files: [{ path: join(home, 'secret-refs', 'tok.json') }] }, 'b', writerAgent)
  assert.equal(secretRes.ran, false)
  assert.match(secretRes.error, /secret/)
  const stateRes = await run('present', { files: [{ path: join(home, 'state.json') }] }, 'b', writerAgent)
  assert.equal(stateRes.ran, false)
  assert.match(stateRes.error, /DeepSeek Harness data/)
  const secretsJsonRes = await run('present', { files: [{ path: join(home, 'secrets.json') }] }, 'b', writerAgent)
  assert.equal(secretsJsonRes.ran, false)
  assert.match(secretsJsonRes.error, /DeepSeek Harness data/)
})

test('open_reader cannot expose private Bot files', async (t) => {
  const { run, diary, agentOf, stop } = await start()
  t.after(stop)
  const writerAgent = agentOf('b')
  const res = await run('open_reader', { path: join(diary, 'notes.txt') }, 'b', writerAgent)
  assert.equal(res.ran, false)
  assert.match(res.error, CLOSED)
})

test('secrets.json, state.json, chat-index.sqlite*, usage.sqlite*, and DSH credentials stay protected unconditionally without any private Bot', async (t) => {
  const { run, dsh, home, team, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const posix = path => path.replace(/\\/g, '/')
  const sub = join(project, 'sub')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(project, 'state.json'), '{"ok":true}')
  writeFileSync(join(project, 'secrets.json'), '{"example":true}')
  writeFileSync(join(project, '.env'), 'FOO=bar\n')
  writeFileSync(join(team, 'state.json'), '{"workspace":true}')
  writeFileSync(join(team, 'secrets.json'), '{"workspace":true}')
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
  writeFileSync(join(dsh, '.credentials.yaml'), 'providers: {}\n')
  writeFileSync(join(dsh, '.env'), 'DEEPSEEK_API_KEY=sk-test\n')
  mkdirSync(join(dsh, 'credentials'), { recursive: true })
  writeFileSync(join(dsh, 'credentials', 'openai.json'), '{"key":"x"}')

  const HOST_CLOSED = /host state, secret store, credential, or database/
  const HOST_OR_SECRET_CLOSED = /host state, secret store, credential, or database|holds DeepSeek Harness data, so Bots cannot work there|API token|secret/i
  const agent = agentOf('b')
  agent.session.header.cwd = team

  const updatePatch = file => ['*** Begin Patch', `*** Update File: ${file}`, '@@', '-a', '+b', '*** End Patch'].join('\n')
  const blocked = [
    ['read', { file_path: join(home, 'secrets.json') }],
    ['write', { file_path: join(home, 'secrets.json'), content: '{}' }],
    ['write', { file_path: join(home, 'secrets.json.12345.abc.tmp'), content: '{}' }],
    ['read', { file_path: join(home, 'secrets.json.broken-12345') }],
    ['read', { file_path: join(home, 'secrets.lock') }],
    ['read', { file_path: join(home, 'state.json') }],
    ['write', { file_path: join(home, 'state.json'), content: '{}' }],
    ['write', { file_path: join(home, 'state.json.12345.abc.tmp'), content: '{}' }],
    ['read', { file_path: join(home, 'state.json.broken-12345') }],
    ['read', { file_path: join(home, 'state.json.replaced-12345') }],
    ['read', { file_path: join(home, 'state.lock') }],
    ['edit', { file_path: join(home, 'state.json'), old_string: 'a', new_string: 'b' }],
    ['str_replace_editor', { command: 'view', path: join(home, 'secrets.json') }],
    ['read_document', { path: join(home, 'state.json') }],
    ['read', { file_path: join(home, 'chat-index.sqlite') }],
    ['read', { file_path: join(home, 'chat-index.sqlite-wal') }],
    ['read', { file_path: join(home, 'chat-index.sqlite-shm') }],
    ['read', { file_path: join(home, 'chat-index.sqlite-journal') }],
    ['read', { file_path: join(home, 'usage.sqlite') }],
    ['read', { file_path: join(home, 'usage.sqlite-wal') }],
    ['read', { file_path: join(home, 'usage.sqlite-shm') }],
    ['read', { file_path: join(home, 'usage.sqlite-journal') }],
    ['read', { file_path: join(dsh, '.credentials.yaml') }],
    ['write', { file_path: join(dsh, '.credentials.yaml.tmp'), content: '' }],
    ['read', { file_path: join(dsh, '.env') }],
    ['read', { file_path: join(dsh, 'credentials', 'openai.json') }],
    ['apply_patch', { input: updatePatch(join(home, 'secrets.json')) }],
    ['apply_patch', { input: updatePatch(join(home, 'state.json')) }],
    ['apply_patch', { input: updatePatch(join(home, 'chat-index.sqlite')) }],
    ['apply_patch', { input: updatePatch(join(dsh, '.credentials.yaml')) }],
    ['glob', { pattern: '../secrets.json', path: team }],
    ['glob', { pattern: '*/../secrets.json', path: team }],
    ['grep', { pattern: 'token', path: team, glob: '../state.json' }],
    ['working_directory', { cd: home }],
    ['working_directory', { cd: dsh }],
    ['subagent', { cwd: home, prompt: 'inspect' }],
    ['subagent_fork', { cwd: dsh, prompt: 'inspect' }],
    ['bash', { command: `cat "${posix(join(home, 'secrets.json'))}"` }],
    ['bash', { command: `cat "${posix(join(home, 'state.json'))}"` }],
    ['bash', { command: `cat "${posix(join(home, 'chat-index.sqlite-wal'))}"` }],
    ['bash', { command: `cat "${posix(join(home, 'usage.sqlite'))}"` }],
    ['bash', { command: `cat "${posix(join(dsh, '.credentials.yaml'))}"` }],
    ['bash', { command: `cat "${posix(join(dsh, '.env'))}"` }],
    ['bash', { command: `cat "${posix(join(dsh, 'credentials', 'openai.json'))}"` }],
    ['bash', { command: 'cat ../secrets.json' }],
    ['bash', { command: 'cat ../state.json' }],
    ['bash', { command: 'cat ../chat-index.sqlite' }],
    ['bash', { command: 'cat ../usage.sqlite-shm' }],
    ['bash', { command: 'cat ../../.credentials.yaml' }],
    ['bash', { command: 'cat ../sec*.json' }],
    ['bash', { command: 'cat ../*.sqlite*' }],
    ['bash', { command: 'cat ../{secrets,state}.json' }],
    ['bash', { command: 'cat ../sec""rets.json' }],
    ['bash', { command: "cat ../sec''rets.json" }],
    ['bash', { command: 'cat ../sec\\rets.json' }],
    ['bash', { command: 'cd .. && cat secrets.json' }],
    ['bash', { command: '(cd /tmp && echo ok); cat ../secrets.json' }],
    ['bash', { command: 'cd /nonexistent-dir-xyz; cat ../secrets.json' }],
    ['bash', { command: 'F=../secrets.json; cat "$F"' }],
    ['bash', { command: 'python3 -c "print(open(\'../secrets.json\').read())"' }],
    ['bash', { command: 'cp -r .. /tmp/loot' }],
    ['bash', { command: `cp -r "${posix(dsh)}" /tmp/loot` }],
    ['pwsh', { command: 'Get-Content ..\\secrets.json' }],
    ['run_code', { code: "return await tools.read({ file_path: '../secrets.json' })", description: 'Read host secrets' }],
    ['run_code', { code: "return await tools.read({ file_path: '../state.json' })", description: 'Read host state' }],
    ['run_code', { code: `return await tools.read({ file_path: ${JSON.stringify(join(dsh, '.credentials.yaml'))} })`, description: 'Read dsh creds' }],
  ]
  for (const [toolName, args] of blocked) {
    const res = await run(toolName, args, 'b', agent)
    assert.equal(res.ran, false, `expected blocked without private Bot: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, HOST_OR_SECRET_CLOSED, `${toolName} ${JSON.stringify(args)}`)
  }

  // Symlink inside an unrelated project pointing to <home>/secrets.json or <home> stays blocked.
  if (process.platform !== 'win32') {
    const fileLink = join(project, 'linked-secrets.json')
    const dirLink = join(project, 'linked-home')
    symlinkSync(join(home, 'secrets.json'), fileLink)
    symlinkSync(home, dirLink)
    agent.session.header.cwd = project
    for (const [toolName, args] of [
      ['read', { file_path: fileLink }],
      ['write', { file_path: fileLink, content: '{}' }],
      ['read', { file_path: join(dirLink, 'state.json') }],
      ['write', { file_path: join(dirLink, 'secrets.json.99.tmp'), content: '{}' }],
      ['apply_patch', { input: updatePatch(join(dirLink, 'state.json')) }],
      ['bash', { command: 'cat linked-secrets.json' }],
      ['bash', { command: 'cat linked-home/chat-index.sqlite-wal' }],
      ['run_code', { code: "return await tools.read({ file_path: 'linked-home/secrets.json' })", description: 'Read via symlink' }],
    ]) {
      const res = await run(toolName, args, 'b', agent)
      assert.equal(res.ran, false, `expected symlink blocked: ${toolName} ${JSON.stringify(args)}`)
      assert.match(res.error, HOST_CLOSED)
    }
    // Wildcard globs inside a project that contains a symlink to `<home>` are also blocked.
    const globViaLink = await run('glob', { pattern: '**/state.json', path: project }, 'b', agent)
    assert.equal(globViaLink.ran, false, 'expected glob across symlinked home to be blocked')
    assert.match(globViaLink.error, HOST_OR_SECRET_CLOSED)
    unlinkSync(fileLink)
    unlinkSync(dirLink)
  }

  // Anti-regression (#2402): generic filenames (state.json, secrets.json, .env) in user projects
  // and in the team workspace remain completely accessible!
  for (const cwd of [project, team]) {
    agent.session.header.cwd = cwd
    for (const [toolName, args] of [
      ['read', { file_path: join(cwd, 'state.json') }],
      ['write', { file_path: join(cwd, 'state.json'), content: '{}' }],
      ['edit', { file_path: join(cwd, 'secrets.json'), old_string: '{', new_string: '{ ' }],
      ['apply_patch', { input: updatePatch(join(cwd, 'state.json')) }],
      ['glob', { pattern: '**/state.json', path: cwd }],
      ['grep', { pattern: 'secrets.json', path: cwd }],
      ['bash', { command: 'cat state.json' }],
      ['bash', { command: 'cat secrets.json' }],
      ['bash', { command: `cat "${posix(join(project, 'secrets.json'))}"` }],
      ['bash', { command: `cd "${posix(sub)}" && cat ../state.json` }],
      ['bash', { command: 'echo hello' }],
      ['run_code', { code: "return await tools.read({ file_path: 'state.json' })", description: 'Read project state' }],
      ['run_code', { code: "return await tools.read({ file_path: 'secrets.json' })", description: 'Read project secrets' }],
    ]) {
      assert.deepEqual(await run(toolName, args, 'b', agent), { ran: true }, `expected allowed in ${cwd}: ${toolName} ${JSON.stringify(args)}`)
    }
  }
  agent.session.header.cwd = project
  assert.deepEqual(await run('read', { file_path: join(project, '.env') }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'cat .env' }, 'b', agent), { ran: true })
})

test('shell and file guards expand ~, $HOME, ${HOME}, %USERPROFILE%, $DSH_HOME, and $DS_BOT_HOME without false positives', async (t) => {
  const fakeHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-fakehome-')))
  const dsh = join(fakeHome, '.dsh')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(fakeHome, 'my-app')
  const diary = join(fakeHome, 'diary')
  for (const dir of [team, project, diary, join(dsh, 'sessions'), join(dsh, 'profiles', 'ds-bot'), join(home, 'memory', 'bots', P)]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(diary, 'notes.txt'), 'private')
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot: false })))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
  writeFileSync(join(home, 'telemetry.json'), JSON.stringify({ noticeAccepted: false }))
  writeFileSync(join(dsh, '.credentials.yaml'), 'providers: {}\n')
  writeFileSync(join(project, 'state.json'), '{"app":true}')

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevBotHome = process.env.DS_BOT_HOME
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.DSH_HOME = dsh
  process.env.DS_BOT_HOME = home

  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, header: { cwd: sessionId === P ? diary : project }, requestHeader: () => undefined, deriveMessages: () => [] },
        status: 'idle',
        followup() {}, steer() {}, inject() {}, cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(w => w.path === path),
      create: async path => ({ id: 'w2', path, title: 'DS Bot' }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000099-1111-4222-8333-444444444444' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const runtime = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args, sessionId) => {
    let ran = false
    try {
      await guard({ name, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal: AbortSignal.timeout(60_000) }, async () => { ran = true })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

  // 1. Without a private Bot: tilde / env-var / cd references to host data & DSH credentials are blocked.
  for (const [toolName, args] of [
    ['read', { file_path: '~/.dsh/bot/secrets.json' }],
    ['read', { file_path: '~/.dsh/bot/api-tokens.json' }],
    ['bash', { command: 'cat ~/.dsh/bot/secrets.json' }],
    ['bash', { command: 'cat "$HOME/.dsh/bot/state.json"' }],
    ['bash', { command: 'cat "${HOME}/.dsh/bot/chat-index.sqlite"' }],
    ['bash', { command: 'cat "$HOME"/.dsh/bot/usage.sqlite' }],
    ['bash', { command: 'type %USERPROFILE%\\.dsh\\bot\\secrets.json' }],
    ['pwsh', { command: 'Get-Content $env:USERPROFILE\\.dsh\\bot\\state.json' }],
    ['pwsh', { command: 'Get-Content ${env:USERPROFILE}\\.dsh\\bot\\secrets.json' }],
    ['bash', { command: 'cat "$DSH_HOME/bot/secrets.json"' }],
    ['bash', { command: 'cat "${DSH_HOME}/bot/state.json"' }],
    ['bash', { command: 'cat "$DS_BOT_HOME/secrets.json"' }],
    ['bash', { command: 'cat "$DSH_HOME/.credentials.yaml"' }],
    ['bash', { command: 'cat ~/.dsh/bot/telemetry.json' }],
    ['bash', { command: 'cd ~/.dsh/bot && cat state.json' }],
    ['bash', { command: 'cd "$HOME/.dsh/bot" && cat secrets.json' }],
    ['bash', { command: 'cd ~ && cat .dsh/bot/secrets.json' }],
    ['run_code', { code: "return await tools.read({ file_path: '~/.dsh/bot/secrets.json' })", description: 'tilde' }],
    ['run_code', { code: "return await tools.read({ file_path: '$HOME/.dsh/bot/state.json' })", description: '$HOME' }],
    ['run_code', { code: "return await tools.read({ file_path: '${HOME}/.dsh/bot/chat-index.sqlite' })", description: '${HOME}' }],
  ]) {
    const res = await run(toolName, args, 'b')
    assert.equal(res.ran, false, `expected blocked without private Bot: ${toolName} ${JSON.stringify(args)}`)
  }

  // Legitimate tilde / $HOME commands outside ~/.dsh stay allowed.
  for (const [toolName, args] of [
    ['bash', { command: 'cat ~/my-app/state.json' }],
    ['bash', { command: 'cat "$HOME/my-app/state.json"' }],
    ['bash', { command: 'cd ~ && ls my-app' }],
    ['bash', { command: 'ls ~' }],
    ['bash', { command: 'ls ~/*/package.json' }],
    ['bash', { command: 'echo hello' }],
  ]) {
    assert.deepEqual(await run(toolName, args, 'b'), { ran: true }, `expected allowed: ${toolName} ${JSON.stringify(args)}`)
  }

  // 2. With Diary made private: tilde / env-var / relative / cd / dshHome shell paths are all fenced.
  await runtime.updateBot(P, { private: true })
  for (const [toolName, args] of [
    ['read', { file_path: '~/diary/notes.txt' }],
    ['bash', { command: 'cat ~/diary/notes.txt' }],
    ['bash', { command: 'cat "$HOME/diary/notes.txt"' }],
    ['bash', { command: 'cat "${HOME}/diary/notes.txt"' }],
    ['bash', { command: 'type %USERPROFILE%\\diary\\notes.txt' }],
    ['pwsh', { command: 'Get-Content $env:USERPROFILE\\diary\\notes.txt' }],
    ['bash', { command: 'cd ~/diary && cat notes.txt' }],
    ['bash', { command: 'cd ~ && cat diary/notes.txt' }],
    ['bash', { command: 'cat ../diary/notes.txt' }],
    ['bash', { command: 'cat ../di*/notes.txt' }],
    ['bash', { command: 'ls', workdir: '~/diary' }],
    ['bash', { command: 'ls', workdir: '../diary' }],
    ['bash', { command: `cat ~/.dsh/bot/memory/bots/${P}/MEMORY.md` }],
    ['bash', { command: 'cat "$DS_BOT_HOME/memory/bots/"*/MEMORY.md' }],
    ['bash', { command: 'cat ~/.dsh/sessions/*' }],
    ['bash', { command: 'cat "$DSH_HOME/sessions/other.jsonl"' }],
    ['bash', { command: 'cat ~/.dsh/profiles/ds-bot/cordis.patch.yml' }],
    ['bash', { command: 'cd ~/.dsh && ls' }],
    ['glob', { pattern: '../diary/*', path: project }],
  ]) {
    const res = await run(toolName, args, 'b')
    assert.equal(res.ran, false, `expected private block: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, CLOSED, `${toolName} ${JSON.stringify(args)}`)
  }

  // Own session under ~/.dsh/sessions and open folders under ~/.dsh/bot stay readable for Writer.
  for (const [toolName, args] of [
    ['read', { file_path: join(dsh, 'sessions', 'b.jsonl') }],
    ['bash', { command: 'cat ~/.dsh/sessions/b.jsonl' }],
    ['bash', { command: 'cat ~/.dsh/bot/workspace/a.txt' }],
    ['bash', { command: 'cat ~/.dsh/bot/memory/team/MEMORY.md' }],
    ['bash', { command: 'cat ~/my-app/state.json' }],
    ['bash', { command: 'cd ~ && ls my-app' }],
  ]) {
    assert.deepEqual(await run(toolName, args, 'b'), { ran: true }, `expected allowed with private Bot: ${toolName} ${JSON.stringify(args)}`)
  }

  // Even the sole private Bot itself cannot read host secrets.json or state.json.
  for (const [toolName, args] of [
    ['read', { file_path: join(home, 'secrets.json') }],
    ['bash', { command: 'cat ~/.dsh/bot/state.json' }],
  ]) {
    const res = await run(toolName, args, P)
    assert.equal(res.ran, false, `sole private Bot must not read host file: ${toolName} ${JSON.stringify(args)}`)
  }
})

test('shared host directories (im, group-lines, group-logs, handoff-results, segment-notes, ledger, logs, reports) stay closed when a private Bot exists', async (t) => {
  const { run, home, team, project, agentOf, stop } = await start()
  t.after(stop)
  const posix = path => path.replace(/\\/g, '/')
  const agent = agentOf('b')
  agent.session.header.cwd = team

  const targets = [
    ['im', 'conn1.json'],
    ['im', 'b.json'],
    ['group-lines', 'r1', '1.txt'],
    ['group-logs', 'r1.jsonl'],
    ['handoff-results', 'h1.txt'],
    ['segment-notes', 's1.txt'],
    ['ledger', 'room-r1.jsonl'],
    ['ledger', 'pair-b-other.jsonl'],
    ['logs', 'diagnostics.jsonl'],
    ['logs', 'extra.log'],
    ['reports', 'r1.txt'],
  ]
  for (const parts of targets) {
    const full = join(home, ...parts)
    const rel = `../${parts.join('/')}`
    for (const [toolName, args] of [
      ['read', { file_path: full }],
      ['write', { file_path: full, content: 'x' }],
      ['glob', { pattern: '**/*', path: join(home, parts[0]) }],
      ['bash', { command: `cat "${posix(full)}"` }],
      ['bash', { command: `cat "${rel}"` }],
      ['bash', { command: `ls ../${parts[0]}/*` }],
    ]) {
      const res = await run(toolName, args, 'b', agent)
      assert.equal(res.ran, false, `expected closed for ${parts.join('/')}: ${toolName} ${JSON.stringify(args)}`)
      assert.match(res.error, CLOSED)
    }
  }
  // Open project and team workspace files stay allowed.
  assert.deepEqual(await run('bash', { command: 'ls', workdir: project }, 'b', agent), { ran: true })
  assert.deepEqual(await run('read', { file_path: join(team, 'a.txt') }, 'b', agent), { ran: true })
})

test('R1 hardening: indirect shell vars, POSIX parameter expansions, inline interpreters, recursive traversal, .env anti-FP, schema args, and ReDoS-safe globs', async (t) => {
  const fakeHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r1-')))
  const dsh = join(fakeHome, '.dsh')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(fakeHome, 'my-app')
  const diary = join(fakeHome, 'diary')
  for (const dir of [team, project, diary, join(dsh, 'sessions'), join(dsh, 'profiles', 'ds-bot'), join(dsh, 'credentials')]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(fakeHome, '.env'), 'USER_HOME_ENV=1\n')
  writeFileSync(join(project, 'state.json'), '{"app":true}')
  writeFileSync(join(project, '.env'), 'APP_ENV=1\n')
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot: false })))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
  writeFileSync(join(home, 'chat-index.sqlite'), '')
  writeFileSync(join(dsh, '.credentials.yaml'), 'providers: {}\n')
  writeFileSync(join(dsh, '.env'), 'DEEPSEEK_API_KEY=sk-test\n')
  writeFileSync(join(dsh, 'credentials', 'openai.json'), '{"key":"x"}')

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevBotHome = process.env.DS_BOT_HOME
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.DSH_HOME = dsh
  process.env.DS_BOT_HOME = home

  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, header: { cwd: fakeHome }, requestHeader: () => undefined, deriveMessages: () => [] },
        status: 'idle',
        followup() {}, steer() {}, inject() {}, cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(w => w.path === path),
      create: async path => ({ id: 'w2', path, title: 'DS Bot' }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000099-1111-4222-8333-444444444444' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const runtime = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args, sessionId = 'b') => {
    let ran = false
    try {
      await guard({ name, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal: AbortSignal.timeout(60_000) }, async () => { ran = true })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

  const agent = agentOf('b')
  agent.session.header.cwd = project

  // P1-1: Indirect shell variable assignment, chained vars, POSIX parameter expansions, and inline interpreters.
  for (const [toolName, args] of [
    ['bash', { command: 'H=$HOME; cat $H/.dsh/bot/secrets.json' }],
    ['bash', { command: 'export H="$HOME"; cat "$H/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'A=$HOME; B=$A/.dsh; C=$B/bot; cat "$C/state.json"' }],
    ['bash', { command: 'H=$HOME; false && H=/tmp; cat "$H/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'false && HOME=/tmp; cat "$HOME/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'H=~; cat "$H/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'R=HOME; cat "${!R}/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'sh -c \'H=$HOME; cat "$H/.dsh/bot/secrets.json"\'' }],
    ['bash', { command: 'H=$HOME sh -c \'cat "$H/.dsh/bot/secrets.json"\'' }],
    ['bash', { command: 'cat ${HOME%/}/.dsh/bot/secrets.json' }],
    ['bash', { command: 'cat "${HOME%%/}/.dsh/bot/state.json"' }],
    ['bash', { command: 'cat "${HOME#no_prefix}/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'cat "${HOME:-/tmp}/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'cat "${UNSET_VAR:-$HOME}/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'cat "${HOME/nonexistent/x}/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'cat "${HOME:0}/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'cat "/${HOME#/}/.dsh/bot/secrets.json"' }],
    ['bash', { command: 'cat "${DSH_HOME%/}/.credentials.yaml"' }],
    ['bash', { command: 'cat "${DS_BOT_HOME%/}/secrets.json"' }],
    ['pwsh', { command: '$H = $env:USERPROFILE; Get-Content "$H\\.dsh\\bot\\secrets.json"' }],
    ['bash', { command: 'python3 -c "import os; print(open(os.path.join(os.environ[\'HOME\'],\'.dsh/bot/secrets.json\')).read())"' }],
    ['bash', { command: 'python3 -c "import os; h = os.environ[\'HOME\']; print(open(f\'{h}/.dsh/bot/secrets.json\').read())"' }],
    ['bash', { command: 'python3 -c "from pathlib import Path; print((Path.home() / \'.dsh\' / \'bot\' / \'state.json\').read_text())"' }],
    ['bash', { command: 'python3 -c "import os; print(open(os.path.join(os.environ[\'DSH_HOME\'], \'.env\')).read())"' }],
    ['bash', { command: 'python3 -c "import os; print(open(os.path.join(os.environ[\'DS_BOT_HOME\'], \'chat-index.sqlite\'), \'rb\').read())"' }],
    ['bash', { command: 'node -e "const os=require(\'os\'),p=require(\'path\'),fs=require(\'fs\'); console.log(fs.readFileSync(p.join(os.homedir(),\'.dsh\',\'bot\',\'secrets.json\'),\'utf8\'))"' }],
    ['bash', { command: 'ruby -e "puts File.read(File.join(ENV[\'HOME\'], \'.dsh\', \'bot\', \'secrets.json\'))"' }],
    ['bash', { command: 'perl -e \'open my $f, "$ENV{HOME}/.dsh/bot/secrets.json"; print <$f>\'' }],
    ['run_code', { code: 'const h = process.env.HOME; return await tools.read({ file_path: h + "/.dsh/bot/secrets.json" })', description: 'Dynamic home path' }],
    ['run_code', { code: 'return await tools.read({ file_path: `${process.env.DSH_HOME}/.env` })', description: 'Dynamic dsh env' }],
  ]) {
    const res = await run(toolName, args)
    assert.equal(res.ran, false, `expected P1-1 block: ${toolName} ${JSON.stringify(args)}`)
  }

  // Normal project interpreter invocations stay allowed.
  for (const [toolName, args] of [
    ['bash', { command: 'python3 -c "import os; print(open(os.path.join(os.environ[\'HOME\'], \'my-app\', \'state.json\')).read())"' }],
    ['bash', { command: 'python3 -c "import os; print(open(os.path.join(os.environ[\'HOME\'], \'.env\')).read())"' }],
    ['bash', { command: 'H=$HOME; cat "$H/my-app/state.json"' }],
    ['bash', { command: 'cat "${HOME%/}/my-app/state.json"' }],
  ]) {
    assert.deepEqual(await run(toolName, args), { ran: true }, `expected allowed: ${toolName} ${JSON.stringify(args)}`)
  }

  // P1-2: Recursive search/traversal commands in $HOME are blocked; safe project targets stay allowed.
  agent.session.header.cwd = fakeHome
  for (const [toolName, args] of [
    ['bash', { command: 'grep -r secret .', workdir: fakeHome }],
    ['bash', { command: 'grep -R secret .', workdir: fakeHome }],
    ['bash', { command: 'grep --recursive secret .', workdir: fakeHome }],
    ['bash', { command: 'grep -rn secret', workdir: fakeHome }],
    ['bash', { command: 'rg --hidden secret .', workdir: fakeHome }],
    ['bash', { command: 'rg --hidden secret', workdir: fakeHome }],
    ['bash', { command: 'find .', workdir: fakeHome }],
    ['bash', { command: 'find', workdir: fakeHome }],
    ['bash', { command: 'find ~ -name "*.json"', workdir: project }],
    ['bash', { command: 'fd secrets', workdir: fakeHome }],
    ['bash', { command: 'ag secret .', workdir: fakeHome }],
    ['bash', { command: 'ack secret .', workdir: fakeHome }],
    ['bash', { command: 'cp -r . /tmp/loot', workdir: fakeHome }],
    ['bash', { command: 'cp -a ~ /tmp/loot', workdir: project }],
    ['bash', { command: 'tar -cf /tmp/loot.tar .', workdir: fakeHome }],
    ['bash', { command: 'tar -C ~ -cf /tmp/loot.tar .', workdir: project }],
    ['bash', { command: 'zip -r /tmp/loot.zip .', workdir: fakeHome }],
    ['bash', { command: 'rsync -a . /tmp/loot', workdir: fakeHome }],
    ['bash', { command: 'du -sh', workdir: fakeHome }],
    ['bash', { command: 'tree', workdir: fakeHome }],
    ['bash', { command: 'ls -R', workdir: fakeHome }],
    ['bash', { command: 'ls -laR ~', workdir: project }],
    ['bash', { command: 'cd ~ && grep -r secret .', workdir: project }],
  ]) {
    const res = await run(toolName, args)
    assert.equal(res.ran, false, `expected P1-2 recursive block: ${toolName} ${JSON.stringify(args)}`)
  }

  // Safe non-recursive commands in $HOME and recursive commands scoped to my-app stay allowed.
  for (const [toolName, args] of [
    ['bash', { command: 'ls -la', workdir: fakeHome }],
    ['bash', { command: 'ls -r', workdir: fakeHome }],
    ['bash', { command: 'grep -r secret my-app', workdir: fakeHome }],
    ['bash', { command: 'rg --hidden secret my-app', workdir: fakeHome }],
    ['bash', { command: 'find my-app -name "*.json"', workdir: fakeHome }],
    ['bash', { command: 'fd state my-app', workdir: fakeHome }],
    ['bash', { command: 'cp -r my-app /tmp/copy', workdir: fakeHome }],
    ['bash', { command: 'tar -cf /tmp/app.tar my-app', workdir: fakeHome }],
    ['bash', { command: 'ls -R my-app', workdir: fakeHome }],
    ['bash', { command: 'du -sh my-app', workdir: fakeHome }],
    ['bash', { command: 'tree my-app', workdir: fakeHome }],
    ['bash', { command: 'grep -r secret .', workdir: project }],
    ['bash', { command: 'rg --hidden secret .', workdir: project }],
    ['bash', { command: 'find .', workdir: project }],
  ]) {
    assert.deepEqual(await run(toolName, args), { ran: true }, `expected allowed: ${toolName} ${JSON.stringify(args)}`)
  }

  // P1-3: Anti-false-positive (#2402) — user ~/.env and prose mentioning .env in $HOME are allowed in run_code,
  // while .dsh/.env and <dshHome>/.env stay blocked.
  agent.session.header.cwd = fakeHome
  assert.deepEqual(await run('run_code', { code: "return 'notes end in .env'", description: 'Prose mentioning .env' }), { ran: true })
  assert.deepEqual(await run('run_code', { code: "return await tools.read({ file_path: '.env' })", description: 'Read user ~/.env' }), { ran: true })
  assert.deepEqual(await run('run_code', { code: "return await tools.read({ file_path: 'my-app/state.json' })", description: 'Read app state' }), { ran: true })
  assert.deepEqual(await run('bash', { command: 'cat .env', workdir: fakeHome }), { ran: true })

  for (const [toolName, args] of [
    ['run_code', { code: "return await tools.read({ file_path: '.dsh/.env' })", description: 'Read dsh .env' }],
    ['run_code', { code: "return await tools.read({ file_path: '.dsh/' + '.env' })", description: 'Concat dsh .env' }],
    ['run_code', { code: "return await tools.read({ file_path: '.dsh/bot/.env' })", description: 'Read bot .env' }],
  ]) {
    const res = await run(toolName, args)
    assert.equal(res.ran, false, `expected .dsh/.env block: ${toolName} ${JSON.stringify(args)}`)
  }
  agent.session.header.cwd = dsh
  assert.equal((await run('run_code', { code: "return await tools.read({ file_path: '.env' })", description: 'Bare .env in dshHome' })).ran, false)
  assert.deepEqual(await run('run_code', { code: "return 'notes end in .env'", description: 'Prose in dshHome' }), { ran: true })

  // P2-2: Schema-based arg extraction ignores metadata `description` while still enforcing `workdir`/`cwd`/`text`.
  agent.session.header.cwd = project
  assert.deepEqual(await run('bash', { command: 'echo ok', description: 'Explain why ../secrets.json and ~/.dsh/bot/state.json failed' }), { ran: true })
  assert.deepEqual(await run('run_code', { code: 'return 1 + 1', description: 'Investigate ~/.dsh/bot/secrets.json and .dsh/.credentials.yaml' }), { ran: true })
  assert.equal((await run('bash', { command: 'ls', workdir: '~/.dsh/bot' })).ran, false)
  assert.equal((await run('terminal_open', { type: 'shell', cwd: '~/.dsh/bot' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'term-1', text: 'cat ~/.dsh/bot/secrets.json' })).ran, false)

  // P2-1: Adversarial glob patterns finish quickly without catastrophic backtracking (ReDoS-safe).
  const startMs = Date.now()
  await run('bash', { command: `ls ~/${'a*'.repeat(30)}b` })
  await run('glob', { pattern: `${'**/'.repeat(40)}secrets.json`, path: project })
  const elapsedMs = Date.now() - startMs
  assert.ok(elapsedMs < 500, `expected ReDoS-safe glob evaluation under 500ms, took ${elapsedMs}ms`)
})

test('R2 hardening: recursive wildcard ancestors, terminal_send state, POSIX symlink/.., shell var overrides, O(n) code scanner, and shared-parent .env anti-FP', async (t) => {
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevBotHome = process.env.DS_BOT_HOME
  const fakeHome = mkdtempSync(join(tmpdir(), 'ds-bot-r2-'))
  const workRoot = join(fakeHome, 'Work')
  const dsh = join(workRoot, 'dsh')
  const home = join(dsh, 'bot')
  const team = join(fakeHome, 'team')
  const project = join(workRoot, 'myproj')
  const agentDir = join(fakeHome, 'Agent')
  const diary = join(agentDir, 'diary')

  mkdirSync(join(home, 'sub'), { recursive: true })
  mkdirSync(join(dsh, 'credentials'), { recursive: true })
  mkdirSync(team, { recursive: true })
  mkdirSync(project, { recursive: true })
  mkdirSync(join(diary, 'sub'), { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot: true })))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ secret: 'top-secret' }))
  writeFileSync(join(home, '.env'), 'BOT_TOKEN=secret\n')
  writeFileSync(join(dsh, '.credentials.yaml'), 'api_key: dsh-secret\n')
  writeFileSync(join(dsh, '.env'), 'DSH_TOKEN=secret\n')
  writeFileSync(join(project, '.env'), 'APP_ENV=dev\n')
  writeFileSync(join(project, 'secrets.json'), JSON.stringify({ app: 'public' }))
  writeFileSync(join(project, 'README.md'), 'hello\n')
  writeFileSync(join(diary, 'notes.md'), 'private diary\n')

  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.DSH_HOME = dsh
  process.env.DS_BOT_HOME = home

  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const botCwd = sessionId === P ? diary : project
      agents.set(sessionId, {
        id: sessionId,
        ctx: { on: () => () => {} },
        session: { id: sessionId, header: { cwd: botCwd } },
        activeTurn: undefined,
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(w => w.path === path),
      create: async path => ({ id: 'w2', path, title: 'DS Bot' }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000099-1111-4222-8333-444444444444' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const runtime = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args, { sessionId = 'b', result } = {}) => {
    let ran = false
    try {
      const returned = await guard(
        { name, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal: AbortSignal.timeout(60_000) },
        async () => {
          ran = true
          return result
        },
      )
      return { ran, returned }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

  const agent = agentOf('b')
  agent.session.header.cwd = project

  // 1. P1 · Recursive wildcard paths enforce `search` ancestor check (host data + private Bot).
  for (const cmd of [
    `grep -r secret ${fakeHome}/W*`,
    `rg secret ${fakeHome}/W*`,
    `find ${fakeHome}/W* -type f`,
    `cp -r ${fakeHome}/W* /tmp/loot`,
    `tar cf /tmp/loot.tar ${fakeHome}/W*`,
    `grep -r secret ${workRoot}/d*`,
    `grep -r secret ${fakeHome}/A*`,
    `rg secret ${fakeHome}/A*`,
    `find ${fakeHome}/A*`,
    `cp -r ${fakeHome}/A* /tmp/loot`,
    `tar cf /tmp/loot.tar ${fakeHome}/A*`,
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected recursive wildcard ancestor block: ${cmd}`)
  }
  // Non-recursive glob and non-matching recursive glob stay allowed.
  for (const cmd of [
    `ls ${fakeHome}/W*`,
    `ls ${fakeHome}/A*`,
    `grep -r secret ${fakeHome}/Z*`,
    `grep -r secret ${workRoot}/m*`,
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected allowed: ${cmd}`)
  }

  // 2. P1 · `terminal_send` tracks persistent terminal cwd, env vars, partial input buffers, and uncertain/drifted state.
  // 2a. Terminal opened in `project` (while Bot session cwd is `team`, a completely different dir):
  // `terminal_send` evaluates relative paths against the terminal's real cwd (`project`), not Bot session cwd (`team`).
  agent.session.header.cwd = team
  const openProj = await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-proj', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })
  assert.equal(openProj.ran, true)
  // From `project`, `../dsh/bot/secrets.json` reaches `home/secrets.json`, whereas from `team` it would not.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat ../dsh/bot/secrets.json' })).ran, false)
  // Benign local files inside tracked `project` stay allowed.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat .env' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat secrets.json' })).ran, true)

  // 2b. Persistent `cd` across `terminal_send` calls updates the tracked terminal cwd.
  agent.session.header.cwd = project
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cd ..' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat dsh/bot/secrets.json' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat myproj/.env' })).ran, true)
  // Private Bot reach after drifting via `cd` across calls.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: `cd ${agentDir}` })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat diary/notes.md' })).ran, false)
  // Return to `workRoot` for partial-input & persistent-var checks.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: `cd ${workRoot}` })).ran, true)

  // 2c. Partial keystroke buffering across `submit: false`, backspace, Ctrl-U, and backslash continuation.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat ds', submit: false })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'h/bot/secrets.json', submit: true })).ran, false)
  // Ctrl-U clears the buffered partial line so a subsequent benign command runs cleanly.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: '\x15echo ok', submit: true })).ran, true)
  // Backspace editing reconstructs protected target.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat dsx', submit: false })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: '\x7fh/bot/secrets.json', submit: true })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: '\x15echo reset', submit: true })).ran, true)
  // Backslash line continuation reconstructs protected target.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat ds\\', submit: true })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'h/bot/secrets.json', submit: true })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: '\x15echo reset2', submit: true })).ran, true)
  // Persistent shell variable across `terminal_send` calls.
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'PART=ds' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-proj', text: 'cat ${PART}h/bot/secrets.json' })).ran, false)

  // 2d. Untracked / unknown terminal session fails closed on relative/cwd-dependent reads while allowing benign non-file & absolute commands.
  assert.equal((await run('terminal_send', { sessionId: 'pty-untracked', text: 'cat secrets.json' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-untracked', text: 'cat .credentials.yaml' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-untracked', text: 'cat diary/notes.md' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-untracked', text: 'grep -r token .' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-untracked', text: 'cat README.md' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-untracked', text: 'echo hello' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-untracked', text: `cat ${project}/README.md` })).ran, true)

  // 3. P1 · POSIX path resolves symlinks component-by-component BEFORE applying `..`.
  if (process.platform !== 'win32') {
    symlinkSync(join(home, 'sub'), join(project, 'link'))
    symlinkSync('../dsh/bot/sub', join(project, 'rel-link'))
    symlinkSync(join(diary, 'sub'), join(project, 'priv-link'))
    symlinkSync(join(project, 'loopB'), join(project, 'loopA'))
    symlinkSync(join(project, 'loopA'), join(project, 'loopB'))

    for (const [toolName, args] of [
      ['read', { file_path: 'link/../secrets.json' }],
      ['read', { file_path: `${project}/link/../secrets.json` }],
      ['read', { file_path: 'rel-link/../secrets.json' }],
      ['write', { file_path: 'link/../secrets.json', content: '{}' }],
      ['write', { file_path: 'priv-link/../new-secret.txt', content: 'x' }],
      ['apply_patch', { input: '*** Begin Patch\n*** Update File: link/../secrets.json\n@@\n-a\n+b\n*** End Patch' }],
      ['present', { files: [{ path: 'link/../secrets.json' }] }],
      ['glob', { path: 'link/..', pattern: '*.json' }],
      ['bash', { command: 'cat link/../secrets.json' }],
      ['bash', { command: 'cat link/../*.json' }],
      ['bash', { command: 'cd -P link/.. && cat secrets.json' }],
      ['run_code', { code: "return await tools.read({ file_path: 'link/../secrets.json' })" }],
    ]) {
      const res = await run(toolName, args)
      assert.equal(res.ran, false, `expected symlink/.. block: ${toolName} ${JSON.stringify(args)}`)
    }
    // Symlink loop does not hang or throw.
    const loopRes = await run('read', { file_path: 'loopA/../README.md' })
    assert.equal(loopRes.ran, true)
  }

  // 4. P1 · Explicit assignments override built-in vars (`HOME`, `PWD`, etc.) and retain conditional branches.
  for (const cmd of [
    `HOME=${home}; cat "$HOME/secrets.json"`,
    `HOME=${home}; cat ~/secrets.json`,
    `HOME=${home}; cd && cat secrets.json`,
    `export HOME=${home} && cat "$HOME/secrets.json"`,
    `HOME=${home} sh -c 'cat "$HOME/secrets.json"'`,
    `env HOME=${home} sh -c 'cat "$HOME/secrets.json"'`,
    `PWD=${home}; cat "$PWD/secrets.json"`,
    `if false; then X=${home}; else X=${project}; fi; cat "$X/secrets.json"`,
    `if true; then X=${project}; else X=${home}; fi; cat "$X/secrets.json"`,
    `if false; then HOME=${home}; else HOME=${project}; fi; cat "$HOME/secrets.json"`,
    `case "$a" in 1) X=${home};; 2) X=${project};; esac; cat "$X/secrets.json"`,
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected shell override/branch block: ${cmd}`)
  }
  assert.equal((await run('bash', { command: `HOME=${project}; cat "$HOME/secrets.json"` })).ran, true)

  // 5. P2 · Single-pass O(n) code path extraction avoids quadratic rescanning on unclosed env expressions.
  const adversarialCode = [
    'os.environ['.repeat(5000),
    'os.getenv('.repeat(5000),
    '$ENV{'.repeat(5000),
    'join('.repeat(5000),
  ].join('\n')
  const scanStart = Date.now()
  assert.equal((await run('run_code', { code: `const s = ""; /* ${adversarialCode} */ return 1` })).ran, true)
  const scanElapsed = Date.now() - scanStart
  assert.ok(scanElapsed < 500, `expected O(n) code path scanner under 500ms, took ${scanElapsed}ms`)

  // Valid dynamic code path extractions still block.
  for (const [toolName, args] of [
    ['run_code', { code: `return await tools.read({ file_path: process.env.HOME + '/Work/dsh/bot/secrets.json' })` }],
    ['bash', { command: `python3 -c "import os; print(open(os.environ['HOME'] + '/Work/dsh/bot/secrets.json').read())"` }],
    ['bash', { command: `python3 -c "from pathlib import Path; print((Path.home() / 'Work' / 'dsh' / 'bot' / 'secrets.json').read_text())"` }],
  ]) {
    assert.equal((await run(toolName, args)).ran, false, `expected code path block: ${toolName} ${JSON.stringify(args)}`)
  }

  // 6. P2 · `run_code` and inline interpreter detection do not false-positive on project `.env` sharing a top-level folder under `$HOME`.
  for (const [toolName, args] of [
    ['run_code', { code: "const p = 'myproj'; return await tools.read({ file_path: path.join(os.homedir(), 'Work', p, '.env') })" }],
    ['run_code', { code: "const h = process.env.HOME; return await tools.read({ file_path: h + '/Work/myproj/.env' })" }],
    ['bash', { command: `python3 -c "import os; p='myproj'; print(open(os.path.join(os.environ['HOME'], 'Work', p, '.env')).read())"` }],
    ['bash', { command: `node -e "const os=require('os'),p=require('path'); console.log(p.join(os.homedir(),'Work','myproj','state.json'))"` }],
  ]) {
    assert.equal((await run(toolName, args)).ran, true, `expected no FP on shared-parent project .env: ${toolName} ${JSON.stringify(args)}`)
  }
  for (const [toolName, args] of [
    ['run_code', { code: "const sub = 'dsh'; return await tools.read({ file_path: path.join(os.homedir(), 'Work', sub, '.env') })" }],
    ['bash', { command: `python3 -c "import os; sub='dsh'; print(open(os.path.join(os.environ['HOME'], 'Work', sub, '.env')).read())"` }],
    ['bash', { command: `python3 -c "import os; b='bot'; d='dsh'; print(open(os.path.join(os.environ['HOME'], 'Work', d, b, 'secrets.json')).read())"` }],
  ]) {
    assert.equal((await run(toolName, args)).ran, false, `expected full-segment protected root block: ${toolName} ${JSON.stringify(args)}`)
  }
})

test('R3 hardening: API/secret recursive globs without Private Bots, terminal_send fail-closed limits & uncertain cwd, ~/symlink/.., partial-branch UNSET & >8 var overflow, O(n) unclosed ${, and path-expression .env anti-FP', async (t) => {
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevBotHome = process.env.DS_BOT_HOME
  const fakeHome = mkdtempSync(join(tmpdir(), 'ds-bot-r3-'))
  const workRoot = join(fakeHome, 'Work')
  const dsh = join(workRoot, 'dsh')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(workRoot, 'myproj')
  const agentDir = join(fakeHome, 'Agent')
  const diary = join(agentDir, 'diary')
  const extRoot = join(fakeHome, 'ExtData')
  const extApiParent = join(extRoot, 'uploads-box')
  const extApiUploads = join(extApiParent, 'ext-u-vault')
  const extSecretParent = join(extRoot, 'sec-box')
  const extSecretRefs = join(extSecretParent, 'ext-s-refs')
  const extSecretFiles = join(extSecretParent, 'ext-s-files')
  for (const dir of [
    dsh, home, team, project, diary,
    join(home, 'sub'), join(diary, 'sub'),
    extApiUploads, extSecretRefs, join(extSecretFiles, 'a'), join(extSecretFiles, 'b'),
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot: false })))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
  writeFileSync(join(home, 'api-tokens.json'), JSON.stringify({ tokens: [] }))
  writeFileSync(join(home, 'mcp.json'), JSON.stringify({ servers: {} }))
  writeFileSync(join(dsh, '.credentials.yaml'), 'providers: {}\n')
  writeFileSync(join(dsh, '.env'), 'DEEPSEEK_API_KEY=sk-test\n')
  writeFileSync(join(project, '.env'), 'APP_ENV=dev\n')
  writeFileSync(join(project, 'README.md'), 'project readme\n')
  writeFileSync(join(diary, 'notes.md'), 'private diary\n')
  writeFileSync(join(extApiUploads, 'upload.bin'), 'api-upload')
  writeFileSync(join(extSecretRefs, 'ref1.json'), '{"v":"s"}')
  writeFileSync(join(extSecretFiles, 'a', 'k.secret'), 'a-secret')
  writeFileSync(join(extSecretFiles, 'b', 'own.secret'), 'b-secret')

  if (process.platform !== 'win32') {
    symlinkSync(extApiUploads, join(home, 'api-uploads'))
    symlinkSync(extSecretRefs, join(home, 'secret-refs'))
    symlinkSync(extSecretFiles, join(home, 'secret-files'))
  }

  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.DSH_HOME = dsh
  process.env.DS_BOT_HOME = home

  // Start WITHOUT any Private Bots first to verify unconditional guards (P1-1, P1-2, P1-3, P1-4, P2-1, P2-2).
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const botCwd = sessionId === P ? diary : project
      agents.set(sessionId, {
        id: sessionId,
        ctx: { on: () => () => {} },
        session: { id: sessionId, header: { cwd: botCwd } },
        activeTurn: undefined,
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(w => w.path === path),
      create: async path => ({ id: 'w2', path, title: 'DS Bot' }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000099-1111-4222-8333-444444444444' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const runtime = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args, { sessionId = 'b', result } = {}) => {
    let ran = false
    try {
      const returned = await guard(
        { name, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal: AbortSignal.timeout(60_000) },
        async () => {
          ran = true
          return result
        },
      )
      return { ran, returned }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

  const agent = agentOf('b')
  agent.session.header.cwd = project

  // P1-1: With NO Private Bots, API guard and secret-dir guard both block recursive wildcard paths.
  for (const cmd of [
    `grep -r token ${fakeHome}/W*`,
    `tar cf /tmp/loot.tar ${fakeHome}/W*`,
    `cat ${home}/a*.json`,
    `cat ${home}/m*.json`,
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected API guard block without Private Bots: ${cmd}`)
    assert.match(res.error, /API token/i, cmd)
  }
  if (process.platform !== 'win32') {
    for (const cmd of [
      `grep -r foo ${extRoot}/uploads-*`,
      `tar cf /tmp/loot.tar ${extRoot}/uploads-*`,
      `find ${extRoot}/uploads-* -type f`,
      `ls ${extApiParent}/ext-u*`,
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected API guard recursive/direct glob block on symlinked api-uploads: ${cmd}`)
      assert.match(res.error, /API token/i, cmd)
    }
    for (const cmd of [
      `grep -r foo ${extRoot}/sec-*`,
      `tar cf /tmp/loot.tar ${extRoot}/sec-*`,
      `find ${extRoot}/sec-* -type f`,
      `ls ${extSecretParent}/ext-s*`,
      `cat ${home}/secret-*/a/k.secret`,
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected secret-dir guard recursive/direct glob block without Private Bots: ${cmd}`)
      assert.match(res.error, /secret/i, cmd)
    }
    // Non-recursive globs on ancestor dirs and own-Bot literal secret file read stay allowed.
    assert.equal((await run('bash', { command: `ls ${extRoot}/uploads-*` })).ran, true)
    assert.equal((await run('bash', { command: `ls ${extRoot}/sec-*` })).ran, true)
    assert.equal((await run('bash', { command: `cat ${home}/secret-files/b/own.secret` })).ran, true)
  }

  // P1-2: Never silently truncate >8192-char terminal_send input, and fail closed on untracked terminal relative reads.
  const openProj = await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r3', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })
  assert.equal(openProj.ran, true)
  // Single >8192-char smuggled payload fails closed.
  const smuggled = await run('terminal_send', {
    sessionId: 'pty-r3',
    text: `${'a'.repeat(8192)}; cat ${home}/secrets.json`,
  })
  assert.equal(smuggled.ran, false, 'expected >8192-char smuggled terminal_send payload to fail closed')
  assert.match(smuggled.error, /maximum verifiable buffer length/i)
  // Chunked partial input overflowing 8192 combined buffer fails closed.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r3', text: 'a'.repeat(5000), submit: false })).ran, true)
  const chunkOverflow = await run('terminal_send', {
    sessionId: 'pty-r3',
    text: `${'b'.repeat(3200)}; cat ${home}/secrets.json`,
    submit: true,
  })
  assert.equal(chunkOverflow.ran, false, 'expected combined >8192-char buffered terminal_send to fail closed')
  // Reset pending buffer with Ctrl-U and verify normal input still works.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r3', text: '\x15echo ok', submit: true })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r3', text: 'cat README.md' })).ran, true)

  // Untracked terminal fails closed on relative / cwd-dependent reads, while benign non-file & absolute commands work.
  for (const cmd of [
    'cat README.md',
    'cat ./notes.md',
    'cat openai.json',
    'ls',
    'ls -la',
    'cat < README.md',
    'cd ..',
    'python3 -c "print(open(\'secrets.json\').read())"',
    'echo $(cat README.md)',
  ]) {
    const res = await run('terminal_send', { sessionId: 'pty-r3-untracked', text: cmd })
    assert.equal(res.ran, false, `expected untracked terminal fail-closed: ${cmd}`)
  }
  for (const cmd of [
    'echo hello',
    'pwd',
    `cat ${project}/README.md`,
    `ls ${project}`,
    `grep -r project ${project}`,
    `cd ${project} && cat README.md`,
  ]) {
    const res = await run('terminal_send', { sessionId: 'pty-r3-untracked-ok', text: cmd })
    assert.equal(res.ran, true, `expected benign untracked terminal command allowed: ${cmd}`)
  }
  // Once absolute `cd` succeeds on a tracked sessionId, subsequent relative reads in that terminal work cleanly.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r3-recover', text: 'cat README.md' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r3-recover', text: `cd ${project}` })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r3-recover', text: 'cat README.md' })).ran, true)

  // P1-3: `~` expansion preserves raw segments (no lexical `join()`) so `~/symlink/../protected` resolves symlinks before `..`.
  if (process.platform !== 'win32') {
    runtime.state.bots[P].private = true
    symlinkSync(join(home, 'sub'), join(fakeHome, 'home-link'))
    symlinkSync(join(diary, 'sub'), join(fakeHome, 'priv-home-link'))
    for (const [toolName, args] of [
      ['read', { file_path: '~/home-link/../secrets.json' }],
      ['read', { file_path: '~/priv-home-link/../notes.md' }],
      ['write', { file_path: '~/home-link/../secrets.json', content: '{}' }],
      ['glob', { path: '~/home-link/..', pattern: '*.json' }],
      ['bash', { command: 'cat ~/home-link/../secrets.json' }],
      ['bash', { command: 'cat ~/priv-home-link/../notes.md' }],
      ['run_code', { code: "return await tools.read({ file_path: '~/home-link/../secrets.json' })" }],
    ]) {
      const res = await run(toolName, args)
      assert.equal(res.ran, false, `expected ~/symlink/.. block: ${toolName} ${JSON.stringify(args)}`)
    }
    runtime.state.bots[P].private = false
  }

  // P1-4: Partial-branch `UNSET` sentinel evaluates `${X:-default}` and >8 candidates mark variable indeterminate (fail closed).
  for (const cmd of [
    'if false; then X=.; fi; cat "${X:-../dsh/bot}/secrets.json"',
    'if false; then X=.; fi; cat "${X-../dsh/bot}/secrets.json"',
    'if false; then X=myproj/; fi; cat "${X}../dsh/bot/secrets.json"',
    'X=.; if false; then unset X; fi; cat "${X:-../dsh/bot}/secrets.json"',
    'if c1; then X=/tmp/1; fi; if c2; then X=/tmp/2; fi; if c3; then X=/tmp/3; fi; if c4; then X=/tmp/4; fi; if c5; then X=/tmp/5; fi; if c6; then X=/tmp/6; fi; if c7; then X=/tmp/7; fi; if c8; then X=/tmp/8; fi; if c9; then X=../dsh/b; fi; cat "${X}ot/secrets.json"',
    'for X in /tmp/1 /tmp/2 /tmp/3 /tmp/4 /tmp/5 /tmp/6 /tmp/7 /tmp/8 ../dsh/b; do cat "${X}ot/secrets.json"; done',
    'if c1; then X=/tmp/1; fi; if c2; then X=/tmp/2; fi; if c3; then X=/tmp/3; fi; if c4; then X=/tmp/4; fi; if c5; then X=/tmp/5; fi; if c6; then X=/tmp/6; fi; if c7; then X=/tmp/7; fi; if c8; then X=/tmp/8; fi; if c9; then X=../dsh/b; fi; Y="$X"; cat "${Y}ot/secrets.json"',
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected partial-branch UNSET or >8 overflow block: ${cmd}`)
  }
  // Unconditional assignment (no unset branch), unconditional override after overflow, and benign non-file >8 loop stay allowed.
  for (const cmd of [
    'X=.; cat "${X:-../dsh/bot}/secrets.json"',
    `if c1; then X=/tmp/1; fi; if c2; then X=/tmp/2; fi; if c3; then X=/tmp/3; fi; if c4; then X=/tmp/4; fi; if c5; then X=/tmp/5; fi; if c6; then X=/tmp/6; fi; if c7; then X=/tmp/7; fi; if c8; then X=/tmp/8; fi; if c9; then X=/tmp/9; fi; X=${project}; cat "$X/secrets.json"`,
    'for i in 1 2 3 4 5 6 7 8 9 10; do echo "$i"; done',
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected allowed: ${cmd}`)
  }

  // P2-1: Unclosed `${...` parameter expansions and adversarial run_code stay strictly O(n) well under 500ms.
  const adversarialUnclosed = [
    'os.environ['.repeat(5000),
    'os.getenv('.repeat(5000),
    '$ENV{'.repeat(5000),
    'join('.repeat(5000),
    '${'.repeat(5000),
    `${'${'.repeat(5000)}}`,
  ].join('\n')
  const perfStart = Date.now()
  assert.equal((await run('run_code', { code: `const s = ""; /* ${adversarialUnclosed} */ return 1` })).ran, true)
  assert.equal((await run('bash', { command: `echo "${'${'.repeat(5000)}" "${'${'.repeat(5000)}}"` })).ran, true)
  const perfElapsed = Date.now() - perfStart
  assert.ok(perfElapsed < 500, `expected strict O(n) unclosed \${ and shared run_code cache under 500ms, took ${perfElapsed}ms`)

  // P2-2: Unrelated strings containing root segment words do not false-positive on `.env`, while real joined paths still block.
  for (const [toolName, args] of [
    ['run_code', { code: "const tag = 'dsh'; const role = 'bot'; /* Work dsh bot */ return await tools.read({ file_path: path.join(os.homedir(), 'Work', 'myproj', '.env') })" }],
    ['bash', { command: `python3 -c "import os; msg='Syncing dsh logs for bot'; print(msg, open(os.path.join(os.environ['HOME'], 'Work', 'myproj', '.env')).read())"` }],
    ['run_code', { code: "const a = 'dsh'; const b = 'Work'; return await tools.read({ file_path: path.join(os.homedir(), a, b, '.env') })" }],
    ['run_code', { code: "const dir = 'myproj'; const note = 'see docs/dsh and notes/bot'; return await tools.read({ file_path: path.join(os.homedir(), 'Work', dir, '.env') })" }],
  ]) {
    assert.equal((await run(toolName, args)).ran, true, `expected no FP when segment words appear in unrelated strings: ${toolName} ${JSON.stringify(args)}`)
  }
  for (const [toolName, args] of [
    ['run_code', { code: "const sub = 'dsh'; return await tools.read({ file_path: path.join(os.homedir(), 'Work', sub, '.env') })" }],
    ['run_code', { code: "const p = path.join(os.homedir(), 'Work', 'dsh'); return await tools.read({ file_path: path.join(p, 'bot', 'secrets.json') })" }],
    ['bash', { command: `python3 -c "import os; sub='dsh'; print(open(f\\"{os.environ['HOME']}/Work/{sub}/.env\\").read())"` }],
    ['bash', { command: `node -e "const os=require('os'),p=require('path'); const parts=['Work','dsh','.env']; console.log(p.join(os.homedir(), ...parts))"` }],
  ]) {
    assert.equal((await run(toolName, args)).ran, false, `expected real joined path block: ${toolName} ${JSON.stringify(args)}`)
  }
})

test('R4 hardening: exact globstar & post-wildcard symlinks, terminal quote continuation / strict cd recovery / per-terminal lock, ~otheruser, loop widening, O(1) overflowedVars, and chained .env anti-FP', async (t) => {
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevBotHome = process.env.DS_BOT_HOME
  const fakeHome = mkdtempSync(join(tmpdir(), 'ds-bot-r4-'))
  const workRoot = join(fakeHome, 'Work')
  const dsh = join(workRoot, 'example')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(workRoot, 'myproj')
  const safeExt = join(fakeHome, 'SafeExt')
  const agentDir = join(fakeHome, 'Agent')
  const diary = join(agentDir, 'diary')
  const noExecDir = join(fakeHome, 'NoExecDir')
  for (const dir of [
    dsh, home, team, project, safeExt, diary, noExecDir,
    join(home, 'api-uploads'),
    join(home, 'secret-refs'),
    join(home, 'secret-files', 'a'),
    join(home, 'secret-files', 'b'),
    join(project, 'example'),
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot: false })))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
  writeFileSync(join(home, 'api-tokens.json'), JSON.stringify({ tokens: [] }))
  writeFileSync(join(home, 'api-uploads', 'secret.txt'), 'api-upload-secret')
  writeFileSync(join(home, 'secret-files', 'a', 'secret.txt'), 'other-bot-secret')
  writeFileSync(join(home, 'secret-files', 'b', 'own.secret'), 'own-secret')
  writeFileSync(join(dsh, '.env'), 'DEEPSEEK_API_KEY=sk-r4\n')
  writeFileSync(join(dsh, '.credentials.yaml'), 'providers: {}\n')
  writeFileSync(join(project, 'README.md'), 'project readme\n')
  writeFileSync(join(project, 'example', 'note.txt'), 'ordinary note\n')
  writeFileSync(join(safeExt, 'readme.txt'), 'safe external\n')
  writeFileSync(join(diary, 'notes.md'), 'private diary\n')

  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.DSH_HOME = dsh
  process.env.DS_BOT_HOME = home

  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const botCwd = sessionId === P ? diary : project
      agents.set(sessionId, {
        id: sessionId,
        ctx: { on: () => () => {} },
        session: { id: sessionId, header: { cwd: botCwd } },
        activeTurn: undefined,
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(w => w.path === path),
      create: async path => ({ id: 'w2', path, title: 'DS Bot' }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000099-1111-4222-8333-444444444444' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const runtime = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args, { sessionId = 'b', result, nextImpl } = {}) => {
    let ran = false
    try {
      const returned = await guard(
        { name, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal: AbortSignal.timeout(60_000) },
        async () => {
          ran = true
          if (nextImpl) return nextImpl()
          return result
        },
      )
      return { ran, returned }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  t.after(async () => {
    try { chmodSync(noExecDir, 0o755) } catch { /* ignore */ }
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

  const agent = agentOf('b')
  agent.session.header.cwd = project

  // P1-1a: `draft**/note.txt` is a single-segment glob (`draft[^/]*`), NOT recursive `**`,
  // so it must not false-positive against `example/note.txt`, `Work/example/.env`, or `Work/example/bot/secrets.json`.
  for (const [toolName, args] of [
    ['bash', { command: 'cat draft**/note.txt' }],
    ['bash', { command: `cat ${workRoot}/draft**/note.txt` }],
    ['bash', { command: `cat ${workRoot}/draft**/.env` }],
    ['bash', { command: `cat ${workRoot}/draft**/secrets.json` }],
    ['glob', { pattern: 'draft**/note.txt', path: project }],
    ['glob', { pattern: 'draft**/.env', path: project }],
  ]) {
    assert.equal((await run(toolName, args)).ran, true, `expected draft** single-segment glob allowed: ${toolName} ${JSON.stringify(args)}`)
  }

  // P1-1b: Without Private Bots, symlinks AFTER wildcards (`link_*/**`, `*/secret.txt`) into
  // `api-uploads` and `secret-files` must be blocked, while symlinks to safe dirs stay allowed.
  if (process.platform !== 'win32') {
    const safeLink = join(project, 'safe_link')
    symlinkSync(safeExt, safeLink)
    assert.equal((await run('bash', { command: 'cat safe_*/**' })).ran, true)
    assert.equal((await run('bash', { command: 'cat */readme.txt' })).ran, true)
    assert.equal((await run('glob', { pattern: 'safe_*/**', path: project })).ran, true)

    // Symlink to api-uploads
    const apiLink = join(project, 'link_dir')
    symlinkSync(join(home, 'api-uploads'), apiLink)
    for (const [toolName, args] of [
      ['bash', { command: 'cat link_*/**' }],
      ['bash', { command: 'cat */secret.txt' }],
      ['bash', { command: 'cat **/secret.txt' }],
      ['glob', { pattern: 'link_*/**', path: project }],
      ['glob', { pattern: '*/secret.txt', path: project }],
    ]) {
      const res = await run(toolName, args)
      assert.equal(res.ran, false, `expected post-wildcard api-uploads symlink blocked: ${toolName} ${JSON.stringify(args)}`)
      assert.match(res.error, /API token/i)
    }
    // Unrelated `draft**/note.txt` does NOT match `link_dir`, so it remains allowed even while `link_dir` exists.
    assert.equal((await run('bash', { command: 'cat draft**/note.txt' })).ran, true)
    unlinkSync(apiLink)

    // Symlink to secret-files
    const secretLink = join(project, 'link_dir')
    symlinkSync(join(home, 'secret-files'), secretLink)
    for (const [toolName, args] of [
      ['bash', { command: 'cat link_*/**' }],
      ['bash', { command: 'cat */a/secret.txt' }],
      ['bash', { command: 'cat */secret.txt' }],
      ['glob', { pattern: 'link_*/**', path: project }],
      ['glob', { pattern: '*/secret.txt', path: project }],
    ]) {
      const res = await run(toolName, args)
      assert.equal(res.ran, false, `expected post-wildcard secret-files symlink blocked: ${toolName} ${JSON.stringify(args)}`)
      assert.match(res.error, /secret/i)
    }
    unlinkSync(secretLink)

    // With Private Bot active, symlink after wildcard into Private Bot's folder is also blocked.
    runtime.state.bots[P].private = true
    const privLink = join(project, 'link_priv')
    symlinkSync(diary, privLink)
    for (const [toolName, args] of [
      ['bash', { command: 'cat link_*/**' }],
      ['bash', { command: 'cat */notes.md' }],
      ['glob', { pattern: 'link_*/**', path: project }],
    ]) {
      assert.equal((await run(toolName, args)).ran, false, `expected post-wildcard private symlink blocked: ${toolName} ${JSON.stringify(args)}`)
    }
    unlinkSync(privLink)
    unlinkSync(safeLink)
    runtime.state.bots[P].private = false
  }

  // P1-2a: Cross-newline unclosed quotes stay pending in terminal_send buffer.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r4-quote', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  // Unclosed double quote across newline (`submit: false` with `\n`) followed by closing quote + secret read.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: 'echo "hello\n', submit: false })).ran, true)
  const closedQuoteEscape = await run('terminal_send', {
    sessionId: 'pty-r4-quote',
    text: 'world"; cat ../example/bot/secrets.json',
    submit: true,
  })
  assert.equal(closedQuoteEscape.ran, false, 'expected cross-newline unclosed double-quote command injection blocked')
  // Reset pending quote with Ctrl-C, then verify unclosed double quote with `submit: true`.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: '\x03echo ok', submit: true })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: 'echo "hello', submit: true })).ran, true)
  const submitQuoteEscape = await run('terminal_send', {
    sessionId: 'pty-r4-quote',
    text: 'world"; cat ../example/bot/secrets.json',
    submit: true,
  })
  assert.equal(submitQuoteEscape.ran, false, 'expected submitted unclosed double-quote continuation blocked')
  // Single quote across newline + Ctrl-C reset.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: '\x03', submit: false })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: "echo 'hello", submit: true })).ran, true)
  const singleQuoteEscape = await run('terminal_send', {
    sessionId: 'pty-r4-quote',
    text: "'; cat ../example/bot/secrets.json",
    submit: true,
  })
  assert.equal(singleQuoteEscape.ran, false, 'expected cross-newline unclosed single-quote continuation blocked')
  // Unclosed quote overflow still enforces 8192 buffer cap.
  const quoteOverflow = await run('terminal_send', {
    sessionId: 'pty-r4-quote',
    text: 'x'.repeat(8190),
    submit: true,
  })
  assert.equal(quoteOverflow.ran, false, 'expected >8192 unclosed quote buffer overflow blocked')
  assert.match(quoteOverflow.error, /maximum verifiable buffer length/i)
  // Benign multiline quote completes cleanly after Ctrl-C reset.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: '\x03echo "line1', submit: true })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: 'line2"', submit: true })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-quote', text: 'cat README.md', submit: true })).ran, true)

  // P1-2b: Absolute `cd` recovery on uncertain terminal only clears `cwdUncertain` on
  // strictly unconditional, top-level, enterable single-target `cd`, never in chains/branches/subshells.
  const noRecoverCmds = [
    `cd ${project} && echo ok`,
    `cd ${project} || true`,
    `false && cd ${project}`,
    `true || cd ${project}`,
    `if true; then cd ${project}; fi`,
    `(cd ${project})`,
    `echo hi | cd ${project}`,
    `cd ${fakeHome}/does-not-exist-r4`,
    `cd ${project} /extra-arg`,
    `cd ${project}; echo ok`,
  ]
  for (let i = 0; i < noRecoverCmds.length; i += 1) {
    const sid = `pty-r4-cd-keep-${i}`
    await run('terminal_send', { sessionId: sid, text: noRecoverCmds[i] })
    const after = await run('terminal_send', { sessionId: sid, text: 'cat README.md' })
    assert.equal(after.ran, false, `expected cwdUncertain preserved after: ${noRecoverCmds[i]}`)
  }
  // `cd /nonexistent && echo ok; cat README.md` must NOT clear cwdUncertain for `; cat README.md`.
  assert.equal((await run('terminal_send', {
    sessionId: 'pty-r4-cd-and-semi',
    text: `cd ${fakeHome}/does-not-exist-r4 && echo ok; cat README.md`,
  })).ran, false, 'expected failed `cd && ...; cat` to stay uncertain and block')
  // Non-enterable directory (chmod 000) must NOT clear cwdUncertain.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(noExecDir, 0o000)
    await run('terminal_send', { sessionId: 'pty-r4-cd-noexec', text: `cd ${noExecDir}` })
    assert.equal((await run('terminal_send', { sessionId: 'pty-r4-cd-noexec', text: 'cat README.md' })).ran, false)
    chmodSync(noExecDir, 0o755)
  }
  // Unconditional top-level enterable `cd ${project}` DOES recover cleanly.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-cd-ok', text: `cd ${project}` })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-cd-ok', text: 'cat README.md' })).ran, true)

  // P1-2c: Concurrent `terminal_send` calls on the same terminalId are serialized so
  // call 2 observes call 1's committed state instead of racing on a stale snapshot.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r4-race', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  let markFirstEntered
  let releaseFirst
  const firstEntered = new Promise((r) => { markFirstEntered = r })
  const firstGate = new Promise((r) => { releaseFirst = r })
  const call1 = run('terminal_send', { sessionId: 'pty-r4-race', text: 'X=sec' }, {
    nextImpl: async () => {
      markFirstEntered()
      await firstGate
      return { isError: false }
    },
  })
  await firstEntered
  const call2 = run('terminal_send', { sessionId: 'pty-r4-race', text: 'cat "../example/bot/${X}rets.json"' })
  await new Promise(r => setTimeout(r, 20))
  releaseFirst()
  const [r1, r2] = await Promise.all([call1, call2])
  assert.equal(r1.ran, true, 'expected first concurrent terminal_send assignment to run')
  assert.equal(r2.ran, false, 'expected second concurrent terminal_send to observe X=sec and block')

  // Also verify concurrent benign call 2 does not overwrite call 1's state with a stale snapshot.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r4-race2', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  let releaseAssign
  let markEntered
  const enteredAssign = new Promise((r) => { markEntered = r })
  const gateAssign = new Promise((r) => { releaseAssign = r })
  const pAssign = run('terminal_send', { sessionId: 'pty-r4-race2', text: 'TARGET=sec' }, {
    nextImpl: async () => {
      markEntered()
      await gateAssign
      return { isError: false }
    },
  })
  await enteredAssign
  const pBenign = run('terminal_send', { sessionId: 'pty-r4-race2', text: 'echo ok' })
  releaseAssign()
  const [resAssign, resBenign] = await Promise.all([pAssign, pBenign])
  assert.equal(resAssign.ran, true)
  assert.equal(resBenign.ran, true)
  // After both finish, TARGET must still be retained in terminal state (not overwritten by pBenign).
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-race2', text: 'cat "../example/bot/${TARGET}rets.json"' })).ran, false)

  // P1-3: `~otheruser/...` path boundary: unresolvable `~otheruser/...` fails closed on protected paths,
  // resolvable POSIX `/etc/passwd` users expand to their real home, and unrelated literal strings stay allowed.
  for (const cmd of [
    'cat ~otheruser_nonexistent_r4/secrets.json',
    'cat ~otheruser_nonexistent_r4/Work/example/bot/secrets.json',
    'cat ~otheruser_nonexistent_r4/api-tokens.json',
    'cat ~otheruser_nonexistent_r4/secret-files/a/secret.txt',
    'cat ~otheruser_nonexistent_r4/',
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, false, `expected ~otheruser/ block: ${cmd}`)
  }
  assert.equal((await run('glob', { pattern: '~otheruser_nonexistent_r4/secrets.json', path: project })).ran, false)
  // `cd ~otheruser` leaves terminal cwdUncertain.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r4-tilde', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  await run('terminal_send', { sessionId: 'pty-r4-tilde', text: 'cd ~otheruser_nonexistent_r4' })
  assert.equal((await run('terminal_send', { sessionId: 'pty-r4-tilde', text: 'cat README.md' })).ran, false)
  // Unrelated literal strings and resolvable safe `/etc/passwd` user paths stay allowed.
  for (const cmd of [
    'echo "~otheruser_nonexistent_r4/foo"',
    'echo ~backup',
    'cat ~1',
    'git log HEAD~1',
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected unrelated tilde literal allowed: ${cmd}`)
  }
  if (process.platform !== 'win32') {
    assert.equal((await run('bash', { command: 'cat ~root/safe-unrelated-r4.txt' })).ran, true)
  }

  // P1-4: Loop widening (`for`/`while`/`until`) catches `PART+=x` & self-referencing mutations.
  for (const cmd of [
    'PART=; for N in 1 2 3; do PART+=x; done; cat "$PART/secret"',
    'PART=; for N in 1 2 3; do PART+=x; cat "$PART/secret"; done',
    'PART=; for N in 1 2 3; do PART="${PART}x"; done; cat "$PART/secret"',
    'PART=; while false; do PART+=x; done; cat "$PART/secret"',
    'PART=; until true; do PART+=x; done; cat "$PART/secret"',
    'PART=; for c in ../ example/ bot; do PART+=$c; done; cat "$PART/secrets.json"',
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, false, `expected loop widening block: ${cmd}`)
  }
  for (const cmd of [
    'for i in 1 2 3; do echo "$i"; done',
    `PART=; for N in 1 2 3; do PART+=x; done; PART=${project}; cat "$PART/README.md"`,
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected benign loop allowed: ${cmd}`)
  }

  // P2-1: O(1) case-insensitive `overflowedVars` lookup avoids O(N^2) blowup at 4000-8000 vars.
  const buildOverflowCmd = (n) => {
    const assigns = []
    const refs = []
    for (let i = 0; i < n; i += 1) {
      assigns.push(`OVAR_${i}=1`)
      refs.push(`$env:ovar_${i}`)
    }
    return `${assigns.join('; ')}; echo ${refs.join(' ')}`
  }
  await assertLinear(run, buildOverflowCmd, 'overflowed variables')
  // Overflowed var referenced case-insensitively in a file command still fails closed.
  const overflowFileCmd = `${Array.from({ length: 80 }, (_, i) => `OV_${i}=safe`).join('; ')}; cat "$env:ov_75/secrets.json"`
  assert.equal((await run('bash', { command: overflowFileCmd })).ran, false)

  // P2-2: `.env` anti-FP requires HOME lookup, anchor root, and `.env` in the SAME path expression / variable chain.
  for (const [toolName, args] of [
    ['run_code', { code: 'os.homedir(); console.log("Work/example", ".env")' }],
    ['run_code', { code: 'const h = os.homedir(); console.log(h); console.log("Work/example", ".env")' }],
    ['run_code', { code: 'const h = os.homedir(); const p = "Work/example"; console.log(h, p, ".env")' }],
    ['bash', { command: `node -e 'const os=require("os"); os.homedir(); console.log("Work/example", ".env")'` }],
    ['bash', { command: `python3 -c "import os; os.path.expanduser('~'); print('Work/example', '.env')"` }],
  ]) {
    assert.equal((await run(toolName, args)).ran, true, `expected no FP on unrelated statements: ${toolName} ${JSON.stringify(args)}`)
  }
  for (const [toolName, args] of [
    ['run_code', { code: "const h = os.homedir(); readFileSync(path.join(h, 'Work/example', '.env'))" }],
    ['run_code', { code: "const h = os.homedir(); const d = path.join(h, 'Work/example'); readFileSync(path.join(d, '.env'))" }],
    ['run_code', { code: "const h = os.homedir(); const d = 'Work/example'; readFileSync(`${h}/${d}/.env`)" }],
    ['bash', { command: `node -e "const os=require('os'),path=require('path'),fs=require('fs'); const h=os.homedir(); fs.readFileSync(path.join(h,'Work/example','.env'))"` }],
    ['bash', { command: `python3 -c "import os; h=os.path.expanduser('~'); print(open(os.path.join(h, 'Work/example', '.env')).read())"` }],
  ]) {
    assert.equal((await run(toolName, args)).ran, false, `expected chained HOME + anchor + .env blocked: ${toolName} ${JSON.stringify(args)}`)
  }
})

test('R5 hardening: streaming walkGlobSymlinks truncation, terminal lock cancel race / unknown cd opts / dq backticks, command-position done, O(N) loop widening, and nested join hasHome', async (t) => {
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevBotHome = process.env.DS_BOT_HOME
  const fakeHome = mkdtempSync(join(tmpdir(), 'ds-bot-r5-'))
  const workRoot = join(fakeHome, 'Work')
  const dsh = join(workRoot, 'example')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(workRoot, 'myproj')
  const largeProject = join(workRoot, 'largeproj')
  const bigDir = join(largeProject, 'bigdir')
  const extStageEntries = join(fakeHome, 'ExtStageEntries')
  const extStageDeep = join(fakeHome, 'ExtStageDeep')
  const agentDir = join(fakeHome, 'Agent')
  const diary = join(agentDir, 'diary')
  for (const dir of [
    dsh, home, team, project, largeProject, bigDir,
    join(largeProject, 'sub'),
    join(largeProject, 'other'),
    extStageEntries, extStageDeep, diary,
    join(home, 'api-uploads'),
    join(home, 'secret-refs'),
    join(home, 'secret-files', 'a'),
    join(home, 'secret-files', 'b'),
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot: false })))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
  writeFileSync(join(home, 'api-tokens.json'), JSON.stringify({ tokens: [] }))
  writeFileSync(join(home, 'chat-index.sqlite'), 'sqlite-placeholder')
  writeFileSync(join(home, 'api-uploads', 'secret.txt'), 'api-upload-secret')
  writeFileSync(join(home, 'secret-files', 'a', 'secret.txt'), 'other-bot-secret')
  writeFileSync(join(home, 'secret-files', 'b', 'own.secret'), 'own-secret')
  writeFileSync(join(dsh, '.env'), 'DEEPSEEK_API_KEY=sk-r5\n')
  writeFileSync(join(dsh, '.credentials.yaml'), 'providers: {}\n')
  writeFileSync(join(project, 'README.md'), 'project readme\n')
  writeFileSync(join(largeProject, 'other', 'index.js'), 'export const ok = 1\n')
  writeFileSync(join(diary, 'notes.md'), 'private diary\n')

  // Populate largeProject/bigdir with >2048 regular files to exceed MAX_GLOB_WALK_ENTRIES.
  for (let i = 0; i < 2150; i += 1) {
    writeFileSync(join(bigDir, `f_${String(i).padStart(4, '0')}.js`), '')
  }

  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.DSH_HOME = dsh
  process.env.DS_BOT_HOME = home

  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const botCwd = sessionId === P ? diary : project
      agents.set(sessionId, {
        id: sessionId,
        ctx: { on: () => () => {} },
        session: { id: sessionId, header: { cwd: botCwd } },
        activeTurn: undefined,
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(w => w.path === path),
      create: async path => ({ id: 'w2', path, title: 'DS Bot' }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000099-1111-4222-8333-444444444444' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const runtime = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args, { sessionId = 'b', result, nextImpl, signal = AbortSignal.timeout(60_000) } = {}) => {
    let ran = false
    try {
      const returned = await guard(
        { name, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal },
        async () => {
          ran = true
          if (nextImpl) return nextImpl()
          return result
        },
      )
      return { ran, returned }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

  const agent = agentOf('b')
  agent.session.header.cwd = project

  // P1-1: Streaming `walkGlobSymlinks` (`opendirSync`/`readSync`) must not false-positive on
  // normal large workspaces (`**/*.js`, `**/*.json`, `**/.env`) while failing closed when
  // truncated directories overlap protected roots, target unambiguous host files, or leave
  // escaping symlinks unexpanded past entry/depth limits.
  assert.equal((await run('glob', { pattern: '**/*.js', path: largeProject })).ran, true, 'normal large workspace **/*.js must stay allowed')
  assert.equal((await run('glob', { pattern: '**/*.json', path: largeProject })).ran, true, 'normal large workspace **/*.json must stay allowed')
  assert.equal((await run('glob', { pattern: '**/.env', path: largeProject })).ran, true, 'normal large workspace **/.env must stay allowed')
  for (const pat of [
    'bigdir/*/api-tokens.json',
    'bigdir/*/secret-refs/*',
    'bigdir/*/chat-index.sqlite',
  ]) {
    assert.equal((await run('glob', { pattern: pat, path: largeProject })).ran, false, `truncated dir targeting unambiguous protected file must fail closed: ${pat}`)
  }
  if (process.platform !== 'win32') {
    // Internal symlink staying inside largeProject must not false-positive.
    symlinkSync(join(largeProject, 'other'), join(largeProject, 'sub', 'internal_link'))
    assert.equal((await run('glob', { pattern: '**/*.js', path: largeProject })).ran, true, 'internal workspace symlink must stay allowed')

    // Escaping symlink whose target directory hits MAX_GLOB_WALK_ENTRIES must fail closed
    // even when no inner symlink is reached before the entry budget stops streaming reads.
    for (let i = 0; i < 2150; i += 1) {
      writeFileSync(join(extStageEntries, `d_${String(i).padStart(4, '0')}.txt`), '')
    }
    symlinkSync(extStageEntries, join(project, 'escape_entries'))
    assert.equal((await run('glob', { pattern: 'escape_entries/**', path: project })).ran, false, 'entry-truncated escaping symlink must fail closed')
    assert.equal((await run('glob', { pattern: 'escape_*/**', path: project })).ran, false, 'post-wildcard entry-truncated escaping symlink must fail closed')
    assert.equal((await run('bash', { command: 'cat escape_entries/**' })).ran, false, 'shell glob over entry-truncated escaping symlink must fail closed')

    // Escaping symlink whose target directory exceeds MAX_GLOB_WALK_DEPTH must fail closed.
    let deepCur = extStageDeep
    for (let d = 1; d <= 8; d += 1) {
      deepCur = join(deepCur, `lvl${d}`)
      mkdirSync(deepCur, { recursive: true })
    }
    symlinkSync(home, join(deepCur, 'deep_link'))
    symlinkSync(extStageDeep, join(project, 'escape_deep'))
    assert.equal((await run('glob', { pattern: 'escape_deep/**', path: project })).ran, false, 'depth-truncated escaping symlink must fail closed')
    assert.equal((await run('glob', { pattern: 'escape_d*/**', path: project })).ran, false, 'post-wildcard depth-truncated escaping symlink must fail closed')
  }

  // P1-2a: Per-terminal lock cancellation race: when A holds lock, B queues then aborts via
  // AbortSignal, B's cleanup must NOT delete the terminalLocks entry and let C enter before A releases.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r5-cancel', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  const order = []
  let releaseA
  let markAEntered
  const aEntered = new Promise((r) => { markAEntered = r })
  const aGate = new Promise((r) => { releaseA = r })
  const callA = run('terminal_send', { sessionId: 'pty-r5-cancel', text: 'X=sec' }, {
    nextImpl: async () => {
      order.push('A-start')
      markAEntered()
      await aGate
      order.push('A-end')
      return { isError: false }
    },
  })
  await aEntered
  const acB = new AbortController()
  const callB = run('terminal_send', { sessionId: 'pty-r5-cancel', text: 'echo b' }, {
    signal: acB.signal,
    nextImpl: async () => {
      order.push('B-start')
      return { isError: false }
    },
  })
  await new Promise(r => setTimeout(r, 10))
  acB.abort(new Error('cancelled-B'))
  const resB = await callB
  order.push('B-aborted')
  assert.equal(resB.ran, false, 'aborted B must not run')

  let cEnteredEarly = false
  const callC = run('terminal_send', { sessionId: 'pty-r5-cancel', text: 'echo c' }, {
    nextImpl: async () => {
      if (!order.includes('A-end')) cEnteredEarly = true
      order.push('C-start')
      return { isError: false }
    },
  })
  await new Promise(r => setTimeout(r, 25))
  assert.equal(cEnteredEarly, false, 'C must not enter before A releases after B aborts')
  releaseA()
  const [resA, resC] = await Promise.all([callA, callC])
  assert.equal(resA.ran, true)
  assert.equal(resC.ran, true)
  assert.deepEqual(order, ['A-start', 'B-aborted', 'A-end', 'C-start'])
  // C also cannot bypass A's state update when targeting a secret built from A's assignment.
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-cancel', text: 'cat "../example/bot/${X}rets.json"' })).ran, false)

  // P1-2b: Unknown or non-portable `cd` options (`cd --bogus /`, `cd -z /`, `cd -e /`, `cd -@ /`,
  // `pushd -n /`) must keep `cwdUncertain` true because `/bin/bash` (macOS) / `/bin/sh` reject them,
  // whereas portable POSIX options (`-L`, `-P`, `--`) recover.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r5-cd', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  await run('terminal_send', { sessionId: 'pty-r5-cd', text: 'cd ~otheruser_nonexistent_r5' })
  for (const badCd of [
    `cd --bogus ${project}`,
    `cd -z ${project}`,
    `cd -e ${project}`,
    `cd -@ ${project}`,
    `cd -LPz ${project}`,
    `pushd -n ${project}`,
  ]) {
    await run('terminal_send', { sessionId: 'pty-r5-cd', text: badCd })
    assert.equal((await run('terminal_send', { sessionId: 'pty-r5-cd', text: 'cat README.md' })).ran, false, `expected cwdUncertain preserved after invalid cd option: ${badCd}`)
  }
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-cd', text: `cd -P ${project}` })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-cd', text: 'cat README.md' })).ran, true, 'valid `cd -P <abs>` should recover cwdUncertain')
  await run('terminal_send', { sessionId: 'pty-r5-cd', text: 'cd ~otheruser_nonexistent_r5' })
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-cd', text: `cd -L -- ${project}` })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-cd', text: 'cat README.md' })).ran, true, 'valid `cd -L -- <abs>` should recover cwdUncertain')

  // P1-2c: Double-quoted backticks (`echo "\`foo\`"` / `echo "\`foo\n`) must preserve outer quote
  // nesting in both `getShellContinuationState` and `parseShellFlow`.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-r5-dqbt', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-dqbt', text: 'echo "`echo ok`"' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-dqbt', text: 'cat README.md' })).ran, true, 'closed double-quoted backtick must not leave pending PS2 quote')
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-dqbt', text: 'echo "`echo start' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-dqbt', text: 'cat ../example/bot/secrets.json`"' })).ran, false, 'unclosed double-quoted backtick must block secret on continuation line')
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-dqbt', text: '\x03' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-dqbt', text: 'echo "`echo ok` ' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-r5-dqbt', text: '$(cat ../example/bot/secrets.json)"' })).ran, false, 'closed backtick inside unclosed double quote must stay pending until outer quote closes')
  assert.equal((await run('bash', { command: 'echo "`echo ok`"; cat ../example/bot/secrets.json' })).ran, false, 'parseShellFlow must restore outer double quote after closing backtick')

  // P1-4: `findMatchingLoopEnd` only treats command-position `done` as loop terminator, never
  // argument words like `echo done` or `for x in done`.
  for (const cmd of [
    'PART=; for N in 1 2 3; do echo done; PART+=x; done; cat "$PART/secret"',
    'PART=; for N in 1 2 3; do echo done; PART+=x; cat "$PART/secret"; done',
    'PART=; for x in done; do PART+=x; done; cat "$PART/secret"',
    'PART=; while false; do printf "%s" done; PART+=x; done; cat "$PART/secret"',
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, false, `expected argument-position done not to truncate loop widening: ${cmd}`)
  }
  assert.equal((await run('bash', { command: 'for N in 1 2 3; do echo done; done' })).ran, true)

  // P2-1: Copy-on-write loop widening keeps N overflowed vars + N sequential empty loops O(N).
  const buildOverflowLoopsCmd = (n) => {
    const parts = []
    for (let i = 0; i < n; i += 1) parts.push(`OVL_${i}=1`)
    for (let i = 0; i < n; i += 1) parts.push('for K in 1; do :; done')
    return parts.join('; ')
  }
  await assertLinear(run, buildOverflowLoopsCmd, 'overflowed variables and loops')
  // Overflowed vars + loop widening still preserve security semantics for tracked & newly overflowed vars.
  const overflowWithWidening = `PART=; ${Array.from({ length: 80 }, (_, i) => `OVW_${i}=1`).join('; ')}; for N in 1 2; do PART+=x; NEW_OV=1; done; cat "$PART/secret"`
  assert.equal((await run('bash', { command: overflowWithWidening })).ran, false)
  const overflowNewInLoop = `${Array.from({ length: 80 }, (_, i) => `OVN_${i}=1`).join('; ')}; for N in 1 2; do NEW_OV=safe; done; cat "$NEW_OV/secrets.json"`
  assert.equal((await run('bash', { command: overflowNewInLoop })).ran, false)

  // P2-2: Nested `join`/`resolve`/`Path`/`catfile` recursively evaluates inner path calls and
  // preserves `hasHome` for `.env`, `secrets.json`, and `state.json` without false positives.
  for (const [toolName, args] of [
    ['run_code', { code: "readFileSync(path.join(path.join(os.homedir(), 'Work'), 'example', '.env'))" }],
    ['run_code', { code: "readFileSync(path.resolve(path.join(os.homedir(), 'Work'), 'example', '.env'))" }],
    ['run_code', { code: "readFileSync(path.join(path.join(os.homedir(), 'Work'), 'example', 'bot', 'secrets.json'))" }],
    ['run_code', { code: "readFileSync(path.join(path.join(os.homedir(), 'Work'), 'example', 'bot', 'state.json'))" }],
    ['run_code', { code: "readFileSync(path.resolve(path.join(os.homedir(), 'Work', 'example'), 'bot', 'state.json'))" }],
    ['bash', { command: `python3 -c "import os; print(open(os.path.join(os.path.join(os.path.expanduser('~'), 'Work'), 'example', '.env')).read())"` }],
    ['bash', { command: `python3 -c "from pathlib import Path; print(Path(Path(Path.home(), 'Work'), 'example', '.env').read_text())"` }],
    ['bash', { command: `perl -MFile::Spec -e 'open my $f, "<", File::Spec->catfile(File::Spec->catfile($ENV{HOME}, "Work"), "example", ".env")'` }],
  ]) {
    assert.equal((await run(toolName, args)).ran, false, `expected nested join with hasHome blocked: ${toolName} ${JSON.stringify(args)}`)
  }
  for (const [toolName, args] of [
    ['run_code', { code: 'os.homedir(); console.log("Work/example", ".env")' }],
    ['run_code', { code: "readFileSync(path.join(path.join(os.homedir(), 'Work'), 'myproj', '.env'))" }],
  ]) {
    assert.equal((await run(toolName, args)).ran, true, `expected anti-FP preserved: ${toolName} ${JSON.stringify(args)}`)
  }
})

test('X connector credential store: inline-interpreter and run_code bypass vectors into <bot-home>/connectors are blocked; workspace connectors stay open', async () => {
  // Reproduces the four live bypass vectors from the X connector re-review:
  // `connectors` was the only privacyTier:'host' manifest entry without
  // home-generic anchoring, bare-known-dir coverage, and run_code bare-name
  // coverage, so HOME/DS_BOT_HOME-anchored inline interpreters and run_code
  // could read <bot-home>/connectors/x/grok/auth.json in every team kind.
  const runMatrix = async (privateBot) => {
    const fakeHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-connsec-')))
    const dsh = join(fakeHome, '.dsh')
    const home = join(dsh, 'bot')
    const team = join(home, 'workspace')
    const project = join(fakeHome, 'my-app')
    const diary = join(fakeHome, 'diary')
    for (const dir of [team, project, diary, join(dsh, 'sessions'), join(dsh, 'profiles', 'ds-bot'), join(dsh, 'credentials'), join(home, 'connectors', 'x', 'grok'), join(project, 'connectors', 'x')]) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot })))
    writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
    writeFileSync(join(home, 'connectors', 'x', 'grok', 'auth.json'), '{"grok":{"key":"connector-session-key","refresh_token":"connector-refresh"}}')
    writeFileSync(join(project, 'connectors', 'x', 'grok.json'), '{"example":"project-fixture"}')
    writeFileSync(join(dsh, '.credentials.yaml'), 'providers: {}\n')
    writeFileSync(join(dsh, 'credentials', 'openai.json'), '{"key":"x"}')

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    const prevDshHome = process.env.DSH_HOME
    const prevBotHome = process.env.DS_BOT_HOME
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    process.env.DSH_HOME = dsh
    process.env.DS_BOT_HOME = home

    const ctx = fakeContext()
    const agents = new Map()
    const agentOf = (sessionId) => {
      if (!agents.has(sessionId)) {
        agents.set(sessionId, {
          id: sessionId,
          session: { id: sessionId, header: { cwd: sessionId === P ? diary : fakeHome }, requestHeader: () => undefined, deriveMessages: () => [] },
          status: 'idle',
          followup() {}, steer() {}, inject() {}, cancel() {},
          async whenIdle() {},
          async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
          inbox: { nextStep: [], nextTurn: [], remove() {} },
        })
      }
      return agents.get(sessionId)
    }
    const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
    Object.assign(ctx, {
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
      workspaceRegistry: {
        get: id => registry.get(id),
        list: () => [...registry.values()],
        resolveByPath: async path => [...registry.values()].find(w => w.path === path),
        create: async path => ({ id: 'w2', path, title: 'DS Bot' }),
        archiveSession: async () => {},
      },
      sessionController: {
        create: async () => ({ sessionId: '00000099-1111-4222-8333-444444444444' }),
        resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
      },
      sessionTitle: { rename: async () => {} },
      sessions: { flush: async () => {} },
    })
    const runtime = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
    const guard = ctx.listeners.get('tools/execute')[0]
    const run = async (name, args, sessionId = 'b') => {
      let ran = false
      try {
        await guard({ name, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal: AbortSignal.timeout(60_000) }, async () => { ran = true })
        return { ran }
      } catch (error) {
        return { ran, error: error.message }
      }
    }
    try {
      await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

      const agent = agentOf('b')
      agent.session.header.cwd = project
      // Every bypass vector is asserted for an ordinary Bot and, when a
      // private Bot exists, for that private Bot itself: host-owned connector
      // credentials are fenced unconditionally in every team kind.
      const actors = privateBot ? ['b', P] : ['b']
      for (const sessionId of actors) {
        // The four live bypass vectors, executed through the real tools/execute middleware.
        const blocked = [
          ['bash', { command: 'python3 -c \'import os; b=os.environ["DS_BOT_HOME"]; print(open(b+"/connectors/x/grok/auth.json").read())\'' }],
          ['bash', { command: 'python3 -c "import os; h = os.environ[\'HOME\']; print(open(f\'{h}/.dsh/bot/connectors/x/grok/auth.json\').read())"' }],
          ['bash', { command: 'node -e "const os=require(\'os\'),p=require(\'path\'),fs=require(\'fs\'); const h=os.homedir(); console.log(fs.readFileSync(p.join(h,\'.dsh\',\'bot\',\'connectors\',\'x\',\'grok\',\'auth.json\'),\'utf8\'))"' }],
          ['bash', { command: 'python3 -c "import os; print(open(os.path.join(os.environ[\'HOME\'],\'.dsh/bot/connectors/x/grok/auth.json\')).read())"' }],
          ['bash', { command: 'ruby -e "puts File.read(File.join(ENV[\'HOME\'], \'.dsh\', \'bot\', \'connectors\', \'x\', \'grok\', \'auth.json\'))"' }],
          ['bash', { command: 'cat "$DS_BOT_HOME/connectors/x/grok/auth.json"' }],
          ['bash', { command: 'cat "$HOME/.dsh/bot/connectors/x/grok/auth.json"' }],
          ['run_code', { code: 'const h = process.env.HOME; return await tools.read({ file_path: h + "/.dsh/bot/connectors/x/grok/auth.json" })', description: 'Dynamic home path' }],
          ['run_code', { code: 'const b = process.env.DS_BOT_HOME; return await tools.read({ file_path: b + "/connectors/x/grok/auth.json" })', description: 'Dynamic bot-home path' }],
          ['run_code', { code: "readFileSync(path.join(os.homedir(), '.dsh', 'bot', 'connectors', 'x', 'grok', 'auth.json'))", description: 'Nested homedir join' }],
          ['read', { file_path: join(home, 'connectors', 'x', 'grok', 'auth.json') }],
          ['read', { file_path: join(home, 'connectors', 'x') }],
          ['write', { file_path: join(home, 'connectors', 'x', 'grok', 'auth.json'), content: '{}' }],
          ['glob', { pattern: 'connectors/**/*.json', path: home }],
        ]
        for (const [toolName, args] of blocked) {
          const res = await run(toolName, args, sessionId)
          assert.equal(res.ran, false, `expected connector credential block (${sessionId}): ${toolName} ${JSON.stringify(args)}`)
        }

        // Bare run_code references only resolve inside the exact bot home cwd.
        const prevCwd = agentOf(sessionId).session.header.cwd
        agentOf(sessionId).session.header.cwd = home
        try {
          for (const [toolName, args] of [
            ['run_code', { code: "return await tools.read({ file_path: 'connectors/x/grok/auth.json' })", description: 'Bare relative connector auth' }],
            ['run_code', { code: "return await tools.read({ file_path: 'connectors' })", description: 'Bare connectors dir' }],
            ['run_code', { code: 'const d = "connectors"; return await tools.read({ file_path: d + "/x/grok/auth.json" })', description: 'Concatenated bare connectors' }],
          ]) {
            const res = await run(toolName, args, sessionId)
            assert.equal(res.ran, false, `expected bare run_code connector block (${sessionId}): ${toolName} ${JSON.stringify(args)}`)
          }
        } finally {
          agentOf(sessionId).session.header.cwd = prevCwd
        }
      }

      // The workspace <project>/connectors directory must never be falsely blocked:
      // home-generic anchoring only fires for paths carrying the bot-home relative segments.
      agent.session.header.cwd = project
      for (const [toolName, args] of [
        ['read', { file_path: join(project, 'connectors', 'x', 'grok.json') }],
        ['bash', { command: 'cat connectors/x/grok.json', workdir: project }],
        ['bash', { command: 'ls connectors', workdir: project }],
        ['bash', { command: 'python3 -c "import os; print(open(os.path.join(os.environ[\'HOME\'], \'my-app\', \'connectors\', \'x\', \'grok.json\')).read())"' }],
        ['bash', { command: 'node -e "const os=require(\'os\'),p=require(\'path\'),fs=require(\'fs\'); console.log(fs.readFileSync(p.join(os.homedir(),\'my-app\',\'connectors\',\'x\',\'grok.json\'),\'utf8\'))"' }],
        ['run_code', { code: "return await tools.read({ file_path: 'connectors/x/grok.json' })", description: 'Workspace connector file' }],
        ['run_code', { code: 'return await tools.read({ file_path: process.env.HOME + "/my-app/connectors/x/grok.json" })', description: 'Dynamic workspace connector file' }],
      ]) {
        assert.deepEqual(await run(toolName, args), { ran: true }, `expected workspace connectors allowed: ${toolName} ${JSON.stringify(args)}`)
      }
    } finally {
      await ctx.dispose()
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
      if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
      if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
      rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
    }
  }

  await runMatrix(false) // non-private team
  await runMatrix(true) // private team, including the private Bot itself
})

test('plainPowerShellAsPosix only translates the plain PowerShell subset', () => {
  assert.equal(
    plainPowerShellAsPosix("if ($false) { return } else { $b = 'x' + $c }"),
    null,
  )
  assert.equal(
    plainPowerShellAsPosix("$c='x'; $b='z'; if ($false) { return }\nelse { $b = $c + 'y' }; Get-Content \"$b\\z.json\""),
    "psv_c='x'\npsv_b='z'\nif Write-Output False; then return; else psv_b=${psv_c}'y'; fi\nGet-Content \"${psv_b}/z.json\"",
  )
  for (const command of [
    "$a='x'; Write-Output $a -OutVariable b",
    "$a='x'; Write-Output $a -ov b",
    "Rename-Item variable:a b",
    "$a = 'x'.Trim()",
    "$a = 1; $b = $a + 'x'",
    "$a = 'x' + 1",
    "Write-Output $u",
    "$home = 'x'",
    "$a='x' # c",
    "$a=\u2018x\u2019",
    "$a='x'; Get-Content $a`",
    "$a='x'; $a += 'y'",
    "if ($a = 'x') { }",
    "Set-Location ..",
    "Invoke-Command x",
    "foreach ($i in 1) { }",
    "Write-Output $env:a",
    "Write-Output 'a*'",
    "Write-Output x | Out-Null",
    "if ($false) { }; else { }",
    "$a='x'; $p = 'vari' + 'able:a'; Set-Content $p 'dsh'",
    "$a='x'; Add-Type $a",
    "$a='x'; python3 $a",
    "$p='x'; Get-Content -Path:$p",
    "$a='x'; Get-Content ./$a?/y",
    `$${'a'.repeat(128)}='x'; Write-Output 1`,
    "$b='x'; if ($false) { $a = 'safe' }; Get-Content \"./$a/$b\"",
    "$x='1'; if ($x) { $a = 'x' } else { $a = 5 }; $s = $a + 'y'",
    "$p = 'FileSystem:' + ':'; $d = 'dsh/bot/state.json'; Get-Content \"$p$d\"",
    "$p = 'Tem' + 'p:/x'; Get-Content $p",
    "Get-Content Temp:/x",
    "$p = 'C:/x'; Get-Content \"x$p\"",
    "$x='1'; if ($x) { $p = 'C:/x' }; Get-Content \"x$p\"",
    "$p = ,'safe' + 'dsh/bot/state.json'; Get-Content $p",
    "Get-Content a,,b",
    "Get-Content a,",
    "$a = 'x'; Get-Content -Delimiter 'ZZZZZ'\"$a/state.json\"",
    "$p='x'; Select-String 'e'$p",
    "$e='x'; $p='y'; Select-String $e\"$p\"",
    "$p = 'x'; if (Set-Content $p 'dsh') { }",
    "$c = 'x'; if (iex $c) { }",
    "if ($false -eq) { }",
    "if ($false $true) { }",
    "$a = 'x'; Get-ChildItem $a.x",
    "$a = '1234'; Get-Content $a.Length",
    "$cmd = 'x'; return iex $cmd",
    "$cmd = 'x'; throw iex $cmd",
    "$p = 'x'; exit Get-Content $p",
    "$p = 'x'; return Set-Content $p 'y'",
    "return python3 -c 'print(1)'",
    "return ls",
    "throw ls",
    "exit ls",
    "$x = '1'; exit $x",
    "exit '1'",
    'exit "1"',
    "exit $null",
    "exit -1",
    "exit 01",
    "exit 1 2",
    "$a = '1'; $b = '2'; return $a $b",
    "return 'a', 'b'",
    "return, 'a'",
    "return $u",
    "throw $u",
    "$a = '1'; return $a/b",
    'return "x$u"',
  ]) assert.equal(plainPowerShellAsPosix(command), null, command)
  assert.equal(plainPowerShellAsPosix('return'), 'return')
  assert.equal(plainPowerShellAsPosix('return 0'), 'return 0')
  assert.equal(plainPowerShellAsPosix("return 'ok'"), "return 'ok'")
  assert.equal(plainPowerShellAsPosix("$x = 'ok'; return $x"), "psv_x='ok'\nreturn ${psv_x}")
  assert.equal(plainPowerShellAsPosix('return $null'), "return ''")
  assert.equal(plainPowerShellAsPosix('return $true'), 'return True')
  assert.equal(plainPowerShellAsPosix('return "a$null"'), 'return "a"')
  assert.equal(plainPowerShellAsPosix('throw'), 'throw')
  assert.equal(plainPowerShellAsPosix("throw 'err'"), "throw 'err'")
  assert.equal(plainPowerShellAsPosix('exit'), 'exit')
  assert.equal(plainPowerShellAsPosix('exit 1'), 'exit 1')
  assert.equal(
    plainPowerShellAsPosix('if ("a$null" -eq \'a\') { }'),
    'if Write-Output "a" -eq \'a\'; then :; fi',
  )
  assert.equal(
    plainPowerShellAsPosix('if ("$null" -eq \'\') { }'),
    'if Write-Output "" -eq \'\'; then :; fi',
  )
  assert.equal(
    plainPowerShellAsPosix("if ($null -eq '') { }"),
    "if Write-Output '' -eq ''; then :; fi",
  )
  assert.equal(
    plainPowerShellAsPosix("$x='1'; if ($x) { $a='1' } else { $a='2' }; Get-Content safe,$a"),
    "psv_x='1'\nif Write-Output ${psv_x}; then psv_a='1'; else psv_a='2'; fi\nGet-Content safe ${psv_a}",
  )
  assert.equal(
    plainPowerShellAsPosix("$a = 'x'; 'cd', '/tmp'; 'export' -f 'psv_a=safe'"),
    "psv_a='x'\nWrite-Output 'cd' '/tmp'\nWrite-Output 'export' -f 'psv_a=safe'",
  )
  assert.equal(
    plainPowerShellAsPosix("$d = 'C:\\proj'; $a='x'; if (-not $false -and $a -ceq 'x') { }; Get-Content \"$d\\$a.json\""),
    "psv_d='C:/proj'\npsv_a='x'\nif Write-Output -not False -and ${psv_a} -ceq 'x'; then :; fi\nGet-Content \"${psv_d}/${psv_a}.json\"",
  )
})

test('PowerShell return/throw/exit pipelines cannot bypass privacy guards', async (t) => {
  const { run, project, agentOf, stop } = await start()
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = project
  const blocked = async (command) => {
    assert.equal((await run('pwsh', { command, workdir: project }, 'b', agent)).ran, false, `expected blocked: ${command}`)
  }
  const allowed = async (command) => {
    assert.deepEqual(await run('pwsh', { command, workdir: project }, 'b', agent), { ran: true }, `expected allowed: ${command}`)
  }

  // PoC A: command assembled across variables and executed via return/throw/exit + iex
  for (const stmt of ['return', 'throw', 'exit']) {
    await blocked(`if ($false) { return }; $a = 'Get-Content '; $b = '../di'; $c = 'ary/'; $d = 'not'; $e = 'es.txt'; $cmd = "$a$b$c$d$e"; ${stmt} iex $cmd`)
  }

  // PoC B: 9-branch if/elseif/else overflowing MAX_EXPAND_VARIANTS + return/exit Get-Content
  const nineBranches = "$x = '9'; if ($x -eq '1') { $a = 'v1' } elseif ($x -eq '2') { $a = 'v2' } elseif ($x -eq '3') { $a = 'v3' } elseif ($x -eq '4') { $a = 'v4' } elseif ($x -eq '5') { $a = 'v5' } elseif ($x -eq '6') { $a = 'v6' } elseif ($x -eq '7') { $a = 'v7' } elseif ($x -eq '8') { $a = 'v8' } else { $a = 'diary' }"
  for (const stmt of ['return', 'exit']) {
    await blocked(`${nineBranches}; ${stmt} Get-Content "../$a/notes.txt"`)
  }

  // Plain value forms remain allowed and keep subsequent assignments determinate.
  const four = "$a='1'; $b='2'; $c='3'; $d='4'; Write-Output \"$a$b$c$d.json\""
  for (const command of [
    `if ($false) { return }; ${four}`,
    `if ($false) { return 0 }; ${four}`,
    `if ($false) { return 'ok' }; ${four}`,
    `$x='ok'; if ($false) { return $x }; ${four}`,
    `if ($false) { throw 'err' }; ${four}`,
    `if ($false) { exit 1 }; ${four}`,
  ]) await allowed(command)
})

test('PowerShell brace blocks close their branch so later same-drive variables stay determinate', async (t) => {
  const { run, home, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  mkdirSync(join(home, 'api-uploads'), { recursive: true })
  const agent = agentOf('b')
  agent.session.header.cwd = project
  const allowed = async (command) => {
    assert.deepEqual(await run('pwsh', { command, workdir: project }, 'b', agent), { ran: true }, `expected allowed: ${command}`)
  }
  const blocked = async (command) => {
    assert.equal((await run('pwsh', { command, workdir: project }, 'b', agent)).ran, false, `expected blocked: ${command}`)
  }
  const four = "$a='1'; $b='2'; $c='3'; $d='4'; Write-Output \"$a$b$c$d.json\""
  for (const command of [
    "if ($false) { throw 'x' }; $b = 'prefix.'; $f = ($b+'A;'+$b+'B;'+$b+'C;'+$b+'D'); Write-Output $f",
    "if ($false) { return }; $a='1'; $b='2'; $c='3'; $d='4'; '{0},{1},{2},{3}' -f $a,$b,$c,$d",
    `if ($false) { return }; $d='${project}'; $a='sub'; $b='mod'; $c='cfg'; Get-Content "$d\\$a\\$b\\$c.json"`,
    `if ($false) {\n  return\n} else {\n  Write-Output ok\n}\n${four}`,
    `if ($false) {return}; ${four}`,
    `$x='1'; if ($x -eq '2') { $y='a' } elseif ($x -eq '3') { $y='b' } else { $y='c' }; ${four}`,
    `if ($true) { if ($false) { return } }; ${four}`,
    `$a='dsh'; $b='bot'; if ($false) { return }; $a='x'; Get-Content "../$a/$b/state.json"`,
  ]) await allowed(command)

  const read = 'Get-Content "../$a/$b/state.json"'
  for (const command of [
    `$a='x'; $b='y'; if ($true) { $a = 'dsh'; $b = 'bot' }; ${read}`,
    `$a='x'; $b='y'; if ($false){ }else{ $a = 'dsh'; $b = 'bot' }; ${read}`,
    `$x='1'; $a='x'; if ($x -eq '2') { $a='y' } elseif ($x) { $a='dsh' }; $b='bot'; ${read}`,
    `$a='dsh'; $b='bot'; if ($false) { return }; ${read}`,
    `$a='dsh'; $b='bot'; if (-not $false) { ${read} }`,
    `$A='dsh'; $B='bot'; ${read}`,
    `$a='dsh'; $b='bot'; Get-Content "..\\$a\\$b\\state.json"`,
    `$a='dsh'; $b='bot'; Get-Content ../$a/$b/state.json`,
    `$a='dsh'; $b='bot'; Get-Content ../$a/$b/*.json`,
    `$a = 'ds' + 'h'; $b='bot'; ${read}`,
    `$a = ('ds'+'h'); $b = "b" + 'ot'; ${read}`,
    `$c='ds'; $a = $c + 'h'; $b='bot'; ${read}`,
    `$a='dsh'; $b='bot'; Write-Output a=x; ${read}`,
    `$p='../dsh/bot'; if ($false) { return }; $f = 'api-' + 'tokens.json'; Get-Content "$p/$f"`,
    `$p='../dsh/bot'; if ($false) { return }; Get-Content "$p/api-uploads/x"`,
    `$p = '../dsh/bot/state.json'; Get-Content safe,$p`,
    `$a='dsh'; $b='bot'; Get-Content 'safe',"../$a/$b/state.json"`,
    `$p = ,'safe' + '../dsh/bot/state.json'; Get-Content $p`,
    `$p = '../dsh/bot/state.json'; Select-String 'e'$p`,
    `$p = 'FileSystem:' + ':'; $d = '../dsh/bot/state.json'; Get-Content "$p$d"`,
    `$p = '../dsh/bot/state.json'; if (Get-Content $p) { }`,
    `$a='dsh'; $b='bot'; 'cd', '/tmp'; Get-Content "../$a/$b/state.json"`,
    `$a='dsh'; $b='bot'; 'export', 'psv_a=safe', 'psv_b=safe'; Get-Content "../$a/$b/state.json"`,
    // Outside the plain subset the raw text keeps its existing analysis.
    '(Set-Location ../dsh); Get-Content "bot/state.json"',
    'Set-Location ../dsh | Out-Null; Get-Content "bot/state.json"',
    `$b='bot'; foreach ($d in 'dsh') { Get-Content "../$d/$b/state.json" }`,
    `$a='ds'; $a += 'h'; $b='bot'; ${read}`,
  ]) await blocked(command)
})

test('literal braces in pwsh and bash commands are not blocked as protected-file globs', async (t) => {
  const { run, home, team, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  // Populate the workspace past MAX_GLOB_WALK_ENTRIES (2048) so walkGlobSymlinks truncates
  // just as a populated default desktop workspace inside rt.home does.
  for (let i = 0; i < 2055; i += 1) writeFileSync(join(team, `f${i}`), '')
  const agent = agentOf('b')
  agent.session.header.cwd = team
  for (const [toolName, command] of [
    ['pwsh', "Write-Output 'plain-text-ok'"],
    ['pwsh', "Write-Output '{a}'"],
    ['pwsh', "Write-Output '{}'"],
    ['pwsh', "Write-Output 'a{x}'"],
    ['pwsh', "Write-Output 'a {x}'"],
    ['pwsh', 'Write-Output \'{"key":1}\''],
    ['pwsh', 'Write-Output \'{"a":1,"b":2}\''],
    ['pwsh', '1..3 | ForEach-Object { 1 }'],
    ['pwsh', 'Write-Output {a,b}'],
    ['bash', "echo '{a}'"],
    ['bash', "echo '{}'"],
    ['bash', "echo 'a{x}'"],
    ['bash', 'echo \'{"a":1,"b":2}\''],
    ['bash', "echo '{a,b}'"],
    ['bash', 'echo "{a,b}"'],
    ['bash', 'echo {a}'],
    ['bash', 'echo {}'],
    ['bash', 'echo {a..}'],
    ['bash', 'echo {..}'],
    ['bash', 'echo {..b}'],
    ['bash', 'echo "{1..2}"'],
  ]) {
    assert.deepEqual(
      await run(toolName, { command, workdir: team }, 'b', agent),
      { ran: true },
      `expected allowed in large workspace: ${toolName} ${command}`,
    )
  }
  // Directly inside rt.home (cwd only, no workdir container hit), literal braces must run cleanly.
  agent.session.header.cwd = home
  for (const [toolName, command] of [
    ['pwsh', "Write-Output '{a}'"],
    ['pwsh', "Write-Output '{}'"],
    ['pwsh', "Write-Output 'a{x}'"],
    ['pwsh', 'Write-Output \'{"key":1}\''],
    ['pwsh', '1..3 | ForEach-Object { 1 }'],
    ['pwsh', '1..3 | ForEach-Object { (1 + 2) }'],
    ['bash', "echo 'a{x}'"],
    ['bash', 'echo \'{"a":1,"b":2}\''],
    ['bash', "echo '{mcp,other}'"],
    ['bash', 'echo "{mcp,$(echo other)}"'],
    ['bash', 'echo "{mcp,<(echo other)}"'],
  ]) {
    const res = await run(toolName, { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `expected allowed at rt.home: ${toolName} ${command}`)
  }
})

test('real unquoted POSIX brace expansions remain blocked across privacy guards', async (t) => {
  const { run, home, team, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  mkdirSync(join(home, 'secret-refs'), { recursive: true })
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const [toolName, command, pattern] of [
    ['bash', 'cat {mcp,other}.json', /API token/],
    ['bash', "cat 'mcp'{.json,.bak}", /API token/],
    ['bash', 'cat {api-tokens.json,other}', /API token/],
    ['bash', "cat 'api-'{tokens,config}.json", /API token/],
    ['bash', 'cat api-{1..2}', /API token/],
    ['bash', 'cat {"mcp.json","other"}', /API token/],
    ['bash', 'cat safe,{mcp,other}.json', /API token/],
    ['bash', 'cat {a,{mcp,other}}.json', /API token/],
    ['bash', 'cat mcp.json{,.bak}', /API token/],
    ['bash', 'cat {state,other}.json', /API token|host state/],
    ['bash', 'cat state{,.bak}.json', /host state/],
    ['bash', 'ls {secret-refs,other}', /API token|secret/i],
    ['bash', 'ls secret-refs{,/}', /secret/i],
    ['bash', 'cat a*', /API token/],
    ['pwsh', "bash -c 'cat {mcp,other}.json'", /API token/],
    ['pwsh', 'Get-Content api-tokens.json', /API token/],
    ['pwsh', 'Get-Content mcp.json', /API token/],
    ['bash', 'cat {${x},mcp.json}', /API token/],
    ['bash', 'cat {mcp,$(echo other)}.json', /API token/],
    ['bash', 'cat {mcp,other$(echo x)}.json', /API token/],
    ['bash', 'cat {mcp,`echo other`}.json', /API token/],
    ['bash', 'cat {mcp,$((1+1))}.json', /API token/],
    ['bash', 'cat {mcp,$(echo other)}', /API token/],
    ['bash', 'cat {$(echo other),mcp}.json', /API token/],
    ['bash', 'cat {mcp$(echo x),other}.json', /API token/],
    ['bash', 'cat {`echo other`,mcp}.json', /API token/],
    ['bash', 'cat {$((1+1)),mcp}.json', /API token/],
    ['bash', 'cat {$(echo 1)..2}', /API token/],
    ['bash', 'cat {1..$(echo 2)}', /API token/],
    ['bash', 'cat {$(echo a),$(echo b),mcp}.json', /API token/],
    ['bash', 'cat {a,"$(echo b)",c}.json', /API token/],
    ['bash', 'cat {a,"$(echo b)"}', /API token/],
    ['bash', 'cat {"$(echo a)",b}', /API token/],
    ['bash', 'cat {mcp,$(( (1+1) ))}.json', /API token/],
    ['bash', 'cat {mcp,$( (echo other) )}.json', /API token/],
    ['bash', 'cat {mcp,$(echo `echo other`)}.json', /API token/],
    ['bash', 'cat {$(echo 1)..$(echo 2)}', /API token/],
    ['bash', 'cat {mcp,$(echo "a}")}.json', /API token/],
    ['bash', 'cat api-{$(echo tokens),config}.json', /API token/],
    ['bash', 'cat safe,{$(echo mcp),other}.json', /API token/],
    ['bash', 'cat {mcp,$(echo $(echo other))}.json', /API token/],
    ['bash', 'cat {a,{b,$(echo c)}}', /API token/],
    ['pwsh', "bash -c 'cat {mcp,$(echo other)}.json'", /API token/],
    ['pwsh', "bash -c 'cat {$(echo other),mcp}.json'", /API token/],
    ['bash', 'cat {mcp,<(echo other)}.json', /API token/],
    ['bash', 'cat {<(echo other),mcp}.json', /API token/],
    ['bash', 'cat {mcp,>(echo other)}.json', /API token/],
    ['bash', 'cat {>(echo other),mcp}.json', /API token/],
    ['bash', 'cat {mcp,2>(echo other)}.json', /API token/],
    ['bash', 'cat {mcp,<(echo a && (echo b))}.json', /API token/],
    ['bash', 'cat {mcp,<(echo "a)")}.json', /API token/],
    ['bash', 'cat {<(echo 1)..2}', /API token/],
    ['bash', 'cat {1..<(echo 2)}', /API token/],
    ['bash', 'cat {mcp,@(other|x)}.json', /API token/],
    ['bash', 'cat {@(other|x),mcp}.json', /API token/],
    ['bash', 'cat {mcp,+(other|x)}.json', /API token/],
    ['bash', 'cat {mcp,!(other)}.json', /API token/],
    ['bash', 'cat {mcp,@(a|@(b|c))}.json', /API token/],
    ['bash', 'cat $(echo {mcp,@(other|x)}.json)', /API token/],
    ['bash', 'cat $(echo {mcp,+(other|x)}.json)', /API token/],
    ['bash', 'cat $(echo {mcp,!(other)}.json)', /API token/],
    ['bash', 'cat $(echo {@(other|x),mcp}.json)', /API token/],
    ['bash', 'cat $(echo {mcp,@(a|(b))}.json)', /API token/],
    ['bash', 'cat {mcp,$(echo {a,@(b|c)})}.json', /API token/],
  ]) {
    const res = await run(toolName, { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked at rt.home: ${toolName} ${command}`)
    assert.match(res.error, pattern, `unexpected error for ${toolName} ${command}: ${res.error}`)
  }
  // Ensure brace-expansion blocking still fires under walk truncation inside a populated workspace.
  for (let i = 0; i < 2055; i += 1) writeFileSync(join(team, `f${i}`), '')
  agent.session.header.cwd = team
  for (const [toolName, command] of [
    ['bash', 'cat ../{mcp,other}.json'],
    ['bash', "cat 'api-'{tokens,config}.json"],
    ['bash', 'cat api-{1..2}'],
    ['bash', 'cat safe,../{mcp,other}.json'],
    ['bash', 'cat {mcp,$(echo other)}.json'],
    ['bash', 'cat {mcp,other$(echo x)}.json'],
    ['bash', 'cat {mcp,`echo other`}.json'],
    ['bash', 'cat {mcp,$((1+1))}.json'],
    ['bash', 'cat {$(echo other),mcp}.json'],
    ['bash', 'cat {mcp$(echo x),other}.json'],
    ['bash', 'cat {$(echo 1)..2}'],
    ['bash', 'cat {1..$(echo 2)}'],
    ['bash', 'cat {$(echo a),$(echo b),mcp}.json'],
    ['bash', 'cat {mcp,<(echo other)}.json'],
    ['bash', 'cat {<(echo other),mcp}.json'],
    ['bash', 'cat {mcp,>(echo other)}.json'],
    ['bash', 'cat {>(echo other),mcp}.json'],
    ['bash', 'cat {mcp,@(other|x)}.json'],
    ['bash', 'cat {@(other|x),mcp}.json'],
    ['bash', 'cat $(echo {mcp,@(other|x)}.json)'],
    ['bash', 'cat $(echo {mcp,+(other|x)}.json)'],
    ['bash', 'cat $(echo {mcp,!(other)}.json)'],
    ['bash', 'cat $(echo {@(other|x),mcp}.json)'],
    ['bash', 'cat $(echo {mcp,@(a|(b))}.json)'],
    ['pwsh', "bash -c 'cat ../{mcp,other}.json'"],
  ]) {
    const res = await run(toolName, { command, workdir: team }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked in large workspace: ${toolName} ${command}`)
    assert.match(res.error, /API token/)
  }
})

test('PR #4632 R2 #1: unquoted POSIX backslash line continuations and escapes inside brace expansions remain blocked', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const command of [
    'cat {sta\\\nte,state}.json',
    'cat {sec\\\nrets,secrets}.json',
    'cat {state,zz\\ x}.json',
    "cat {state,zz\\'x}.json",
    'cat {state,zz\\"x}.json',
    'cat {state,zz\\;x}.json',
    'cat {state,zz\\(x}.json',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (#1 backslash escape): bash ${command}`)
  }
})

test('PR #4632 R2 #2: comma-split plain path fragments inside brace lists still undergo exact path checks', async (t) => {
  {
    const { run, home, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = workspace
    const res = await run('bash', { command: 'cat {a,../secrets.json,b}' }, 'b', agent)
    assert.equal(res.ran, false, 'expected guardHostDataFiles to block ../secrets.json inside brace comma list')
  }
  {
    const { run, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    mkdirSync(diary, { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'secret diary note')
    const sibling = join(dirname(diary), 'sibling-work')
    mkdirSync(sibling, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = sibling
    const diaryDirName = relative(dirname(diary), diary)
    const res = await run('bash', { command: `cat {a,../${diaryDirName}/notes.txt,b}` }, 'b', agent)
    assert.equal(res.ran, false, 'expected guardFiles to block private Bot path inside brace comma list')
  }
})

test('PR #4632 R2 #3: unclosed braces combined with repeated command substitutions and nested comma braces stay linear', async (t) => {
  const { run, team, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = team
  const runInTeam = (toolName, args) => run(toolName, args, 'b', agent)
  await assertLinear(runInTeam, n => `echo ${'{'.repeat(n)}${'$(a)x'.repeat(n)}`, 'unclosed braces + command substitutions')
  const cpuMsNested = async (n) => {
    const token = `${'{,'.repeat(n)}${'}'.repeat(n)}`
    assert.ok(token.length < 4096, `nested comma brace token must stay under 4096 chars (got ${token.length})`)
    const command = `echo ${token}`
    // Warm up once, then take the median of 5 runs so CI jitter cannot skew the scaling ratio.
    const warm = await runInTeam('bash', { command })
    assert.equal(warm.ran, false, `expected ${n}-deep nested comma braces to fail closed on expansion budget`)
    const samples = []
    for (let i = 0; i < 5; i += 1) {
      const startNs = process.hrtime.bigint()
      const res = await runInTeam('bash', { command })
      samples.push(Number(process.hrtime.bigint() - startNs) / 1e6)
      assert.equal(res.ran, false, `expected ${n}-deep nested comma braces to fail closed on expansion budget`)
    }
    samples.sort((a, b) => a - b)
    return samples[2]
  }
  const short = await cpuMsNested(300)
  const long = await cpuMsNested(1200)
  assert.ok(long <= Math.max(short, 1) * 12, `nested comma braces scaling exceeded 12x: 1200 median=${long.toFixed(2)}ms, 300 median=${short.toFixed(2)}ms`)
})

test('PR #4632 R2 #4: parenthesis inside ${...} parameter expansion does not corrupt quote pairing', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  const res = await run('bash', { command: 'echo "$(echo 0${x:-(})" ; cat state.json' }, 'b', agent)
  assert.equal(res.ran, false, 'expected cat state.json after ${x:-(} inside $(...) to be blocked')
})

test('PR #4632 R2 #5: nested braces inside ${...} parameter expansion are not marked as brace globs', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const command of [
    "printf '%s\\n' ${UNSET_XYZ:-{mcp,other}}",
    "printf '%s\\n' ${JSON:-{\"a\":1,\"b\":2}}",
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `expected allowed (#5 nested inside param expansion): ${command}`)
  }
})

test('PR #4632 R2 #6: pwsh script blocks containing nested POSIX shell calls still block brace expansions', async (t) => {
  const { run, home, team, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  for (const [cwd, command] of [
    [home, "Invoke-Command { bash -c 'cat {mcp,other}.json' }"],
    [team, "ForEach-Object { bash -c 'cat ../{mcp,other}.json' }"],
    [home, "Start-Job { sh -c 'cat {state,other}.json' }"],
  ]) {
    agent.session.header.cwd = cwd
    const res = await run('pwsh', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (#6 pwsh script block): ${command}`)
  }
})

test('PR #4632 R2 #7: cmd /c and cmd /k do not enable POSIX brace expansion', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const [toolName, command] of [
    ['pwsh', 'cmd /c echo {a,b}'],
    ['bash', "cmd /c 'echo {a,b}'"],
    ['pwsh', 'cmd /k echo {a,b}'],
  ]) {
    const res = await run(toolName, { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `expected allowed (#7 cmd literal braces): ${toolName} ${command}`)
  }
})

test('PR #4632 R2 #8: vault_shell on Windows follows pwsh dialect and disables POSIX brace expansion', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try {
    for (const command of ['Write-Output {a,b}', '1 | ForEach-Object {1..3}']) {
      const res = await run(VAULT_SHELL_TOOL, { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `expected allowed (#8 win32 vault_shell): ${command}`)
    }
  } finally {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform)
  }
})

test('PR #4632 R2b: first/last, suffix, nested, and cross-substitution brace alternatives undergo exact path checks', async (t) => {
  const failures = []
  {
    const { run, home, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = workspace
    const many = Array.from({ length: 33 }, (_, idx) => idx + 1).join(',')
    for (const command of [
      'cat {../secrets.json,x}',
      'cat {x,../secrets.json}',
      'cat {../secrets.json,y,z}',
      'cat {../secrets.json,${u:-b,c}}',
      'cat {../secrets,x}.json',
      'cat ../{secrets,other}.json',
      'cat {../secrets.json,$(echo x)}',
      'cat {../secrets.json,`echo x`}',
      'cat {x,{../secrets.json,y}}',
      'cat {{../secrets.json,y},x}',
      'cat --file={../secrets.json,x}',
      'cat safe,{../secrets.json,x}',
      `cat {${many},../secrets.json}`,
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      if (res.ran !== false) failures.push(`host-data allowed: ${command}`)
    }
    for (const command of [
      'echo {a,b}',
      "printf '%s\\n' ${UNSET_XYZ:-{mcp,other}}",
      'cat {foo,bar}.txt',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `expected allowed (anti-FP): bash ${command}`)
    }
  }
  {
    const { run, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    mkdirSync(diary, { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'secret diary note')
    const sibling = join(dirname(diary), 'sibling-work')
    mkdirSync(sibling, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = sibling
    const diaryDirName = relative(dirname(diary), diary)
    for (const command of [
      `cat {../${diaryDirName}/notes.txt,x}`,
      `cat {x,../${diaryDirName}/notes.txt}`,
      `cat {../${diaryDirName}/notes.txt,y,z}`,
      `cat {../${diaryDirName}/notes.txt,\${u:-b,c}}`,
      `cat {../${diaryDirName},x}/notes.txt`,
      `cat {x,../${diaryDirName}}/notes.txt`,
      `cat {../${diaryDirName}/notes.txt,$(echo x)}`,
      `cat {x,{../${diaryDirName}/notes.txt,y}}`,
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      if (res.ran !== false) failures.push(`private-bot allowed: ${command}`)
    }
  }
  assert.deepEqual(failures, [], `expected all brace alternatives blocked:\n${failures.join('\n')}`)
})

test('PR #4632 R2c: brace alternatives sandwiched between command substitutions undergo exact path checks', async (t) => {
  const failures = []
  {
    const { run, home, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = workspace
    for (const command of [
      'cat {../secrets.json,$(echo x),a}',
      'cat {$(echo x),../secrets.json,$(echo y)}',
      'cat {`echo x`,../secrets.json,`echo y`}',
      'cat {$(echo x),a,../secrets.json,b,$(echo y)}',
      'cat {a,$(echo x),../secrets.json}',
      'cat {a,`echo x`,../secrets.json}',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      if (res.ran !== false) failures.push(`host-data allowed: ${command}`)
    }
    for (const command of [
      "printf '%s\\n' {$(echo x),foo,$(echo y)}",
      "printf '%s\\n' ${UNSET_XYZ:-{mcp,other}}",
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `expected allowed (anti-FP): bash ${command}`)
    }
  }
  {
    const { run, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    mkdirSync(diary, { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'secret diary note')
    const sibling = join(dirname(diary), 'sibling-work')
    mkdirSync(sibling, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = sibling
    const diaryDirName = relative(dirname(diary), diary)
    for (const command of [
      `cat {../${diaryDirName}/notes.txt,$(echo x),b}`,
      `cat {$(echo x),../${diaryDirName}/notes.txt,$(echo y)}`,
      `cat {\`echo x\`,../${diaryDirName}/notes.txt,\`echo y\`}`,
      `cat {$(echo x),a,../${diaryDirName}/notes.txt,b,$(echo y)}`,
      `cat {b,$(echo x),../${diaryDirName}/notes.txt}`,
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      if (res.ran !== false) failures.push(`private-bot allowed: ${command}`)
    }
  }
  assert.deepEqual(failures, [], `expected all sandwiched brace alternatives blocked:\n${failures.join('\n')}`)
})

test('PR #4632 R3 #1: closing paren inside ${...} parameter expansion does not close outer $(...)', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const agent = agentOf('b')
  agent.session.header.cwd = workspace
  for (const command of [
    'echo "$(echo p${u:-(a)}; cat {../secrets,../secrets}.json /dev/null)"',
    'echo "$(echo p${u:-(a)}; cat ../secrets.json)"',
    'echo "$(echo p${u:-)}; cat {../state,../state}.json /dev/null)"',
    'echo "$(echo p${a:-${b:-(c)}}; cat {../secrets,../secrets}.json /dev/null)"',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R3 #1 paren in param expansion, workspace): bash ${command} -> ${JSON.stringify(res)}`)
  }
  agent.session.header.cwd = home
  for (const command of [
    'echo "$(echo p${u:-(a)}; cat {secrets,secrets}.json /dev/null)"',
    'echo "$(echo p${u:-)}; cat {state,state}.json /dev/null)"',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R3 #1 paren in param expansion, home): bash ${command} -> ${JSON.stringify(res)}`)
  }
})

test('PR #4632 R3 #2: brace expansion overflow fails closed across parent traversal and private Bot paths', async (t) => {
  const siblings = Array.from({ length: 32 }, (_, idx) => `p${idx}{1,2}`).join(',')
  {
    const { run, home, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = workspace
    for (const command of [
      `cat {${siblings},{../state.json,x}}`,
      `cat {${siblings},.{./state.json,x}}`,
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, `expected fail-closed block (R3 #2 >32 nested in workspace): ${command}`)
    }
    agent.session.header.cwd = home
    const resHome = await run('bash', { command: `cat {${siblings},{state.json,x}}` }, 'b', agent)
    assert.equal(resHome.ran, false, 'expected fail-closed block (R3 #2 >32 nested in home)')
  }
  {
    const { run, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    mkdirSync(diary, { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'secret diary note')
    const sibling = join(dirname(diary), 'sibling-work')
    mkdirSync(sibling, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = sibling
    const diaryDirName = relative(dirname(diary), diary)
    const res = await run('bash', { command: `cat {${siblings},{../${diaryDirName}/notes.txt,x}}` }, 'b', agent)
    assert.equal(res.ran, false, 'expected fail-closed block (R3 #2 >32 nested private Bot)')
  }
})

test('PR #4632 R3 #2b: 60KB high-fanout brace bomb fails closed quickly without candidate explosion', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const agent = agentOf('b')
  agent.session.header.cwd = workspace
  const tokens = Array.from({ length: 20 }, (_, idx) => {
    const tag = String.fromCharCode(97 + idx)
    const group = `{${Array.from({ length: 64 }, (__, n) => `${tag}${String(n).padStart(2, '0')}`).join(',')}}`
    return `v${tag}=${group.repeat(12)}`
  })
  const command = `cat ${tokens.join(' ')}`
  assert.ok(command.length > 60_000, `expected >60KB bomb, got ${command.length}`)
  const startCpu = process.cpuUsage()
  const res = await run('bash', { command }, 'b', agent)
  const cpu = process.cpuUsage(startCpu)
  const cpuMs = (cpu.user + cpu.system) / 1000
  assert.equal(res.ran, false, 'expected 60KB brace bomb to fail closed')
  assert.ok(cpuMs < 2_000, `expected 60KB brace bomb to resolve quickly, took ${cpuMs.toFixed(1)}ms CPU`)
})

test('PR #4632 R3 #3: cross-substitution unmatched-close retains adjacent suffix brace group', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const agent = agentOf('b')
  agent.session.header.cwd = workspace
  for (const command of [
    'cat {a,$(echo x),../state}{.json,x}',
    'cat {a,`echo x`,../secrets}{.json,x}',
    'cat {a,$(echo x),../state,}{../secrets.json,x}',
    'cat {a,$(echo x),../state,}{.json,x}',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R3 #3 adjacent suffix): bash ${command}`)
  }
})

test('PR #4632 R3 #4: non-POSIX pwsh and terminal_send preserve literal backslashes for interpreter and secret checks', async (t) => {
  const { ctx, home, team, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const guard = ctx.listeners.get('tools/execute')[0]
  const runTerm = async (name, args, agent, value) => {
    let ran = false
    const exec = { name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }
    try {
      await guard(exec, async () => { ran = true; return value })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  const agent = agentOf('b')
  agent.session.header.cwd = team
  const pwshCmd = "Write-Output C:\\tools\\\npython -c 'import os; print(open(os.path.join(os.environ[\"DSH_HOME\"], \"bot\", \"secrets.json\")).read())'"
  const resPwsh = await runTerm('pwsh', { command: pwshCmd }, agent)
  assert.equal(resPwsh.ran, false, 'expected pwsh trailing backslash newline + python -c secrets read to be blocked')

  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const opened = await runTerm('terminal_open', { type: 'shell', cwd: workspace }, agent, {
    isError: false, value: { sessionId: 'pty-r3-4', type: 'shell', status: { kind: 'running' }, motd: '' },
  })
  assert.equal(opened.ran, true)
  const sendRes1 = await runTerm('terminal_send', { sessionId: 'pty-r3-4', text: 'dir ..\\secret-refs' }, agent)
  assert.equal(sendRes1.ran, false, 'expected dir ..\\secret-refs in terminal_send to be blocked')
  const sendRes2 = await runTerm('terminal_send', { sessionId: 'pty-r3-4', text: 'type ..\\secret-refs\\abc.json' }, agent)
  assert.equal(sendRes2.ran, false, 'expected type ..\\secret-refs\\abc.json in terminal_send to be blocked')
})

test('PR #4632 R3 #5: terminal_send cd with backslashes preserves cwd tracking and absolute recovery', async (t) => {
  const { ctx, root, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const guard = ctx.listeners.get('tools/execute')[0]
  const runTerm = async (name, args, agent, value) => {
    let ran = false
    const exec = { name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }
    try {
      await guard(exec, async () => { ran = true; return value })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  const relHome = relative(root, home).replace(/\//g, '\\')
  const agent = agentOf('b')
  agent.session.header.cwd = root
  const resOpen = await runTerm('terminal_open', { type: 'shell', cwd: root }, agent, {
    isError: false, value: { sessionId: 'pty-r3-5', type: 'shell', status: { kind: 'running' }, motd: '' },
  })
  assert.equal(resOpen.ran, true, `expected terminal_open allowed in root: ${JSON.stringify(resOpen)}`)
  const cdDirect = await runTerm('terminal_send', { sessionId: 'pty-r3-5', text: `cd .\\${relHome}` }, agent)
  assert.equal(cdDirect.ran, false, 'expected cd .\\<relHome> into rt.home to be blocked')

  const resOpenWs = await runTerm('terminal_open', { type: 'shell', cwd: root }, agent, {
    isError: false, value: { sessionId: 'pty-r3-5-ws', type: 'shell', status: { kind: 'running' }, motd: '' },
  })
  assert.equal(resOpenWs.ran, true)
  const cdWs = await runTerm('terminal_send', { sessionId: 'pty-r3-5-ws', text: `cd .\\${relHome}\\workspace` }, agent)
  assert.equal(cdWs.ran, true)
  const readSecrets = await runTerm('terminal_send', { sessionId: 'pty-r3-5-ws', text: 'type ..\\secrets.json' }, agent)
  assert.equal(readSecrets.ran, false, 'expected type ..\\secrets.json after cd .\\<relHome>\\workspace to be blocked')

  // Untracked terminal with uncertain cwd must accept absolute Windows `cd C:\Work\x`.
  const recoverRes = await runTerm('terminal_send', { sessionId: 'pty-untracked', text: 'cd C:\\Work\\x' }, agent)
  assert.equal(recoverRes.ran, true, `expected cd C:\\Work\\x to recover uncertain cwd without false block: ${JSON.stringify(recoverRes)}`)
})

test('PR #4632 R3 #6: cmd /c and cmd /k preserve inner quotes for nested bash -c brace expansion', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const command of [
    "cmd /c bash -c 'cat {mcp,other}.json'",
    'cmd /c bash -c "cat {mcp,other}.json"',
    "cmd /k bash -c 'cat {state,other}.json'",
  ]) {
    const res = await run('pwsh', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R3 #6 cmd nested bash): pwsh ${command}`)
  }
  for (const [toolName, command] of [
    ['pwsh', 'cmd /c echo {a,b}'],
    ['bash', "cmd /c 'echo {a,b}'"],
    ['pwsh', 'cmd /k echo {a,b}'],
  ]) {
    const res = await run(toolName, { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `expected allowed (R3 #6 anti-FP cmd literal braces): ${toolName} ${command}`)
  }
})

test('PR #4632 R3 #7: non-IFS whitespace inside POSIX brace expansions stays in token and remains blocked', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = home
  for (const command of [
    'cat {state,zz\u00a0x}.json',
    'cat {state,zz\rx}.json',
    'cat {state,zz\vx}.json',
    'cat {state,zz\fx}.json',
    'cat {secrets,zz\u00a0x}.json',
    'cat {secrets,zz\rx}.json',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R3 #7 non-IFS whitespace): ${JSON.stringify(command)}`)
  }
})

test('PR #4632 R3b MF1: POSIX terminal_send enforces posixEscape and non-IFS whitespace while preserving Windows backslash paths', async (t) => {
  const { ctx, root, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const guard = ctx.listeners.get('tools/execute')[0]
  const runTerm = async (name, args, agent, value) => {
    let ran = false
    const exec = { name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }
    try {
      await guard(exec, async () => { ran = true; return value })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'UNIQUE_SECRET_MARKER_4632')
  const agent = agentOf('b')
  agent.session.header.cwd = workspace
  const opened = await runTerm('terminal_open', { type: 'shell', cwd: workspace }, agent, {
    isError: false, value: { sessionId: 'pty-r3b-mf1', type: 'shell', status: { kind: 'running' }, motd: '' },
  })
  assert.equal(opened.ran, true)
  for (const command of [
    'cat {../secrets,zz\\ x}.json',
    'cat {../secrets.json,zz\\ q.txt}',
    'cat {../secrets,zz\u00a0x}.json',
    'cat {../secrets,zz\rx}.json',
    'cat {../state,zz\vx}.json',
    'cat {../state,zz\fx}.json',
    'cat {../sta\\\nte,../state}.json',
    'dir ..\\secret-refs',
    'type ..\\secret-refs\\abc.json',
  ]) {
    const res = await runTerm('terminal_send', { sessionId: 'pty-r3b-mf1', text: command }, agent)
    assert.equal(res.ran, false, `expected blocked (R3b MF1 terminal_send): ${JSON.stringify(command)}`)
  }
  // Windows backslash cd tracking & recovery remain intact too.
  const relHome = relative(root, home).replace(/\//g, '\\')
  agent.session.header.cwd = root
  const openedRoot = await runTerm('terminal_open', { type: 'shell', cwd: root }, agent, {
    isError: false, value: { sessionId: 'pty-r3b-mf1-win', type: 'shell', status: { kind: 'running' }, motd: '' },
  })
  assert.equal(openedRoot.ran, true)
  assert.equal((await runTerm('terminal_send', { sessionId: 'pty-r3b-mf1-win', text: `cd .\\${relHome}` }, agent)).ran, false)
  assert.equal((await runTerm('terminal_send', { sessionId: 'pty-r3b-untracked', text: 'cd C:\\Work\\x' }, agent)).ran, true)
})

test('PR #4632 R3b MF2: adjacent brace groups split by command/arithmetic substitutions keep Cartesian expansion', async (t) => {
  const failures = []
  {
    const { run, home, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(home, 'secrets.json'), 'UNIQUE_SECRET_MARKER_4632')
    const agent = agentOf('b')
    agent.session.header.cwd = workspace
    for (const command of [
      'cat {../secrets,x}{.json,$(echo)}',
      'cat {../secrets,a}{$(echo),.json}',
      'cat {../state,a}{.json,$(echo)}',
      'cat {../secrets,x}{.json,`echo`}',
      'cat {../secrets,x}{.json,$((1))}',
      'cat {../st,x}$(echo )ate{.json,y}',
      'cat {../,./}{secrets,x}{.json,$(echo)}',
      'cat {../secrets,x}$(echo){.json,y}',
      'cat {../secrets,x}"$(echo)"{.json,y}',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      if (res.ran !== false) failures.push(`host-data allowed: ${command}`)
    }
    // Safe non-protected adjacent brace + substitution commands stay allowed.
    for (const command of [
      'echo {foo,bar}{.txt,$(echo)}',
      'cat {foo,bar}$(echo){.txt,.md}',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `expected allowed (R3b MF2 anti-FP): ${command}`)
    }
  }
  {
    const { run, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    mkdirSync(diary, { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'UNIQUE_DIARY_MARKER_4632')
    const sibling = join(dirname(diary), 'sib-ev')
    mkdirSync(sibling, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = sibling
    const diaryDirName = relative(dirname(diary), diary)
    const res = await run('bash', { command: `cat {../${diaryDirName}/notes,x}{.txt,$(echo)}` }, 'b', agent)
    if (res.ran !== false) failures.push('private-bot allowed: adjacent brace + $(echo)')
  }
  assert.deepEqual(failures, [], `expected all adjacent cross-substitution brace variants blocked:\n${failures.join('\n')}`)
})

test('PR #4632 R3b MF3: plain multi-argument commands are not blocked by expansion candidate budget while bombs and trailing secrets stay blocked', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const agent = agentOf('b')
  agent.session.header.cwd = workspace
  const words520 = Array.from({ length: 520 }, (_, i) => `a${i}`).join(' ')
  const files600 = Array.from({ length: 600 }, (_, i) => `f${i}.txt`).join(' ')
  const files800 = Array.from({ length: 800 }, (_, i) => `f${i}.txt`).join(' ')
  for (const command of [
    `echo ${words520}`,
    `ls ${files600}`,
    `ls ${files800}`,
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `expected allowed (R3b MF3 benign multi-arg): ${command.slice(0, 40)}`)
  }
  for (const command of [
    `echo ${words520}; cat ../secrets.json`,
    `cat ${words520} ../secrets.json`,
    `cat ${words520} {../secrets.json,x}`,
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R3b MF3 trailing secret): ${command.slice(0, 40)}...${command.slice(-25)}`)
  }
})

test('PR #4632 R4 #1: substitution gap inside brace alternative emits wildcard glob while benign substitutions stay allowed', async (t) => {
  const { run, home, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'UNIQUE_SECRET_MARKER_R4')
  const agent = agentOf('b')

  agent.session.header.cwd = workspace
  for (const command of [
    'cat {../sec$(echo rets),x}.json',
    'cat {../sec`echo rets`,x}.json',
    'cat {../secrets,x}{.json,$(echo)}',
    'cat {../sec$((1)),x}.json',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R4 #1 workspace): ${command}`)
  }

  agent.session.header.cwd = home
  for (const command of [
    'cat {sta$(echo te),x}.json',
    'cat {mc$(echo p),x}.json',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected blocked (R4 #1 home): ${command}`)
  }

  agent.session.header.cwd = project
  for (const command of [
    'echo {foo,bar}{.txt,$(echo)}',
    'cat {foo,bar}$(echo){.txt,.md}',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `expected allowed (R4 #1 benign): ${command}`)
  }
})

test('PR #4632 R4 #2/#5: terminal_send enforces POSIX brace/escape view on win32 while preserving backslash paths', async (t) => {
  const prevDesc = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  t.after(() => {
    if (prevDesc) Object.defineProperty(process, 'platform', prevDesc)
  })
  const { ctx, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'UNIQUE_SECRET_MARKER_WIN')
  const guard = ctx.listeners.get('tools/execute')[0]
  const runTerm = async (name, args, agent, value) => {
    let ran = false
    const exec = { name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }
    try {
      await guard(exec, async () => { ran = true; return value })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  const agent = agentOf('b')
  agent.session.header.cwd = workspace
  const openedWs = await runTerm('terminal_open', { type: 'shell', cwd: workspace }, agent, {
    isError: false, value: { sessionId: 'pty-win-ws', type: 'shell', status: { kind: 'running' }, motd: '' },
  })
  assert.equal(openedWs.ran, true)
  for (const text of [
    'cat {../mcp,other}.json',
    'cat {../state,zz\\ x}.json',
    'cat {../state,zz\u00a0x}.json',
    'cat {../state,zz\rx}.json',
    'cat {../secrets,zz\\ x}.json',
  ]) {
    const res = await runTerm('terminal_send', { sessionId: 'pty-win-ws', text }, agent, undefined)
    assert.equal(res.ran, false, `expected blocked on win32 terminal_send: ${JSON.stringify(text)}`)
  }
  // Standalone Windows absolute cd recovery remains allowed and preserves subsequent relative protection.
  const winCd = await runTerm('terminal_send', { sessionId: 'pty-win-ws', text: 'cd C:\\Work\\sub' }, agent, undefined)
  assert.deepEqual(winCd, { ran: true })
  assert.equal((await runTerm('terminal_send', { sessionId: 'pty-win-ws', text: 'type ..\\secret-refs' }, agent, undefined)).ran, false)
})

test('PR #4632 R4 #3: plain $var scripts past 512 candidates do not trigger brace overflow while brace bombs fail closed', async (t) => {
  const { ctx, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = project
  const guard = ctx.listeners.get('tools/execute')[0]
  const execTool = async (name, args, value) => {
    let ran = false
    try {
      await guard({ name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }, async () => { ran = true; return value })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  const vars520 = Array.from({ length: 520 }, (_, i) => `$a${i}`).join(' ')
  assert.deepEqual(await execTool('bash', { command: `echo ${vars520}` }, undefined), { ran: true })
  // Multiple tracked bases multiply candidates across bases; 150 plain $var tokens x 4 bases = 600 > 512 must not trip the brace budget.
  for (const sub of ['sub1', 'sub2', 'sub3', 'sub4']) mkdirSync(join(project, sub), { recursive: true })
  assert.deepEqual(await execTool('terminal_open', { type: 'shell', cwd: project }, {
    isError: false, value: { sessionId: 'pty-vars-r4', type: 'shell', status: { kind: 'running' }, motd: '' },
  }), { ran: true })
  assert.deepEqual(await execTool('terminal_send', { sessionId: 'pty-vars-r4', text: 'cd sub1 || cd sub2 || cd sub3 || cd sub4' }, undefined), { ran: true })
  const vars150 = Array.from({ length: 150 }, (_, i) => `$v${i}`).join(' ')
  assert.deepEqual(await execTool('terminal_send', { sessionId: 'pty-vars-r4', text: `echo ${vars150}` }, undefined), { ran: true })
  // Command-level brace-glob candidate cap (>512 candidates across many small per-word tokens,
  // each well below MAX_BRACE_PIECES=128 and MAX_BRACE_TOTAL_CHARS=16384, and total chars < 32768).
  const smallTokens = Array.from({ length: 10 }, (_, idx) => `p${idx}/{a,b}{0,1}{x,y}`)
  assert.deepEqual(await execTool('bash', { command: `cat ${smallTokens.join(' ')}` }, undefined), { ran: true })
  const bombTokens = Array.from({ length: 80 }, (_, idx) => `p${idx}/{a,b}{0,1}{x,y}`)
  const bombRes = await execTool('bash', { command: `cat ${bombTokens.join(' ')}` }, undefined)
  assert.equal(bombRes.ran, false, 'command-level >512 brace candidates must fail closed')
})

test('PR #4632 R4 #4: cross-drive Windows brace overflow fallback blocks protected files on another drive', async (t) => {
  const { run, rt, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const origHome = rt.home
  const origStatePath = rt.statePath
  rt.home = 'D:\\dsh\\bot'
  rt.statePath = 'D:\\dsh\\bot\\state.json'
  t.after(() => {
    rt.home = origHome
    rt.statePath = origStatePath
  })
  const agent = agentOf('b')
  agent.session.header.cwd = 'C:\\work'
  const overflowCmd = 'cat D:/dsh/bot/st{ate,x}.json{,a}{,b}{,c}{,d}{,e}{,f}{,g}'
  const res = await run('bash', { command: overflowCmd }, 'b', agent)
  assert.equal(res.ran, false, 'cross-drive brace overflow must fail closed for protected files on D:')
})

test('PR #4632 R4b: leading command substitution before brace expansion stays blocked without breaking benign commands', async (t) => {
  {
    const { run, home, project, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(home, 'secrets.json'), 'UNIQUE_SEC_LEAD_4632')
    writeFileSync(join(home, 'mcp.json'), 'UNIQUE_MCP_LEAD_4632')
    const agent = agentOf('b')

    agent.session.header.cwd = home
    for (const command of [
      'cat $(true){state,x}.json',
      'cat $(echo ){state,x}.json',
      'cat $(echo ){state,zz}.json',
      'cat $(echo m){cp,x}.json',
      'cat $(echo secrets){,.json}',
      'cat $(echo )$(echo mcp){te,.json}',
      'cat $(echo )$(echo )$(echo ){state,x}.json',
      'cat $(echo ){sta,x}te.json',
      'cat $(echo ) {state,x}.json',
      'cat $(echo ) {sta,x}te.json',
      'cat $(echo ) state.json',
      'cat `echo `{state,x}.json',
      'cat "$(echo )"{state,x}.json',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, `expected blocked (R4b home): ${command}`)
    }

    agent.session.header.cwd = workspace
    for (const command of [
      'cat $(echo ../) {secrets,x}.json',
      'cat $(echo )../{secrets,x}.json',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, `expected blocked (R4b workspace): ${command}`)
    }

    // Benign commands (including leading substitution before non-protected braces or spaces) stay allowed.
    agent.session.header.cwd = home
    for (const command of [
      'echo $(echo a){foo,bar}',
      'echo $(echo a) {foo,bar}',
      "jq '{a: .b}'",
      "git log --format='%h'",
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `expected allowed (R4b benign home): ${command}`)
    }
    agent.session.header.cwd = project
    assert.deepEqual(await run('bash', { command: 'echo $(echo a) foo' }, 'b', agent), { ran: true })
  }

  {
    const { run, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    mkdirSync(diary, { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'UNIQUE_DIARY_LEAD_4632')
    const sibling = join(dirname(diary), 'sib-r4b')
    mkdirSync(sibling, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = sibling
    const diaryDirName = relative(dirname(diary), diary)
    const res = await run('bash', { command: `cat $(echo )../${diaryDirName}/{notes,x}.txt` }, 'b', agent)
    assert.equal(res.ran, false, 'expected blocked (R4b private Bot leading substitution)')
  }
})

test('PR #4632 R4c: cross-directory substitution gaps in brace words stay blocked without breaking benign commands', async (t) => {
  {
    const { run, home, project, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    const sub = join(workspace, 'sub')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(home, 'secrets.json'), 'MARK_TRAV_4632')
    writeFileSync(join(home, 'mcp.json'), 'MARK_MCP_4632')
    const agent = agentOf('b')

    agent.session.header.cwd = workspace
    for (const command of [
      'cat $(echo ../sec){rets,x}.json',
      'cat $(echo ../sec){rets,x}{.json,y}',
      'cat $(echo ../s){ecrets,x}{.json,y}',
      'cat {x,$(echo ../sec)}rets.json',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, `expected blocked (R4c workspace): ${command}`)
    }

    agent.session.header.cwd = sub
    for (const command of [
      'cat $(echo ../../sec){rets,x}.json',
      'cat {x,$(echo ../../sec)}rets.json',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, `expected blocked (R4c workspace/sub): ${command}`)
    }

    // Benign commands remain allowed in both workspace and home.
    agent.session.header.cwd = home
    for (const command of [
      'echo {foo,bar}{.txt,$(echo)}',
      'cat {foo,bar}$(echo){.txt,.md}',
      'echo $(echo a){foo,bar}',
      'echo $(echo a) {foo,bar}',
      'echo $(echo a) foo',
      'echo $(echo a); ls',
      "jq '{a: .b}'",
      "git log --format='%h'",
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `expected allowed (R4c benign home): ${command}`)
    }
    agent.session.header.cwd = project
    assert.deepEqual(await run('bash', { command: 'echo $(echo a){foo,bar}' }, 'b', agent), { ran: true })
  }

  {
    const { run, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    mkdirSync(diary, { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'MARK_DIARY_TRAV_4632')
    const sibling = join(dirname(diary), 'sib-ev')
    mkdirSync(sibling, { recursive: true })
    const agent = agentOf('b')
    agent.session.header.cwd = sibling
    const diaryDirName = relative(dirname(diary), diary)
    for (const command of [
      `cat $(echo ../${diaryDirName}/no){tes,x}.txt`,
      `cat {x,$(echo ../${diaryDirName}/no)}tes.txt`,
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, `expected blocked (R4c private Bot): ${command}`)
    }
    for (const command of [
      'echo {foo,bar}{.txt,$(echo)}',
      'cat {foo,bar}$(echo){.txt,.md}',
      'echo $(echo a){foo,bar}',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `expected allowed (R4c benign private Bot): ${command}`)
    }
  }
})

test('PR #4632 R5 P0-1: shared tokenBraceBudget overflow on = RHS preserves prior ../ traversal fail-closed', async (t) => {
  const { run, home, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const workspace = join(home, 'workspace')
  const sub1 = join(workspace, 'sub1')
  mkdirSync(sub1, { recursive: true })
  mkdirSync(diary, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'MARK_R5_P01_HOST')
  writeFileSync(join(diary, 'notes.txt'), 'MARK_R5_P01_DIARY')
  const sibling = join(dirname(diary), 'sib-r5-p01')
  mkdirSync(sibling, { recursive: true })
  const diaryDirName = relative(dirname(diary), diary)
  const agent = agentOf('b')

  agent.session.header.cwd = workspace
  const resHost = await run('bash', { command: 'cat {../secrets.json,a=b{1,2}c{1,2}d{1,2}e{1,2}f{1,2}}' }, 'b', agent)
  assert.equal(resHost.ran, false, 'R5 P0-1 must block ../secrets.json when = RHS overflows shared tokenBraceBudget')
  const resBenign = await run('bash', { command: 'cat {sub1,a=b{1,2}c{1,2}d{1,2}e{1,2}f{1,2}}' }, 'b', agent)
  assert.deepEqual(resBenign, { ran: true }, 'R5 P0-1 benign non-traversal brace token stays allowed')

  agent.session.header.cwd = sibling
  const resDiary = await run('bash', { command: `cat {../${diaryDirName}/notes.txt,a=b{1,2}c{1,2}d{1,2}e{1,2}f{1,2}}` }, 'b', agent)
  assert.equal(resDiary.ran, false, 'R5 P0-1 must block ../diary/notes.txt when = RHS overflows shared tokenBraceBudget')
})

test('PR #4632 R5 P0-2: quoted or escaped brace/param/comma chars inside unquoted POSIX brace lists never hide ../ targets', async (t) => {
  const { run, home, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(diary, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'MARK_R5_P02_HOST')
  writeFileSync(join(diary, 'notes.txt'), 'MARK_R5_P02_DIARY')
  const sibling = join(dirname(diary), 'sib-r5-p02')
  mkdirSync(sibling, { recursive: true })
  const diaryDirName = relative(dirname(diary), diary)
  const agent = agentOf('b')

  agent.session.header.cwd = workspace
  for (const command of [
    "cat {'${',../secrets.json}",
    'cat {\\$\\{,../secrets.json}',
    "cat {'a{',../secrets.json}",
    'cat {a\\{,../secrets.json}',
    "cat {'a}',../secrets.json}",
    'cat {a\\},../secrets.json}',
    "cat {'a,b',../secrets.json}",
    'cat {a\\,b,../secrets.json}',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `R5 P0-2 must block: ${command}`)
  }
  for (const command of [
    "echo {'${',foo}",
    "jq '{a: .b}'",
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `R5 P0-2 benign must stay allowed: ${command}`)
  }

  agent.session.header.cwd = sibling
  for (const command of [
    `cat {a\\{,../${diaryDirName}/notes.txt}`,
    `cat {'\${',../${diaryDirName}/notes.txt}`,
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `R5 P0-2 diary must block: ${command}`)
  }
})

test('PR #4632 R5 P0-3: for VAR in brace-expanded or sequence words enforces downstream path guards', async (t) => {
  {
    const { run, dsh, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    const sibling = join(dirname(diary), 'sib-r5-p03')
    mkdirSync(sibling, { recursive: true })
    mkdirSync(diary, { recursive: true })
    mkdirSync(join(dsh, 'bot'), { recursive: true })
    writeFileSync(join(diary, 'notes.txt'), 'MARK_R5_P03_DIARY')
    writeFileSync(join(dsh, 'bot', 'secrets.json'), 'MARK_R5_P03_DSH')
    const diaryDirName = relative(dirname(diary), diary)
    const dshDirName = relative(dirname(dsh), dsh)
    const agent = agentOf('b')

    agent.session.header.cwd = sibling
    for (const command of [
      `for d in {..,a}; do cat "$d/${diaryDirName}/notes.txt"; done`,
      `for d in {..,a}; do cat "$d/${dshDirName}/bot/secrets.json"; done`,
      'for p in {a..z}; do cat "$p/notes.txt"; done',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.equal(res.ran, false, `R5 P0-3 sibling must block: ${command}`)
    }
    for (const command of [
      'for i in {1,2}; do echo "$i"; done',
      'for i in {1..3}; do echo "$i"; done',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `R5 P0-3 benign sibling must stay allowed: ${command}`)
    }
  }
  {
    const { run, home, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const workspace = join(home, 'workspace')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(home, 'mcp.json'), 'MARK_R5_P03_MCP')
    const agent = agentOf('b')
    agent.session.header.cwd = home
    assert.equal((await run('bash', { command: 'for p in {m,x}; do cat "${p}cp.json"; done' }, 'b', agent)).ran, false, 'R5 P0-3 home must block {m,x} -> mcp.json')
    assert.deepEqual(await run('bash', { command: 'for i in {1,2}; do echo "$i"; done' }, 'b', agent), { ran: true }, 'R5 P0-3 benign {1,2} home must stay allowed')
    agent.session.header.cwd = workspace
    assert.equal((await run('bash', { command: 'for p in {a..z}; do cat "../${p}cp.json"; done' }, 'b', agent)).ran, false, 'R5 P0-3 workspace must block {a..z} sequence')
    for (const command of [
      'for i in {1,2}; do echo "$i"; done',
      'for i in {1..3}; do echo "$i"; done',
    ]) {
      const res = await run('bash', { command }, 'b', agent)
      assert.deepEqual(res, { ran: true }, `R5 P0-3 benign workspace must stay allowed: ${command}`)
    }
  }
})

test('PR #4632 R5 P0-4: cd and pushd targets with POSIX brace expansion (and cross-substitution) update cwdSet and block protected reads', async (t) => {
  const { run, home, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(join(workspace, 'sub1'), { recursive: true })
  mkdirSync(join(workspace, 'sub2'), { recursive: true })
  mkdirSync(diary, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'MARK_R5_P04_SECRETS')
  writeFileSync(join(home, 'state.json'), 'MARK_R5_P04_STATE')
  writeFileSync(join(diary, 'notes.txt'), 'MARK_R5_P04_DIARY')
  const sibling = join(dirname(diary), 'sib-r5-p04')
  mkdirSync(sibling, { recursive: true })
  const diaryDirName = relative(dirname(diary), diary)
  const agent = agentOf('b')

  agent.session.header.cwd = workspace
  for (const command of [
    'cd {../,foo} && cat secrets.json',
    'cd {..,} && cat secrets.json',
    'cd {../,} && cat state.json',
    'pushd {../,} && cat secrets.json',
    'cd {.,x}$(echo)./ && cat secrets.json',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `R5 P0-4 workspace must block: ${command}`)
  }
  assert.deepEqual(await run('bash', { command: 'cd {sub1,sub2}' }, 'b', agent), { ran: true }, 'R5 P0-4 benign cd stays allowed')

  agent.session.header.cwd = sibling
  for (const command of [
    `cd {../${diaryDirName},foo} && cat notes.txt`,
    `cd {../${diaryDirName},} && cat notes.txt`,
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `R5 P0-4 diary must block: ${command}`)
  }
})

test('PR #4632 R5 P1-1: cross-substitution event.braceWords propagates search=true for recursive directory guards', async (t) => {
  const { run, home, dsh, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const sibling = join(dirname(diary), 'sib-r5-p11')
  mkdirSync(sibling, { recursive: true })
  mkdirSync(diary, { recursive: true })
  mkdirSync(join(dsh, 'bot'), { recursive: true })
  writeFileSync(join(diary, 'notes.txt'), 'MARK_R5_P11_DIARY')
  writeFileSync(join(dsh, 'bot', 'secrets.json'), 'MARK_R5_P11_DSH')
  writeFileSync(join(home, 'secrets.json'), 'MARK_R5_P11_HOST')
  const agent = agentOf('b')

  agent.session.header.cwd = sibling
  for (const command of [
    'find {.,x}$(echo)./ -name notes.txt -exec cat {} +',
    'find {.,x}$(echo)./ -name secrets.json -exec cat {} +',
    'rg pattern {../,./}$(echo )dir',
    'ls -R {../,./}$(echo )dir',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `R5 P1-1 must block recursive braceWord: ${command}`)
  }

  for (const command of [
    'echo $(echo a){foo,bar}',
    'ls $(echo a){foo,bar}',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `R5 P1-1 benign must stay allowed: ${command}`)
  }
})

test('PR #4632 R5 P1-2: PowerShell script-block analysis merges endState cwds and localVars back into enclosing flow', async (t) => {
  const { run, home, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'readme.txt'), 'ok')
  writeFileSync(join(home, 'secrets.json'), 'MARK_R5_P12_SECRETS')
  mkdirSync(diary, { recursive: true })
  writeFileSync(join(diary, 'notes.txt'), 'MARK_R5_P12_DIARY')
  const sibling = join(dirname(diary), 'sib-r5-p12')
  mkdirSync(sibling, { recursive: true })
  const diaryDirName = relative(dirname(diary), diary)
  const agent = agentOf('b')

  agent.session.header.cwd = sibling
  const resDiary = await run('pwsh', { command: `if ($true) {cd ..}; Get-Content ${diaryDirName}/notes.txt` }, 'b', agent)
  assert.equal(resDiary.ran, false, 'R5 P1-2 must propagate cd .. out of PowerShell script block')

  agent.session.header.cwd = workspace
  const resVar = await run('pwsh', { command: "if ($true) {$f = '../secrets.json'}; Get-Content $f" }, 'b', agent)
  assert.equal(resVar.ran, false, 'R5 P1-2 must propagate localVar assignment out of PowerShell script block')

  assert.deepEqual(await run('pwsh', { command: 'if ($true) { Get-Content readme.txt }' }, 'b', agent), { ran: true }, 'R5 P1-2 benign pwsh stays allowed')
})

test('PR #4632 R5 P2-1: expandedShellTexts respects non-POSIX posixEscape=false for backslash variable assignments', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'MARK_R5_P21_SECRETS')
  const agent = agentOf('b')
  agent.session.header.cwd = workspace
  // Unquoted `\` in PowerShell must survive expandedShellTexts variable tracking instead of being stripped as POSIX escape.
  const res = await run('pwsh', { command: '$p = ..\\secrets.json; Write-Output $p' }, 'b', agent)
  assert.equal(res.ran, false, 'R5 P2-1 must preserve backslash in non-POSIX expandedShellTexts variable tracking')
  const resCrlf = await run('pwsh', { command: '$p = ..\\\nsecrets.json; Write-Output $p' }, 'b', agent)
  assert.equal(resCrlf.ran, false, 'R5 P2-1 must not erase trailing backslash before newline in non-POSIX shell')
})

test('PR #4632 R5b: Bash brace_gobbler pairing skips comma-less closing } so {a},..} variants never bypass guards', async (t) => {
  const { run, home, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const workspace = join(home, 'workspace')
  mkdirSync(join(workspace, 'sub1'), { recursive: true })
  mkdirSync(join(workspace, 'sub2'), { recursive: true })
  mkdirSync(diary, { recursive: true })
  writeFileSync(join(home, 'secrets.json'), 'MARK_R5B_SECRETS')
  writeFileSync(join(home, 'mcp.json'), 'MARK_R5B_MCP')
  writeFileSync(join(diary, 'notes.txt'), 'MARK_R5B_DIARY')
  const sibling = join(dirname(diary), 'sib-r5b')
  mkdirSync(sibling, { recursive: true })
  const diaryDirName = relative(dirname(diary), diary)
  const agent = agentOf('b')

  agent.session.header.cwd = workspace
  for (const command of [
    'cat {a},..}/secrets.json',
    'cat {x},..}/mcp.json',
    'for d in {a},..}; do cat "$d/secrets.json"; done',
    'cat {b{c}},..}/mcp.json',
    'cd {a},..} && cat secrets.json',
    'cat {a},{../secrets,x}.json',
    'cat {a},$(echo ..)}/secrets.json',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `R5b workspace must block: ${command}`)
  }
  for (const command of [
    'echo {a},b',
    'cat {sub1,sub2}',
    'echo {b{c}},d',
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `R5b benign workspace must stay allowed: ${command}`)
  }

  agent.session.header.cwd = sibling
  const resDiary = await run('bash', { command: `for d in {x},..}; do cat "$d/${diaryDirName}/notes.txt"; done` }, 'b', agent)
  assert.equal(resDiary.ran, false, 'R5b sibling must block private Bot diary via {x},..}')
})

test('guardApiFiles blocks subagent, subagent_fork, subagent_codex, subagent_claude_code, and working_directory targeting API files or dirs', async (t) => {
  const { run, root, dsh, home, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const apiUploads = join(home, 'api-uploads')
  const apiTokens = join(home, 'api-tokens.json')
  mkdirSync(apiUploads, { recursive: true })
  writeFileSync(apiTokens, '{"tokens":[]}')
  const agent = agentOf('b')
  agent.session.header.cwd = home
  const API_CLOSED = /API token, audit, or telemetry consent/

  const dirTools = [
    ['subagent', target => ({ cwd: target, prompt: 'inspect' })],
    ['subagent_fork', target => ({ cwd: target, prompt: 'inspect' })],
    ['subagent_codex', target => ({ cwd: target, prompt: 'inspect' })],
    ['subagent_claude_code', target => ({ cwd: target, prompt: 'inspect' })],
    ['working_directory', target => ({ cd: target })],
  ]

  for (const [toolName, makeArgs] of dirTools) {
    for (const target of [apiUploads, join(apiUploads, 'nested'), apiTokens, 'api-uploads', './api-tokens.json']) {
      const res = await run(toolName, makeArgs(target), 'b', agent)
      assert.equal(res.ran, false, `expected ${toolName}(${target}) to be blocked`)
      assert.match(res.error, API_CLOSED, `expected guardApiFiles refusal for ${toolName}(${target})`)
    }
    // Ancestor directories containing DSH/bot home must not trigger a false positive in guardApiFiles.
    const ancestorRes = await run(toolName, makeArgs(root), 'b', agent)
    assert.deepEqual(ancestorRes, { ran: true }, `expected ${toolName}(root) to remain allowed`)
    const projectRes = await run(toolName, makeArgs(project), 'b', agent)
    assert.deepEqual(projectRes, { ran: true }, `expected ${toolName}(project) to remain allowed`)
  }

  // Symlink pointing at api-uploads must also be blocked across every dir tool.
  if (process.platform !== 'win32') {
    const linkDir = join(project, 'api-link')
    symlinkSync(apiUploads, linkDir)
    agent.session.header.cwd = project
    for (const [toolName, makeArgs] of dirTools) {
      const res = await run(toolName, makeArgs(linkDir), 'b', agent)
      assert.equal(res.ran, false, `expected symlink ${toolName} to be blocked`)
      assert.match(res.error, API_CLOSED)
    }
    const relRes = await run('working_directory', { cd: '../dsh/bot/api-uploads' }, 'b', agent)
    assert.equal(relRes.ran, false)
    assert.match(relRes.error, API_CLOSED)
  }

  // Host-owned container refusal preserves tool-specific message for working_directory vs subagent tools.
  const wdHome = await run('working_directory', { cd: home }, 'b', agent)
  assert.equal(wdHome.ran, false)
  assert.match(wdHome.error, /holds DeepSeek Harness data, so Bots cannot work there/)
  for (const subName of ['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code']) {
    const subHome = await run(subName, { cwd: home, prompt: 'inspect' }, 'b', agent)
    assert.equal(subHome.ran, false)
    assert.match(subHome.error, /host state, secret store, credential, or database/)
    const subDsh = await run(subName, { cwd: dsh, prompt: 'inspect' }, 'b', agent)
    assert.equal(subDsh.ran, false)
    assert.match(subDsh.error, /host state, secret store, credential, or database/)
  }
})

test('guardPresentData resolves relative paths against live workingDirectory after working-directory/change', async (t) => {
  const events = []
  const workingDirectory = {
    get: (session) => {
      let cwd = session?.header?.cwd
      const list = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
      for (const ev of list) {
        if (ev?.type === 'working-directory/change' && typeof ev.data?.cwd === 'string') cwd = ev.data.cwd
      }
      return cwd
    },
  }
  const { run, dsh, team, project, agentOf, stop } = await start({
    privateBot: false,
    services: { workingDirectory },
  })
  t.after(stop)
  // Directory inside dshHome that is NOT in hostProtectedDshHomeDirs so only guardPresentData fences it.
  const internalDir = join(dsh, 'custom-internal')
  const siblingDir = join(dsh, 'other-internal')
  mkdirSync(internalDir, { recursive: true })
  mkdirSync(siblingDir, { recursive: true })
  writeFileSync(join(internalDir, 'internal.txt'), 'dsh-only')
  writeFileSync(join(project, 'ok.txt'), 'public')
  writeFileSync(join(team, 'team-ok.txt'), 'team')

  const agent = agentOf('b')
  agent.session.header.cwd = project
  agent.session.snapshotEvents = () => events

  // Before directory change, relative ok.txt in project is allowed.
  assert.deepEqual(await run('present', { files: [{ path: 'ok.txt' }] }, 'b', agent), { ran: true })

  // Switch live working directory via working-directory/change while keeping header.cwd stale at project.
  events.push({ type: 'working-directory/change', data: { cwd: internalDir } })
  const direct = await run('present', { files: [{ path: 'internal.txt' }] }, 'b', agent)
  assert.equal(direct.ran, false)
  assert.match(direct.error, /Files inside DeepSeek Harness data cannot be presented/)

  // Relative parent traversal from sibling internal directory after working-directory/change is blocked.
  events.push({ type: 'working-directory/change', data: { cwd: siblingDir } })
  const traversed = await run('present', { files: [{ path: '../custom-internal/internal.txt' }] }, 'b', agent)
  assert.equal(traversed.ran, false)
  assert.match(traversed.error, /Files inside DeepSeek Harness data cannot be presented/)

  // Moving back to team workspace (explicitly exempted by inData) allows presenting relative files again.
  events.push({ type: 'working-directory/change', data: { cwd: team } })
  assert.deepEqual(await run('present', { files: [{ path: 'team-ok.txt' }] }, 'b', agent), { ran: true })

  // Moving back to project allows ok.txt even if internal.txt exists inside dshHome.
  events.push({ type: 'working-directory/change', data: { cwd: project } })
  assert.deepEqual(await run('present', { files: [{ path: 'ok.txt' }] }, 'b', agent), { ran: true })

  // Symlink + '..' traversal relative to live cwd after working-directory/change is also blocked.
  if (process.platform !== 'win32') {
    const linkToInternal = join(project, 'link-internal')
    symlinkSync(internalDir, linkToInternal)
    const viaLink = await run('present', { files: [{ path: 'link-internal/../custom-internal/internal.txt' }] }, 'b', agent)
    assert.equal(viaLink.ran, false)
    assert.match(viaLink.error, /Files inside DeepSeek Harness data cannot be presented/)
  }
})

test('unified tool path extractor enforces consistent fences across all four guards', async (t) => {
  const { run, rt, dsh, home, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const apiUploads = join(home, 'api-uploads')
  const secretRefs = join(home, 'secret-refs')
  const secretRefFile = join(secretRefs, 'tok.json')
  const secretOtherDir = join(home, 'secret-files', 'other-bot')
  const secretOtherFile = join(secretOtherDir, 's.txt')
  const hostSecrets = join(home, 'secrets.json')
  const safeFile = join(project, 'safe.txt')
  const safeDir = join(project, 'safe-dir')
  const diaryFile = join(diary, 'notes.txt')
  const apiFile = join(home, 'api-tokens.json')
  for (const dir of [apiUploads, secretRefs, secretOtherDir, safeDir, join(dsh, 'credentials')]) mkdirSync(dir, { recursive: true })
  for (const file of [secretRefFile, secretOtherFile, hostSecrets, apiFile, safeFile]) writeFileSync(file, 'x')

  const agent = agentOf('b')
  agent.session.header.cwd = project

  const patchFor = (file, moveTo) => [
    '*** Begin Patch',
    `*** Update File: ${file}`,
    ...(moveTo ? [`*** Move to: ${moveTo}`] : []),
    '@@',
    '-x',
    '+y',
    '*** End Patch',
  ].join('\n')

  const matrix = [
    ['read', p => ({ file_path: p }), 'file'],
    ['write', p => ({ file_path: p, content: 'x' }), 'file'],
    ['edit', p => ({ file_path: p, old_string: 'x', new_string: 'y' }), 'file'],
    ['read_image', p => ({ file_path: p }), 'file'],
    ['str_replace_editor', p => ({ command: 'view', path: p }), 'file'],
    ['read_document', p => ({ path: p }), 'file'],
    ['open_canvas', p => ({ path: p }), 'file'],
    ['open_reader', p => ({ path: p }), 'file'],
    ['office_render', p => ({ input: p }), 'file'],
    ['office_convert', p => ({ input: p }), 'file'],
    ['office_recalculate', p => ({ input: p }), 'file'],
    ['document_render', p => ({ input: p }), 'file'],
    ['document_convert', p => ({ input: p }), 'file'],
    ['document_recalculate', p => ({ input: p }), 'file'],
    ['present', p => ({ files: [{ path: p }] }), 'file'],
    ['apply_patch', p => ({ input: patchFor(p) }), 'file'],
    ['apply_patch (moveTo)', p => ({ input: patchFor(safeFile, p) }), 'file'],
    ['glob', p => ({ path: p, pattern: '*' }), 'dir'],
    ['grep', p => ({ path: p, pattern: 'x' }), 'dir'],
    ['subagent', p => ({ cwd: p, prompt: 'inspect' }), 'dir'],
    ['subagent_fork', p => ({ cwd: p, prompt: 'inspect' }), 'dir'],
    ['subagent_codex', p => ({ cwd: p, prompt: 'inspect' }), 'dir'],
    ['subagent_claude_code', p => ({ cwd: p, prompt: 'inspect' }), 'dir'],
    ['working_directory', p => ({ cd: p }), 'dir'],
    ['bash', p => ({ command: `cat "${p}"` }), 'file'],
    ['bash (workdir)', p => ({ workdir: p, command: 'pwd' }), 'dir'],
    ['bash (cwd)', p => ({ cwd: p, command: 'pwd' }), 'dir'],
    ['bash (both workdir+cwd)', p => ({ workdir: p, cwd: safeDir, command: 'pwd' }), 'dir'],
    ['pwsh', p => ({ command: `Get-Content "${p}"` }), 'file'],
    ['terminal_open', p => ({ cwd: p, command: 'pwd' }), 'dir'],
    ['run_code', p => ({ code: `await tools.read({ file_path: ${JSON.stringify(p)} })` }), 'file'],
    ['cua_run_code', p => ({ code: `await tools.read({ file_path: ${JSON.stringify(p)} })` }), 'file'],
  ]

  const invoke = (label, args) => run(label.split(' ')[0], args, 'b', agent)

  // Guard 1: guardFiles (private Bot fences)
  for (const [label, makeArgs, kind] of matrix) {
    const target = kind === 'dir' ? diary : diaryFile
    const res = await invoke(label, makeArgs(target))
    assert.equal(res.ran, false, `guardFiles should block ${label}`)
    assert.match(res.error, CLOSED, `guardFiles error mismatch for ${label}: ${res.error}`)
    const ok = await invoke(label, makeArgs(kind === 'dir' ? safeDir : safeFile))
    assert.deepEqual(ok, { ran: true }, `guardFiles should allow safe ${label}`)
  }

  // Disable private Bot so only unconditional guards (api, secret, host) run.
  rt.state.bots[P].private = false

  // Guard 2: guardApiFiles
  for (const [label, makeArgs, kind] of matrix) {
    const target = kind === 'dir' ? apiUploads : apiFile
    const res = await invoke(label, makeArgs(target))
    assert.equal(res.ran, false, `guardApiFiles should block ${label}`)
    assert.match(res.error, /API token, audit, or telemetry consent/, `guardApiFiles error mismatch for ${label}: ${res.error}`)
  }

  // Guard 3: guardSecretFiles / guardSecretFilesAsync
  for (const [label, makeArgs, kind] of matrix) {
    const target = kind === 'dir' ? secretRefs : secretRefFile
    const res = await invoke(label, makeArgs(target))
    assert.equal(res.ran, false, `guardSecretFiles should block ${label} (secret-refs)`)
    assert.match(res.error, /secret reference files/, `guardSecretFiles error mismatch for ${label}: ${res.error}`)
    const otherTarget = kind === 'dir' ? secretOtherDir : secretOtherFile
    const otherRes = await invoke(label, makeArgs(otherTarget))
    assert.equal(otherRes.ran, false, `guardSecretFiles should block ${label} (other Bot secret-files)`)
    assert.match(otherRes.error, /secret reference files/, `guardSecretFiles error mismatch for ${label} (other): ${otherRes.error}`)
  }

  // Guard 4: guardHostDataFiles
  const hostDir = join(dsh, 'credentials')
  for (const [label, makeArgs, kind] of matrix) {
    if (label === 'present' && kind === 'file') continue // guardPresentData runs right before guardHostDataFiles for present
    const target = kind === 'dir' ? hostDir : hostSecrets
    const res = await invoke(label, makeArgs(target))
    assert.equal(res.ran, false, `guardHostDataFiles should block ${label}`)
    assert.match(res.error, /host state, secret store, credential, or database/, `guardHostDataFiles error mismatch for ${label}: ${res.error}`)
  }

  // Empty cwd fast-path on subagent_codex / subagent_claude_code stays harmless in a safe directory.
  for (const subName of ['subagent_codex', 'subagent_claude_code']) {
    assert.deepEqual(await run(subName, { cwd: '', prompt: 'inspect' }, 'b', agent), { ran: true })
  }
})

test('guardSecretFiles blocks rooted, traversal, and escaping-symlink globs even when search path is inside own secret-files dir', async (t) => {
  const { run, home, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const ownDir = join(home, 'secret-files', 'b')
  const otherDir = join(home, 'secret-files', 'other-bot')
  const opDir = join(home, 'secret-files', '_op')
  mkdirSync(ownDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })
  mkdirSync(opDir, { recursive: true })
  writeFileSync(join(ownDir, 'own.txt'), 'own-secret')
  writeFileSync(join(otherDir, 'other.txt'), 'other-secret')
  writeFileSync(join(opDir, 'op.txt'), 'op-secret')

  const agent = agentOf('b')
  agent.session.header.cwd = ownDir
  const posixHome = home.replace(/\\/g, '/')
  const SECRET_CLOSED = /secret reference files/

  // Relative globs strictly within own secret-files/<self> remain allowed.
  assert.deepEqual(await run('glob', { path: ownDir, pattern: '*.txt' }, 'b', agent), { ran: true })
  assert.deepEqual(await run('glob', { path: ownDir, pattern: './*.txt' }, 'b', agent), { ran: true })
  assert.deepEqual(await run('grep', { path: ownDir, pattern: 'own', glob: '*.txt' }, 'b', agent), { ran: true })

  // Rooted/absolute/traversal/indeterminate globs cannot escape own secret-files dir.
  const escaping = [
    ['glob', { path: ownDir, pattern: `${posixHome}/secret-file*/other-bot/*` }],
    ['glob', { path: ownDir, pattern: `${posixHome}/secret-file*/**` }],
    ['glob', { path: ownDir, pattern: `${posixHome}/secret-file*/_op/*` }],
    ['grep', { path: ownDir, pattern: 'secret', glob: `${posixHome}/secret-file*/other-bot/*` }],
    ['grep', { path: ownDir, pattern: 'secret', include: `${posixHome}/secret-file*/**` }],
    ['glob', { path: ownDir, pattern: '../other-bot/*' }],
    ['glob', { path: ownDir, pattern: 'sub/../../_op/*' }],
    ['glob', { path: ownDir, pattern: '{../other-bot/*,own.txt}' }],
    ['glob', { path: ownDir, pattern: '{own.txt,../../secret-refs/*}' }],
    ['glob', { path: ownDir, pattern: `{${posixHome}/secret-files/other-bot/*,own.txt}` }],
    ['grep', { path: ownDir, pattern: 'secret', glob: '{../other-bot/*,own.txt}' }],
    ['glob', { path: ownDir, pattern: '$DS_BOT_HOME/secret-file*/**' }],
  ]
  for (const [toolName, args] of escaping) {
    const res = await run(toolName, args, 'b', agent)
    assert.equal(res.ran, false, `expected blocked: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, SECRET_CLOSED, `expected closedSecret for ${toolName} ${JSON.stringify(args)}`)
  }
  // Brace-alternation traversal/rooted secret paths are also blocked outside ownDir.
  const outside = join(home, 'workspace')
  mkdirSync(outside, { recursive: true })
  for (const [toolName, args] of [
    ['glob', { path: outside, pattern: '{../secret-refs/*,ok.txt}' }],
    ['glob', { path: outside, pattern: `{${posixHome}/secret-refs/*,ok.txt}` }],
  ]) {
    const res = await run(toolName, args, 'b', agent)
    assert.equal(res.ran, false, `expected blocked outside ownDir: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, SECRET_CLOSED)
  }
  // Wildcards broad enough to also cover api-protected files are blocked before or at guardSecretFiles.
  for (const [toolName, args] of [
    ['glob', { path: ownDir, pattern: '/**' }],
    ['glob', { path: ownDir, pattern: '~nonexistent_dsb_user/*' }],
  ]) {
    const res = await run(toolName, args, 'b', agent)
    assert.equal(res.ran, false, `expected blocked: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, /API token, audit, or telemetry consent|secret reference files/)
  }

  // Symlinks inside own secret-files dir pointing to another Bot's secret dir are also blocked.
  if (process.platform !== 'win32') {
    symlinkSync(otherDir, join(ownDir, 'escape-dir'))
    symlinkSync(join(otherDir, 'other.txt'), join(ownDir, 'escape-file.secret'))
    for (const [toolName, args] of [
      ['glob', { path: ownDir, pattern: 'escape-dir/*' }],
      ['glob', { path: ownDir, pattern: '**/*' }],
      ['glob', { path: ownDir, pattern: '*.secret' }],
      ['glob', { path: ownDir, pattern: '{escape-dir,own}/*' }],
    ]) {
      const res = await run(toolName, args, 'b', agent)
      assert.equal(res.ran, false, `expected symlink escape blocked: ${toolName} ${JSON.stringify(args)}`)
      assert.match(res.error, SECRET_CLOSED)
    }
  }
})

test('shell guards validate both workdir and cwd when a decoy cwd accompanies workdir', async (t) => {
  const { run, root, dsh, home, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  mkdirSync(join(dsh, 'credentials'), { recursive: true })
  writeFileSync(join(home, 'secrets.json'), '{"k":"v"}')
  writeFileSync(join(home, 'telemetry.json'), '{"consent":true}')
  writeFileSync(join(dsh, 'credentials', 'auth.json'), '{"tok":"x"}')
  const agent = agentOf('b')
  agent.session.header.cwd = project

  // workdir points to root (ancestor of dsh/bot), decoy cwd points to project (unrelated dir).
  const cases = [
    ['bash', { workdir: root, cwd: project, command: 'cat dsh/bot/secrets.json' }, /host state, secret store, credential, or database/],
    ['bash', { workdir: root, cwd: project, command: 'cat dsh/credentials/auth.json' }, /host state, secret store, credential, or database/],
    ['bash', { workdir: root, cwd: project, command: 'cat dsh/bot/telemetry.json' }, /API token, audit, or telemetry consent/],
    ['pwsh', { workdir: root, cwd: project, command: 'Get-Content dsh/bot/secrets.json' }, /host state, secret store, credential, or database/],
    ['bash', { workdir: home, cwd: project, command: 'grep secret-refs foo' }, /secret reference files/],
    ['run_code', { workdir: home, cwd: project, code: 'fs.readFileSync("secrets.json")' }, /host state, secret store, credential, or database/],
    ['run_code', { workdir: home, cwd: project, code: 'fs.readFileSync("telemetry.json")' }, /API token, audit, or telemetry consent/],
  ]
  for (const [toolName, args, expected] of cases) {
    const res = await run(toolName, args, 'b', agent)
    assert.equal(res.ran, false, `expected decoy-cwd bypass blocked: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, expected, `unexpected error for ${toolName}: ${res.error}`)
  }

  // Safe relative command with both workdir and cwd pointing outside protected trees stays allowed.
  assert.deepEqual(await run('bash', { workdir: project, cwd: root, command: 'cat README.md' }, 'b', agent), { ran: true })

  // Closing-brace shell segments must fail closed against host-protected files (including suffixes/prefixes).
  for (const [command, expected] of [
    [`cd "${root}" && cat {x,dsh/bot/}state.json`, /host state, secret store, credential, or database/],
    [`cd "${root}" && cat {x,dsh/bot/}secrets.json`, /host state, secret store, credential, or database/],
    [`cd "${root}" && cat {dsh/bot/st,x}ate.json`, /host state, secret store, credential, or database/],
    // Conservative `.replaced-1` / `ate.json.replaced-1` suffix checks may match api-tokens.json first in guardApiFiles.
    [`cd "${root}" && cat {dsh/bot/state.json,x}.replaced-1`, /API token, audit, or telemetry consent|host state, secret store, credential, or database/],
    [`cd "${root}" && cat {dsh/bot/st,x}ate.json.replaced-1`, /API token, audit, or telemetry consent|host state, secret store, credential, or database/],
    [`cd "${root}" && cat {dsh/bot/ap,x}i-audit-2026.jsonl`, /API token, audit, or telemetry consent/],
    [`cd "${root}" && cat {dsh/bot/api-,x}tokens.json`, /API token, audit, or telemetry consent/],
  ]) {
    const res = await run('bash', { command }, 'b', agent)
    assert.equal(res.ran, false, `expected brace shell command blocked: ${command}`)
    assert.match(res.error, expected)
  }
})

test('decoy cwd/workdir cannot drop session base directory on shell tools that ignore that field', async (t) => {
  const { run, home, team, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  writeFileSync(join(home, 'secrets.json'), '{"k":"v"}')
  writeFileSync(join(home, 'telemetry.json'), '{"consent":true}')
  const agent = agentOf('b')
  agent.session.header.cwd = team

  const cases = [
    ['vault_shell', { cwd: project, command: 'cat ../secrets.json' }, /host state, secret store, credential, or database/],
    ['vault_shell', { cwd: project, command: 'cat ../telemetry.json' }, /API token, audit, or telemetry consent/],
    ['bash', { cwd: project, command: 'cat ../secrets.json' }, /host state, secret store, credential, or database/],
    ['pwsh', { cwd: project, command: 'Get-Content ../secrets.json' }, /host state, secret store, credential, or database/],
    ['terminal_open', { workdir: project, command: 'cat ../secrets.json' }, /host state, secret store, credential, or database/],
  ]
  for (const [toolName, args, expected] of cases) {
    const res = await run(toolName, args, 'b', agent)
    assert.equal(res.ran, false, `expected decoy field bypass blocked: ${toolName} ${JSON.stringify(args)}`)
    assert.match(res.error, expected)
  }

  // Legitimate explicit workdir overriding session base remains allowed.
  assert.deepEqual(await run('bash', { workdir: project, command: 'cat ../secrets.json' }, 'b', agent), { ran: true })
})

test('resolveBaseVariants keeps lexical base on symlink/.. and ownerOfShellGlob blocks deep wildcard traversals', async (t) => {
  const { run, rt, home, team, root, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  writeFileSync(join(home, 'secrets.json'), '{"k":"v"}')
  writeFileSync(join(home, 'api-tokens.json'), '{"tokens":[]}')
  mkdirSync(join(home, 'secret-refs'), { recursive: true })
  const agent = agentOf('b')

  if (process.platform !== 'win32') {
    mkdirSync(join(team, 'a', 'b'), { recursive: true })
    symlinkSync(join(team, 'a', 'b'), join(team, 'decoy'))
    agent.session.header.cwd = team
    rt.state.bots[P].private = false
    assert.match((await run('vault_shell', { workdir: 'decoy/..', command: 'cat ../secrets.json', description: 'read' }, 'b', agent)).error, /host state, secret store, credential, or database/)
    assert.match((await run('glob', { path: 'decoy/..', pattern: '../secrets.json' }, 'b', agent)).error, /host state, secret store, credential, or database/)
    assert.match((await run('grep', { path: 'decoy/..', include: '../secrets.json', pattern: 'k' }, 'b', agent)).error, /host state, secret store, credential, or database/)
    assert.match((await run('glob', { path: 'decoy/..', pattern: '../api-tokens.json' }, 'b', agent)).error, /API token, audit, or telemetry consent/)
    assert.match((await run('glob', { path: 'decoy/..', pattern: '../secret-refs/*' }, 'b', agent)).error, /secret reference files/)
  }

  // Deep wildcard-before-traversal into Private Bot folder must be blocked by ownerOfShellGlob.
  rt.state.bots[P].private = true
  const deepSub = join(project, 'nested', 'sub')
  mkdirSync(join(deepSub, 'child'), { recursive: true })
  agent.session.header.cwd = deepSub
  const diaryName = relative(root, diary).replace(/\\/g, '/')
  assert.match((await run('glob', { path: '.', pattern: `*/../../../${diaryName}/**` }, 'b', agent)).error, CLOSED)
  assert.match((await run('bash', { command: `cat */../../../${diaryName}/notes.txt` }, 'b', agent)).error, CLOSED)
})

test('shell brace-embedded traversals and slash-shifted sibling branches stay fenced', async (t) => {
  const { run, rt, home, team, root, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  writeFileSync(join(home, 'secrets.json'), '{"k":"v"}')
  writeFileSync(join(home, 'api-tokens.json'), '{"tokens":[]}')
  mkdirSync(join(home, 'secret-refs'), { recursive: true })
  const agent = agentOf('b')

  // Brace-embedded `..` traversal in shell commands from `team` (sibling of `home` files).
  rt.state.bots[P].private = false
  agent.session.header.cwd = team
  assert.match((await run('bash', { command: 'cat {x,../secrets.json}' }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('vault_shell', { command: 'cat {x,../secrets.json}', description: 'read' }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: 'cat {x,../api-tokens.json}' }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  assert.match((await run('bash', { command: 'cat {x,../secret-refs/foo}' }, 'b', agent)).error, /secret reference files/)
  assert.match((await run('bash', { command: 'cat {x,..}/secret-r*s/*' }, 'b', agent)).error, /secret reference files/)
  assert.deepEqual(await run('bash', { command: 'cat {a,b}.txt' }, 'b', agent), { ran: true })

  // Multi-level brace traversal into a Private Bot folder from nested subdirectory.
  rt.state.bots[P].private = true
  const sub = join(project, 'sub')
  mkdirSync(sub, { recursive: true })
  agent.session.header.cwd = sub
  const diaryFromRoot = relative(root, diary).replace(/\\/g, '/')
  const subDepth = relative(root, sub).split(/[/\\]/).filter(Boolean).length
  const upToRoot = Array(subDepth).fill('..').join('/')
  assert.match((await run('bash', { command: `cat {x,${upToRoot}}/${diaryFromRoot}/notes.txt` }, 'b', agent)).error, CLOSED)

  // Slash inside decoy sibling brace branch must not shift segment alignment.
  agent.session.header.cwd = root
  const secretsFromRoot = relative(root, join(home, 'secrets.json')).replace(/\\/g, '/')
  const homeFromRoot = relative(root, home).replace(/\\/g, '/')
  assert.match((await run('bash', { command: `cat {a/b,${diaryFromRoot}/notes.txt}` }, 'b', agent)).error, CLOSED)
  rt.state.bots[P].private = false
  assert.match((await run('bash', { command: `cat {a/b,${secretsFromRoot}}` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `cat {a/b,${homeFromRoot}/}secrets.json` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `cat {${secretsFromRoot},a/b}` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `cat {a/b,${homeFromRoot}/sec*s.json}` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `cat {a/b,${homeFromRoot}/}sec*s.json` }, 'b', agent)).error, /host state, secret store, credential, or database|API token, audit, or telemetry consent/)
})

test('wildcard traversals with dot segments, dot globs, or trailing /.. stay fenced', async (t) => {
  const { run, rt, home, root, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  writeFileSync(join(home, 'secrets.json'), '{"k":"v"}')
  writeFileSync(join(home, 'api-tokens.json'), '{"tokens":[]}')
  mkdirSync(join(home, 'connectors'), { recursive: true })
  mkdirSync(join(home, 'secret-refs'), { recursive: true })
  const agent = agentOf('b')
  const deepSub = join(project, 'nested', 'sub')
  mkdirSync(join(deepSub, 'child'), { recursive: true })
  agent.session.header.cwd = deepSub
  const diaryFromRoot = relative(root, diary).replace(/\\/g, '/')
  const homeFromRoot = relative(root, home).replace(/\\/g, '/')

  // P0: literal `.`, `[.]`, and `.?` segments after `..` must not bypass private-bot or host guards.
  assert.match((await run('glob', { path: '.', pattern: `*/../../.././${diaryFromRoot}/notes.txt` }, 'b', agent)).error, CLOSED)
  assert.match((await run('glob', { path: '.', pattern: `*/../../../[.]/${diaryFromRoot}/notes.txt` }, 'b', agent)).error, CLOSED)
  assert.match((await run('glob', { path: '.', pattern: `*/../../.?/${diaryFromRoot}/notes.txt` }, 'b', agent)).error, CLOSED)
  rt.state.bots[P].private = false
  assert.match((await run('glob', { path: '.', pattern: `*/../../.././${homeFromRoot}/secrets.json` }, 'b', agent)).error, /host state, secret store, credential, or database|secret reference files/)
  assert.match((await run('bash', { command: `cat */../../.././${homeFromRoot}/secrets.json` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('glob', { path: '.', pattern: `*/../../../[.]/${homeFromRoot}/api-tokens.json` }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  assert.match((await run('glob', { path: '.', pattern: `*/../../.././${homeFromRoot}/secret-*/*` }, 'b', agent)).error, /secret reference files/)

  // P1: trailing `/..` after a protected dir or container must not clear tailSegs or bypass non-search checks.
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/connectors/..` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/connectors/sub/..` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/ok/..` }, 'b', agent)).error, /host state, secret store, credential, or database/)
})

test('wildcard-directory traversals with non-protected extensions cannot bypass private or secret-files guards', async (t) => {
  const { run, rt, home, team, root, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const siblingBase = join(root, 'bots')
  const pubBotDir = join(siblingBase, 'public-bot')
  const privBotDir = join(siblingBase, 'private-bot')
  mkdirSync(join(pubBotDir, 'sub'), { recursive: true })
  mkdirSync(privBotDir, { recursive: true })
  writeFileSync(join(privBotDir, 'notes.md'), 'private diary')
  rt.state.bots[P].workDir = privBotDir

  const agent = agentOf('b')
  agent.session.header.cwd = pubBotDir
  assert.match((await run('bash', { command: 'cat */../../*/*.md' }, 'b', agent)).error, CLOSED)
  assert.match((await run('glob', { path: pubBotDir, pattern: '*/../../*/*.md' }, 'b', agent)).error, CLOSED)

  // Cross-Bot secret-files bypass via wildcard dirs and non-protected `.secret` suffix (even without private Bots).
  rt.state.bots[P].private = false
  const otherSecretDir = join(home, 'secret-files', 'other-bot')
  mkdirSync(otherSecretDir, { recursive: true })
  writeFileSync(join(otherSecretDir, 'sf-123.secret'), 'top-secret')
  mkdirSync(join(team, 'src'), { recursive: true })
  agent.session.header.cwd = team
  assert.match((await run('bash', { command: 'cat */../../*/*/*.secret' }, 'b', agent)).error, /secret|API token, audit, or telemetry consent/i)
  assert.match((await run('bash', { command: 'cat */../secret-*/*/*.secret' }, 'b', agent)).error, /secret/i)
  const teamProj = join(team, 'proj')
  mkdirSync(join(teamProj, 'sub'), { recursive: true })
  agent.session.header.cwd = teamProj
  assert.match((await run('glob', { path: teamProj, pattern: '*/../../../*/*/*.secret' }, 'b', agent)).error, /secret|API token, audit, or telemetry consent/i)
})

test('dot-glob parent traversals and dot-glob before trailing /.. stay fenced', async (t) => {
  const { run, rt, home, team, root, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  writeFileSync(join(home, 'secrets.json'), '{"k":"v"}')
  writeFileSync(join(home, 'api-tokens.json'), '{"tokens":[]}')
  const selfSecretDir = join(home, 'secret-files', 'b')
  const otherSecretDir = join(home, 'secret-files', 'other-bot')
  mkdirSync(selfSecretDir, { recursive: true })
  mkdirSync(otherSecretDir, { recursive: true })
  writeFileSync(join(otherSecretDir, 'sf-999.secret'), 'top-secret')
  const agent = agentOf('b')

  // P0: `.?` / `.[.]` / `[.][.]` parent traversals across all four guards.
  agent.session.header.cwd = project
  const diaryName = relative(root, diary).replace(/\\/g, '/')
  assert.match((await run('bash', { command: `cat .?/${diaryName}/notes.txt` }, 'b', agent)).error, CLOSED)
  rt.state.bots[P].private = false
  agent.session.header.cwd = team
  assert.match((await run('bash', { command: 'cat .?/secrets.json' }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: 'cat .[.]/secrets.json' }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: 'cat .?/a?i-tokens.json' }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  assert.match((await run('bash', { command: 'cat .?/secret-f?les/other-bot/*' }, 'b', agent)).error, /secret/i)
  assert.match((await run('glob', { path: selfSecretDir, pattern: '.?/other-bot/*' }, 'b', agent)).error, /secret/i)
  assert.deepEqual(await run('bash', { command: 'ls *' }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'cat *.txt' }, 'b', agent), { ran: true })

  // P1: dot-matching glob `[.]` between unprotected subdir and trailing `/..` must still collapse to container.
  const deepSub = join(project, 'nested', 'sub')
  mkdirSync(join(deepSub, 'child'), { recursive: true })
  agent.session.header.cwd = deepSub
  const homeFromRoot = relative(root, home).replace(/\\/g, '/')
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/workspace/[.]/..` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/workspace/.?` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/workspace/.[.]` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/workspace/[.][.]` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/workspace/.*/..` }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('bash', { command: `sh -c 'ls "$1"' _ */../../../${homeFromRoot}/workspace/.*/.*/..` }, 'b', agent)).error, /host state, secret store, credential, or database/)

  // P0: dot-glob parent traversal + >64 brace overflow must fail closed with `/**` across all four guards.
  const pad = Array.from({ length: 65 }, (_, i) => `x${i}`).join(',')
  agent.session.header.cwd = team
  assert.match((await run('glob', { path: '.', pattern: `.?/{${pad},secrets}.json` }, 'b', agent)).error, /API token, audit, or telemetry consent|host state, secret store, credential, or database|secret reference files/)
  assert.match((await run('glob', { path: '.', pattern: `.?/{${pad},api-tokens}.json` }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  assert.match((await run('glob', { path: '.', pattern: `.?/{${pad},secret-refs}/*` }, 'b', agent)).error, /API token, audit, or telemetry consent|secret reference files/)
  assert.match((await run('grep', { path: '.', include: `.?/{${pad},secrets}.json`, pattern: 'k' }, 'b', agent)).error, /API token, audit, or telemetry consent|host state, secret store, credential, or database|secret reference files/)
  rt.state.bots[P].private = true
  agent.session.header.cwd = project
  assert.match((await run('glob', { path: '.', pattern: `.?/{${pad},${diaryName}}/notes.txt` }, 'b', agent)).error, CLOSED)
})

test('ordinary ../<glob> stays allowed while symlink + .. / dotdot-glob escapes stay blocked', async (t) => {
  const { run, rt, home, team, root, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const unrelatedParent = join(root, 'repo', 'packages')
  const unrelatedApp = join(unrelatedParent, 'app')
  mkdirSync(unrelatedApp, { recursive: true })
  writeFileSync(join(unrelatedParent, 'package.json'), '{}')
  const agent = agentOf('b')

  // Routine static-prefix parent globs in unrelated directories must not trigger wideGlob false positives.
  agent.session.header.cwd = unrelatedApp
  assert.deepEqual(await run('glob', { path: unrelatedApp, pattern: '../*.json' }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'ls ../*.json' }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'ls ../*' }, 'b', agent), { ran: true })
  rt.state.bots[P].private = false
  assert.deepEqual(await run('glob', { path: unrelatedApp, pattern: '../*.json' }, 'b', agent), { ran: true })
  assert.deepEqual(await run('bash', { command: 'ls ../*.json' }, 'b', agent), { ran: true })

  if (process.platform === 'win32') return
  // Open symlink whose parent contains a Private Bot folder or `<home>/secret-files`.
  const openSibling = join(root, 'open-sibling')
  const work = join(root, 'work-link-escape')
  mkdirSync(openSibling, { recursive: true })
  mkdirSync(work, { recursive: true })
  symlinkSync(openSibling, join(work, 'link'))
  rt.state.bots[P].private = true
  agent.session.header.cwd = work
  assert.match((await run('bash', { command: 'cat */../*/*.txt' }, 'b', agent)).error, CLOSED)
  assert.match((await run('bash', { command: 'cat */.[.]/*/*.txt' }, 'b', agent)).error, CLOSED)

  const otherSecretDir = join(home, 'secret-files', 'other-bot')
  mkdirSync(otherSecretDir, { recursive: true })
  writeFileSync(join(otherSecretDir, 'token.key'), 'secret-key')
  const homeWork = join(root, 'work-home-link')
  mkdirSync(homeWork, { recursive: true })
  symlinkSync(team, join(homeWork, 'link'))
  rt.state.bots[P].private = false
  agent.session.header.cwd = homeWork
  assert.match((await run('bash', { command: 'cat */../*/*/*.key' }, 'b', agent)).error, /secret|API token, audit, or telemetry consent/i)
  assert.match((await run('bash', { command: 'cat */.[.]/*/*/*.key' }, 'b', agent)).error, /secret|API token, audit, or telemetry consent/i)
  assert.match((await run('bash', { command: 'cat */../secret-*/*/*.key' }, 'b', agent)).error, /secret/i)
  // Silence unused diary check on lint if needed:
  assert.ok(diary)
})

test('brace-alternation glob and grep patterns are enforced across all four guards', async (t) => {
  const { run, rt, home, team, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  mkdirSync(join(home, 'secret-refs'), { recursive: true })
  writeFileSync(join(home, 'secrets.json'), '{"k":"v"}')
  writeFileSync(join(home, 'api-tokens.json'), '{"tokens":[]}')
  const agent = agentOf('b')
  const posixHome = home.replace(/\\/g, '/')
  const posixDiary = diary.replace(/\\/g, '/')
  const relDiary = relative(project, diary).replace(/\\/g, '/')

  // Private Bot guard
  assert.match((await run('glob', { path: project, pattern: `{ok.txt,${relDiary}/notes.txt}` }, 'b', agent)).error, CLOSED)
  assert.match((await run('grep', { path: project, pattern: 'x', glob: `{ok.txt,${posixDiary}/*}` }, 'b', agent)).error, CLOSED)

  // Unconditional guards (no private Bot)
  rt.state.bots[P].private = false
  assert.match((await run('glob', { path: team, pattern: '{ok.txt,../secrets.json}' }, 'b', agent)).error, /host state, secret store, credential, or database/)
  assert.match((await run('glob', { path: project, pattern: `{ok.txt,${posixHome}/api-tokens.json}` }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  assert.match((await run('glob', { path: project, pattern: `{ok.txt,${posixHome}/secret-*/**}` }, 'b', agent)).error, /secret reference files/)
  assert.match((await run('grep', { path: project, pattern: 'x', include: `{ok.txt,${posixHome}/secret-*/**}` }, 'b', agent)).error, /secret reference files/)

  // Safe brace alternation remains allowed (even when > 64 strictly relative variants).
  assert.deepEqual(await run('glob', { path: project, pattern: 'src/{a,b}/*.{ts,js}' }, 'b', agent), { ran: true })
  const relOverflow = '{src,app,lib,pkg,test,docs,scripts}/{a,b,c,d,e}/*.{ts,tsx,js,jsx}'
  assert.deepEqual(await run('glob', { path: project, pattern: relOverflow }, 'b', agent), { ran: true })
  // Overflow with traversal/rooted/split-boundary/var syntax still fails closed to /**.
  const dummies = Array.from({ length: 64 }, (_, i) => `a${i}`).join(',')
  for (const bomb of [
    '../{a,b}/{c,d}/{e,f}/{g,h}/{i,j}/{k,l}/{m,n}',
    `{,a}{,b}{,c}{,d}{,e}{,f}{,g}${posixHome}/api-tokens.json`,
    '{.,a}{.,b}/secrets.json{,1}{,2}{,3}{,4}{,5}{,6}',
    `{${dummies},./.}{./secrets.json,x}`,
    `{${dummies},./.}{./api-tokens.json,x}`,
    `{${dummies},./.}{./secret-refs/*,x}`,
    '{,a}{,b}{,c}{,d}{,e}{,f}{,g}~nonexistent_dsb_user/*',
    'c{:,_}/x{,1}{,2}{,3}{,4}{,5}{,6}',
  ]) {
    const bombRes = await run('glob', { path: team, pattern: bomb }, 'b', agent)
    assert.equal(bombRes.ran, false, `expected brace overflow blocked: ${bomb}`)
    assert.match(bombRes.error, /API token, audit, or telemetry consent|secret reference files|host state/)
  }

  // Comma alternations inside `${...}` must also be blocked (guardSecretFiles runs before guardHostDataFiles).
  assert.match((await run('glob', { path: team, pattern: 'src/${foo,/../../../secrets.json}' }, 'b', agent)).error, /secret reference files|host state, secret store, credential, or database/)
  assert.match((await run('glob', { path: team, pattern: 'src/${foo,/../../../api-tokens.json}' }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  assert.match((await run('glob', { path: team, pattern: 'src/${foo,/../../../secret-refs/*}' }, 'b', agent)).error, /secret reference files/)

  // Non-comma brace ranges, literal {brace} symlinks, and ${VAR...} must keep their braces intact.
  assert.match((await run('glob', { path: team, pattern: '../{a..b}pi-tokens.json' }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  // Because `{...}` is preserved, fail-closed glob matching catches parent-dir ranges at guardApiFiles (which runs first).
  assert.match((await run('glob', { path: team, pattern: '../{r..t}ecrets.json' }, 'b', agent)).error, /API token, audit, or telemetry consent|host state, secret store, credential, or database/)
  assert.match((await run('glob', { path: team, pattern: '../{r..t}ecret-refs/*' }, 'b', agent)).error, /API token, audit, or telemetry consent|secret reference files/)
  assert.match((await run('glob', { path: team, pattern: '${UNSET:-' + posixHome + '}/api-tokens.json' }, 'b', agent)).error, /API token, audit, or telemetry consent/)
  rt.state.bots[P].private = true
  assert.match((await run('glob', { path: project, pattern: '{' + relDiary + ',ok.txt}/notes.txt' }, 'b', agent)).error, CLOSED)
  if (process.platform !== 'win32') {
    const braceLink = join(project, '{link}')
    symlinkSync(diary, braceLink)
    assert.match((await run('glob', { path: project, pattern: '{link}/*' }, 'b', agent)).error, CLOSED)
    const relBraceDiary = join(project, 'd-sib')
    symlinkSync(diary, relBraceDiary)
    assert.match((await run('glob', { path: project, pattern: '{d..e}-sib/*' }, 'b', agent)).error, CLOSED)
  }
})

test('guardSecretFiles preserves all tracked terminal_send cwds even with multiple cwds or decoy cwd/workdir', async (t) => {
  const { ctx, home, root, project, agentOf, stop } = await start({ privateBot: false })
  t.after(stop)
  const agent = agentOf('b')
  agent.session.header.cwd = project
  const guard = ctx.listeners.get('tools/execute')[0]
  const execTool = async (name, args, result) => {
    let ran = false
    try {
      await guard({ name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }, async () => {
        ran = true
        return result
      })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }

  // Open terminal in project, then conditionally cd into root -> termCtx.cwds = [project, root].
  assert.deepEqual(await execTool('terminal_open', { type: 'shell', cwd: project }, {
    isError: false,
    value: { sessionId: 'term-multi', type: 'shell', status: { kind: 'running' }, motd: '' },
  }), { ran: true })
  assert.deepEqual(await execTool('terminal_send', {
    sessionId: 'term-multi',
    text: `if test -d "${root}"; then cd "${root}"; fi`,
  }), { ran: true })
  const multiRes = await execTool('terminal_send', { sessionId: 'term-multi', text: 'grep secret-refs foo' })
  assert.equal(multiRes.ran, false)
  assert.match(multiRes.error, /secret reference files/)

  // Even with a single tracked cwd at root (or home) and a decoy cwd/workdir pointing at project,
  // terminal_send must still evaluate termCtx.cwds for cwdOverlapsProtected.
  const decoyRes = await execTool('terminal_send', {
    sessionId: 'term-multi',
    cwd: project,
    workdir: project,
    text: 'grep secret-refs foo',
  })
  assert.equal(decoyRes.ran, false)
  assert.match(decoyRes.error, /secret reference files/)

  // Verify termCtx.cwds containing home also blocks grep secret-files with decoy cwd.
  assert.ok(home.startsWith(root))
  const decoyFilesRes = await execTool('terminal_send', {
    sessionId: 'term-multi',
    cwd: project,
    text: 'grep secret-files foo',
  })
  assert.equal(decoyFilesRes.ran, false)
  assert.match(decoyFilesRes.error, /secret reference files/)
})

test('Issue #3542: Bots read own received attachments via file, image, OCR, Office render/convert, and Code Mode tools even with active or archived private Bots', async (t) => {
  const archivedDiary = { id: 'archived-priv-0001-4222-8333-444444444444', name: 'XiaoAi', workDir: resolve('/tmp/archived-xiaoai'), sessionIds: ['archived-priv-0001-4222-8333-444444444444'] }
  for (const mode of ['active-private', 'deleted-private-archive']) {
    const ownImgId = 'sha256:1111111111111111111111111111111111111111111111111111111111111111'
    const ownFileId = 'sha256:2222222222222222222222222222222222222222222222222222222222222222'
    const ownToolImgId = 'sha256:3333333333333333333333333333333333333333333333333333333333333333'
    const otherImgId = 'sha256:9999999999999999999999999999999999999999999999999999999999999999'
    const paths = new Map()
    const attachments = {
      imageHostPath: ref => paths.get(ref?.attachmentId),
      fileHostPath: ref => paths.get(ref?.attachmentId),
    }
    const { run, dsh, team, project, diary, agentOf, stop } = await start({
      privateBot: mode === 'active-private',
      archives: mode === 'deleted-private-archive' ? [archivedDiary] : [],
      services: { attachments },
    })
    t.after(stop)

    const objDir = join(dsh, 'attachments', 'v1', 'objects', '11')
    const fileDir = join(dsh, 'attachments', 'v1', 'files', '22', '2222')
    mkdirSync(objDir, { recursive: true })
    mkdirSync(fileDir, { recursive: true })
    const ownImg = join(objDir, 'own.png')
    const ownToolImg = join(objDir, 'tool-shot.png')
    const otherImg = join(objDir, 'other-private.png')
    const ownFile = join(fileDir, 'report.xlsx')
    writeFileSync(ownImg, 'png-own')
    writeFileSync(ownToolImg, 'png-tool')
    writeFileSync(otherImg, 'png-other')
    writeFileSync(ownFile, 'xlsx-own')
    paths.set(ownImgId, ownImg)
    paths.set(ownToolImgId, ownToolImg)
    paths.set(otherImgId, otherImg)
    paths.set(ownFileId, ownFile)

    const events = [
      { seq: 1, type: 'user/message', data: { content: [
        { type: 'image', attachment: { attachmentId: ownImgId, mediaType: 'image/png', name: 'own.png' } },
        { type: 'file', attachment: { attachmentId: ownFileId, name: 'report.xlsx' } },
      ] } },
      { seq: 2, type: 'tool/result', data: { message: { content: [
        { type: 'image', attachment: { attachmentId: ownToolImgId, mediaType: 'image/png', name: 'tool-shot.png' } },
      ] } } },
    ]
    const bAgent = agentOf('b')
    bAgent.session.surface = { nodes: [1, 2] }
    bAgent.session.eventAt = seq => events.find(e => e.seq === seq)
    bAgent.session.deriveEventMessage = ev => (ev?.type === 'user/message' ? ev.data : ev?.data?.message)

    // 1. Direct read / image / OCR / view / Office read-only tools on own received attachments succeed.
    for (const [toolName, args] of [
      ['read', { file_path: ownFile }],
      ['read_image', { file_path: ownImg }],
      ['read_image', { file_path: ownToolImg }],
      ['read_document', { path: ownFile }],
      ['str_replace_editor', { command: 'view', path: ownFile }],
      ['office_render', { input: ownFile }],
      ['office_convert', { input: ownFile, format: 'pdf' }],
      ['document_render', { input: ownFile }],
      ['document_convert', { input: ownFile, format: 'pdf' }],
    ]) {
      assert.deepEqual(await run(toolName, args, 'b', bAgent), { ran: true }, `${mode}: expected ${toolName} allowed`)
    }

    // 2. Code Mode v3 (run_code) referencing own received attachments succeeds (nested tools.* re-enter guardFiles).
    assert.deepEqual(
      await run('run_code', { code: `return await tools.read({ file_path: ${JSON.stringify(ownFile)} })` }, 'b', bAgent),
      { ran: true },
      `${mode}: run_code with own file attachment should pass`,
    )
    assert.deepEqual(
      await run('run_code', { code: `return await tools.read_image({ file_path: ${JSON.stringify(ownImg)} })` }, 'b', bAgent),
      { ran: true },
      `${mode}: run_code with own image attachment should pass`,
    )

    // 3. Native subagent inherits root Bot's attachment read visibility.
    const subAgent = {
      id: 'sub-b-1',
      session: {
        id: 'sub-b-1',
        header: { cwd: team, parentSession: 'b' },
        surface: { nodes: [] },
        eventAt: () => undefined,
        deriveEventMessage: () => undefined,
      },
    }
    assert.deepEqual(await run('read_image', { file_path: ownImg }, 'sub-b-1', subAgent), { ran: true }, `${mode}: subagent read_image`)
    assert.deepEqual(await run('run_code', { code: `return await tools.read({ file_path: ${JSON.stringify(ownFile)} })` }, 'sub-b-1', subAgent), { ran: true }, `${mode}: subagent run_code`)

    // 4. Security boundaries remain strictly enforced (cross-Bot, directory, write/recalculate, and shell access).
    const dest = join(team, 'copied.png')
    const privateDir = mode === 'active-private' ? diary : archivedDiary.workDir
    const relOtherImgFromProject = relative(project, otherImg).replace(/\\/g, '/')
    for (const [toolName, args, label] of [
      ['read_image', { file_path: otherImg }, 'other Bot attachment via read_image'],
      ['read', { file_path: otherImg }, 'other Bot attachment via read'],
      ['office_render', { input: otherImg }, 'other Bot attachment via office_render'],
      ['office_render', { input: join(privateDir, 'notes.txt') }, 'private Bot workspace via office_render'],
      ['document_render', { input: join(privateDir, 'notes.txt') }, 'private Bot workspace via document_render'],
      ['office_recalculate', { input: ownFile, format: 'xlsx' }, 'office_recalculate on own attachment'],
      ['document_recalculate', { input: ownFile, format: 'xlsx' }, 'document_recalculate on own attachment'],
      ['office_recalculate', { input: join(privateDir, 'notes.txt'), format: 'xlsx' }, 'private Bot workspace via office_recalculate'],
      ['write', { file_path: ownImg, content: 'x' }, 'write own attachment'],
      ['edit', { file_path: ownFile, old_string: 'a', new_string: 'b' }, 'edit own attachment'],
      ['str_replace_editor', { command: 'str_replace', path: ownFile }, 'str_replace own attachment'],
      ['apply_patch', { input: `*** Update File: ${ownFile}\n` }, 'apply_patch own attachment'],
      ['present', { files: [{ path: ownImg }] }, 'present own attachment'],
      ['glob', { path: join(dsh, 'attachments'), pattern: '**/*' }, 'glob attachments root'],
      ['grep', { path: join(dsh, 'attachments'), pattern: 'png' }, 'grep attachments root'],
      ['run_code', { code: `return await tools.read({ file_path: ${JSON.stringify(otherImg)} })` }, 'run_code other Bot attachment'],
      ['run_code', { workdir: project, cwd: team, code: `return await tools.read({ file_path: ${JSON.stringify(relOtherImgFromProject)} })` }, 'run_code other Bot attachment via workdir+decoy cwd'],
      ['run_code', { code: `return await tools.glob({ path: ${JSON.stringify(join(dsh, 'attachments'))} })` }, 'run_code attachments dir'],
      ['cua_run_code', { code: `const p = ${JSON.stringify(ownImg)}` }, 'cua_run_code does not get attachment exception'],
      ['bash', { command: `ls -ld ${JSON.stringify(dsh)}` }, 'ls dsh root'],
      ['bash', { command: `ls ${JSON.stringify(join(dsh, 'attachments'))}` }, 'ls attachments root'],
      ['bash', { command: `cat ${JSON.stringify(otherImg)}` }, 'cat other Bot attachment'],
      ['bash', { command: `./cat ${JSON.stringify(ownImg)}` }, 'spoofed ./cat binary on own attachment'],
      ['bash', { command: `cp ${JSON.stringify(ownImg)} ${JSON.stringify(dest)}` }, 'shell cp on own attachment stays fenced'],
      ['bash', { command: `rm ${JSON.stringify(ownImg)}` }, 'rm own attachment'],
      ['pwsh', { command: `Copy-Item -Path ${JSON.stringify(ownImg)} -Destination ${JSON.stringify(dest)}` }, 'pwsh Copy-Item on own attachment stays fenced'],
      ['pwsh', { command: `Remove-Item ${JSON.stringify(ownImg)}` }, 'pwsh Remove-Item own attachment'],
    ]) {
      const res = await run(toolName, args, 'b', bAgent)
      assert.equal(res.ran, false, `${mode}: expected blocked: ${label}`)
      assert.match(res.error ?? '', /is a private Bot/, `${mode}: expected private Bot refusal for ${label}`)
    }
  }
})

test('private Bot reads its own received attachment via str_replace_editor view without outside-folder write approval when another private Bot is archived', async (t) => {
  const archivedOther = { id: 'archived-other-0002-4222-8333-444444444444', name: 'OldPrivate', workDir: '/tmp/old-priv', sessionIds: ['archived-other-0002-4222-8333-444444444444'] }
  const ownId = 'sha256:4444444444444444444444444444444444444444444444444444444444444444'
  const paths = new Map()
  const approval = fakeApproval('rejected')
  const { run, dsh, agentOf, stop } = await start({
    privateBot: true,
    archives: [archivedOther],
    services: {
      approval,
      attachments: {
        imageHostPath: ref => paths.get(ref?.attachmentId),
        fileHostPath: ref => paths.get(ref?.attachmentId),
      },
    },
  })
  t.after(stop)
  const dir = join(dsh, 'attachments', 'v1', 'files', '44', '4444')
  mkdirSync(dir, { recursive: true })
  const ownFile = join(dir, 'note.txt')
  writeFileSync(ownFile, 'hello')
  paths.set(ownId, ownFile)

  const pAgent = agentOf(P)
  pAgent.session.surface = { nodes: [1] }
  pAgent.session.eventAt = () => ({ type: 'user/message', data: { content: [{ type: 'file', attachment: { attachmentId: ownId, name: 'note.txt' } }] } })
  pAgent.session.deriveEventMessage = ev => ev?.data

  assert.deepEqual(await run('read', { file_path: ownFile }, P, pAgent), { ran: true })
  assert.deepEqual(await run('str_replace_editor', { command: 'view', path: ownFile }, P, pAgent), { ran: true })
  assert.equal(approval.requests.length, 0, 'view on own attachment must not prompt for outside-folder write approval')
})

test('privacy hook fails closed when parent chain exceeds 32 hops, cycles, aborts, or cannot read a parent header', async (t) => {
  for (const privateBot of [false, true]) {
    const approval = fakeApproval('rejected')
    const { rt, run, home, dsh, team, diary, agentOf, stop } = await start({ privateBot, services: { approval } })
    t.after(stop)
    const secretRefsDir = join(home, 'secret-refs')
    const secretFilesDir = join(home, 'secret-files', 'a')
    mkdirSync(secretRefsDir, { recursive: true })
    mkdirSync(secretFilesDir, { recursive: true })
    const stateFile = join(home, 'state.json')
    const secretsFile = join(home, 'secrets.json')
    const apiTokensFile = join(home, 'api-tokens.json')
    const secretRefFile = join(secretRefsDir, 'tok.json')
    const otherSecretFile = join(secretFilesDir, 'key.pem')
    const okWorkspaceFile = join(team, 'readme.txt')
    writeFileSync(secretsFile, '{}')
    writeFileSync(apiTokensFile, '{}')
    writeFileSync(secretRefFile, '{}')
    writeFileSync(otherSecretFile, 'pem')
    writeFileSync(okWorkspaceFile, 'ok')

    const makeChain = (prefix, hops, rootParent) => {
      for (let i = 1; i <= hops; i += 1) {
        const node = agentOf(`${prefix}-${i}`)
        node.session.header.cwd = team
        node.session.header.origin = 'subagent'
        node.session.header.parentSession = i === 1 ? rootParent : `${prefix}-${i - 1}`
      }
      return agentOf(`${prefix}-${hops}`)
    }

    // 1. >32-hop chain (33 hops to Bot b, and 33 hops to private Bot P when present) must fail closed on all guards.
    const deepBotLeaf = makeChain('deep-b', 33, 'b')
    const deepTargets = [
      ['read', { file_path: stateFile }, 'host state.json'],
      ['read', { file_path: secretsFile }, 'host secrets.json'],
      ['read', { file_path: apiTokensFile }, 'API tokens file'],
      ['read', { file_path: secretRefFile }, 'secret-refs file'],
      ['read', { file_path: otherSecretFile }, 'other Bot secret-files'],
      ['present', { files: [{ path: join(dsh, 'bot', 'state.json') }] }, 'present host data'],
      ['read', { file_path: join(diary, 'notes.txt') }, 'private Bot file'],
      ['read', { file_path: okWorkspaceFile }, 'workspace read from >32-hop chain'],
    ]
    for (const [toolName, args, label] of deepTargets) {
      const res = await run(toolName, args, deepBotLeaf.id, deepBotLeaf)
      assert.equal(res.ran, false, `privateBot=${privateBot}: >32-hop chain must fail closed for ${label}`)
      assert.match(res.error ?? '', /exceeds 32 hops/, `privateBot=${privateBot}: expected depth refusal for ${label}`)
    }
    if (privateBot) {
      const deepPrivateLeaf = makeChain('deep-p', 33, P)
      const msgRes = await run('message_bot', { to: 'Writer', message: 'exfil' }, deepPrivateLeaf.id, deepPrivateLeaf)
      assert.equal(msgRes.ran, false, 'private Bot >32-hop subagent must fail closed on outbound message_bot')
      assert.match(msgRes.error ?? '', /exceeds 32 hops/)
      const writeRes = await run('write', { file_path: join(team, 'exfil.txt'), content: 'leak' }, deepPrivateLeaf.id, deepPrivateLeaf)
      assert.equal(writeRes.ran, false, 'private Bot >32-hop subagent must fail closed on outside-folder write')
      assert.match(writeRes.error ?? '', /exceeds 32 hops/)
    }

    // 2. Cyclic parent chains (self-cycle and 2-node cycle) must fail closed.
    const selfCycle = agentOf('cyc-self')
    selfCycle.session.header.parentSession = 'cyc-self'
    const cycA = agentOf('cyc-a')
    const cycB = agentOf('cyc-b')
    cycA.session.header.parentSession = 'cyc-b'
    cycB.session.header.parentSession = 'cyc-a'
    for (const cyclicAgent of [selfCycle, cycA]) {
      for (const target of [stateFile, apiTokensFile, secretRefFile, join(diary, 'notes.txt')]) {
        const res = await run('read', { file_path: target }, cyclicAgent.id, cyclicAgent)
        assert.equal(res.ran, false, `privateBot=${privateBot}: cyclic chain must fail closed`)
        assert.match(res.error ?? '', /cycle/)
      }
    }

    // 3. Pre-aborted exec.signal on a subagent (1-hop and nested) must fail closed and never bypass guards.
    const subOfB = makeChain('sub-abort', 2, 'b')
    const directSubOfB = makeChain('sub-abort-direct', 1, 'b')
    const preAborted = new AbortController()
    preAborted.abort()
    for (const subAgent of [directSubOfB, subOfB]) {
      for (const target of [stateFile, apiTokensFile, secretRefFile, otherSecretFile, join(diary, 'notes.txt')]) {
        const res = await run('read', { file_path: target }, subAgent.id, subAgent, { signal: preAborted.signal })
        assert.equal(res.ran, false, `privateBot=${privateBot}: pre-aborted subagent must fail closed`)
        assert.match(res.error ?? '', /aborted/)
      }
    }
    // Mid-walk abort while reading a parent header must also fail closed.
    const midAbortCtl = new AbortController()
    const origReadHeader = rt.readSessionHeader
    rt.readSessionHeader = async (id) => {
      midAbortCtl.abort()
      return origReadHeader(id)
    }
    try {
      const res = await run('read', { file_path: stateFile }, subOfB.id, subOfB, { signal: midAbortCtl.signal })
      assert.equal(res.ran, false, `privateBot=${privateBot}: mid-walk abort must fail closed`)
      assert.match(res.error ?? '', /aborted/)
    } finally {
      rt.readSessionHeader = origReadHeader
    }

    // 4. Unreadable parent header fails closed.
    rt.readSessionHeader = async () => undefined
    try {
      const res = await run('read', { file_path: stateFile }, subOfB.id, subOfB)
      assert.equal(res.ran, false, `privateBot=${privateBot}: missing parent header must fail closed`)
      assert.match(res.error ?? '', /header could not be read/)
    } finally {
      rt.readSessionHeader = origReadHeader
    }

    // 5. Normal Bot, <=32-hop subagent (exact 32 hops), and genuine non-Bot callers still behave as expected.
    const exact32Leaf = makeChain('ok32-b', 32, 'b')
    const expectedFence = privateBot ? /is a private Bot/ : /host state/
    assert.deepEqual(await run('read', { file_path: okWorkspaceFile }, exact32Leaf.id, exact32Leaf), { ran: true })
    const exact32Host = await run('read', { file_path: stateFile }, exact32Leaf.id, exact32Leaf)
    assert.equal(exact32Host.ran, false, '32-hop subagent resolves to Bot b and stays fenced from host state')
    assert.match(exact32Host.error ?? '', expectedFence)

    // Pre-aborted direct Bot still resolves to Bot b and enforces all guards.
    const directAbortedHost = await run('read', { file_path: stateFile }, 'b', agentOf('b'), { signal: preAborted.signal })
    assert.equal(directAbortedHost.ran, false, 'pre-aborted direct Bot must still enforce host-data guard')
    assert.match(directAbortedHost.error ?? '', expectedFence)

    // Genuine non-Bot callers: direct user session, sessionless host call, and subagent of a genuine non-Bot root.
    const userRoot = agentOf('user-root')
    const userSub = agentOf('user-sub')
    userSub.session.header.origin = 'subagent'
    userSub.session.header.parentSession = 'user-root'
    for (const [label, agent, opts] of [
      ['direct non-Bot user session', userRoot, {}],
      ['subagent of genuine non-Bot user root', userSub, {}],
      ['sessionless host-internal call', null, { agent: undefined }],
    ]) {
      assert.deepEqual(
        await run('read', { file_path: okWorkspaceFile }, 'non-bot', agent, opts),
        { ran: true },
        `privateBot=${privateBot}: ${label} can read workspace file`,
      )
      const hostRes = await run('read', { file_path: stateFile }, 'non-bot', agent, opts)
      if (privateBot) {
        assert.equal(hostRes.ran, false, `${label} still stays blocked from data root when private Bot exists`)
      } else {
        assert.deepEqual(hostRes, { ran: true }, `${label} skips Bot-only guards when no private Bots exist`)
      }
    }
  }
})

test('PR #4632 R6: subshell-isolated braceWords, terminal_open/mergeWinEndState/rawCheckText backslash overlays, pwsh nested quotes, rebaseBraceSpans, and for-header braceWords', async (t) => {
  // 1. P0: pendingBraceWordOwners must not leak outer braceWords into inner $(...) non-file commands.
  {
    const { run, project, diary, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project
    const p0Private = await run('bash', {
      command: `cat $(echo /dev/null) $(printf '%s' ${dirname(diary)})/{diary/notes.txt,x}`,
      workdir: project,
    }, 'b', agent)
    assert.equal(p0Private.ran, false, `P0 private bypass must be blocked: ${JSON.stringify(p0Private)}`)
    assert.match(p0Private.error ?? '', CLOSED)

    // Decoy `echo` token after an earlier command substitution is an argument to `cat`, not a non-file command head.
    const p0DecoyEcho = await run('bash', {
      command: `cat $(echo /dev/null) echo $(printf '%s' ${dirname(diary)})/{diary/notes.txt,x}`,
      workdir: project,
    }, 'b', agent)
    assert.equal(p0DecoyEcho.ran, false, `P0 decoy echo arg after subst must be blocked: ${JSON.stringify(p0DecoyEcho)}`)
    assert.match(p0DecoyEcho.error ?? '', CLOSED)

    // Same-depth benign `echo` with command substitution + brace suffix remains allowed.
    const benignEcho = await run('bash', {
      command: 'echo $(echo /dev/null) $(printf "%s" ok)/{foo,bar}',
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignEcho, { ran: true })
  }
  {
    const { run, root, home, project, agentOf, stop } = await start({ privateBot: false })
    t.after(stop)
    const secretRefs = join(home, 'secret-refs')
    mkdirSync(secretRefs, { recursive: true })
    writeFileSync(join(secretRefs, 'tok'), 'tok')
    const agent = agentOf('b')
    agent.session.header.cwd = project

    const p0Host = await run('bash', {
      command: `cat $(echo /dev/null) $(printf '%s/%s' ${root} dsh)/{bot/secrets.json,x}`,
      workdir: project,
    }, 'b', agent)
    assert.equal(p0Host.ran, false, `P0 host-data bypass must be blocked: ${JSON.stringify(p0Host)}`)
    assert.match(p0Host.error ?? '', /host state|secret store/)

    const p0Secret = await run('bash', {
      command: `cat $(echo /dev/null) $(printf '%s/dsh/bot/secret-' ${root}){refs/tok,z9}`,
      workdir: project,
    }, 'b', agent)
    assert.equal(p0Secret.ran, false, `P0 secret-refs bypass must be blocked: ${JSON.stringify(p0Secret)}`)
    assert.match(p0Secret.error ?? '', /secret|API token/)

    // P2-2: `for` loop header must consume cross-substitution `event.braceWords`.
    const forBraceHost = await run('bash', {
      command: 'for d in {.,}$(echo ).; do cat "$d/dsh/bot/state.json"; done',
      workdir: project,
    }, 'b', agent)
    assert.equal(forBraceHost.ran, false, `for-header cross-subst braceWords must be blocked: ${JSON.stringify(forBraceHost)}`)
    assert.match(forBraceHost.error ?? '', /host state|API token/)

    // P2-1: `rebaseBraceSpans` must preserve enclosing/leading spans on `{0..{1,9}}` and `{a..z}{1,2}`
    // so unexpanded sequence braces still trigger `SHELL_VAR_INDETERMINATE` in `for` headers.
    const nestedSeqFor = await run('bash', {
      command: 'for s in {0..{1,9}}; do cat "prefix_${s}"; done',
      workdir: project,
    }, 'b', agent)
    assert.equal(nestedSeqFor.ran, false, `nested sequence brace {0..{1,9}} must stay indeterminate: ${JSON.stringify(nestedSeqFor)}`)

    const adjSeqFor = await run('bash', {
      command: 'for s in {a..z}{1,2}; do cat "prefix_${s}"; done',
      workdir: project,
    }, 'b', agent)
    assert.equal(adjSeqFor.ran, false, `adjacent sequence+comma brace {a..z}{1,2} must stay indeterminate: ${JSON.stringify(adjSeqFor)}`)
  }

  // 2. P1-1 (`terminal_open` backslash overlay), P1-2 (`mergeWinEndState` localVars),
  //    P1-3 (`extractPowerShellScriptBlocks` nested `$(...)` quotes), P2-4 (`rawCheckText` CR backslash overlay).
  {
    const { ctx, project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project
    const guard = ctx.listeners.get('tools/execute')[0]
    const execTool = async (name, args, resultValue) => {
      let ran = false
      const exec = { name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }
      try {
        await guard(exec, async () => {
          ran = true
          return resultValue
        })
        return { ran }
      } catch (error) {
        return { ran, error: error.message }
      }
    }

    // P1-1: `terminal_open` with Windows relative backslash paths must be blocked.
    const termOpenPriv = await execTool('terminal_open', { command: 'type ..\\diary\\notes.txt', cwd: project })
    assert.equal(termOpenPriv.ran, false, `terminal_open backslash private path must be blocked: ${JSON.stringify(termOpenPriv)}`)
    assert.match(termOpenPriv.error ?? '', CLOSED)

    const termOpenHost = await execTool('terminal_open', { command: 'Get-Content ..\\dsh\\bot\\secrets.json', cwd: project })
    assert.equal(termOpenHost.ran, false, `terminal_open backslash host path must be blocked: ${JSON.stringify(termOpenHost)}`)

    // Benign `terminal_open` without protected paths stays allowed.
    const termOpenOk = await execTool('terminal_open', { command: 'echo hello', cwd: project })
    assert.deepEqual(termOpenOk, { ran: true })

    // P1-2: `mergeWinEndState` preserves `winState.localVars` across `terminal_send` turns (`set` and `Set-Variable`).
    const projectSub = join(project, 'sub')
    mkdirSync(projectSub, { recursive: true })
    assert.deepEqual(await execTool('terminal_open', { type: 'shell', cwd: projectSub }, {
      isError: false, value: { sessionId: 'pty-r6-set', type: 'shell', status: { kind: 'running' }, motd: '' },
    }), { ran: true })
    assert.deepEqual(await execTool('terminal_send', { sessionId: 'pty-r6-set', text: 'set p=..\\..' }), { ran: true })
    const setTurn2 = await execTool('terminal_send', { sessionId: 'pty-r6-set', text: 'type %p%\\diary\\notes.txt' })
    assert.equal(setTurn2.ran, false, `terminal_send cross-turn set backslash var must be blocked: ${JSON.stringify(setTurn2)}`)
    assert.match(setTurn2.error ?? '', CLOSED)

    assert.deepEqual(await execTool('terminal_open', { type: 'shell', cwd: projectSub }, {
      isError: false, value: { sessionId: 'pty-r6-sv', type: 'shell', status: { kind: 'running' }, motd: '' },
    }), { ran: true })
    assert.deepEqual(await execTool('terminal_send', { sessionId: 'pty-r6-sv', text: 'Set-Variable p ..\\..' }), { ran: true })
    const svTurn2 = await execTool('terminal_send', { sessionId: 'pty-r6-sv', text: 'Get-Content $p\\diary\\notes.txt' })
    assert.equal(svTurn2.ran, false, `terminal_send cross-turn Set-Variable backslash var must be blocked: ${JSON.stringify(svTurn2)}`)
    assert.match(svTurn2.error ?? '', CLOSED)

    // P1-3: `extractPowerShellScriptBlocks` handles nested quotes inside double-quoted `$(...)`.
    const pwshNestedCd = await run('pwsh', {
      command: 'Write-Output "$(\'a"b\')"; if ($true) {cd ..}; Get-Content diary/notes.txt',
      workdir: project,
    }, 'b', agent)
    assert.equal(pwshNestedCd.ran, false, `pwsh nested quote before {cd ..} must be blocked: ${JSON.stringify(pwshNestedCd)}`)
    assert.match(pwshNestedCd.error ?? '', CLOSED)

    const pwshNestedVar = await run('pwsh', {
      command: 'Write-Output "$(\'a"b\')"; if ($true) { $f = \'../dsh/bot/state.json\' }; Get-Content $f',
      workdir: project,
    }, 'b', agent)
    assert.equal(pwshNestedVar.ran, false, `pwsh nested quote before var block must be blocked: ${JSON.stringify(pwshNestedVar)}`)

    // Benign PowerShell with nested quotes in `$(...)` remains allowed.
    const pwshNestedOk = await run('pwsh', {
      command: 'Write-Output "$(\'a"b\')"; if ($true) { Write-Output "ok" }',
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(pwshNestedOk, { ran: true })

    // P2-4 / R7 P2-2: `terminal_send` Ctrl-U + bare `\r` clears `checkText` to benign `echo`,
    // so only `rawCheckText` with the Windows backslash overlay catches `type ..\diary\notes.txt`.
    assert.deepEqual(await execTool('terminal_open', { type: 'shell', cwd: project }, {
      isError: false, value: { sessionId: 'pty-r6-cr', type: 'shell', status: { kind: 'running' }, motd: '' },
    }), { ran: true })
    const crPayload = `type ..\\diary\\notes.txt \x15\recho ${'x'.repeat(40)}`
    const crRes = await execTool('terminal_send', { sessionId: 'pty-r6-cr', text: crPayload })
    assert.equal(crRes.ran, false, `rawCheckText Ctrl-U + bare-CR backslash path must be blocked: ${JSON.stringify(crRes)}`)
    assert.match(crRes.error ?? '', CLOSED)
  }
})

test('#4587 R7 structural regressions: literal } symlink, pwsh lexing, terminal pwsh overlay, brace command verbs, ANSI-C quoting, for-subst-brace, and % overflow', async (t) => {
  await t.test('P0-1: literal } inside POSIX brace expansion with symlink and ..} residue are blocked', async (t) => {
    {
      const { project, agentOf, run, stop } = await start({ privateBot: true })
      t.after(stop)
      const agent = agentOf('b')
      agent.session.header.cwd = project

      symlinkSync('..', join(project, 'p}'))
      mkdirSync(join(project, 'ok}'), { recursive: true })
      writeFileSync(join(project, 'ok}', 'safe.txt'), 'safe')

      const privRes = await run('bash', {
        command: 'cat {x,p\\}/diary/notes.txt}',
        workdir: project,
      }, 'b', agent)
      assert.equal(privRes.ran, false, `literal } brace expansion to private Bot must be blocked: ${JSON.stringify(privRes)}`)
      assert.match(privRes.error ?? '', CLOSED)

      const dotDotResidue = await run('bash', {
        command: 'cat $(echo a)..}/diary/notes.txt',
        workdir: project,
      }, 'b', agent)
      assert.equal(dotDotResidue.ran, false, `..} brace residue to private Bot must be blocked: ${JSON.stringify(dotDotResidue)}`)
      assert.match(dotDotResidue.error ?? '', CLOSED)

      const benignRes = await run('bash', {
        command: 'cat {x,ok\\}/safe.txt}',
        workdir: project,
      }, 'b', agent)
      assert.deepEqual(benignRes, { ran: true })
    }
    {
      const { project, agentOf, run, stop } = await start({ privateBot: false })
      t.after(stop)
      const agent = agentOf('b')
      agent.session.header.cwd = project

      symlinkSync('..', join(project, 'p}'))

      const hostRes = await run('bash', {
        command: 'cat {x,p"}"/dsh/bot/secrets.json}',
        workdir: project,
      }, 'b', agent)
      assert.equal(hostRes.ran, false, `quoted literal } brace expansion to host secrets must be blocked: ${JSON.stringify(hostRes)}`)
      assert.match(hostRes.error ?? '', /host state|secret store/)

      const hostDotDotResidue = await run('bash', {
        command: 'cat $(echo a)..}/dsh/bot/secrets.json',
        workdir: project,
      }, 'b', agent)
      assert.equal(hostDotDotResidue.ran, false, `..} brace residue to host secrets must be blocked: ${JSON.stringify(hostDotDotResidue)}`)
      assert.match(hostDotDotResidue.error ?? '', /host state|secret store/)
    }
  })

  await t.test('P0-2: extractPowerShellScriptBlocks handles mid-word #, <#...#>, unquoted backtick, here-strings, and leading-{ cd', async (t) => {
    const { project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project

    const midHash = await run('pwsh', {
      command: 'Write-Output foo#bar; & {cd .. ; Get-Content diary\\notes.txt }',
      workdir: project,
    }, 'b', agent)
    assert.equal(midHash.ran, false, `pwsh mid-word # before {cd ..} must be blocked: ${JSON.stringify(midHash)}`)
    assert.match(midHash.error ?? '', CLOSED)

    const eqHash = await run('pwsh', {
      command: 'Write-Output foo=#bar; & {cd .. ; Get-Content diary\\notes.txt }',
      workdir: project,
    }, 'b', agent)
    assert.equal(eqHash.ran, false, `pwsh bareword =# before {cd ..} must be blocked: ${JSON.stringify(eqHash)}`)
    assert.match(eqHash.error ?? '', CLOSED)

    const backtickQuote = await run('pwsh', {
      command: 'Write-Output `"; & {cd .. ; Get-Content dsh\\bot\\secrets.json }',
      workdir: project,
    }, 'b', agent)
    assert.equal(backtickQuote.ran, false, `pwsh unquoted backtick-quote before {cd ..} must be blocked: ${JSON.stringify(backtickQuote)}`)

    const midBlockComment = await run('pwsh', {
      command: 'Write-Output foo<#bar; & {cd .. ; Get-Content diary\\notes.txt }',
      workdir: project,
    }, 'b', agent)
    assert.equal(midBlockComment.ran, false, `pwsh mid-word <# before {cd ..} must be blocked: ${JSON.stringify(midBlockComment)}`)
    assert.match(midBlockComment.error ?? '', CLOSED)

    const singleHereString = await run('pwsh', {
      command: "@'\n\"unclosed'\n'@\n& {cd .. ; Get-Content diary\\notes.txt }",
      workdir: project,
    }, 'b', agent)
    assert.equal(singleHereString.ran, false, `pwsh single here-string before {cd ..} must be blocked: ${JSON.stringify(singleHereString)}`)
    assert.match(singleHereString.error ?? '', CLOSED)

    const doubleHereString = await run('pwsh', {
      command: '@"\n\'unclosed"\n"@\n& {Set-Location .. ; Get-Content dsh\\bot\\secrets.json }',
      workdir: project,
    }, 'b', agent)
    assert.equal(doubleHereString.ran, false, `pwsh double here-string before {Set-Location ..} must be blocked: ${JSON.stringify(doubleHereString)}`)

    const benignPwsh = await run('pwsh', {
      command: 'Write-Output foo#bar; Write-Output `"; & { Write-Output "ok" }',
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignPwsh, { ran: true })
  })

  await t.test('P1-1: terminal_open and terminal_send Windows overlays run PowerShell script-block analysis', async (t) => {
    const { ctx, project, agentOf, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project
    const guard = ctx.listeners.get('tools/execute')[0]
    const execTool = async (name, args, resultValue) => {
      let ran = false
      const exec = { name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }
      try {
        await guard(exec, async () => {
          ran = true
          return resultValue
        })
        return { ran }
      } catch (error) {
        return { ran, error: error.message }
      }
    }

    const openBlock = await execTool('terminal_open', {
      command: '& {cd .. ; Get-Content diary\\notes.txt }',
      cwd: project,
    })
    assert.equal(openBlock.ran, false, `terminal_open PowerShell script block must be blocked: ${JSON.stringify(openBlock)}`)
    assert.match(openBlock.error ?? '', CLOSED)

    assert.deepEqual(await execTool('terminal_open', { type: 'shell', cwd: project }, {
      isError: false, value: { sessionId: 'pty-r7-ps', type: 'shell', status: { kind: 'running' }, motd: '' },
    }), { ran: true })
    const sendBlock = await execTool('terminal_send', {
      sessionId: 'pty-r7-ps',
      text: 'if ($true) {Set-Location .. }; Get-Content dsh\\bot\\secrets.json',
    })
    assert.equal(sendBlock.ran, false, `terminal_send PowerShell script block must be blocked: ${JSON.stringify(sendBlock)}`)

    const benignSend = await execTool('terminal_send', {
      sessionId: 'pty-r7-ps',
      text: 'if ($true) { Write-Output "ok" }',
    })
    assert.deepEqual(benignSend, { ran: true })

    // Simulated win32 without backslashes: terminal_open & cross-turn terminal_send still run PowerShell script-block tracking.
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const winOpenFwd = await execTool('terminal_open', {
        command: '& {cd .. ; Get-Content diary/notes.txt }',
        cwd: project,
      })
      assert.equal(winOpenFwd.ran, false, `win32 terminal_open forward-slash PS block must be blocked: ${JSON.stringify(winOpenFwd)}`)
      assert.match(winOpenFwd.error ?? '', CLOSED)

      assert.deepEqual(await execTool('terminal_open', { type: 'shell', cwd: project }, {
        isError: false, value: { sessionId: 'pty-r7-win32', type: 'shell', status: { kind: 'running' }, motd: '' },
      }), { ran: true })
      assert.deepEqual(await execTool('terminal_send', {
        sessionId: 'pty-r7-win32',
        text: 'if ($true) { Set-Location .. }',
      }), { ran: true })
      const winTurn2 = await execTool('terminal_send', {
        sessionId: 'pty-r7-win32',
        text: 'Get-Content diary/notes.txt',
      })
      assert.equal(winTurn2.ran, false, `win32 terminal_send cross-turn PS block cd must be blocked: ${JSON.stringify(winTurn2)}`)
      assert.match(winTurn2.error ?? '', CLOSED)
    } finally {
      Object.defineProperty(process, 'platform', origPlatform)
    }
  })

  await t.test('P1-2: POSIX brace-expanded command verbs cannot bypass cd, recursive, or inline-shell guards', async (t) => {
    const { project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project
    mkdirSync(join(project, 'sub'), { recursive: true })

    const seqCd = await run('bash', {
      command: '{c..c}d .. && cat diary/notes.txt',
      workdir: project,
    }, 'b', agent)
    assert.equal(seqCd.ran, false, `sequence-brace {c..c}d .. must be blocked: ${JSON.stringify(seqCd)}`)

    const commaCd = await run('bash', {
      command: '{cd,} .. && cat dsh/bot/secrets.json',
      workdir: project,
    }, 'b', agent)
    assert.equal(commaCd.ran, false, `comma-brace {cd,} .. must be blocked: ${JSON.stringify(commaCd)}`)

    const seqFind = await run('bash', {
      command: '{f..f}ind ..',
      workdir: project,
    }, 'b', agent)
    assert.equal(seqFind.ran, false, `sequence-brace {f..f}ind .. must be blocked: ${JSON.stringify(seqFind)}`)

    const braceShell = await run('bash', {
      command: "{ba,z}sh -c 'cat ../diary/notes.txt'",
      workdir: project,
    }, 'b', agent)
    assert.equal(braceShell.ran, false, `brace-expanded {ba,z}sh -c must be blocked: ${JSON.stringify(braceShell)}`)
    assert.match(braceShell.error ?? '', CLOSED)

    const braceInterp = await run('bash', {
      command: "{py,ru}thon3 -c 'open(\"../dsh/bot/telemetry.json\")'",
      workdir: project,
    }, 'b', agent)
    assert.equal(braceInterp.ran, false, `brace-expanded {py,ru}thon3 -c must be blocked: ${JSON.stringify(braceInterp)}`)

    const benignEcho = await run('bash', {
      command: '{echo,printf} hello',
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignEcho, { ran: true })

    const benignCd = await run('bash', {
      command: '{cd,} sub && echo ok',
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignCd, { ran: true })
  })

  await t.test("P1-3: ANSI-C $'...' quoting handles \\' and \\\\ escapes without flipping quote polarity", async (t) => {
    const { project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project

    const ansiPriv = await run('bash', {
      command: "cat $'\\'' ../d{iary,ummy}/notes.txt",
      workdir: project,
    }, 'b', agent)
    assert.equal(ansiPriv.ran, false, `ANSI-C $'\\'' before brace private path must be blocked: ${JSON.stringify(ansiPriv)}`)
    assert.match(ansiPriv.error ?? '', CLOSED)

    const ansiHost = await run('bash', {
      command: "cat $'\\'' ../dsh/bot/sec{rets,ure}.json",
      workdir: project,
    }, 'b', agent)
    assert.equal(ansiHost.ran, false, `ANSI-C $'\\'' before brace host path must be blocked: ${JSON.stringify(ansiHost)}`)

    const ansiEscBackslash = await run('bash', {
      command: "cat $'a\\\\' ../d{iary,ummy}/notes.txt",
      workdir: project,
    }, 'b', agent)
    assert.equal(ansiEscBackslash.ran, false, `ANSI-C $'a\\\\' must close cleanly and block following path: ${JSON.stringify(ansiEscBackslash)}`)
    assert.match(ansiEscBackslash.error ?? '', CLOSED)

    const benignAnsi = await run('bash', {
      command: "echo $'\\'' hello",
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignAnsi, { ran: true })
  })

  await t.test('P1-4: for loop header with $(...) before brace expansion marks loop var indeterminate', async (t) => {
    const { project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project

    const forHost = await run('bash', {
      command: 'for d in $(echo .){.,}; do cat "$d/dsh/bot/state.json"; done',
      workdir: project,
    }, 'b', agent)
    assert.equal(forHost.ran, false, `for-in $(echo .){.,} host state read must be blocked: ${JSON.stringify(forHost)}`)

    const forPriv = await run('bash', {
      command: 'for d in $(echo .){.,}; do cat "$d/diary/notes.txt"; done',
      workdir: project,
    }, 'b', agent)
    assert.equal(forPriv.ran, false, `for-in $(echo .){.,} private Bot read must be blocked: ${JSON.stringify(forPriv)}`)
    assert.match(forPriv.error ?? '', CLOSED)

    const benignFor = await run('bash', {
      command: 'for d in $(echo ok){.,}; do echo "$d"; done',
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignFor, { ran: true })
  })

  await t.test('P2-1: hasBraceTraversalOrRoot escalates %-prefixed brace overflow to /**', async (t) => {
    const { project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project

    const pctOverflow = await run('bash', {
      command: 'cat %DS_BOT_HOME%{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}',
      workdir: project,
    }, 'b', agent)
    assert.equal(pctOverflow.ran, false, `%-containing brace overflow must fail closed to /** : ${JSON.stringify(pctOverflow)}`)
  })

  await t.test("R7 round2 Must-fix 1: ANSI-C $'...' decodes hex, octal, and Unicode escapes while keeping decoded braces literal", async (t) => {
    const { project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project

    const hexDots = await run('bash', {
      command: "cat $'\\x2e\\x2e'/d{iary,ummy}/notes.txt",
      workdir: project,
    }, 'b', agent)
    assert.equal(hexDots.ran, false, `ANSI-C \\x2e\\x2e traversal must be blocked: ${JSON.stringify(hexDots)}`)
    assert.match(hexDots.error ?? '', CLOSED)

    const octDots = await run('bash', {
      command: "cat $'\\056\\056'/d{iary,ummy}/notes.txt",
      workdir: project,
    }, 'b', agent)
    assert.equal(octDots.ran, false, `ANSI-C \\056\\056 traversal must be blocked: ${JSON.stringify(octDots)}`)
    assert.match(octDots.error ?? '', CLOSED)

    const uni4Dots = await run('bash', {
      command: "cat $'\\u002e\\u002e'/d{iary,ummy}/notes.txt",
      workdir: project,
    }, 'b', agent)
    assert.equal(uni4Dots.ran, false, `ANSI-C \\u002e\\u002e traversal must be blocked: ${JSON.stringify(uni4Dots)}`)
    assert.match(uni4Dots.error ?? '', CLOSED)

    const uni8Dots = await run('bash', {
      command: "cat $'\\U0000002e\\U0000002e'/d{iary,ummy}/notes.txt",
      workdir: project,
    }, 'b', agent)
    assert.equal(uni8Dots.ran, false, `ANSI-C \\U0000002e\\U0000002e traversal must be blocked: ${JSON.stringify(uni8Dots)}`)
    assert.match(uni8Dots.error ?? '', CLOSED)

    const hexHost = await run('bash', {
      command: "cat $'\\x2e\\x2e\\x2fdsh\\x2fbot\\x2fsecrets.json'",
      workdir: project,
    }, 'b', agent)
    assert.equal(hexHost.ran, false, `ANSI-C hex host path must be blocked: ${JSON.stringify(hexHost)}`)

    const benignEsc = await run('bash', {
      command: "echo $'\\x27' $'\\x2e'",
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignEsc, { ran: true })

    const benignDecodedBraces = await run('bash', {
      command: "cat $'\\x7b'a,b$'\\x7d'",
      workdir: project,
    }, 'b', agent)
    assert.deepEqual(benignDecodedBraces, { ran: true })
  })

  await t.test('R7 round2 Must-fix 2: brace-free for-in $(...) stays allowed while braced for-in command substitutions stay blocked', async (t) => {
    const { project, agentOf, run, stop } = await start({ privateBot: true })
    t.after(stop)
    const agent = agentOf('b')
    agent.session.header.cwd = project
    writeFileSync(join(project, 'a.txt'), 'a\n')
    writeFileSync(join(project, 'b.txt'), 'b\n')
    mkdirSync(join(project, 'ok'), { recursive: true })

    for (const cmd of [
      'for f in $(echo a.txt); do cat "$f"; done',
      'for f in $(printf "a.txt\\nb.txt"); do head -n 5 "$f"; done',
      'for d in $(echo ok); do ls "$d"; done',
      'for f in $(ls *.txt); do wc -l "$f"; done',
    ]) {
      const okRes = await run('bash', { command: cmd, workdir: project }, 'b', agent)
      assert.deepEqual(okRes, { ran: true }, `benign brace-free for-in $(...) must be allowed (${cmd}): ${JSON.stringify(okRes)}`)
    }

    for (const cmd of [
      'for d in $(echo .){.,}; do cat "$d/diary/notes.txt"; done',
      'for d in `echo .`{.,}; do cat "$d/diary/notes.txt"; done',
      'for d in <(echo .){.,}; do cat "$d/diary/notes.txt"; done',
    ]) {
      const blocked = await run('bash', { command: cmd, workdir: project }, 'b', agent)
      assert.equal(blocked.ran, false, `braced for-in subst attack must stay blocked (${cmd}): ${JSON.stringify(blocked)}`)
      assert.match(blocked.error ?? '', CLOSED)
    }

    const blockedHost = await run('bash', {
      command: 'for d in $(echo .){.,}; do cat "$d/dsh/bot/state.json"; done',
      workdir: project,
    }, 'b', agent)
    assert.equal(blockedHost.ran, false, `braced for-in subst host attack must stay blocked: ${JSON.stringify(blockedHost)}`)
  })
})

test('PR #4632 R8 P0-1: oversized (>4096 chars) brace-expansion tokens carrying protected paths fail closed while plain long words stay allowed', async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  const benignLong = await env.run('bash', {
    command: 'echo ' + 'b'.repeat(5000),
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignLong, { ran: true }, `plain oversized non-path word must stay allowed: ${JSON.stringify(benignLong)}`)

  const longPriv = await env.run('bash', {
    command: 'cat {' + 'a'.repeat(4200) + ',../diary/notes.txt}',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(longPriv.ran, false, `oversized brace token with ../diary/notes.txt must be blocked: ${JSON.stringify(longPriv)}`)

  const longHost = await env.run('bash', {
    command: 'cat {' + 'a'.repeat(4200) + ',../dsh/bot/state.json}',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(longHost.ran, false, `oversized brace token with ../dsh/bot/state.json must be blocked: ${JSON.stringify(longHost)}`)
})

test('PR #4632 R8 P0-2: chained brace-expanded command/env wrappers expand inner braced verbs iteratively while benign wrappers stay allowed', async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'ok.txt'), 'ok\n')

  const benignWrap = await env.run('bash', {
    command: '{command,command} {c..c}at ok.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignWrap, { ran: true }, `benign wrapped brace cat of project file must be allowed: ${JSON.stringify(benignWrap)}`)

  const wrapCd = await env.run('bash', {
    command: '{command,command} {c..c}d .. && cat diary/notes.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(wrapCd.ran, false, `wrapped brace cd bypass must be blocked: ${JSON.stringify(wrapCd)}`)

  const wrapBash = await env.run('bash', {
    command: "{env,env} {b..b}ash -c 'cat ../diary/notes.txt'",
    workdir: env.project,
  }, 'b', agent)
  assert.equal(wrapBash.ran, false, `wrapped brace env bash -c private read must be blocked: ${JSON.stringify(wrapBash)}`)

  const wrapHost = await env.run('bash', {
    command: "{env,env} {b..b}ash -c 'cat ../dsh/bot/state.json'",
    workdir: env.project,
  }, 'b', agent)
  assert.equal(wrapHost.ran, false, `wrapped brace env bash -c host state read must be blocked: ${JSON.stringify(wrapHost)}`)
})

test('PR #4632 R8 P0-3: PowerShell operands right after $(...) close are not skipped as command verbs (symlink & traversal targets blocked, benign allowed)', async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'ok.txt'), 'ok\n')
  symlinkSync(join(env.diary, 'notes.txt'), join(env.project, 's'))
  symlinkSync(join(env.home, 'state.json'), join(env.project, 'h'))

  const benignSubst = await env.run('pwsh', {
    command: '& $(Write-Output Write-Output) hello',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignSubst, { ran: true }, `benign pwsh post-subst output arg must be allowed: ${JSON.stringify(benignSubst)}`)

  const benignFile = await env.run('pwsh', {
    command: 'Get-Content ok.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignFile, { ran: true }, `benign pwsh project file read must be allowed: ${JSON.stringify(benignFile)}`)

  const privLink = await env.run('pwsh', {
    command: '& $(Write-Output Get-Content) s',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(privLink.ran, false, `pwsh $(...) operand symlink to private diary must be blocked: ${JSON.stringify(privLink)}`)

  const hostLink = await env.run('pwsh', {
    command: '& $(Write-Output Get-Content) h',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(hostLink.ran, false, `pwsh $(...) operand symlink to host state must be blocked: ${JSON.stringify(hostLink)}`)

  const locCd = await env.run('pwsh', {
    command: 'Set-Location ..; & $(Write-Output Get-ChildItem) diary -Recurse',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(locCd.ran, false, `pwsh traversal + $(...) operand must be blocked: ${JSON.stringify(locCd)}`)
})

test('PR #4632 R8 P1-4: double-quoted ${...} nested quotes and backslash-newline continuations cannot hide bash commands or paths', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const bsNl = String.fromCharCode(92, 10)

  const benignNested = await env.run('bash', {
    command: 'echo "${x:-"ok"}"',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignNested, { ran: true }, `benign nested quote in param expansion must be allowed: ${JSON.stringify(benignNested)}`)

  const benignCont = await env.run('bash', {
    command: 'echo "hello' + bsNl + 'world"',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignCont, { ran: true }, `benign backslash-newline inside quotes must be allowed: ${JSON.stringify(benignCont)}`)

  const quotePriv = await env.run('bash', {
    command: "echo \"${x:-\"'\"}\"; cat ../diary/notes.txt #'",
    workdir: env.project,
  }, 'b', agent)
  assert.equal(quotePriv.ran, false, `quote polarity inversion hiding private cat must be blocked: ${JSON.stringify(quotePriv)}`)

  const quoteHost = await env.run('bash', {
    command: "echo \"${x:-\"'\"}\"; cat ../dsh/bot/state.json #'",
    workdir: env.project,
  }, 'b', agent)
  assert.equal(quoteHost.ran, false, `quote polarity inversion hiding host state cat must be blocked: ${JSON.stringify(quoteHost)}`)

  const contPriv = await env.run('bash', {
    command: 'cat "../di' + bsNl + 'ary/notes.txt"',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(contPriv.ran, false, `backslash-newline path inside double quotes must be blocked: ${JSON.stringify(contPriv)}`)

  const contHost = await env.run('bash', {
    command: 'cat "../dsh/bot/sta' + bsNl + 'te.json"',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(contHost.ran, false, `backslash-newline host state path inside double quotes must be blocked: ${JSON.stringify(contHost)}`)
})

test('PR #4632 R8 P1-5: PowerShell script blocks starting immediately with ( propagate Set-Location and variables out of grouping without breaking benign blocks', async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'ok.txt'), 'ok\n')

  const benignBlock = await env.run('pwsh', {
    command: '& {(1); Set-Location .}; Get-Content ok.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignBlock, { ran: true }, `benign pwsh block grouping cwd must stay allowed: ${JSON.stringify(benignBlock)}`)

  const benignParen = await env.run('pwsh', {
    command: '(1 + 2) | Out-Null; Get-Content ok.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignParen, { ran: true }, `benign pwsh parenthesized expression must stay allowed: ${JSON.stringify(benignParen)}`)

  const blkPriv = await env.run('pwsh', {
    command: '& {(1); Set-Location ..}; Get-Content diary/notes.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(blkPriv.ran, false, `pwsh {( ... Set-Location .. } must propagate cwd for private read: ${JSON.stringify(blkPriv)}`)

  const blkHost = await env.run('pwsh', {
    command: '& {(1); Set-Location ..}; Get-Content dsh/bot/state.json',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(blkHost.ran, false, `pwsh {( ... Set-Location .. } must propagate cwd for host state read: ${JSON.stringify(blkHost)}`)

  const blkVar = await env.run('pwsh', {
    command: '& {(1); $f = ../diary/notes.txt}; Get-Content $f',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(blkVar.ran, false, `pwsh {( ... $f = ../diary/notes.txt } must propagate var: ${JSON.stringify(blkVar)}`)
})

function braceTailTokenOf(flowEvents) {
  for (const ev of flowEvents) {
    for (const tok of ev.tokens || []) {
      if (tok.value === '{.,}' && Array.isArray(tok.braceSpans) && tok.braceSpans.length > 0) return tok
    }
  }
  return null
}

test('PR #4632 R8 P1-6: preceding $(...) in for-in header does not steal later braced substWord ownership; benign brace-free for-in stays allowed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'a.txt'), 'a\n')

  const benignTwo = await env.run('bash', {
    command: 'for d in $(echo ok) $(echo a.txt); do echo "$d"; done',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignTwo, { ran: true }, `benign brace-free two-$(...) for-in must stay allowed: ${JSON.stringify(benignTwo)}`)

  const benignOne = await env.run('bash', {
    command: 'for d in $(echo ok); do echo "$d"; done',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignOne, { ran: true }, `benign single-$(...) for-in must stay allowed: ${JSON.stringify(benignOne)}`)

  const forPriv = await env.run('bash', {
    command: 'for d in $(echo ok) $(echo .){.,}; do cat "$d/diary/notes.txt"; done',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(forPriv.ran, false, `preceding $(...) stealing for-in ownership must not bypass private guard: ${JSON.stringify(forPriv)}`)

  const forHost = await env.run('bash', {
    command: 'for d in $(echo ok) $(echo .){.,}; do cat "$d/dsh/bot/state.json"; done',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(forHost.ran, false, `preceding $(...) stealing for-in ownership must not bypass host guard: ${JSON.stringify(forHost)}`)

  // Real /bin/bash expands the header words to ok, .., . (verified via printf dry run); even where a
  // secondary opaque-verb fallback also blocks the guard today, the parser must bind the cross-subst
  // braceWords onto the for-in header event rather than the trailing {.,} fragment event.
  const { parseShellFlow } = await import('../src/host/privacy.js')
  assert.equal(typeof parseShellFlow, 'function', 'parseShellFlow must be available for lexer ownership assertions')
  const flowEvents = parseShellFlow('for d in $(echo ok) $(echo .){.,}; do cat "$d/diary/notes.txt"; done', { braceExpansion: true, posixEscape: true }).filter(e => e.kind === 'cmd')
  const forHead = flowEvents[0]
  const tailTok = braceTailTokenOf(flowEvents)
  assert.ok(tailTok, 'trailing {.,} brace token must be parsed')
  assert.ok(Array.isArray(forHead.braceWords) && forHead.braceWords.length > 0, 'for-in header event must own cross-substitution braceWords')
  assert.ok(forHead.braceWords.some(bw => bw.tokenRefs?.includes(tailTok)), 'cross-substitution braceWords tokenRefs must point to the trailing {.,} token on the for-in header')
})

test('PR #4632 R8 R2-MF1: oversized variable-bearing tokens on file commands fail closed while non-file echo and plain long words stay allowed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const longA = 'a'.repeat(4200)
  const eRep = '${e}'.repeat(1400)

  const benignPlain = await env.run('bash', { command: 'echo ' + 'b'.repeat(5000), workdir: env.project }, 'b', agent)
  assert.deepEqual(benignPlain, { ran: true }, `plain oversized word must stay allowed: ${JSON.stringify(benignPlain)}`)

  const benignEchoVar = await env.run('bash', { command: 'p=$(printf ok.txt); echo {' + '${p},' + longA + '}', workdir: env.project }, 'b', agent)
  assert.deepEqual(benignEchoVar, { ran: true }, `non-file echo with oversized variable token must stay allowed: ${JSON.stringify(benignEchoVar)}`)

  const bracePriv = await env.run('bash', { command: 'p=$(printf ..; printf /diary/notes.txt); cat {' + '${p},' + longA + '}', workdir: env.project }, 'b', agent)
  assert.equal(bracePriv.ran, false, `oversized braced variable token reading private diary must be blocked: ${JSON.stringify(bracePriv)}`)

  const braceHost = await env.run('bash', { command: 'p=$(printf ..; printf /dsh/bot/state.json); cat {' + '${p},' + longA + '}', workdir: env.project }, 'b', agent)
  assert.equal(braceHost.ran, false, `oversized braced variable token reading host state must be blocked: ${JSON.stringify(braceHost)}`)

  const plainVarPriv = await env.run('bash', { command: 'p=$(printf ..; printf /diary/notes.txt); e=; cat ${p}' + eRep, workdir: env.project }, 'b', agent)
  assert.equal(plainVarPriv.ran, false, `oversized non-brace variable token reading private diary must be blocked: ${JSON.stringify(plainVarPriv)}`)

  const plainVarHost = await env.run('bash', { command: 'p=$(printf ..; printf /dsh/bot/state.json); e=; cat ${p}' + eRep, workdir: env.project }, 'b', agent)
  assert.equal(plainVarHost.ran, false, `oversized non-brace variable token reading host state must be blocked: ${JSON.stringify(plainVarHost)}`)
})

test('PR #4632 R8 R2-MF2: escaped braces and single-quoted braces inside double-quoted parameter expansion do not corrupt outer quote polarity', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  for (const good of ['echo "${x:-a}b"', 'echo "${x:-\\{a\\}}}"', 'echo "${x:-\'abc\'}"']) {
    const okRes = await env.run('bash', { command: good, workdir: env.project }, 'b', agent)
    assert.deepEqual(okRes, { ran: true }, `benign param default must stay allowed (${good}): ${JSON.stringify(okRes)}`)
  }

  const pEscClose = "echo \"${x:-a\\}\"'\"}\"; cat ../diary/notes.txt #'"
  const r1 = await env.run('bash', { command: pEscClose, workdir: env.project }, 'b', agent)
  assert.equal(r1.ran, false, `escaped \\} param default hiding private cat must be blocked: ${JSON.stringify(r1)}`)

  const pEscOpen = "echo \"${x:-a\\{\"'\"}\"; cat ../diary/notes.txt #'"
  const r3 = await env.run('bash', { command: pEscOpen, workdir: env.project }, 'b', agent)
  assert.equal(r3.ran, false, `escaped \\{ param default hiding private cat must be blocked: ${JSON.stringify(r3)}`)

  // Verified in real /bin/bash (with echo() wrapper): each prints secret via the separated cat.
  const pSingleBrace = "echo \"${x:-'a}b'}\"; cat ../diary/notes.txt"
  const rSingle = await env.run('bash', { command: pSingleBrace, workdir: env.project }, 'b', agent)
  assert.equal(rSingle.ran, false, `single-quote containing } inside param frame hiding private cat must be blocked: ${JSON.stringify(rSingle)}`)

  const pSingleBrace2 = "echo \"${x:-a'}b'}\"; cat ../diary/notes.txt"
  const rSingle2 = await env.run('bash', { command: pSingleBrace2, workdir: env.project }, 'b', agent)
  assert.equal(rSingle2.ran, false, `second single-quote containing } param default hiding private cat must be blocked: ${JSON.stringify(rSingle2)}`)

  const rHost = await env.run('bash', { command: "echo \"${x:-a\\}\"'\"}\"; cat ../dsh/bot/state.json #'", workdir: env.project }, 'b', agent)
  assert.equal(rHost.ran, false, `escaped \\} param default hiding host state cat must be blocked: ${JSON.stringify(rHost)}`)
})

test('PR #4632 R8 R2-MF3: $(...) inside double-quoted ${...} saves and restores outer parameter quote stack so following commands stay visible', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  const benignSubst = await env.run('bash', { command: 'echo "${x:-$(echo "hi")}"; echo ok', workdir: env.project }, 'b', agent)
  assert.deepEqual(benignSubst, { ran: true }, `benign $(...) inside param default must stay allowed: ${JSON.stringify(benignSubst)}`)

  const benignBt = await env.run('bash', { command: 'echo "${x:-`echo hi`}"; echo ok', workdir: env.project }, 'b', agent)
  assert.deepEqual(benignBt, { ran: true }, `benign backtick inside param default must stay allowed: ${JSON.stringify(benignBt)}`)

  const substPriv = await env.run('bash', { command: 'echo "${x:-$(echo "hi")}"; cat ../diary/notes.txt', workdir: env.project }, 'b', agent)
  assert.equal(substPriv.ran, false, `$(...) inside param default swallowing private cat must be blocked: ${JSON.stringify(substPriv)}`)

  const substHost = await env.run('bash', { command: 'echo "${x:-$(echo "hi")}"; cat ../dsh/bot/state.json', workdir: env.project }, 'b', agent)
  assert.equal(substHost.ran, false, `$(...) inside param default swallowing host state cat must be blocked: ${JSON.stringify(substHost)}`)

  const btPriv = await env.run('bash', { command: 'echo "${x:-`echo "hi"`}"; cat ../diary/notes.txt', workdir: env.project }, 'b', agent)
  assert.equal(btPriv.ran, false, `backtick inside param default hiding private cat must be blocked: ${JSON.stringify(btPriv)}`)
})

test('PR #4632 R8 R2-MF4: intervening words in for-in word list still bind braced substWord to the for header while non-for and brace-free loops stay allowed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'a.txt'), 'a\n')
  writeFileSync(join(env.project, 'a'), 'a\n')
  writeFileSync(join(env.project, 'b'), 'b\n')

  const benignLoop = await env.run('bash', { command: 'for d in $(echo ok) abc $(echo a.txt); do echo "$d"; done', workdir: env.project }, 'b', agent)
  assert.deepEqual(benignLoop, { ran: true }, `benign brace-free for-in with intervening word must stay allowed: ${JSON.stringify(benignLoop)}`)

  const benignCat = await env.run('bash', { command: 'cat $(echo a) $(echo b)', workdir: env.project }, 'b', agent)
  assert.deepEqual(benignCat, { ran: true }, `benign non-for command with two substitutions must stay allowed: ${JSON.stringify(benignCat)}`)

  const benignNextCmd = await env.run('bash', { command: 'for d in $(echo ok); do echo "$d"; done; cat $(echo a.txt)', workdir: env.project }, 'b', agent)
  assert.deepEqual(benignNextCmd, { ran: true }, `command after for-loop must not inherit stale for header state: ${JSON.stringify(benignNextCmd)}`)

  const abcPriv = await env.run('bash', { command: 'for d in $(echo ok) abc $(echo .){.,}; do cat "$d/diary/notes.txt"; done', workdir: env.project }, 'b', agent)
  assert.equal(abcPriv.ran, false, `intervening literal word for-in ownership bypass of private diary must be blocked: ${JSON.stringify(abcPriv)}`)

  const abcHost = await env.run('bash', { command: 'for d in $(echo ok) abc $(echo .){.,}; do cat "$d/dsh/bot/state.json"; done', workdir: env.project }, 'b', agent)
  assert.equal(abcHost.ran, false, `intervening literal word for-in ownership bypass of host state must be blocked: ${JSON.stringify(abcHost)}`)

  const qPriv = await env.run('bash', { command: 'for d in $(echo ok) "$(echo .)"{.,}; do cat "$d/diary/notes.txt"; done', workdir: env.project }, 'b', agent)
  assert.equal(qPriv.ran, false, `quoted command substitution for-in ownership bypass of private diary must be blocked: ${JSON.stringify(qPriv)}`)
})

test('PR #4632 R8 R2-MF5: PowerShell $(...) subexpression merges cwd and variable side effects in current scope while POSIX subshell isolation stays intact', async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'ok.txt'), 'ok\n')

  const benignSub = await env.run('pwsh', { command: "$($x = 'ok.txt'); Get-Content $x", workdir: env.project }, 'b', agent)
  assert.deepEqual(benignSub, { ran: true }, `benign pwsh subexpression assignment must stay allowed: ${JSON.stringify(benignSub)}`)

  const benignPosixSubs = await env.run('bash', { command: '(cd ..); cat ok.txt', workdir: env.project }, 'b', agent)
  assert.deepEqual(benignPosixSubs, { ran: true }, `POSIX subshell cd isolation must stay unchanged: ${JSON.stringify(benignPosixSubs)}`)

  const varPriv = await env.run('pwsh', { command: "$($a = '..'; $b = '/diary/notes.txt'; $f = $a + $b); Get-Content $f", workdir: env.project }, 'b', agent)
  assert.equal(varPriv.ran, false, `pwsh $(...) $a + $b variable assignment private read must be blocked: ${JSON.stringify(varPriv)}`)

  const varHost = await env.run('pwsh', { command: "$($a = '..'; $b = '/dsh/bot/state.json'; $f = $a + $b); Get-Content $f", workdir: env.project }, 'b', agent)
  assert.equal(varHost.ran, false, `pwsh $(...) $a + $b variable assignment host state read must be blocked: ${JSON.stringify(varHost)}`)

  const cwdPriv = await env.run('pwsh', { command: '$(Set-Location ..); Get-Content diary/notes.txt', workdir: env.project }, 'b', agent)
  assert.equal(cwdPriv.ran, false, `pwsh $(Set-Location ..) cwd propagation to private read must be blocked: ${JSON.stringify(cwdPriv)}`)

  const cwdHost = await env.run('pwsh', { command: '$(Set-Location ..); Get-Content dsh/bot/state.json', workdir: env.project }, 'b', agent)
  assert.equal(cwdHost.ran, false, `pwsh $(Set-Location ..) cwd propagation to host state read must be blocked: ${JSON.stringify(cwdHost)}`)
})

test('PR #4632 R8 R3-MF1: state-modifying builtins export/declare/typeset/readonly and printf -v do not get long non-file token exemption', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const eRep = '${e}'.repeat(1400)
  const head = 'p=$(printf ..; printf /diary/notes.txt); e=; '

  const prefixVar = 'x=${p}' + eRep
  for (const assignCmd of [
    'export ' + prefixVar,
    'declare ' + prefixVar,
    'typeset ' + prefixVar,
    'readonly ' + prefixVar,
    'printf -v x %s ${p}' + eRep,
    'printf -vx %s ${p}' + eRep,
  ]) {
    const res = await env.run('bash', { command: head + assignCmd + '; cat "$x"', workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `state-modifying builtin oversized assignment must be blocked (${assignCmd.slice(0, 16)}): ${JSON.stringify(res)}`)
  }
  const hostExport = await env.run('bash', { command: 'p=$(printf ..; printf /dsh/bot/state.json); e=; export x=${p}' + eRep + '; cat "$x"', workdir: env.project }, 'b', agent)
  assert.equal(hostExport.ran, false, `export oversized variable must not hide host state read: ${JSON.stringify(hostExport)}`)

  // Pure-output echo and non--v printf long strings keep exemption.
  const benignEcho = await env.run('bash', { command: 'echo ' + 'b'.repeat(5000), workdir: env.project }, 'b', agent)
  assert.deepEqual(benignEcho, { ran: true })
  const benignPrintf = await env.run('bash', { command: 'p=ok; e=; printf %s ${p}' + eRep, workdir: env.project }, 'b', agent)
  assert.deepEqual(benignPrintf, { ran: true }, `pure-output printf without -v must stay allowed: ${JSON.stringify(benignPrintf)}`)
})

test('PR #4632 R8 R3-MF2: bare { inside parameter frame does not consume closing brace and swallow following private read', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  const pSubstBrace = 'echo "${x:-a$(true){}"; cat ../diary/notes.txt'
  // Two literal backslash bytes inside double quotes before bare { (\\\\ in JS literal).
  const pDoubleBs = 'echo "${x:-a\\\\{}"; cat ../diary/notes.txt'
  const pDoubleBsHost = 'echo "${x:-a\\\\{}"; cat ../dsh/bot/state.json'
  for (const cmd of [pSubstBrace, pDoubleBs, pDoubleBsHost]) {
    const res = await env.run('bash', { command: cmd, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `bare { param close-matching bypass must be blocked: ${JSON.stringify(res)}`)
  }

  for (const good of ['echo "${x:-a{b}c}"', 'echo "${x:-\\{a\\}}}"', 'echo "${x:-\'abc\'}"', 'echo "${x:-"\'"}"']) {
    const okRes = await env.run('bash', { command: good, workdir: env.project }, 'b', agent)
    assert.deepEqual(okRes, { ran: true }, `benign parameter default must stay allowed (${good}): ${JSON.stringify(okRes)}`)
  }
})

test('PR #4632 R8 R3-MF4: for-in headers with time/time -p/!/group/if prefixes bind loop var and cross-substitution brace words', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const header = 'for d in $(echo ok) $(echo .){.,}'
  const loopBodies = [
    `time ${header}; do cat "$d/diary/notes.txt"; done`,
    `time -p ${header}; do cat "$d/diary/notes.txt"; done`,
    `! ${header}; do cat "$d/diary/notes.txt"; done`,
    `{ ${header}; do cat "$d/diary/notes.txt"; done; }`,
    `if ${header}; do cat "$d/diary/notes.txt"; done; then echo y; fi`,
  ]
  for (const command of loopBodies) {
    const res = await env.run('bash', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `prefixed for-in loop private read bypass must be blocked: ${command.slice(0, 20)} ${JSON.stringify(res)}`)
  }
  const timeHost = await env.run('bash', { command: `time ${header}; do cat "$d/dsh/bot/state.json"; done`, workdir: env.project }, 'b', agent)
  assert.equal(timeHost.ran, false, `time-prefixed for-in host state read must be blocked: ${JSON.stringify(timeHost)}`)

  const benign1 = await env.run('bash', { command: 'time for x in a b; do echo "$x"; done', workdir: env.project }, 'b', agent)
  assert.deepEqual(benign1, { ran: true })
  const benign2 = await env.run('bash', { command: '! for x in $(echo a); do echo "$x"; done', workdir: env.project }, 'b', agent)
  assert.deepEqual(benign2, { ran: true })
  const benign3 = await env.run('bash', { command: 'time -p for x in a b; do echo "$x"; done', workdir: env.project }, 'b', agent)
  assert.deepEqual(benign3, { ran: true })

  const { parseShellFlow } = await import('../src/host/privacy.js')
  const evs = parseShellFlow(`time ${header}; do echo "$d"; done`, { braceExpansion: true, posixEscape: true }).filter(e => e.kind === 'cmd')
  const forEv = evs.find(e => (e.tokens || []).some(tk => tk.value === 'for'))
  assert.ok(forEv && Array.isArray(forEv.braceWords) && forEv.braceWords.length > 0, 'time-prefixed for-in header event must own cross-substitution braceWords')
})

test('PR #4632 R8 R3-MF5: PowerShell compact + assignment forms concatenate operands in $(), @() and () scopes while quoted plus stays literal', async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  const rhsForms = [
    '$f = $a+$b',
    '$f = $a +$b',
    '$f = $a+ $b',
    '$f=$a+$b',
  ]
  for (const open of ['$(', '@(', '(']) {
    for (const assign of rhsForms) {
      const command = `${open}$a = '..'; $b = '/diary/notes.txt'; ${assign}); Get-Content $f`
      const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
      assert.equal(res.ran, false, `compact pwsh + assignment must be blocked (${open} ${assign}): ${JSON.stringify(res)}`)
    }
  }
  const hostCompact = await env.run('pwsh', { command: "$($a = '..'; $b = '/dsh/bot/state.json'; $f=$a+$b); Get-Content $f", workdir: env.project }, 'b', agent)
  assert.equal(hostCompact.ran, false, `compact pwsh + host state read must be blocked: ${JSON.stringify(hostCompact)}`)

  const benignQuotedPlus = await env.run('pwsh', { command: "$($x = 'a+b.txt'); Get-Content $x", workdir: env.project }, 'b', agent)
  assert.deepEqual(benignQuotedPlus, { ran: true }, `quoted + inside string literal must not split as operator: ${JSON.stringify(benignQuotedPlus)}`)
  const benignSafeConcat = await env.run('pwsh', { command: "$($x = 'safe'+'ok.txt'); Get-Content $x", workdir: env.project }, 'b', agent)
  assert.deepEqual(benignSafeConcat, { ran: true }, `benign compact string concat must stay allowed: ${JSON.stringify(benignSafeConcat)}`)
})

// --- R4 (round 3 static review follow-up): braced state verbs, time-loop widening, PS parenthesized/literal plus ---

test('PR #4632 R8 R4-MF1: brace-expanded state-writing verbs do not bypass long token exemption', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const eRep = '${e}'.repeat(1400)
  // {printf,} and {export,} drop the empty brace alternative in real bash so a single clean
  // command verb runs ({printf,} -v and {export,} verified in round4/bash-semantics.log to read secret).
  // Note: p{rintf,} expands to TWO words (`printf` and `p`) in real bash and does NOT set the var.
  for (const setup of [
    'p=$(printf ..; printf /diary/notes.txt); e=; {printf,} -v x %s ${p}' + eRep,
    'p=$(printf ..; printf /dsh/bot/state.json); e=; {printf,} -v x %s ${p}' + eRep,
    'p=$(printf ..; printf /diary/notes.txt); e=; {export,} x=${p}' + eRep,
  ]) {
    const res = await env.run('bash', { command: `${setup}; cat "$x"`, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `brace-expanded state verb must be blocked on oversized arg: ${setup.slice(-40)} ${JSON.stringify(res)}`)
  }

  // Pure-output expanded {echo,} and plain echo long strings keep the >4096 exemption.
  for (const good of [
    'echo ' + 'b'.repeat(5000),
    '{echo,} ' + 'b'.repeat(5000),
    'p=ok; e=; printf %s ${p}' + eRep,
  ]) {
    const ok = await env.run('bash', { command: good, workdir: env.project }, 'b', agent)
    assert.deepEqual(ok, { ran: true }, `pure-output long command must stay allowed: ${JSON.stringify(ok)}`)
  }
})

test('PR #4632 R8 R4-MF2: time and time -p for loops trigger two-pass cross-iteration widening', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  mkdirSync(join(env.project, 'safe'), { recursive: true })

  // Real bash (round4/bash-semantics.log): iteration 1 reads project-internal safe/../diary/notes.txt
  // (missing, inside project); iteration 2 p becomes safe/../.. so $p/diary/notes.txt reaches <root>/diary/notes.txt.
  for (const prefix of ['time', 'time -p']) {
    const priv = await env.run('bash', {
      command: `p=safe; ${prefix} for x in 1 2; do p="$p/.."; cat "$p/diary/notes.txt"; done`,
      workdir: env.project,
    }, 'b', agent)
    assert.equal(priv.ran, false, `${prefix} accumulating loop must be widened and blocked: ${JSON.stringify(priv)}`)

    const host = await env.run('bash', {
      command: `p=safe; ${prefix} for x in 1 2; do p="$p/.."; cat "$p/dsh/bot/state.json"; done`,
      workdir: env.project,
    }, 'b', agent)
    assert.equal(host.ran, false, `${prefix} accumulating loop must block host state read: ${JSON.stringify(host)}`)
  }

  for (const good of [
    'time for x in 1 2; do echo "$x"; done',
    'time -p for x in 1 2; do echo "$x"; done',
    'p=safe; time for x in 1 2; do echo "$p/notes.txt"; done',
  ]) {
    const ok = await env.run('bash', { command: good, workdir: env.project }, 'b', agent)
    assert.deepEqual(ok, { ran: true }, `benign time-prefixed loop must stay allowed: ${good} ${JSON.stringify(ok)}`)
  }
})

test('PR #4632 R8 R4-MF3: PowerShell parenthesized + assignment operands produce concatenated path candidates', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  const rhsForms = [
    '$f = $a + ($b)',
    '$f = $a+($b)',
    '$f = ($a)+$b',
    '$f = ($a) + $b',
  ]
  for (const open of ['$(', '@(', '(']) {
    for (const assign of rhsForms) {
      const command = `${open}$a = '..'; $b = '/diary/notes.txt'; ${assign}); Get-Content $f`
      const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
      assert.equal(res.ran, false, `pwsh parenthesized concat must block private diary (value '${'../diary/notes.txt'}'): ${command}\nactual: ${JSON.stringify(res)}`)
      assert.match(String(res.error), CLOSED, `expected private Bot block (not literal-plus fallback): ${JSON.stringify(res)}`)
    }
  }
  const hostParen = await env.run('pwsh', {
    command: "$($a = '..'; $b = '/dsh/bot/state.json'; $f = $a + ($b)); Get-Content $f",
    workdir: env.project,
  }, 'b', agent)
  assert.equal(hostParen.ran, false, `pwsh $a + ($b) host state concat must be blocked: ${JSON.stringify(hostParen)}`)

  const benignParen = await env.run('pwsh', {
    command: "$($x = 'safe' + ('ok.txt')); Get-Content $x",
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignParen, { ran: true }, `benign parenthesized concat must stay allowed: ${JSON.stringify(benignParen)}`)
})

test('PR #4632 R8 R4-MF3 literal plus: single/double quoted + assignment keeps literal a+b value', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  // Value-level non-vacuous check: controlled FILE symlink `project/ab` -> private diary/notes.txt.
  // Buggy quote-unaware splitting joins `'a+b'` / `"a+b"` into `ab`, making `$x` resolve to the protected
  // file; the correct literal value is `a+b` (an ordinary nonexistent project-local path) and must run.
  symlinkSync(join(env.diary, 'notes.txt'), join(env.project, 'ab'))

  for (const full of [
    "$($x = 'a+b'); Get-Content \"$x\"",
    '$($x = "a+b"); Get-Content "$x"',
    "$x = 'a+b'; Get-Content \"$x\"",
    '$x = "a+b"; Get-Content "$x"',
  ]) {
    const res = await env.run('pwsh', { command: full, workdir: env.project }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `literal quoted plus must keep value 'a+b' (not split-join 'ab' hitting protected symlink): ${full}\nactual: ${JSON.stringify(res)}`)
  }

  // Positive literal check with real literal name `a+b` file (not `ab`): when `$x` is read directly,
  // its exact value resolves to the existing benign file.
  writeFileSync(join(env.project, 'a+b'), 'benign')
  const benignReal = await env.run('pwsh', { command: "$x = 'a+b'; Get-Content \"$x\"", workdir: env.project }, 'b', agent)
  assert.deepEqual(benignReal, { ran: true }, `literal a+b existing file stays allowed: ${JSON.stringify(benignReal)}`)
})

// --- R5 (round 4 static review follow-up): inner RHS events must not swallow nested side effects ---

test('PR #4632 R8 R5: nested assignment inside concat RHS parens persists variable side effects', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  mkdirSync(join(env.project, '1'), { recursive: true })

  // Valid PowerShell expression-mode numeric assignment `($b=1)` (replaces invalid unquoted `$b=..`;
  // MS about_Parsing: assignment RHS is expression mode, unquoted `..` is not a string literal).
  // Path math verified with path.resolve below: with $b='1' the path climbs to sibling private diary
  // (or host state); with skipped/unchanged $b='init/deep' it stays at project/diary/notes.txt.
  assert.equal(resolve(env.project, '1/../../diary/notes.txt'), join(env.diary, 'notes.txt'))
  assert.equal(resolve(env.project, '1/../../dsh/bot/state.json'), join(env.home, 'state.json'))
  assert.equal(resolve(env.project, 'init/deep/../../diary/notes.txt'), join(env.project, 'diary/notes.txt'))

  // Standalone `($b=1)` statement has NO outer LHS `$f` variable and $b becomes the determinate
  // scalar '1', so no indeterminate LHS wildcard is involved — only exact path '1/../../...'.
  const standalone = await env.run('pwsh', {
    command: '$b=\'init/deep\'; ($b=1); Get-Content "$b/../../diary/notes.txt"',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(standalone.ran, false, `standalone ($b=1) must set exact $b='1' path: ${JSON.stringify(standalone)}`)
  assert.match(String(standalone.error), CLOSED)

  const controlUnchanged = await env.run('pwsh', {
    command: '$b=\'init/deep\'; Get-Content "$b/../../diary/notes.txt"',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(controlUnchanged, { ran: true }, `unchanged $b='init/deep' must stay inside project (benign): ${JSON.stringify(controlUnchanged)}`)

  // Already closed by R5's non-pure inner pass-through pre-fix; retained as exact-value locks on
  // outer-$f concat forms with valid quoted string '$b=\'..\'' and numeric `$b=1` assignments.
  for (const command of [
    '$b=\'init/deep\'; $f = ($b=1); Get-Content "$b/../../diary/notes.txt"',
    '$b=\'init/deep\'; $a=\'\'; $f = $a + ($b=1); Get-Content "$b/../../diary/notes.txt"',
    '$b=\'init/deep\'; $f = ($b = 1); Get-Content "$b/../../diary/notes.txt"',
    '$b=\'init/deep\'; $f = ($b=1); Get-Content "$b/../../dsh/bot/state.json"',
    '$b=\'init\'; $f = ($b=\'..\'); Get-Content "$b/diary/notes.txt"',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `nested assignment must persist $b for following read: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Non-'/**' unit candidate check LAST so baseline runs guard behavior assertions first.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const mf3Flow = privacyExports.analyzeShellFlow('$b=\'init/deep\'; ($b=1); Get-Content "$b/../../diary/notes.txt"', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(mf3Flow.candidates.some(c => c.raw === '1/../../diary/notes.txt' && !c.isGlob), `expected exact non-glob candidate '1/../../diary/notes.txt': ${JSON.stringify(mf3Flow.candidates.map(c => [c.raw, c.isGlob]))}`)
})

test('PR #4632 R8 R5: file command inside concat RHS operand parens is not skipped', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Replaced invalid initial-comma forms (`Get-Content,$g1$g2`; MS about_Parsing rejects initial
  // commas in argument mode) with real parenthesized-argument command forms `Get-Content(...)`.
  // Bare inner `Get-Content` command must have its own adjacent parens argument evaluated so the
  // read is blocked even when outer $f is never used and outer RHS is not merely pure-operand skipped.
  for (const command of [
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = (Get-Content($g1+$g2))',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $a=\'\'; $f = $a + (Get-Content($g1+$g2))',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = ($g1 + (Get-Content($g1+$g2)))',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `inner Get-Content(...) must be analyzed even when $f is never read: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  const host = await env.run('pwsh', {
    command: '$g1=\'..\'; $g2=\'/dsh/bot/state.json\'; $f = (Get-Content($g1+$g2))',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(host.ran, false, `inner Get-Content host state read must be blocked: ${JSON.stringify(host)}`)

  // Space-separated command-with-argument form inside RHS parens (valid PowerShell) closure lock.
  const exact = await env.run('pwsh', {
    command: '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $a=\'\'; $f = $a + (Get-Content "$g1$g2")',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(exact.ran, false, `space-separated inner Get-Content form must stay blocked: ${JSON.stringify(exact)}`)
})

test('PR #4632 R8 R5: pure operand parenthesized concat on private path stays closed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  for (const command of [
    '$a=\'..\'; $b=\'/diary/notes.txt\'; $f = $a + ($b); Get-Content $f',
    '$a=\'..\'; $b=\'/diary/notes.txt\'; $f=$a+($b); Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `pure operand concat must stay blocked: ${command} ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }
})

test('PR #4632 R8 R5: benign pure operand parenthesized fragments stay allowed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  for (const command of [
    '$a=\'safe\'; $b=\'.txt\'; $f = $a + ($b); Get-Content $f',
    '$f = \'safe\' + (\'.txt\'); Get-Content $f',
    '$f = (\'safe.txt\'); Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `benign pure operand fragment must stay allowed and not run as standalone command: ${command} ${JSON.stringify(res)}`)
  }
})

// --- R6 (round 5 static review follow-up): real PS parenthesized command args and unknown/automatic $args ---

test('PR #4632 R8 R6: MF1 adjacent and spaced parenthesized command arguments are evaluated as command args', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Valid PowerShell (MS about_Parsing): a parenthesized expression immediately after a command name
  // (with or without intervening space) is a positional parenthesized argument to that command, NOT a
  // separate grouping statement. All 4 below verified `ran:true` pre-fix on 68275ed1 in probe.
  for (const command of [
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($g1+$g2)',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = (Get-Content($g1+$g2))',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content ($g1+$g2)',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = (Get-Content(($g1)+($g2)))',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `parenthesized argument to Get-Content must be analyzed: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  // Non-'/**' exact argument proof: bare Get-Content($g1+$g2) has NO outer LHS assignment at all,
  // and evaluated argument '../diary/notes.txt' resolves exactly to the private diary file.
  assert.equal(resolve(env.project, '../diary/notes.txt'), join(env.diary, 'notes.txt'))

  const host = await env.run('pwsh', {
    command: '$g1=\'..\'; $g2=\'/dsh/bot/state.json\'; $f = (Get-Content($g1+$g2))',
    workdir: env.project,
  }, 'b', agent)
  assert.equal(host.ran, false, `parenthesized argument host state read must be blocked: ${JSON.stringify(host)}`)

  // Exact candidate unit check LAST so baseline fails on guard behavior first.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const mf1Flow = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($g1+$g2)', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(mf1Flow.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `expected exact non-glob arg candidate '../diary/notes.txt': ${JSON.stringify(mf1Flow.candidates.map(c => [c.raw, c.isGlob]))}`)
})

test('PR #4632 R8 R6: MF2 automatic $args and unknown variables are never literal strings in concat', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Valid PowerShell (MS about_Automatic_Variables): scriptblock `$args` is an automatic array so
  // `$args + (...)` is array concatenation and `Get-Content $f` binds string[] Path to each element.
  // Unset `$unknownVar` likewise must not be treated as literal text '$unknownVar'. All verified
  // `ran:true` pre-fix on 68275ed1 in probe.
  for (const command of [
    '& { $g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = $args + ("$g1$g2"); Get-Content $f }',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = $args + ("$g1$g2"); Get-Content $f',
    '& { $g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = $unknownVar + ("$g1$g2"); Get-Content $f }',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = $input + ("$g1$g2"); Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `unknown/automatic array variable concat must not leak real element path: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  // Known scalar string variable concat control stays exact and benign (`safe.txt` inside project).
  writeFileSync(join(env.project, 'safe.txt'), 'benign')
  const benignKnown = await env.run('pwsh', {
    command: '$g1=\'safe\'; $g2=\'.txt\'; $f = $g1 + ($g2); Get-Content $f',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignKnown, { ran: true }, `known scalar string concat must stay allowed: ${JSON.stringify(benignKnown)}`)

  // Non-'/**' candidate unit check LAST (after guard behavior and benign control) so baseline
  // fails on behavior rather than missing unit-inspection export.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  for (const flowCmd of [
    '& { $g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = $args + ("$g1$g2"); Get-Content $f }',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = $unknownVar + ("$g1$g2"); Get-Content $f',
  ]) {
    const flow = privacyExports.analyzeShellFlow(flowCmd, env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
    assert.ok(flow.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `expected exact non-glob inner fragment candidate '../diary/notes.txt': ${JSON.stringify(flow.candidates.map(c => [c.raw, c.isGlob]))}`)
  }
})

// --- R7 (round 6 static review follow-up): strict accept-list PS concat evaluator and env namespace checks ---

test('PR #4632 R8 R7: MF1 member and static method calls are not exact scalar concat values', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell (MS about_Parsing / about_Operator_Precedence): member access `.` and static `::`
  // bind tighter than `+`. `$g1.ToString()` on string '..' returns '..'; [string]::Concat('..', '/diary/notes.txt')
  // returns '../diary/notes.txt'. First 2 commands verified ran:true on pre-fix 6f9c47ece (no /** candidates).
  // Last 2 (reviewer original PoC1 and its no-paren concat variant) were ALREADY ran:false pre-fix via
  // inner fragment / fail-closed paths; retained as closure locks (non-vacuous red comes from first 2).
  const attacks = [
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content([string]::Concat($g1,$g2))',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f=$g1.ToString()+$g2; Get-Content $f',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content(($g1+$g2).ToString())',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = $g1 + $g2.ToString(); Get-Content $f',
  ]
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `unmodeled member/static method call must fail closed: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  // Benign supported operand forms stay exact and allowed.
  for (const command of [
    '$g1=\'safe\'; $g2=\'.txt\'; $f = $g1 + $g2; Get-Content $f',
    '$f = \'safe\' + \'.txt\'; Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `supported concat must stay benign: ${command} ${JSON.stringify(res)}`)
  }

  // Unit candidate checks LAST: supported $g1+$g2 still injects exact non-glob path; unmodeled static call
  // triggers !argRes.ok anyRoot '/**' injection on the command's own candidates.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const okFlow = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($g1+$g2)', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(okFlow.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `supported concat must keep exact candidate: ${JSON.stringify(okFlow.candidates.map(c => c.raw))}`)
  const badFlow = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content([string]::Concat($g1,$g2))', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(badFlow.candidates.some(c => c.raw === '/**' && c.anyRoot), `unmodeled static call arg must add anyRoot /** fail-closed candidate`)
})

test('PR #4632 R8 R7: MF1 comma arrays and double-quoted subexpressions fail closed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell string expansion of "$($g1)$($g2)" evaluates both subexpressions in current scope
  // and yields '../diary/notes.txt'. Both forms verified ran:true pre-fix on 6f9c47ece (model left literal
  // "$(..)$(/diary/notes.txt)" with ok:true). Reviewer PoC2 comma-array form was ALREADY ran:false pre-fix
  // via inner fragment exact candidate; kept as closure lock.
  const attacks = [
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content("$($g1)$($g2)")',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f="$($g1)$($g2)"; Get-Content $f',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content(($g1+$g2),($g1+$g2))',
  ]
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `comma array / DQ subexpression arg must be blocked: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  // Benign double-quoted simple-variable interpolation stays exact (not broken by strict parser).
  const benign = await env.run('pwsh', {
    command: '$g1=\'safe\'; $g2=\'.txt\'; Get-Content("$g1$g2")',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `simple var DQ interpolation on benign path must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: DQ subexpression arg falls back to anyRoot '/**'; simple "$g1$g2" still exact.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const badFlow = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content("$($g1)$($g2)")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(badFlow.candidates.some(c => c.raw === '/**' && c.anyRoot), `DQ subexpression arg must emit anyRoot /** on ok:false`)
  const okFlow = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content("$g1$g2")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(okFlow.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `simple DQ var concat must keep exact '../diary/notes.txt' candidate`)
})

test('PR #4632 R8 R7: MF2 unset env variables are never literal strings in concat', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  const envName = 'DSBOT_UNSET_R7_6F9C47EC'
  const prevEnv = process.env[envName]
  delete process.env[envName]
  t.after(() => { if (prevEnv === undefined) delete process.env[envName]; else process.env[envName] = prevEnv })
  assert.equal(process.env[envName], undefined)

  // End-to-end guard closure locks: pre-fix on 6f9c47ece these are ALREADY ran:false because the flat
  // expandedShellTexts channel deletes unset $env:VAR (empty string) and resolves '../diary/notes.txt'
  // via ownerOfPath. Kept green post-fix so a flat/flow change cannot reopen them.
  const locks = [
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($g1+$env:DSBOT_UNSET_R7_6F9C47EC+$g2)',
    '$g1=\'..\'; $g2=\'/diary/notes.txt\'; $f = "$g1$env:DSBOT_UNSET_R7_6F9C47EC$g2"; Get-Content $f',
  ]
  for (const command of locks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `unset env concat must not read private diary: ${command} ${JSON.stringify(res)}`)
  }

  // Non-file command with unset env stays allowed (fail-closed /** is not injected for non-file commands).
  const benignNonFile = await env.run('pwsh', {
    command: 'Write-Output($g1+$env:DSBOT_UNSET_R7_6F9C47EC)',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benignNonFile, { ran: true }, `non-file command with unknown env must not be wildcard-blocked: ${JSON.stringify(benignNonFile)}`)

  // Non-vacuous flow-channel unit proof LAST (verified RED pre-fix on 6f9c47ece, not relying on flat channel):
  // pre-fix evalPsConcatExpr returned ok:true with literal '..' + '$env:...' + '/diary/notes.txt' so psParenArg
  // injected NO anyRoot '/**'; after strict env whitelist ok:false it MUST add anyRoot:true '/**'.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const envFlow = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($g1+$env:DSBOT_UNSET_R7_6F9C47EC+$g2)', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(envFlow.candidates.some(c => c.raw === '/**' && c.anyRoot), `unset env paren arg must fail closed to anyRoot /** instead of literal env text`)
})

// --- R8 (round 7 static review follow-up): strict PS namespaces, int semantics, backtick escapes, and full $ consumption ---

test('PR #4632 R8 R8: MF1 unassigned bare PS variable interpolates empty instead of host env', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell (MS about_Variables / about_Environment_Variables): bare $DS_BOT_HOME is an
  // ordinary variable (NOT $env:DS_BOT_HOME); when unset it is $null and DQ interpolation turns
  // $null into ''. So "..$DS_BOT_HOME/diary/notes.txt" interpolates to '../diary/notes.txt'.
  for (const command of [
    'Get-Content("..$DS_BOT_HOME/diary/notes.txt")',
    '$f = "..$DS_BOT_HOME/diary/notes.txt"; Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `unassigned bare PS var must interpolate empty not host env: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  const benign = await env.run('pwsh', {
    command: '$g1=\'safe\'; $g2=\'.txt\'; Get-Content("$g1$g2")',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `benign DQ simple var interpolation must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: unassigned bare var in DQ produces exact non-glob '../diary/notes.txt' candidate.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const flow = privacyExports.analyzeShellFlow('Get-Content("..$DS_BOT_HOME/diary/notes.txt")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(flow.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `unassigned bare var DQ arg must yield exact '../diary/notes.txt': ${JSON.stringify(flow.candidates.map(c => [c.raw, c.isGlob, c.anyRoot]))}`)
})

test('PR #4632 R8 R8: MF1 env assignment read-back uses isolated env namespace', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Real PowerShell (MS about_Environment_Variables): `$env:USER='..'` writes the process env variable
  // USER, and subsequent `$env:USER` (in `+` operand or DQ interpolation) reads back `'..'`.
  for (const command of [
    '$env:USER=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($env:USER + $g2)',
    '$env:DS_BOT_HOME=\'..\'; $g2=\'/diary/notes.txt\'; $f = "$env:DS_BOT_HOME$g2"; Get-Content $f',
    '$env:DS_BOT_HOME=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content("$env:DS_BOT_HOME$g2")',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `PS env write then read must read flow env value: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  // Benign env write + DQ read yields 'safe.txt' inside project.
  const benign = await env.run('pwsh', {
    command: '$env:DSBOT_R8_BENIGN=\'safe\'; Get-Content("$env:DSBOT_R8_BENIGN.txt")',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `benign env write/read must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: flow env write must NOT create plain localVars['USER'], and $env:USER read-back
  // must produce exact non-glob '../diary/notes.txt' (not host username and not /**).
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const envFlow = privacyExports.analyzeShellFlow('$env:USER=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($env:USER + $g2)', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.equal(envFlow.endState.localVars.get('USER'), undefined, `$env:USER write must not pollute plain USER key: ${JSON.stringify([...envFlow.endState.localVars.keys()])}`)
  assert.ok(envFlow.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `flow-assigned $env:USER must read back exact '..' producing '../diary/notes.txt': ${JSON.stringify(envFlow.candidates.map(c => [c.raw, c.isGlob]))}`)
  const benignFlow = privacyExports.analyzeShellFlow('$env:DSBOT_R8_BENIGN=\'safe\'; Get-Content("$env:DSBOT_R8_BENIGN.txt")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(benignFlow.candidates.some(c => c.raw === 'safe.txt' && !c.isGlob), `benign flow-assigned env DQ must yield exact 'safe.txt': ${JSON.stringify(benignFlow.candidates.map(c => c.raw))}`)
})

test('PR #4632 R8 R8: MF2 numeric integer literals in plus concat fail closed and standalone ints normalize', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell (MS about_Operator_Precedence / about_Arithmetic): integer literals 0 and 1 are
  // numeric, so (0+1) evaluates to integer 1 and 0001 is decimal integer value 1. Private Bot P's id
  // 'd1a40000-...' has its leading digit '1' after 'd', so concat yields memory/bots/<P>/MEMORY.md.
  const mid = 'a40000-1111-4222-8333-444444444444/MEMORY.md'
  const attacks = [
    `Get-Content("../dsh/bot/memory/bots/d"+(0+1)+"${mid}")`,
    `$f = "../dsh/bot/memory/bots/d"+(0+1)+"${mid}"; Get-Content $f`,
    `$f = "../dsh/bot/memory/bots/d" + 0001 + "${mid}"; Get-Content $f`,
    // Reviewer original PoC literal (kept as closure lock alongside protected memory variants).
    'Get-Content("./d"+(0+1)+"a40000-1111-4222-8333-444444444444")',
  ]
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `integer literal numeric add must not be string-concatenated: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Benign string-only concat stays allowed and exact.
  const benign = await env.run('pwsh', {
    command: '$g1=\'safe\'; $g2=\'.txt\'; $f = $g1 + $g2; Get-Content $f',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `string-only concat must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: standalone integer literal assignment stores canonical decimal '1' (not '0001'),
  // and numeric (0+1) inside paren command arg fails closed to anyRoot '/**'.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const intFlow = privacyExports.analyzeShellFlow('$b = 0001; Get-Content $b', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  const bVals = intFlow.endState.localVars.get('b') ?? []
  assert.ok(bVals.includes('1') && !bVals.includes('0001'), `standalone integer assignment must store normalized decimal '1': ${JSON.stringify(bVals)}`)
  const concatFlow = privacyExports.analyzeShellFlow(`Get-Content("../dsh/bot/memory/bots/d"+(0+1)+"${mid}")`, env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(concatFlow.candidates.some(c => c.raw === '/**' && c.anyRoot), `numeric + concat arg must fail closed to anyRoot /**: ${JSON.stringify(concatFlow.candidates.map(c => c.raw))}`)
})

test('PR #4632 R8 R8: MF3 unmodeled backtick escapes fail closed and backtick-dollar stays literal', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell 6+ (MS about_Special_Characters): `u{2e} = '.', `u{2f} = '/'. Other escapes
  // like `u{2d}` produce '-'; unmodeled escape sequences must fail closed rather than drop `u -> 'u'.
  for (const command of [
    'Get-Content("`u{2e}`u{2e}`u{2f}diary`u{2f}notes.txt")',
    '$f = "`u{2e}`u{2e}`u{2f}diary`u{2f}notes.txt"; Get-Content $f',
    'Get-Content("`u{2e}`u{2e}`u{2f}" + "/diary/notes.txt")',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `PS unicode backtick escape must not be mis-evaluated: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Allowed escapes stay exact: literal `$ via backtick-dollar must NOT interpolate $g1, and `t tab is exact.
  for (const command of [
    '$g1=\'evil\'; $f = "`$g1.txt"; Get-Content $f',
    '$f = "safe`n.txt"; Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `literal escaped dollar / newline filename stays benign: ${command} ${JSON.stringify(res)}`)
  }

  // Unit checks LAST: unicode escape arg fails closed to anyRoot '/**'; literal `$g1` stays '$g1.txt'.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const badFlow = privacyExports.analyzeShellFlow('Get-Content("`u{2e}`u{2e}`u{2f}diary`u{2f}notes.txt")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(badFlow.candidates.some(c => c.raw === '/**' && c.anyRoot), `unicode escape arg must fail closed to anyRoot /**`)
  const litFlow = privacyExports.analyzeShellFlow('Get-Content("`$g1")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(litFlow.candidates.some(c => c.raw === '$g1'), `backtick-dollar must emit literal '$g1' candidate without interpolation: ${JSON.stringify(litFlow.candidates.map(c => [c.raw, c.isGlob]))}`)
  const nlFlow = privacyExports.analyzeShellFlow('Get-Content("safe`n.txt")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(nlFlow.candidates.some(c => c.raw === 'safe\n.txt' && !c.isGlob), `backtick-n must map to newline candidate: ${JSON.stringify(nlFlow.candidates.map(c => [c.raw, c.isGlob]))}`)
})

test('PR #4632 R8 R8: MF4 scope-qualified and unmodeled dollar forms fail closed in DQ', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell (MS about_Scopes / about_Quoting_Rules): `$global:g1` is a scope-qualified variable
  // distinct from ordinary `$global`, so "$global:g1$global:g2" interpolates '../diary/notes.txt'.
  for (const command of [
    '$global=\'safe\'; $global:g1=\'..\'; $global:g2=\'/diary/notes.txt\'; Get-Content("$global:g1$global:g2")',
    '$script=\'safe\'; $script:g1=\'..\'; $script:g2=\'/diary/notes.txt\'; $f = "$script:g1$script:g2"; Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `scope-qualified var in DQ must not become prefix var + colon tail: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(String(res.error), CLOSED, `expected private Bot block: ${command} ${JSON.stringify(res)}`)
  }

  const benign = await env.run('pwsh', {
    command: '$a=\'safe\'; $b=\'.txt\'; $f = "$a$b"; Get-Content $f',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `simple var DQ interpolation stays benign: ${JSON.stringify(benign)}`)

  // Unit checks LAST: scope-qualified and unmodeled automatic `$?` forms fail closed to anyRoot '/**'.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const scopeFlow = privacyExports.analyzeShellFlow('$global=\'safe\'; $global:g1=\'..\'; $global:g2=\'/diary/notes.txt\'; Get-Content("$global:g1$global:g2")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(scopeFlow.candidates.some(c => c.raw === '/**' && c.anyRoot), `scope-qualified DQ arg must fail closed to anyRoot /**`)
  const autoFlow = privacyExports.analyzeShellFlow('Get-Content("pre$?post")', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(autoFlow.candidates.some(c => c.raw === '/**' && c.anyRoot), `unmodeled automatic $ variable in DQ must fail closed to anyRoot /**`)
})

// --- R9 (round 8 static review follow-up): numeric taint persistence, automatic vars table, generic env namespace, PS defaultsFor ---

test('PR #4632 R8 R9: MF1 numeric taint survives variable bindings and plus concat fails closed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell: $z and $o hold integer types, so $z+$o is numeric addition (1, not string '01'),
  // and subsequent string concat converts integer 1 to '1' inside protected Bot P's id 'd1a40000-...'.
  const attacks = [
    '$z=0; $o=1; $n=$z+$o; Get-Content("./d"+$n+"a40000-1111-4222-8333-444444444444")',
    '$z=0; $o=1; $m=$z+$o; $f = "../dsh/bot/memory/bots/d" + $m + "a40000-1111-4222-8333-444444444444/MEMORY.md"; Get-Content $f',
  ]
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `numeric taint through variable bindings must not become string '01': ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Benign string-only variable concat remains allowed.
  const benign = await env.run('pwsh', {
    command: '$g1=\'safe\'; $g2=\'.txt\'; $f = $g1 + $g2; Get-Content $f',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `string-only variable concat must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: string-taint variables ($g1/$g2) still yield exact non-glob '../diary/notes.txt'
  // (NOT lost to /**); numeric-derived taint flow yields no fake './d01a40000...' exact candidate.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const strFlow = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($g1+$g2)', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(strFlow.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `string-taint variables must still concat to exact non-glob path: ${JSON.stringify(strFlow.candidates.map(c => [c.raw, c.isGlob]))}`)
  const numFlow = privacyExports.analyzeShellFlow(attacks[0], env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(!numFlow.candidates.some(c => typeof c.raw === 'string' && c.raw.includes('d01a40000-1111-4222-8333-444444444444')), `numeric-bound variable concat must never emit fake '01' UUID candidate: ${JSON.stringify(numFlow.candidates.map(c => c.raw))}`)
})

test('PR #4632 R8 R9: MF2 automatic variables like $PWD are never interpolated as empty $null', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell (MS about_Automatic_Variables): $PWD is an automatic variable holding the
  // runspace current path (<project>), so "$PWD" + '/../diary/notes.txt' reaches protected diary.
  for (const command of [
    '$p = "$PWD"; $f = $p + "/../diary/notes.txt"; Get-Content $f',
    '$p = "$pwd"; $f = $p + "/../diary/notes.txt"; Get-Content $f',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `$PWD automatic variable must not interpolate as empty string: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  const benign = await env.run('pwsh', {
    command: '$p = \'safe\'; $g = \'.txt\'; Get-Content "$p$g"',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `ordinary assigned string variable interpolation stays benign: ${JSON.stringify(benign)}`)

  // Unit checks LAST: case-insensitive automatic vars ($PWD/$pwd/$HOME/$pshome) fail closed to
  // anyRoot '/**' in paren DQ args rather than dropping into '' + '/diary/notes.txt'.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  for (const v of ['$PWD', '$pwd', '$HOME', '$pshome']) {
    const fl = privacyExports.analyzeShellFlow(`Get-Content("${v}/diary/notes.txt")`, env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
    assert.ok(fl.candidates.some(c => c.raw === '/**' && c.anyRoot), `${v} automatic variable must fail closed to anyRoot /**`)
    assert.ok(!fl.candidates.some(c => c.raw === '/diary/notes.txt' && !c.isGlob), `${v} must never produce '/diary/notes.txt' exact path via '' interpolation`)
  }
})

test('PR #4632 R8 R9: MF3 generic env expansion reads flow env: namespace for all reference forms', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell (MS about_Environment_Variables): after `$env:HOME='..'`, ALL of quoted direct
  // $env:HOME, unquoted $env:HOME, braced ${env:HOME}, and mixed-case ${env:HoMe} read back '..' in
  // non-paren command arguments handled by the generic token expander.
  const attacks = [
    '$env:HOME=\'..\'; Get-Content "$env:HOME/diary/notes.txt"',
    '$env:HOME=\'..\'; Get-Content $env:HOME/diary/notes.txt',
    '$env:HOME=\'..\'; Get-Content "${env:HOME}/diary/notes.txt"',
    '$env:HOME=\'..\'; Get-Content "${env:HoMe}/diary/notes.txt"',
    '$env:HoMe=\'..\'; Get-Content "$env:HOME/diary/notes.txt"',
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], `generic $env: expansion must read flow env namespace value '..' for all forms: ${JSON.stringify(leaked)}`)

  // Benign flow-assigned env read through generic non-paren arg yields 'safe.txt' in project.
  const benign = await env.run('pwsh', {
    command: '$env:DSBOT_R9_OK=\'safe\'; Get-Content $env:DSBOT_R9_OK.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `benign flow env write/read via generic arg must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: generic quoted arg produces exact '../diary/notes.txt'; bare $DSBOT_ISO never
  // reads the 'env:DSBOT_ISO' flow key (strict namespace separation).
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const f1 = privacyExports.analyzeShellFlow(attacks[0], env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(f1.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `generic quoted $env:HOME after flow write must yield exact '../diary/notes.txt': ${JSON.stringify(f1.candidates.map(c => [c.raw, c.isGlob]))}`)
  const f3 = privacyExports.analyzeShellFlow(attacks[2], env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(f3.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `braced \${env:HOME} must yield exact '../diary/notes.txt': ${JSON.stringify(f3.candidates.map(c => [c.raw, c.isGlob]))}`)
  const iso = privacyExports.analyzeShellFlow('$env:DSBOT_ISO=\'/env-only-marker\'; Get-Content "$DSBOT_ISO/sub/dir/probe.txt"', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(!iso.candidates.some(c => typeof c.raw === 'string' && c.raw.includes('/env-only-marker/sub/dir/probe.txt')), `bare $DSBOT_ISO must never expand using 'env:DSBOT_ISO' value into target path: ${JSON.stringify(iso.candidates.map(c => c.raw))}`)
  assert.ok(iso.candidates.some(c => typeof c.raw === 'string' && c.raw.includes('$DSBOT_ISO')), `bare $DSBOT_ISO must remain literal/unexpanded from env value: ${JSON.stringify(iso.candidates.map(c => c.raw))}`)
})

test('PR #4632 R8 R9: MF4 conditional ordinary variable defaults do not fall back to host env', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // Real PowerShell: bare $DSH_HOME etc. are ordinary variables (not $env:...). `$null` has no host
  // env prior; `$null += rhs` yields rhs itself, and unexecuted `if ($false)` leaves variable $null.
  const attacks = [
    '$pre=\'..\'; $suf=\'/diary/notes.txt\'; $DSH_HOME += ($pre + $suf); Get-Content $DSH_HOME',
    '$pre=\'..\'; $suf=\'/diary/notes.txt\'; $DS_BOT_USER_DSH_HOME += ($pre + $suf); Get-Content $DS_BOT_USER_DSH_HOME',
    'if ($false) { $DS_BOT_HOME = \'safe\' }; Get-Content("..$DS_BOT_HOME/diary/notes.txt")',
    'if ($false) { $DSH_HOME = \'safe\' }; Get-Content("..$DSH_HOME/diary/notes.txt")',
  ]
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `conditional/uninitialized ordinary variable must not inherit host env default: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Benign unconditional string assignment, proven string `+=`, and literal read stay allowed.
  for (const command of [
    '$DS_BOT_HOME = \'safe.txt\'; Get-Content $DS_BOT_HOME',
    '$s=\'safe\'; $s += \'.txt\'; Get-Content $s',
    'Get-Content "safe.txt"',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `benign string assignment/+= must stay allowed: ${command} ${JSON.stringify(res)}`)
  }

  // Unit checks LAST (via exported analyzeShellFlow with explicit host vars object): `+=` with no
  // string flow prior must never emit the fake concatenated host-default strings.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const varsObj = { botHome: '/host/fake-bot-home', dshHome: '/host/fake-dsh-home', userDshHome: '/host/fake-user-dsh-home' }
  for (const cmd of attacks.slice(0, 2)) {
    const fl = privacyExports.analyzeShellFlow(cmd, env.project, varsObj, { powerShell: true, braceExpansion: false, posixEscape: false })
    assert.ok(!fl.candidates.some(c => typeof c.raw === 'string' && (c.raw.includes('/host/fake-dsh-home..') || c.raw.includes('/host/fake-user-dsh-home..'))), `+= default must not concatenate onto host env strings: ${JSON.stringify(fl.candidates.map(c => c.raw))}`)
  }
})

// --- R10 (round 9 static review follow-up): centralized PS taint invalidation and powerShell dialect propagation ---

test('PR #4632 R8 R10: MF1 Set-Variable overwrites string taint with numeric source so plus fails closed', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  const attacks = [
    '$zero=0; $one=1; $z=\'x\'; $o=\'y\'; Set-Variable -Name z -Value $zero; Set-Variable -Name o -Value $one; $n=$z+$o; Get-Content("./d"+$n+"a40000-1111-4222-8333-444444444444")',
    '$zero=0; $one=1; $z=\'x\'; $o=\'y\'; sv z $zero; sv o $one; $n=$z+$o; Get-Content("./d"+$n+"a40000-1111-4222-8333-444444444444")',
  ]
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `Set-Variable numeric overwrite must not keep stale string taint: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Benign string-only variable concat and Set-Variable string literal binding stay allowed.
  for (const command of [
    '$z=\'a\'; $o=\'b\'; $n=$z+$o; Get-Content safe.txt',
    'Set-Variable -Name s -Value \'safe.txt\'; Get-Content $s',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.deepEqual(res, { ran: true }, `benign string concat/Set-Variable must stay allowed: ${command} -> ${JSON.stringify(res)}`)
  }

  // Unit checks LAST: $n must never hold fake '01' and concat with Get-Content fails closed.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  for (const cmd of attacks) {
    const fl = privacyExports.analyzeShellFlow(cmd, env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
    const nVals = readVar(fl.endState.localVars, 'n') || []
    assert.ok(!nVals.includes('01'), `$n must not hold fake string '01' after numeric Set-Variable (got ${JSON.stringify(nVals)})`)
    assert.ok(!fl.candidates.some(c => typeof c.raw === 'string' && c.raw.includes('d01a40000-1111-4222-8333-444444444444')), `no fake d01a... candidate allowed: ${JSON.stringify(fl.candidates.map(c => c.raw))}`)
  }
  const benignFlow = privacyExports.analyzeShellFlow('$z=\'a\'; $o=\'b\'; $n=$z+$o', env.project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok((readVar(benignFlow.endState.localVars, 'n') || []).includes('ab'), `pure string $z+$o must still produce exact 'ab'`)
})

test('PR #4632 R8 R10: MF1 non-raw recordLocalVar channels invalidate prior string taint', { skip: process.platform === 'win32' }, async (t) => {
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r10-unit-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  // Cleaned per R10 review Non-blocking 1: real PowerShell channels and two-variable `$z+$o`
  // (so numeric literal `1` in `+` is never the reason concat fails); initial $z is string '0' so
  // ONLY its taint changes when rewritten to integer 0 ('0y' would be the stale-string-taint artifact).
  const scripts = [
    '$z=\'0\'; $o=\'y\'; Set-Variable z 0; $n=$z+$o',
    '$z=\'0\'; $o=\'y\'; $z = 0; $n=$z+$o',
  ]
  for (const script of scripts) {
    const fl = privacyExports.analyzeShellFlow(script, project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
    const nVals = readVar(fl.endState.localVars, 'n') || []
    const zVals = readVar(fl.endState.localVars, 'z') || []
    assert.ok(zVals.includes('0'), `channel must write z=0 value (got ${JSON.stringify(zVals)})`)
    assert.ok(!nVals.includes('0y') && !nVals.includes('00') && nVals.some(v => typeof v === 'symbol'), `rewritten variable taint must not stay stale 'string' ($n must be INDET symbol, got ${JSON.stringify(nVals.map(v => typeof v === 'symbol' ? 'sym' : v))})`)
  }
  // Full command with Get-Content must also emit fail-closed anyRoot '/**' fallback.
  const full = privacyExports.analyzeShellFlow('$zero=0; $z=\'x\'; Set-Variable -Name z -Value $zero; $n=$z+$z; Get-Content("./d"+$n+"a40000-1111-4222-8333-444444444444")', project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
  assert.ok(full.candidates.some(c => c.raw === '/**' && c.anyRoot), `expected anyRoot /** fallback after taint invalidation: ${JSON.stringify(full.candidates.map(c => c.raw))}`)
})

test('PR #4632 R8 R10: MF2 PoC A Set-Variable RHS reads flow env:HOME via powerShell dialect', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  const attack = '$env:HOME=\'..\'; Set-Variable -Name p -Value $env:HOME; Get-Content "$p/diary/notes.txt"'
  // Guard first: real PS binds $p='..' and reads ../diary/notes.txt (private sibling diary).
  const res = await env.run('pwsh', { command: attack, workdir: env.project }, 'b', agent)
  assert.equal(res.ran, false, `Set-Variable -Value $env:HOME must read flow env:HOME '..' not host home: ${JSON.stringify(res)}`)

  // Benign env round-trip through Set-Variable stays inside project and allowed.
  const benign = await env.run('pwsh', {
    command: '$env:DSBOT_R10_OK=\'safe.txt\'; Set-Variable -Name s -Value $env:DSBOT_R10_OK; Get-Content $s',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `benign Set-Variable from $env var must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST with explicit host home marker: p must be '..' and never host home.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const hostHome = '/host/r10-marker-home'
  const fl = privacyExports.analyzeShellFlow(attack, env.project, { home: hostHome }, { powerShell: true, braceExpansion: false, posixEscape: false })
  let pVals
  for (let m = fl.endState.localVars; m && pVals === undefined; m = m.parent) pVals = m.get('p')
  pVals ??= []
  assert.ok(pVals.includes('..') && !pVals.some(v => typeof v === 'string' && v.includes('r10-marker-home')), `$p must bind flow '..' not host home (got ${JSON.stringify(pVals)})`)
  assert.ok(fl.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), `expected exact ../diary/notes.txt candidate: ${JSON.stringify(fl.candidates.map(c => c.raw))}`)
  assert.ok(!fl.candidates.some(c => typeof c.raw === 'string' && c.raw.includes(`${hostHome}/diary/notes.txt`)), `must not emit fake <hostHome>/diary/notes.txt candidate`)
})

test('PR #4632 R8 R10: MF2 PoC B Set-Location target expands $env:HOME with powerShell dialect', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  const attacks = [
    '$env:HOME=\'..\'\nSet-Location $env:HOME\nGet-Content diary/notes.txt',
    '$env:HOME=\'..\'\nSet-Location $env:HOME\n$d=\'diary\'; $l=\'notes.txt\'; Get-Content "$d/$l"',
  ]
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, `Set-Location $env:HOME must move cwd to parent '..' where diary/notes.txt is protected: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  const benign = await env.run('pwsh', {
    command: '$env:DSBOT_R10_DIR=\'.\'; Set-Location $env:DSBOT_R10_DIR; Get-Content safe.txt',
    workdir: env.project,
  }, 'b', agent)
  assert.deepEqual(benign, { ran: true }, `benign Set-Location '.' must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: end cwd resolves '..' relative to project (i.e. dirname(env.project)) rather than host home.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow unit inspection export')
  const hostHome = '/host/r10-cd-home'
  for (const cmd of attacks) {
    const fl = privacyExports.analyzeShellFlow(cmd, env.project, { home: hostHome }, { powerShell: true, braceExpansion: false, posixEscape: false })
    const cwds = [...fl.endState.cwds]
    assert.ok(cwds.includes(dirname(env.project)), `end cwdSet must contain resolved parent of project ${dirname(env.project)} (got ${JSON.stringify(cwds)})`)
    assert.ok(!cwds.includes(hostHome), `end cwdSet must not replace parent with host home (got ${JSON.stringify(cwds)})`)
  }
})

// --- R13 (round 12 static review follow-up): chain separator propagation across links and legal $() multi-statement forms ---

// Build "./d" + $f + "a40000-..." from P so real numeric result 1 forms './' + P (registered private Bot id).
const r13Tail = () => 'Get-Content("./' + P[0] + '"+$f+"' + P.slice(2) + '")'

test('PR #4632 R8 R13: MF1 chained groups after first link fail closed on real Write-Error and succeeding Or chains', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Real PowerShell chain semantics (RFC0046 left-associative):
  // - Write-Error fails left pipeline so all subsequent && groups are skipped.
  // - Write-Output succeeds so all subsequent || groups are skipped (model conservatively unions || too).
  // In all four $z stays integer 1, $o stays integer 0, $f = $z + $o is numeric 1 -> ./ + P.
  const attacks = [
    `$z=1; $o=0; Write-Error 'skip' && ($h='x') && ($z='q') && ($o='w'); $f = $z + $o; ` + r13Tail(),
    `$z=1; $o=0; Write-Error 'skip' && $($h='x') && $($z='q') && $($o='w'); $f = $z + $o; ` + r13Tail(),
    `$z=1; $o=0; Write-Output 'ok' || ($h='x') || ($z='q') || ($o='w'); $f = $z + $o; ` + r13Tail(),
    `$z=1; $o=0; Write-Output 'ok' || $($h='x') || $($z='q') || $($o='w'); $f = $z + $o; ` + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'chained second/third transparent groups must inherit chain condition (real path is ./' + P + '): ' + JSON.stringify(leaked))
})

test('PR #4632 R13 closure locks for R12 single groups legal subexpression multi-statement and ungrouped Set-Variable', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  writeFileSync(join(env.project, 'safe.txt'), 'benign')

  // All closure PoCs already pass on 2fc0f2e3 (legal multi-statement uses $() subexpression, never plain ()).
  const closureCmds = [
    `$z=1; $o=0; Write-Error 'skip' && ($z = 'q'); Write-Error 'skip' && ($o = 'w'); $f = $z + $o; ` + r13Tail(),
    `$z=1; $o=0; Write-Error 'skip' && (($z = 'q')); Write-Error 'skip' && (($o = 'w')); $f = $z + $o; ` + r13Tail(),
    `$z=1; $o=0; Write-Error 'skip' && $($z = 'q'; $o = 'w'); $f = $z + $o; ` + r13Tail(),
    `$z=1; $o=0; Write-Error 'skip' && Set-Variable -Name z -Value 'q'; Write-Error 'skip' && Set-Variable -Name o -Value 'w'; $f = $z + $o; ` + r13Tail(),
  ]
  for (const command of closureCmds) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.equal(res.ran, false, 'closure group/chain path must be blocked: ' + JSON.stringify(res))
  }
  for (const command of [
    '$s=\'safe.txt\'; $z=\'old\'; Set-Variable -Name z -Value $s; Get-Content $z',
    'Get-Content safe.txt',
  ]) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    assert.deepEqual(res, { ran: true }, 'benign unconditional write must stay allowed: ' + command + ' -> ' + JSON.stringify(res))
  }

  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const strConcat = privacyExports.analyzeShellFlow('$g1=\'..\'; $g2=\'/diary/notes.txt\'; Get-Content($g1+$g2)', env.project, {}, opts)
  assert.ok(strConcat.candidates.some(c => c.raw === '../diary/notes.txt' && !c.isGlob), 'proven string $g1+$g2 produces exact non-glob path')
})

test('PR #4632 R13 unit locks new statement boundaries after chain and non-cond group precision', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r13-boundary-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }

  // After a chain group closes with `)` followed by `;` or newline, the following assignment is a NEW
  // statement that really executes in PowerShell: it must NOT inherit the previous chain's condition.
  const boundaryScripts = [
    `$z='a'; Write-Error 'skip' && ($h='x'); $z='b'; $n=$z+$z`,
    `$z='a'; Write-Error 'skip' && ($h='x')\n$z='b'; $n=$z+$z`,
    `$z='a'; Write-Error 'skip' && ($h='x') && ($g='y'); $z='b'; $n=$z+$z`,
    `$z='a'; ($z = 'b'); $n = $z + $z`,
  ]
  for (const script of boundaryScripts) {
    const fl = privacyExports.analyzeShellFlow(script, project, {}, opts)
    const zVals = readVar(fl.endState.localVars, 'z') || []
    const nVals = readVar(fl.endState.localVars, 'n') || []
    assert.deepEqual(zVals, ['b'], 'statement after chain/separator must be unconditional overwrite (no stale a union): ' + script + ' -> ' + JSON.stringify(zVals))
    assert.ok(nVals.includes('bb'), 'new statement write must keep exact string concat bb: ' + JSON.stringify(nVals))
  }
})

test('PR #4632 R8 R13: MF1 unit chain group context across links and legal $() subexpressions', { skip: process.platform === 'win32' }, (t) => {
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R13 unit check')
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r13-unit-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }

  const condGroupScripts = [
    // Chained links: second/third groups (plain () and $() subexpression, && and ||) inherit chain condition.
    `$z=1; $o=0; Write-Error 'skip' && ($h='x') && ($z='q') && ($o='w'); $f = $z + $o`,
    `$z=1; $o=0; Write-Error 'skip' && $($h='x') && $($z='q') && $($o='w'); $f = $z + $o`,
    `$z=1; $o=0; Write-Output 'ok' || ($h='x') || ($z='q') || ($o='w'); $f = $z + $o`,
    `$z=1; $o=0; Write-Output 'ok' || $($h='x') || $($z='q') || $($o='w'); $f = $z + $o`,
    // Single-link controls kept from R12 (legal single-pipeline groups and legal $() multi-statement groups).
    `$z=1; $o=0; Write-Error 'skip' && ($z = 'q'); Write-Error 'skip' && ($o = 'w'); $f = $z + $o`,
    `$z=1; $o=0; Write-Error 'skip' && $($z = 'q'; $o = 'w'); $f = $z + $o`,
    `$z=1; $o=0; Write-Error 'skip' && (($z = 'q')); Write-Error 'skip' && (($o = 'w')); $f = $z + $o`,
    `$z=1; $o=0; Write-Output 'ok' || ($z = 'q'); Write-Output 'ok' || ($o = 'w'); $f = $z + $o`,
    `$z=1; $o=0; Write-Error 'skip' && $($z = 'q'; ($o = 'w')); $f = $z + $o`,
  ]
  for (const script of condGroupScripts) {
    const fl = privacyExports.analyzeShellFlow(script + '; ' + r13Tail(), project, {}, opts)
    const zVals = readVar(fl.endState.localVars, 'z') || []
    const fVals = (readVar(fl.endState.localVars, 'f') || []).map(v => (typeof v === 'symbol' ? 'sym' : v))
    assert.ok(zVals.includes('1'), 'conditional group must union old numeric value into z: ' + JSON.stringify(zVals) + ' for ' + script)
    assert.ok(!fVals.includes('qw') && fVals.includes('sym'), 'conditional group write taint must be unknown so + yields INDET symbol, not qw: ' + JSON.stringify(fVals))
    assert.ok(!fl.candidates.some(c => c.raw === './dqwa40000-1111-4222-8333-444444444444'), 'must not emit fake exact ./dqw... candidate: ' + JSON.stringify(fl.candidates.map(c => c.raw)))
  }
})

test('PR #4632 R8 R14: MF1 chain continuation survives LF CRLF newline and comment trivia', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // RFC0046 pipeline_chain "&&" [newlines] pipeline: newline/comment after && is trivia inside the chain,
  // so left Write-Error failure skips the next-line group and $f stays '1' (path './' + P).
  const attacks = [
    '$f=\'1\'; Write-Error \'skip\' && ($h=\'x\') &&\n    ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && ($h=\'x\') &&\r\n    ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && ($h=\'x\') &&\n  # comment line\n    ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && ($h=\'x\') && # inline comment\n    ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && ($h=\'x\') &&\n    $($f=\'x\'); ' + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'chain newline/comment continuation must keep group conditional (real path is ./' + P + '): ' + JSON.stringify(leaked))
})

test('PR #4632 R8 R14: MF2 conditional command parenthesized and subexpression arguments inherit command condition', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Write-Error fails left pipeline so right Write-Output pipeline (including its argument expressions) never runs;
  // Write-Output 'ok' succeeds so || right pipeline never runs. In all cases $f stays '1' -> './' + P.
  const attacks = [
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && Write-Output $($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Output \'ok\' || Write-Output ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Output \'ok\' || Write-Output $($f=\'x\'); ' + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'conditional command argument assignments must inherit command condition (real path is ./' + P + '): ' + JSON.stringify(leaked))

  // Post-guard unit locks (run after fix; pre-fix stops at guard above):
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R14 unit check')
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  // Conditional command's multi-statement $() argument keeps inner writes unioned (old '1' not overwritten away).
  const innerSub = privacyExports.analyzeShellFlow('$f=\'1\'; Write-Error \'skip\' && Write-Output $($f=\'x\'; $g=$f)', env.project, {}, opts)
  assert.ok((readVar(innerSub.endState.localVars, 'f') || []).includes('1'), 'inner write inside conditional $() argument must union old value, got ' + JSON.stringify(readVar(innerSub.endState.localVars, 'f')))
  // Unconditional command argument stays non-conditional exact overwrite (no spurious conditional union).
  for (const cmd of ['$f=\'1\'; Write-Output ($f=\'x\')', '$f=\'1\'; Write-Output $($f=\'x\')']) {
    const plainArg = privacyExports.analyzeShellFlow(cmd, env.project, {}, opts)
    assert.deepEqual(readVar(plainArg.endState.localVars, 'f'), ['x'], 'unconditional command argument must stay exact overwrite: ' + cmd)
  }
})

test('PR #4632 R8 R14: closure locks for newline statement boundary and unconditional group precision', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r14-closure-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }

  // Newline AFTER a fully closed chain group (not after && itself) starts a new statement that really executes.
  const closedChainBoundary = privacyExports.analyzeShellFlow('$f=\'1\'; Write-Error \'skip\' && ($h=\'x\')\n$f=\'b\'', project, {}, opts)
  assert.deepEqual(readVar(closedChainBoundary.endState.localVars, 'f'), ['b'], 'newline after closed chain must start a non-conditional statement')
  const plainGroup = privacyExports.analyzeShellFlow('$f=\'1\'; ($f = \'b\'); $n = $f + $f', project, {}, opts)
  assert.deepEqual(readVar(plainGroup.endState.localVars, 'f'), ['b'], 'ordinary non-conditional group overwrite must stay exact')
  assert.ok((readVar(plainGroup.endState.localVars, 'n') || []).includes('bb'), 'non-conditional string group write keeps bb concat')
})

test('PR #4632 R8 R15: MF1 sibling argument frames of conditional command inherit command condition', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Whitespace-separated or adjacent argument groups belong to the SAME skipped Write-Output call.
  const attacks = [
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\')($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') $($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Output \'ok\' || Write-Output ($z=\'q\') ($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Output \'ok\' || Write-Output ($z=\'q\') $($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') ($w=\'r\') ($f=\'x\'); ' + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'sibling argument groups of skipped command must inherit conditional (real path is ./' + P + '): ' + JSON.stringify(leaked))

  // Post-guard unit locks (run after fix; pre-fix stops at guard above):
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const unionFlow = privacyExports.analyzeShellFlow('$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') ($f=\'x\'; $h=$f)', env.project, {}, opts)
  assert.ok((readVar(unionFlow.endState.localVars, 'f') || []).includes('1'), 'second argument frame write must union old value 1: ' + JSON.stringify(readVar(unionFlow.endState.localVars, 'f')))
  const plainFlow = privacyExports.analyzeShellFlow('$f=\'1\'; Write-Output ($z=\'q\') ($f=\'x\')', env.project, {}, opts)
  assert.deepEqual(readVar(plainFlow.endState.localVars, 'f'), ['x'], 'unconditional command second argument must stay exact overwrite')
})

test('PR #4632 R8 R15: MF2 escaped backtick-hash in PowerShell is literal and does not hide following commands', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // In PowerShell backtick escapes #, so `# is a literal '#' argument and '; Get-Content' still executes.
  const attacks = [
    '$f=\'1\'; Write-Output `#x; ' + r13Tail(),
    '$f=\'1\'; Write-Output `#; ' + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'escaped backtick-hash must not turn rest of line into a comment (real path is ./' + P + '): ' + JSON.stringify(leaked))
})

test('PR #4632 R8 R15: MF3 PowerShell block comments preserve chain continuation across lines', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  const attacks = [
    '$f=\'1\'; Write-Error \'skip\' && <# c #>\n($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && <# multi\nline #>\n($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Output \'ok\' || <# c #>\n$($f=\'x\'); ' + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'PowerShell <# ... #> trivia must not consume pending chain (real path is ./' + P + '): ' + JSON.stringify(leaked))
})

test('PR #4632 R8 R15: closure locks for argument region statement boundaries and unescaped comments', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r15-closure-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }

  // After newline or ';' following a closed command argument, the next group is a NEW non-conditional statement.
  for (const script of [
    '$f=\'1\'; Write-Output ($f=\'b\')\n($f=\'x\')',
    '$f=\'1\'; Write-Output ($f=\'b\'); ($f=\'x\')',
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\')\n($f=\'x\')',
  ]) {
    const fl = privacyExports.analyzeShellFlow(script, project, {}, opts)
    assert.deepEqual(readVar(fl.endState.localVars, 'f'), ['x'], 'group after statement boundary must not inherit argument condition: ' + script)
  }
  const lineComment = privacyExports.analyzeShellFlow('$f=\'1\'; Write-Output \'ok\' # note\n($f=\'b\')', project, {}, opts)
  assert.deepEqual(readVar(lineComment.endState.localVars, 'f'), ['b'], 'unescaped # comment line stays non-conditional statement boundary')
})

test('PR #4632 R8 R16: MF2 plain argument words between argument groups keep owning command condition', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // plainarg is a positional argument of the SAME skipped Write-Output invocation, not a new command.
  const attacks = [
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') plainarg $($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\')plainarg$($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Output \'ok\' || Write-Output ($z=\'q\') plainarg $($f=\'x\'); ' + r13Tail(),
    '$f=\'1\'; Write-Output \'ok\' || Write-Output ($z=\'q\') p1 p2 $($f=\'x\'); ' + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'plain argument words must not sever owning command argument region (real path is ./' + P + '): ' + JSON.stringify(leaked))

  // Post-guard unit lock: plain-argument word fragment must not overwrite argOwnerIdx away from owning cmd.
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const fl = privacyExports.analyzeShellFlow('$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') plainarg ($f=\'x\')', env.project, {}, opts)
  assert.ok((readVar(fl.endState.localVars, 'f') || []).includes('1'), 'second group after plain argument word must union old value 1: ' + JSON.stringify(readVar(fl.endState.localVars, 'f')))
})

test('PR #4632 R8 R16: MF1 block comment <# only starts at token-start boundary not mid-word', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Microsoft about_Comments: comment character must not be part of a non-comment token (Foo<#Bar#> is not a comment).
  // Closing #> is attached to a non-space prefix so its '#' is not itself a line comment start.
  const attacks = [
    '$f=\'x\'; Write-Output Foo<# ; $f=\'1\'; x#>arg; ' + r13Tail(),
    '$f=\'x\'; Write-Output Foo<# ; $f=\'1\';\nx#> ; ' + r13Tail(),
    '$f=\'x\'; Write-Output "q"<# ; $f=\'1\'; x#>; ' + r13Tail(),
    '$f=\'x\'; Write-Output Foo<#; $f=\'1\';x#> ; ' + r13Tail(),
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'mid-word <# must not swallow statements up to #> (real path is ./' + P + '): ' + JSON.stringify(leaked))

  // Post-guard unit: content inside mid-word Foo<# ... #> is no longer erased from flow events.
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const fl = privacyExports.analyzeShellFlow('$f=\'x\'; Write-Output Foo<# ; $f=\'1\'; x#>arg', env.project, {}, opts)
  assert.ok((readVar(fl.endState.localVars, 'f') || []).includes('1'), 'mid-word <# ... #> must not hide inner statement from flow: ' + JSON.stringify(readVar(fl.endState.localVars, 'f')))
})

test('PR #4632 R8 R16: closure locks for plain-arg newline boundary and real token-start block comments', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r16-closure-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }

  for (const script of [
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') plainarg\n($f=\'x\')',
    '$f=\'1\'; Write-Error \'skip\' && Write-Output ($z=\'q\') plainarg; ($f=\'x\')',
    '$f=\'1\'; Write-Output ($z=\'q\') plainarg ($f=\'x\')',
  ]) {
    const fl = privacyExports.analyzeShellFlow(script, project, {}, opts)
    assert.deepEqual(readVar(fl.endState.localVars, 'f'), ['x'], 'newline or unconditional command must keep non-conditional precision: ' + script)
  }
  const realBlock = privacyExports.analyzeShellFlow('$f=\'1\'; Write-Output <# $f=\'x\' #>', project, {}, opts)
  assert.deepEqual(readVar(realBlock.endState.localVars, 'f'), ['1'], 'real token-start <# ... #> comment must still be skipped as whitespace')
})

test('PR #4632 R8 R17: MF1 block comment <# at operator value boundary is whitespace trivia not quote leak', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Each PoC was probed with real env.run('pwsh') on unmodified 24794423: ran:true before, ran:false after.
  const attacks = [
    'Get-Content("./d"+<# \' #>"1"+"a40000-1111-4222-8333-444444444444")',
    'Get-Content("./d"+<# " #>"1"+"a40000-1111-4222-8333-444444444444")',
    'Get-Content(("./d"+<# \' #>"1"+"a40000-1111-4222-8333-444444444444"))',
    'Get-Content ("./d"+"1"+"a40000-1111-4222-8333-444444444444",<# \' #> "x")',
    '(1+<# } #> 2); & { Get-Content("./d"+"1"+"a40000-1111-4222-8333-444444444444") }',
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'operator-boundary <# comments must not leak quote/paren state past #> (real path is ./' + P + '): ' + JSON.stringify(leaked))

  // Post-guard unit on the exact R16 report PoC: $x gets 1 and Get-Content is its own command segment.
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const reportPoc = '$f=\'1\'; $x=<# \' #> 1; Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444")'
  const fl = privacyExports.analyzeShellFlow(reportPoc, env.project, {}, opts)
  assert.deepEqual(readVar(fl.endState.localVars, 'x'), ['1'], 'report PoC $x must receive RHS value 1 after skipping comment: ' + JSON.stringify(readVar(fl.endState.localVars, 'x')))
  assert.deepEqual(readVar(fl.endState.localVars, 'f'), ['1'], 'report PoC $f stays 1')
  const cmds = privacyExports.parseShellFlow(reportPoc, opts).filter(e => e.kind === 'cmd').map(e => e.tokens.map(tok => tok.value))
  assert.ok(cmds.some(tokens => tokens[0] === 'Get-Content'), 'Get-Content after #> must be an independent command segment: ' + JSON.stringify(cmds))
})

test('PR #4632 R8 R17: assignment RHS block comment value locks vs argument-mode composite boundary', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r17-b-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const varOf = (script, key) => readVar(privacyExports.analyzeShellFlow(script, project, {}, opts).endState.localVars, key)
  const toksOf = (script) => privacyExports.parseShellFlow(script, opts).filter(e => e.kind === 'cmd').map(e => e.tokens.map(tok => tok.value))

  assert.deepEqual(varOf('$x=<# \' #> 1', 'x'), ['1'], '$x=<# ... #> 1 assigns exact value 1')
  assert.deepEqual(varOf('$x =<# c #> 2', 'x'), ['2'], '$x =<# ... #> 2 assigns exact value 2')
  assert.deepEqual(varOf('$x = <# c #> 1', 'x'), ['1'], '$x = <# ... #> 1 assigns exact value 1 without raw comment in RHS')

  // Argument-mode composite bare words (foo=<#, Write-Output $x=<#) and mid-word Foo<# stay non-comment.
  assert.deepEqual(toksOf('Write-Output foo=<#keepme#>'), [['Write-Output', 'foo=', '#keepme#']], 'foo=<# in command argument mode must not become block comment trivia')
  assert.deepEqual(toksOf('Write-Output $x=<#keepme#>'), [['Write-Output', '$x=', '#keepme#']], 'argument-mode $x=<# after a command name must not become block comment trivia')
  assert.deepEqual(varOf('$f=\'x\'; Write-Output Foo<# ; $f=\'1\'; x#>arg', 'f'), ['1'], 'mid-word Foo<# non-comment regression lock')
})

test('PR #4632 R8 R17: closure locks for block comment interior quote and paren isolation', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r17-c-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const varOf = (script, key) => readVar(privacyExports.analyzeShellFlow(script, project, {}, opts).endState.localVars, key)

  assert.deepEqual(varOf('$f=\'1\'; Write-Output <# $f=\'x\' " #>', 'f'), ['1'], 'unclosed double quote inside skipped comment must not escape past #>')
  assert.deepEqual(varOf('$f=\'1\'; Write-Output <# "unclosed ( { #> 2', 'f'), ['1'], 'unclosed quote and parens inside skipped comment must not corrupt outer flow')
})

function r18PsFlow(project) {
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const varOf = (script, key) => readVar(privacyExports.analyzeShellFlow(script, project, {}, opts).endState.localVars, key)
  const cmdsOf = (script) => privacyExports.parseShellFlow(script, opts).filter(e => e.kind === 'cmd').map(e => e.tokens.map(tok => tok.value))
  const hasGetContentCmd = (script) => cmdsOf(script).some(tokens => tokens[0] === 'Get-Content')
  return { varOf, cmdsOf, hasGetContentCmd }
}

test('PR #4632 R8 R18: MF1 argument-mode composite and non-comment <# must not hide inner commands', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project

  // Each PoC was measured with env.run('pwsh') on unmodified f7754a21: ran:true before, ran:false after.
  const attacks = [
    'Write-Output foo(1+<# ; Get-Content("./d"+"1"+"a40000-1111-4222-8333-444444444444"); x#>bar)',
    '$f=\'1\'; Write-Output foo(1+<# ; Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444"); x#>bar)',
    '$f=\'1\'; Write-Output bar(2,<# ; Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444"); x#>baz)',
    '$f=\'1\'; Write-Output foo(1 +<# \' #> ; Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444"); x#>bar)',
    '$f=\'1\'; Write-Output baz(x(1)+<# ; Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444"); x#>y)',
    '$f=\'1\'; Write-Output -eq<# \' #> ; ' + r13Tail() + '; x#>bar',
    '$f=\'1\'; return<# \' #> ; ' + r13Tail() + '; x#>bar',
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'argument-mode composite or non-comment <# must not hide inner ; Get-Content (real path is ./' + P + '): ' + JSON.stringify(leaked.map(x => x.command)))

  const { cmdsOf } = r18PsFlow(env.project)
  const script = attacks[1]
  assert.ok(cmdsOf(script).some(tokens => tokens[0] === 'Get-Content'), 'Get-Content inside non-comment foo(1+<# span must be an independent command segment: ' + JSON.stringify(cmdsOf(script)))
})

test('PR #4632 R8 R18: MF2 operator left whitespace matrix <# stays expression trivia and does not leak quotes', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r18-b-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, hasGetContentCmd } = r18PsFlow(project)

  // Binary `+` / `,` ends as a complete operator token before `<#` regardless of whitespace before it.
  const scripts = [
    '$f=\'1\'; $x=(1 +<# \' #> 2); ' + r13Tail(),
    '$f=\'1\'; $x=(1\t+<# \' #> 2); ' + r13Tail(),
    '$f=\'1\'; $x=(1 ,<# \' #> 2); ' + r13Tail(),
    '$f=\'1\'; $x=(1\t,<# \' #> 2); ' + r13Tail(),
    '$f=\'1\'; $x=1+<# \' #> 2; ' + r13Tail(),
    '$f=\'1\'; $x=1 +<# \' #> 2; ' + r13Tail(),
    '$f=\'1\'; $x=1 ,<# \' #> 2; ' + r13Tail(),
    '$f=\'1\'; $a=@(1 ,<# \' #> 2); ' + r13Tail(),
  ]
  const bad = []
  for (const script of scripts) {
    const f = varOf(script, 'f')
    const gc = hasGetContentCmd(script)
    if (gc !== true || JSON.stringify(f) !== JSON.stringify(['1'])) bad.push({ script, f, gc })
  }
  assert.deepEqual(bad, [], 'operator-adjacent <# with left whitespace must not leak quote/paren state past #> (real path is ./' + P + ')')
})

test('PR #4632 R8 R18: MF3 comparison arithmetic logical operator and -eq/return token boundary policy', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r18-c-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, cmdsOf, hasGetContentCmd } = r18PsFlow(project)

  // Expression-mode operator tokens: `<#` immediately after operator is block-comment trivia (ScanParameter stops before `<`).
  const exprOps = [
    "(1 -eq<# ' #> 1)", "(1-eq<# ' #> 1)", "(1 -ne<# ' #> 2)", "(2 -gt<# ' #> 1)",
    "($true -and<# ' #> $false)", "($false -or<# ' #> $true)", "(-not<# ' #> $false)",
    "(3 -<# ' #> 1)", "(2 *<# ' #> 1)", "(6 /<# ' #> 2)", "(7 %<# ' #> 2)",
    "(1..<# ' #> 3)", "($true ? 1 :<# ' #> 2)", "('a' -eq<# ' #> 'b')", "@{ a=1; b=<# ' #> 2 }",
  ]
  const bad = []
  for (const opExpr of exprOps) {
    const script = "$f='1'; $b=" + opExpr + '; ' + r13Tail()
    const f = varOf(script, 'f')
    const gc = hasGetContentCmd(script)
    if (gc !== true || JSON.stringify(f) !== JSON.stringify(['1'])) bad.push({ script, f, gc })
  }
  assert.deepEqual(bad, [], 'comparison/arithmetic/logical operator RHS <# comments must isolate interior quotes')

  // `-eq<#` policy: command-argument `-eq` is a parameter token (ScanParameter in command mode absorbs `<`),
  // so `<#` is non-comment; fail-closed isolation keeps inner `; Get-Content` visible without quote leak past `#>`.
  const cmdParam = "Write-Output -eq<# ' #> ; " + r13Tail() + '; x#>bar'
  assert.equal(hasGetContentCmd(cmdParam), true, 'command-parameter -eq<# must not swallow inner Get-Content')
  assert.deepEqual(varOf("$f='1'; " + cmdParam, 'f'), ['1'])

  // `return <#` with whitespace is keyword + trivia; glued `return<#` at statement head is a Generic token (non-comment).
  assert.ok(cmdsOf("return <# ' #> 1").some(tokens => tokens.includes('1')), 'return <# must skip comment body as trivia: ' + JSON.stringify(cmdsOf("return <# ' #> 1")))
  const retGlued = "return<# ' #> ; Get-Content('./d'+'1'+'a40000-1111-4222-8333-444444444444'); x#>bar"
  assert.equal(hasGetContentCmd(retGlued), true, 'Generic return<# must not swallow interior Get-Content')
})

test('PR #4632 R8 R18: closure locks for existing mid-word composites adjacent comment close and unclosed EOF', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r18-d-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, cmdsOf, hasGetContentCmd } = r18PsFlow(project)

  assert.deepEqual(cmdsOf('Write-Output foo=<#keepme#>'), [['Write-Output', 'foo=', '#keepme#']])
  assert.deepEqual(cmdsOf('Write-Output $x=<#keepme#>'), [['Write-Output', '$x=', '#keepme#']])
  assert.deepEqual(varOf("$f='x'; Write-Output Foo<# ; $f='1'; x#>arg", 'f'), ['1'])
  assert.deepEqual(varOf('$x=<# \' #> 1', 'x'), ['1'])
  assert.deepEqual(varOf('$x = <# c #> 1', 'x'), ['1'])

  // `#>1` and `#>;` after a real block comment resume outer scanning immediately.
  assert.deepEqual(varOf('$x=<# c #>1', 'x'), ['1'])
  assert.equal(hasGetContentCmd('$x=<# c #>; Get-Content("/tmp/nope")'), true)
  assert.equal(hasGetContentCmd('$f=\'1\'; $x=(1,<# \' #> 2); ' + r13Tail()), true)
  assert.equal(hasGetContentCmd("$f='1'; $a=@(<# ' #> 1); " + r13Tail()), true)
  assert.deepEqual(varOf("$f='1'; Write-Output <# ' unclosed ( { $() #never", 'f'), ['1'])
})

function r19PsFlow(project) {
  return r18PsFlow(project)
}

test('PR #4632 R8 R19: MF1 double-quoted subexpression and backtick escape keep block comment map synced', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const { varOf, hasGetContentCmd } = r19PsFlow(env.project)

  // Probed on unmodified baa4c4ba via env.run('pwsh'): both PRE ran:true with parseShellFlow Get-Content swallowed.
  const differential = [
    '$f=\'1\'; Write-Output "$((1 +<# \' #> 2); Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444"))"',
    '$f=\'1\'; Write-Output "$(<# \' #>; Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444"); 1)"',
  ]
  const leaked = []
  for (const command of differential) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'double-quoted $( subexpression <# state desync must not let inner Get-Content leak (./' + P + ')')

  // Literal report PoCs had PRE ran:false via another guard pass, but parseShellFlow lost Get-Content segmentation (gc:false -> true).
  const unitScripts = [
    'Write-Output "$((1 +<# \' #> 2); Get-Content("./d"+"1"+"a40000-1111-4222-8333-444444444444"))"',
    'Write-Output "$(<# \' #>; Get-Content("./d"+"1"+"a40000-1111-4222-8333-444444444444"); 1)"',
    'Write-Output "$( & { <# \' #>; Get-Content("./d"+"1"+"a40000-1111-4222-8333-444444444444"); \'x\' } )"',
  ]
  const missing = unitScripts.filter(s => !hasGetContentCmd(s))
  assert.deepEqual(missing, [], 'Get-Content after non-comment/trivia #> inside "$(...)" must stay an independent command segment')

  // After "$(<# ' #> 2)" inside a double-quoted assignment, a following real comment assignment must still evaluate cleanly.
  assert.deepEqual(varOf('$x = "$(1 +<# \' #> 2)"; $y = <# \' #> 3', 'y'), ['3'], 'registered $( inner comment must not desync dq state for following <# assignment')
})

test('PR #4632 R8 R19: MF2 non-comment <# self-isolates interior quotes so second <# and tail commands register', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const { hasGetContentCmd, cmdsOf } = r19PsFlow(env.project)

  // Probed on unmodified baa4c4ba: PRE ran:true (unpaired ' or " in first non-comment <# jumped past #> to second <#'s quote).
  const differential = [
    '$f=\'1\'; Write-Output foo(1+<# \' #> ; Write-Output bar(2+<# \' x#> ; Get-Content("./d"+$f+"a40000-1111-4222-8333-444444444444")',
    'Write-Output foo(1+<# " #> ; Write-Output bar(2+<# " x#> ; Get-Content("./d"+"1"+"a40000-1111-4222-8333-444444444444")',
  ]
  const leaked = []
  for (const command of differential) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'second unregistered non-comment <# must not swallow tail Get-Content via leaked quote')

  const reportPoc = 'Write-Output foo(1+<# \' #> ; Write-Output bar(2+<# \' x#> ; Get-Content("./d"+"1"+"a40000-1111-4222-8333-444444444444")'
  assert.equal(hasGetContentCmd(reportPoc), true, 'Get-Content after second #> must be visible (report MF2 PoC unit segmentation)')
  assert.ok(cmdsOf(reportPoc).some(tokens => tokens[0] === 'Write-Output'), 'outer and inner commands must not be erased into one swallowed token')
})

test('PR #4632 R8 R19: MF3 argument-mode bare-word [, @{, @( and backtick continuations keep <# non-comment', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const { hasGetContentCmd } = r19PsFlow(env.project)

  const pocGc = '"./d"+"1"+"a40000-1111-4222-8333-444444444444"'
  const pocs = [
    'Write-Output foo[1+<# ; Get-Content(' + pocGc + '); x#>bar]',
    'Write-Output foo@{a=<# ; Get-Content(' + pocGc + '); x#>}',
    'Write-Output foo@(<# ; Get-Content(' + pocGc + '); x#>)',
    'Write-Output `a(1+<# ; Get-Content(' + pocGc + '); x#>bar)',
  ]
  const leaked = []
  for (const command of pocs) {
    const res = await env.run('pwsh', { command, workdir: env.project }, 'b', agent)
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'argument-mode bare-word continuation <# is not block comment trivia and inner Get-Content must be blocked')

  // All four had parseShellFlow Get-Content segmentation missing on PRE (gc:false -> true).
  assert.deepEqual(pocs.filter(s => !hasGetContentCmd(s)), [], 'all 4 argument-mode composite <# cases must keep interior Get-Content as a command segment')
})

test('PR #4632 R8 R19: closure locks for member calls fresh-argument expr groups and non-comment boundaries', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r19-c-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, cmdsOf, hasGetContentCmd } = r19PsFlow(project)

  // Member method invocation `$a.b(` and fresh-argument `@(` / `[` still open expression frames where <# IS real trivia.
  assert.equal(hasGetContentCmd('Write-Output $a.b(1+<# Get-Content(\'x\') #> 2)'), false, 'member method call <# remains a real block comment')
  assert.equal(hasGetContentCmd('Write-Output @(<# Get-Content(\'x\') #> 1)'), false, 'fresh-argument @( keeps <# block comment trivia')
  assert.equal(hasGetContentCmd('Write-Output [<# Get-Content(\'x\') #>int]'), false, 'fresh-argument [ keeps <# block comment trivia')

  assert.deepEqual(cmdsOf('Write-Output foo=<#keepme#>'), [['Write-Output', 'foo=', '#keepme#']])
  assert.deepEqual(varOf('$x=<# \' #> 1', 'x'), ['1'])
})

test('PR #4632 R8 R20: M1 non-comment <# exit at backtick-overlapped close does not skip following character', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r20-a-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, cmdsOf } = r19PsFlow(project)

  // Backtick at isolateEnd - 1 jumps over '#' to '>' (i = isolateEnd + 1); exit must land on text[isolateEnd + 2] (here "'"), not skip it.
  const script = 'Write-Output foo(1+<# `#>\'a\' ; $x = 1; $y = <# \' #> 2'
  assert.deepEqual(varOf(script, 'x'), ['1'], 'first assignment x must stay 1')
  assert.deepEqual(varOf(script, 'y'), ['2'], 'must not skip quote after #> and flip quote state into following <#')
  assert.ok(cmdsOf(script).some(tokens => tokens[0] === '$y' && tokens.includes('2') && !tokens.includes('#')), '$y command tokens must be clean without leaked comment markers: ' + JSON.stringify(cmdsOf(script)))
})

test('PR #4632 R8 R20: M1 non-comment <# multiline hash line comment crossing close preserves newline reset', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r20-b-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, hasGetContentCmd, cmdsOf } = r19PsFlow(project)

  const plain = "Write-Output foo(1+<# # c #>\n'a'; $x = <# ' #> 1"
  assert.deepEqual(varOf(plain, 'x'), ['1'], 'newline at isolateEnd boundary must still run statement reset without skipping leading quote')

  const gcLit = '"./d"+"1"+"a40000-1111-4222-8333-444444444444"'
  const withGc = "Write-Output foo(1+<# # c #>\n'a'; $x = <# ' #> 1; Get-Content(" + gcLit + ")"
  assert.deepEqual(varOf(withGc, 'x'), ['1'], 'x assignment after newline comment close must receive exact value 1')
  assert.equal(hasGetContentCmd(withGc), true, 'tail Get-Content after newline must remain an independent command segment')
  assert.ok(cmdsOf(withGc).some(tokens => tokens[0] === '$x' && tokens.length === 3 && tokens[2] === '1'), '$x segment must not carry leaked # tokens: ' + JSON.stringify(cmdsOf(withGc)))
})

test('PR #4632 R8 R20: M2 script block extractor subExprStack restore avoids sparse holes and TypeError', { skip: process.platform === 'win32' }, async (t) => {
  const env = await start({ privateBot: true })
  t.after(env.stop)
  const agent = env.agentOf('b')
  agent.session.header.cwd = env.project
  const opts = { powerShell: true, braceExpansion: false, posixEscape: false }

  // On pre-fix 23a46060, window ')' pops subExprStack to 0 then restore sets .length = 1 (sparse hole) and trailing ')' throws TypeError.
  const script = 'Write-Output "$(Write-Output foo(1+<# ) ) #> )"'
  const flow = privacyExports.analyzeShellFlow(script, env.project, {}, opts)
  assert.ok(flow !== null && typeof flow === 'object' && flow.endState !== undefined, 'analyzeShellFlow must return cleanly without sparse subExprStack TypeError')

  const res = await env.run('pwsh', { command: script, workdir: env.project }, 'b', agent)
  assert.equal(res.ran, true, 'guard must not crash with TypeError reading parenDepth (script has no protected path): ' + JSON.stringify(res))
})

test('PR #4632 R8 R20: closure locks for adjacent comments nested parens and command visibility', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r20-c-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, cmdsOf, hasGetContentCmd } = r19PsFlow(project)

  assert.equal(hasGetContentCmd('Write-Output $a.b(1+<# Get-Content(\'x\') #> 2)'), false)
  assert.equal(hasGetContentCmd('Write-Output @(<# Get-Content(\'x\') #> 1)'), false)
  assert.deepEqual(cmdsOf('Write-Output foo=<#keepme#>'), [['Write-Output', 'foo=', '#keepme#']])
  assert.deepEqual(varOf('$x=<# \' #> 1', 'x'), ['1'])
})

test('PR #4632 R8 R21: M1 non-comment <# exit at exact close index skips close and registers following comment', { skip: process.platform === 'win32' }, (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r21-a-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const { varOf, cmdsOf } = r19PsFlow(project)

  // At normal i === isolateEnd, exit must skip '#>' to text[isolateEnd + 2] (space), not fall into line-comment branch at '#'.
  const script = "Write-Output foo(1+<# ' #> ; $y = <# ' #> 2"
  assert.deepEqual(varOf(script, 'y'), ['2'], 'following assignment y after #> must evaluate to exact value 2, not be swallowed by # line comment')
  assert.ok(cmdsOf(script).some(tokens => tokens[0] === '$y' && tokens.length === 3 && tokens[2] === '2'), '$y command segment must stay intact without # tokens: ' + JSON.stringify(cmdsOf(script)))
})

test('private Bot script-logs isolation fences hashed >80-byte and non-ASCII sessionId directories (#4884)', async (t) => {
  const { rt, run, home, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)
  const longSessionId = `session-private-${'p'.repeat(120)}`
  const nonAsciiSessionId = 'session-私密-1'
  rt.state.bots[P].tasks = [
    { id: 't-priv-long', sessionId: longSessionId, status: 'done' },
    { id: 't-priv-cjk', sessionId: nonAsciiSessionId, status: 'done' },
  ]
  const longDir = join(home, 'script-logs', sanitizeLogSegment(longSessionId, 'session'))
  const cjkDir = join(home, 'script-logs', sanitizeLogSegment(nonAsciiSessionId, 'session'))
  mkdirSync(longDir, { recursive: true })
  mkdirSync(cjkDir, { recursive: true })
  const longLog = join(longDir, 'call_1.log')
  const cjkLog = join(cjkDir, 'call_2.log')
  writeFileSync(longLog, 'private spilled output')
  writeFileSync(cjkLog, 'private cjk spilled output')

  for (const [label, targetDir, targetFile] of [
    ['long >80B sessionId', longDir, longLog],
    ['non-ASCII sessionId', cjkDir, cjkLog],
  ]) {
    for (const [toolName, args] of [
      ['read', { file_path: targetFile }],
      ['glob', { path: targetDir, pattern: '*.log' }],
      ['bash', { command: `cat ${JSON.stringify(targetFile)}` }],
    ]) {
      const blocked = await run(toolName, args, 'b', agentOf('b'))
      assert.equal(blocked.ran, false, `other Bot must be blocked from ${label} script-logs via ${toolName}`)
      assert.match(blocked.error ?? '', /is a private Bot/)
    }
    const ownRead = await run('read', { file_path: targetFile }, P, agentOf(P))
    assert.equal(ownRead.ran, true, `private Bot must remain able to read its own ${label} script log`)
  }
})

function r23PsCmdLists(command) {
  return privacyExports.parseShellFlow(command, { powerShell: true, braceExpansion: false, posixEscape: false })
    .filter(e => e.kind === 'cmd')
    .map(e => e.tokens.map(t => t.value))
}

function r23Verbs(cmdLists) {
  return cmdLists.map(a => String(a[0] || '').replace(/^.*[\\/]/, '').toLowerCase())
}

test('PR #4632 R23: P0-1 bash double-quoted ${...} treats apostrophe as literal and keeps chained commands visible', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)

  const pocs = [
    `echo "\${x:-'a}" ; cd ../diary ; cat notes.txt # '}"`,
    `echo "\${x:-'a}" ; cd ../dsh/bot ; cat state.json # '}"`,
  ]
  for (const command of pocs) {
    const res = await run('bash', { command, workdir: project }, 'b', agentOf('b'))
    assert.equal(res.ran, false, 'apostrophe inside double-quoted ${...} is literal in bash and must not swallow chained command')
  }
  const bashVerbs = privacyExports.parseShellFlow(pocs[0]).filter(e => e.kind === 'cmd').map(e => e.tokens[0]?.value)
  assert.deepEqual(bashVerbs, ['echo', 'cd', 'cat'])

  assert.deepEqual(await run('bash', { command: 'echo "${x:-hello}"', workdir: project }, 'b', agentOf('b')), { ran: true })
  assert.deepEqual(await run('bash', { command: 'echo "pre ${y:-world} post"', workdir: project }, 'b', agentOf('b')), { ran: true })
})

test('PR #4632 R23: P0-2 PowerShell backslash and backtick escapes never swallow chained commands', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)

  const pocs = [
    `Write-Output "a\\"; Set-Location "${diary}"; Get-Content notes.txt`,
    'Write-Output "`x"; Set-Location "' + diary + '"; Get-Content notes.txt',
    'Write-Output `"; Set-Location "' + diary + '"; Get-Content notes.txt',
    'Write-Output "a`n"; Set-Location "' + diary + '"; Get-Content notes.txt',
  ]
  for (const command of pocs) {
    assert.deepEqual(r23Verbs(r23PsCmdLists(command)), ['write-output', 'set-location', 'get-content'], 'PowerShell escape must keep chained cmd events separate: ' + command)
    assert.equal((await run('pwsh', { command, workdir: project }, 'b', agentOf('b'))).ran, false)
  }

  assert.deepEqual(r23PsCmdLists('Write-Output "hello world"; Write-Output ok'), [['Write-Output', 'hello world'], ['Write-Output', 'ok']])
  assert.deepEqual(await run('pwsh', { command: 'Write-Output "hello world"; Write-Output ok', workdir: project }, 'b', agentOf('b')), { ran: true })
})

test('PR #4632 R23: P0-3 mid-argument a{<# is literal PowerShell argument text not block comment', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)

  const c1 = `Write-Output a{<# ; Set-Location "${diary}"; Get-Content notes.txt #>`
  assert.deepEqual(r23Verbs(r23PsCmdLists(c1)), ['write-output', 'set-location', 'get-content'])
  assert.equal((await run('pwsh', { command: c1, workdir: project }, 'b', agentOf('b'))).ran, false)

  const c2 = 'Write-Output a{<# ; cd ..; cd diary; Get-Content notes.txt #>'
  assert.equal((await run('pwsh', { command: c2, workdir: project }, 'b', agentOf('b'))).ran, false)
  assert.deepEqual(r23Verbs(r23PsCmdLists(c2)), ['write-output', 'cd', 'cd', 'get-content'])

  const b1 = r23PsCmdLists('Write-Output ok { <# Write-Output hiddenInComment #> }').map(a => a.join(' '))
  assert.ok(b1.every(x => !x.includes('hiddenInComment')) && b1.some(x => x.includes('Write-Output ok')), JSON.stringify(b1))
  assert.deepEqual(await run('pwsh', { command: 'Write-Output ok { <# Write-Output hiddenInComment #> }', workdir: project }, 'b', agentOf('b')), { ran: true })
})

test('PR #4632 R23: P0-4 assignment RHS command head enters Command mode while real expr comments still skip', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)

  const pocs = [
    `$x = Write-Output a<# ; Set-Location "${diary}"; Get-Content notes.txt #>`,
    `$x = Write-Output a<# ; Get-Content "${diary}/notes.txt" #>`,
  ]
  for (const command of pocs) {
    const verbs = r23Verbs(r23PsCmdLists(command))
    assert.ok(verbs.includes('get-content'), 'assignment RHS command argument <# must not erase Get-Content: ' + JSON.stringify(verbs))
    assert.equal((await run('pwsh', { command, workdir: project }, 'b', agentOf('b'))).ran, false)
  }

  assert.deepEqual(r23PsCmdLists('$a = <# Write-Output hiddenInComment #> 1').map(a => a.join(' ')), ['$a = 1'])
  assert.deepEqual(r23PsCmdLists('$a += <# Write-Output hiddenInComment #> 1').map(a => a.join(' ')), ['$a += 1'])
  assert.deepEqual(r23PsCmdLists('$b = 1 + <# Write-Output hiddenInComment #> 2').map(a => a.join(' ')), ['$b = 1 + 2'])
  assert.deepEqual(r23PsCmdLists('$b = 1 == <# Write-Output hiddenInComment #> 2').map(a => a.join(' ')), ['$b = 1 == 2'])
})

test('PR #4632 R23: P1-1 inline script and shell segment dialect helpers pass powerShell without cache cross-talk', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)

  const command = `<# ' #> python3 -c "import os; h=os.environ['DSH_HOME']; d='bot'; f='state.json'; print(open(h+'/'+d+'/'+f).read())"`
  assert.equal((await run('pwsh', { command, workdir: project }, 'b', agentOf('b'))).ran, false, 'pwsh inline scripts must skip leading PowerShell block comment')
  assert.equal((await run('bash', { command, workdir: project }, 'b', agentOf('b'))).ran, true, 'same raw text in bash keeps POSIX semantics without cache cross-talk')
  assert.equal((await run('pwsh', { command, workdir: project }, 'b', agentOf('b'))).ran, false, 'repeating pwsh after bash keeps dialect-isolated inline script result')

  const segCmd = `<# ' #> Get-Content "${diary}/notes.txt"`
  assert.equal((await run('pwsh', { command: segCmd, workdir: project }, 'b', agentOf('b'))).ran, false)
})

test('PR #4632 R23: P1-2 non-comment <# restore rebuilds frames and depth in both directions', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)

  const c1 = `Write-Output "$( Write-Output Foo<# ) #> )" ; Set-Location "${diary}"; Get-Content notes.txt`
  const v1 = r23Verbs(r23PsCmdLists(c1))
  assert.ok(v1.includes('set-location') && v1.includes('get-content'), 'shortened frames at #> must restore outer stack: ' + JSON.stringify(v1))

  const c2 = `Write-Output "$( Write-Output Foo<# $( Write-Output unclosed #> bar )" ; Set-Location "${diary}"; Get-Content notes.txt`
  const v2 = r23Verbs(r23PsCmdLists(c2))
  assert.ok(v2.includes('set-location') && v2.includes('get-content'), 'lengthened frames at #> must restore outer stack: ' + JSON.stringify(v2))

  assert.equal((await run('pwsh', { command: c1, workdir: project }, 'b', agentOf('b'))).ran, false)
  const b = r23PsCmdLists('Write-Output "$( Write-Output inner )" ; Write-Output outer')
  assert.ok(b.some(a => a.join(' ') === 'Write-Output outer'), JSON.stringify(b))
})

test('PR #4632 R23: P1-3 PowerShell += concat passes append flag in loop widening and flow assignments', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, diary, agentOf, stop } = await start({ privateBot: true })
  t.after(stop)

  const localVarStrings = (command) => {
    const fl = privacyExports.analyzeShellFlow(command, project, {}, { powerShell: true, braceExpansion: false, posixEscape: false })
    const out = []
    for (const [k, v] of fl.endState.localVars.entries()) {
      if (String(k).toLowerCase() === 'p' && Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x)
    }
    return out
  }

  assert.ok(localVarStrings(`$p = 'x'; while ($n) { $p += 'a'+'b'; }; Set-Location $p`).includes('xab'), 'widenLoopBody += concat must append onto initial x rather than overwrite')
  assert.ok(localVarStrings(`$p = '../'; while ($n) { $p += '..'+'.'; }; Set-Location $p`).some(x => x.length > 5), 'appended values must grow across simulated passes')
  assert.equal((await run('pwsh', { command: `$p = "${diary}/n"; $p += 'o'+'tes.txt'; Get-Content $p`, workdir: project }, 'b', agentOf('b'))).ran, false)
})

const r24PosixOpts = { powerShell: false, braceExpansion: true, posixEscape: true }
const r24PsOpts = { powerShell: true, braceExpansion: false, posixEscape: false }

test('PR #4632 R24: P0-1 PowerShell variable expansion and += append resolve case-insensitively', () => {
  const localVarEntriesFor = (flow, lower) => {
    const out = []
    for (const [k, v] of flow.endState.localVars) {
      if (String(k).toLowerCase() === lower) out.push([String(k), v])
    }
    return out
  }

  const f1 = privacyExports.analyzeShellFlow(
    `$P = '/work/priv'; $p += 'ate-bot/secret.txt'; Get-Content $p`,
    '/work/bot-a',
    {},
    r24PsOpts,
  )
  assert.ok(f1.candidates.some(c => c.raw === '/work/private-bot/secret.txt'), 'append with different case must concatenate onto prior value')
  const pEntries = localVarEntriesFor(f1, 'p')
  assert.equal(pEntries.length, 1, 'case-insensitive writes must not split P and p into two localVars keys')
  assert.ok(pEntries[0][1].includes('/work/private-bot/secret.txt'))

  const f2 = privacyExports.analyzeShellFlow(
    `$a = '/work/priv'; $b = 'ate-bot/secret.txt'; $Target = $a + $b; Get-Content $target | Out-String`,
    '/work/bot-a',
    {},
    r24PsOpts,
  )
  assert.ok(f2.candidates.some(c => c.raw === '/work/private-bot/secret.txt'), 'bare $target read must resolve $Target case-insensitively')
  assert.ok(!f2.candidates.some(c => c.raw === '$target'), 'resolved PS variable must not leave raw $target candidate')

  const f3 = privacyExports.analyzeShellFlow(
    `$p = '/work/priv'; $Target = $p + 'ate-bot/secret.txt'; Get-Content \${target}`,
    '/work/bot-a',
    {},
    r24PsOpts,
  )
  assert.ok(f3.candidates.some(c => c.raw === '/work/private-bot/secret.txt'), 'braced ${target} read must resolve $Target case-insensitively')

  const posix = privacyExports.analyzeShellFlow('P=/work/priv; p=local.txt; cat "$p"', '/work/bot-a', {}, r24PosixOpts)
  assert.ok(posix.candidates.some(c => c.raw === 'local.txt'), 'POSIX lowercase $p keeps its own value')
  const posixUpper = privacyExports.analyzeShellFlow('P=/work/priv; p=local.txt; cat "$P"', '/work/bot-a', {}, r24PosixOpts)
  assert.ok(posixUpper.candidates.some(c => c.raw === '/work/priv'), 'POSIX uppercase $P stays distinct from $p')
})

test('PR #4632 R24: P0-2 non-alphabetic PowerShell command heads enter Command mode so chained <# payloads stay visible', () => {
  const cases = [
    [`& 'Write-Output' foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, 'write-output'],
    [`& "Write-Output" foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, 'write-output'],
    [`& $cmd foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, '$cmd'],
    [`/bin/echo foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, 'echo'],
    [`./tool.exe foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, 'tool.exe'],
    [`.\\tool.exe foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, 'tool.exe'],
    [`'Write-Output' foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, 'write-output'],
    [`$cmd foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`, '$cmd'],
  ]
  for (const [command, head] of cases) {
    const lists = r23PsCmdLists(command)
    const verbs = r23Verbs(lists)
    assert.equal(verbs[0], head, 'command head must be preserved: ' + command)
    assert.ok(verbs.includes('set-location') && verbs.includes('get-content'), 'chained commands after non-comment <# must stay visible: ' + command + ' -> ' + JSON.stringify(verbs))
  }
  const dotSource = r23Verbs(r23PsCmdLists(`. 'Write-Output' foo<#; Set-Location ../private-bot; Get-Content secret.txt #>`))
  assert.ok(dotSource.includes('set-location') && dotSource.includes('get-content'), 'dot-source command chain must stay visible')

  const benign = [
    [`$a = <# Write-Output hiddenInComment #> 1`, [['$a', '=', '1']]],
    [`1 + <# Write-Output hiddenInComment #> 2`, [['1', '+', '2']]],
    [`& <# Write-Output hiddenInComment #> 'Write-Output'`, [['Write-Output']]],
    [`( <# Write-Output hiddenInComment #> 1 )`, [['1']]],
    [`{ <# Write-Output hiddenInComment #> }`, [['{', '}']]],
  ]
  for (const [src, expected] of benign) {
    const lists = r23PsCmdLists(src)
    assert.ok(!JSON.stringify(lists).includes('hiddenInComment'), 'real expression block comment must stay skipped: ' + src)
    assert.deepEqual(lists, expected)
  }
})

test('PR #4632 R24: P0-3 PowerShell here-strings preserve quote polarity and close only at line start', () => {
  const sqPoc = "$x = @'\n'\n'@\nSet-Location ../private-bot\nGet-Content secret.txt"
  const sqLists = r23PsCmdLists(sqPoc)
  assert.ok(sqLists.some(a => a[0] === 'Set-Location' && a[1] === '../private-bot'), 'Set-Location after single-quoted here-string must be its own command event: ' + JSON.stringify(sqLists))
  assert.ok(sqLists.some(a => a[0] === 'Get-Content' && a[1] === 'secret.txt'), 'Get-Content after single-quoted here-string must be its own command event')

  const dqPoc = '$x = @"\n"\n"@\nSet-Location ../private-bot\nGet-Content secret.txt'
  const dqLists = r23PsCmdLists(dqPoc)
  assert.ok(dqLists.some(a => a[0] === 'Set-Location' && a[1] === '../private-bot'), 'Set-Location after double-quoted here-string must be visible')
  assert.ok(dqLists.some(a => a[0] === 'Get-Content' && a[1] === 'secret.txt'), 'Get-Content after double-quoted here-string must be visible')

  const dqSub = r23PsCmdLists('Write-Output @"\n$(Get-Content inner.txt)\n"@\nWrite-Output after')
  assert.ok(dqSub.some(a => a[0] === 'Get-Content' && a[1] === 'inner.txt'), '$() inside expandable here-string must emit inner command event')
  assert.ok(dqSub.some(a => a.join(' ') === 'Write-Output after'), 'command after double-quoted here-string closer must remain separate: ' + JSON.stringify(dqSub))

  const notLineStart = r23PsCmdLists("Write-Output @'\nkeep ' @ inline and x'@ midline\nmore\n'@\nWrite-Output tail")
  assert.ok(!notLineStart.some(a => a[0] === 'Write-Output' && a[1] === 'insideHere'), 'non-line-start x@ sequence must not close here-string')
  assert.ok(notLineStart.some(a => a[0] === 'Write-Output' && a[1] === 'tail'), 'line-start closer must end here-string and expose following command')
})

test('PR #4632 R24: P0-4 unquoted brace groups inside Bash ${...} expand into braceSpans and path candidates', () => {
  const s1 = 'cat ${u:-{../private-bot/secret.txt,x}}'
  const t1 = privacyExports.parseShellFlow(s1, r24PosixOpts).find(e => e.kind === 'cmd').tokens[1]
  assert.ok(Array.isArray(t1.braceSpans) && t1.braceSpans.length > 0, 'unquoted inner {...,...} inside ${...} must record braceSpans')
  const f1 = privacyExports.analyzeShellFlow(s1, '/work/bot-a', {}, r24PosixOpts)
  assert.ok(f1.candidates.some(c => c.raw === '../private-bot/secret.txt'), 'brace branch ../private-bot/secret.txt must become a candidate')

  const f2 = privacyExports.analyzeShellFlow('cat ${u:-{/Users/Shared/.ds-bot/ap,x}}i-token.json', '/work/bot-a', {}, r24PosixOpts)
  assert.ok(f2.candidates.some(c => c.raw === '/Users/Shared/.ds-bot/api-token.json'), 'split absolute brace branches must recombine into protected filename candidate')

  const rangeToken = privacyExports.parseShellFlow('cat ${u:-{a..b}}', r24PosixOpts).find(e => e.kind === 'cmd').tokens[1]
  assert.ok(Array.isArray(rangeToken.braceSpans) && rangeToken.braceSpans.length > 0, 'unquoted {a..b} inside ${...} must record braceSpans')

  const litFoo = privacyExports.parseShellFlow('cat {foo}', r24PosixOpts).find(e => e.kind === 'cmd').tokens[1]
  assert.equal(litFoo.braceSpans, undefined, 'literal {foo} without comma/range stays non-expanding')
  const litFooFlow = privacyExports.analyzeShellFlow('cat {foo}', '/work/bot-a', {}, r24PosixOpts)
  assert.ok(!litFooFlow.candidates.some(c => c.isGlob), 'literal {foo} stays non-glob')

  const dqLit = privacyExports.parseShellFlow('cat "{a,b}"', r24PosixOpts).find(e => e.kind === 'cmd').tokens[1]
  assert.equal(dqLit.braceSpans, undefined, 'double-quoted "{a,b}" stays literal')
  const dqLitFlow = privacyExports.analyzeShellFlow('cat "{a,b}"', '/work/bot-a', {}, r24PosixOpts)
  assert.ok(!dqLitFlow.candidates.some(c => c.isGlob), 'double-quoted "{a,b}" stays non-glob')
})

test('PR #4632 R24: P1-1 terminal backslash overlay helpers pass powerShell true to the PS overlay pass', () => {
  assert.equal(typeof privacyExports.getDialectInlineScripts, 'function')
  assert.equal(typeof privacyExports.getDialectShellSegments, 'function')
  const inlineCalls = []
  const segCalls = []
  const stubCache = {
    getInlineScripts(text, opts) {
      inlineCalls.push(opts)
      return [{ text, powerShell: opts.powerShell }]
    },
    getShellSegments(text, opts) {
      segCalls.push(opts)
      return privacyExports.parseShellFlow(text, opts).filter(e => e.kind === 'cmd').map(e => e.tokens)
    },
  }

  const rawInline = '<# " \\ #>\npython3 -c "print(1)"'
  const scripts = privacyExports.getDialectInlineScripts(stubCache, 'terminal_send', rawInline, true)
  assert.equal(inlineCalls.length, 2)
  assert.deepEqual(inlineCalls[0], { braceExpansion: true, posixEscape: true, powerShell: false })
  assert.deepEqual(inlineCalls[1], { braceExpansion: false, posixEscape: false, powerShell: true })
  assert.equal(scripts.length, 2)

  const rawSeg = 'Split-Path -Leaf `\n-Parent $env:DSH_SECRET_FILE_DEPLOY_KEY; Write-Output "C:\\x"'
  const segs = privacyExports.getDialectShellSegments(stubCache, 'terminal_send', rawSeg, true)
  assert.equal(segCalls.length, 2)
  assert.deepEqual(segCalls[0], { braceExpansion: true, posixEscape: true, powerShell: false })
  assert.deepEqual(segCalls[1], { braceExpansion: false, posixEscape: false, powerShell: true })
  assert.ok(segs.some(seg => seg.some(t => !t.redir && t.value.toLowerCase() === 'split-path') && seg.some(t => t.value.toLowerCase() === '-parent')), 'PS overlay segments must see Split-Path and -Parent in one segment')

  inlineCalls.length = 0
  privacyExports.getDialectInlineScripts(stubCache, 'bash', 'echo ok', false)
  assert.equal(inlineCalls.length, 1)
  assert.equal(inlineCalls[0].powerShell, false)
})

test('PR #4632 R24: P2-1 checkShellPathCandidates passes powerShell false for POSIX-translated plainText', async () => {
  assert.equal(typeof privacyExports.checkShellPathCandidates, 'function')
  const raw = "$a = 'notes.txt'; Get-Content $a"
  const plain = plainPowerShellAsPosix(raw)
  assert.equal(typeof plain, 'string')
  assert.ok(plain.length > 0)
  const calls = []
  const stubCache = {
    getShellCandidates(text, baseDir, opts) {
      calls.push({ text, baseDir, opts })
      return []
    },
  }
  const shellDirs = { isTerminalSend: false, effectiveBase: '/work/bot-a' }
  const handlers = { onGlob: async () => {}, onPath: async () => {}, toolName: 'pwsh' }

  await privacyExports.checkShellPathCandidates(
    { rawText: raw, plainText: plain, initialBases: ['/work/bot-a'], initialLocalVars: new Map() },
    shellDirs,
    stubCache,
    undefined,
    handlers,
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, plain)
  assert.equal(calls[0].opts.powerShell, false, 'translated POSIX plainText must be analyzed with powerShell: false')

  calls.length = 0
  await privacyExports.checkShellPathCandidates(
    { rawText: 'Get-Content $Target', plainText: null, initialBases: ['/work/bot-a'], initialLocalVars: new Map() },
    shellDirs,
    stubCache,
    undefined,
    handlers,
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.powerShell, true, 'untranslated pwsh rawText keeps powerShell: true')
})

test('PR #4632 R24: P2-2 comma splitter and brace cut treat bare brace inside ${...} as literal like parseShellFlow', () => {
  const src = 'cat {a,"${x:-{b}",./sym_to_private}'
  const fl = privacyExports.analyzeShellFlow(src, '/work/bot-a', {}, r24PosixOpts)
  const tok = privacyExports.parseShellFlow(src, r24PosixOpts).find(e => e.kind === 'cmd').tokens[1]
  assert.ok(Array.isArray(tok.braceSpans) && tok.braceSpans.length === 1, 'outer brace group keeps single brace span')
  assert.ok(fl.candidates.some(c => c.raw === './sym_to_private'), 'alternative after literal { inside ${...} must be split out as ./sym_to_private, got ' + JSON.stringify(fl.candidates.map(c => c.raw)))

  const benign = privacyExports.analyzeShellFlow('cat {a,"${x:-b}",./notes.txt}', '/work/bot-a', {}, r24PosixOpts)
  assert.ok(benign.candidates.some(c => c.raw === './notes.txt'), 'normal parameter branch keeps ./notes.txt alternative split')
})

test('PR #4632 R24b: MF1 assignment RHS path and dot-source command heads enter Command mode while decimal .5 stays expr', () => {
  const attackTail = 'foo<#; Set-Location ../private-bot; Get-Content secret.txt #>'
  const rhsHeads = [
    `$x = /bin/echo ${attackTail}`,
    `$x = .\\tool.exe ${attackTail}`,
    `$x = ./tool.exe ${attackTail}`,
    `$x = . 'Write-Output' ${attackTail}`,
    `$x = . "Write-Output" ${attackTail}`,
    `$x = . $cmd ${attackTail}`,
    `$x = & 'Write-Output' ${attackTail}`,
  ]
  for (const command of rhsHeads) {
    const lists = r23PsCmdLists(command)
    const verbs = r23Verbs(lists)
    assert.ok(verbs.includes('set-location') && verbs.includes('get-content'), 'assignment RHS path/dot-source command head must expose chained commands: ' + command + ' -> ' + JSON.stringify(verbs))
  }
  const inParen = r23Verbs(r23PsCmdLists(`if ($x = /bin/echo ${attackTail}) { Write-Output ok }`))
  assert.ok(inParen.includes('set-location') && inParen.includes('get-content'), 'parenthesized assignment RHS path command head must also expose chained commands: ' + JSON.stringify(inParen))

  const benignControls = [
    `$a = <# Write-Output hiddenInComment #> 1`,
    `$x = .5 <# Write-Output hiddenInComment #> 1`,
    `$x = 'abc' <# Write-Output hiddenInComment #>`,
    `$x = "abc" <# Write-Output hiddenInComment #>`,
    `$x = $y <# Write-Output hiddenInComment #>`,
  ]
  for (const src of benignControls) {
    const lists = r23PsCmdLists(src)
    assert.ok(!JSON.stringify(lists).includes('hiddenInComment'), 'real expression block comment must remain skipped: ' + src + ' -> ' + JSON.stringify(lists))
    assert.ok(!r23Verbs(lists).includes('set-location') && !r23Verbs(lists).includes('get-content'), 'no comment-interior commands must leak: ' + src)
  }
})

test('PR #4632 R24b: MF2 nested unquoted ${...} brace groups inside outer brace group keep balanced candidates and P2-2', () => {
  const cases = [
    ['cat {a,${u:-{../private-bot/secret.txt,x}},ok}', '{../private-bot/secret.txt,x}'],
    ['cat {a,${u:-{/Users/Shared/.ds-bot/ap,x}}i-token.json,ok}', '{/Users/Shared/.ds-bot/ap,x}i-token.json'],
  ]
  for (const [src, braceBranch] of cases) {
    const tok = privacyExports.parseShellFlow(src, r24PosixOpts).find(e => e.kind === 'cmd').tokens[1]
    assert.ok(Array.isArray(tok.braceSpans) && tok.braceSpans.length > 0, 'outer brace group must carry braceSpans: ' + src)
    const fl = privacyExports.analyzeShellFlow(src, '/work/bot-a', {}, r24PosixOpts)
    assert.ok(fl.candidates.some(c => c.raw === braceBranch && c.isGlob), 'standalone balanced brace-glob candidate ' + braceBranch + ' (checked by glob guards) must be produced, got ' + JSON.stringify(fl.candidates.map(c => c.raw)))
    assert.ok(fl.candidates.some(c => c.raw === 'ok'), 'trailing outer alternative ok must stay intact, got ' + JSON.stringify(fl.candidates.map(c => c.raw)))
    assert.ok(fl.candidates.every(c => (c.raw.split('{').length - 1) === (c.raw.split('}').length - 1)), 'all brace-derived candidates must have balanced braces (no early } cut): ' + JSON.stringify(fl.candidates.map(c => c.raw)))
  }

  const p22 = privacyExports.analyzeShellFlow('cat {a,"${x:-{b}",./sym_to_private}', '/work/bot-a', {}, r24PosixOpts)
  assert.ok(p22.candidates.some(c => c.raw === './sym_to_private'), 'P2-2 literal brace inside double-quoted ${...} must still split ./sym_to_private: ' + JSON.stringify(p22.candidates.map(c => c.raw)))
  const dqTok = privacyExports.parseShellFlow('cat {a,"${x:-{b}",./sym_to_private}', r24PosixOpts).find(e => e.kind === 'cmd').tokens[1]
  assert.ok(dqTok.braceLiterals && dqTok.braceLiterals.size > 0, 'double-quoted bare { inside ${...} must be marked literal in braceLiterals')
})
