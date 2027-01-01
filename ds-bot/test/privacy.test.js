import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, win32 as win32Path } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { sanitizeLogSegment } from '../src/host/code-mode/output.js'
import { analyzeShellFlow, collectShellPathCandidates, install as installPrivacy, mergeShellFlowEndStates, parseShellFlow, plainPowerShellAsPosix, referencesApiFile } from '../src/host/privacy.js'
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

test('shell loop expansion handles exact 8 items, preserves parent bindings, and reports accurate static-analysis errors (#3639)', async (t) => {
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevBotHome = process.env.DS_BOT_HOME
  const fakeHome = mkdtempSync(join(tmpdir(), 'ds-bot-3639-'))
  const workRoot = join(fakeHome, 'Work')
  const dsh = join(workRoot, 'example')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(workRoot, 'myproj')
  const diary = join(fakeHome, 'Agent', 'diary')
  for (const dir of [dsh, home, team, project, diary, join(home, 'api-uploads'), join(home, 'secret-refs')]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed({ diary, privateBot: false })))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [] }))
  writeFileSync(join(home, 'api-tokens.json'), JSON.stringify({ tokens: [] }))
  writeFileSync(join(home, 'secret-refs', 'ref.json'), '{}')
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
  const run = async (name, args, { sessionId = 'b', result = { ok: true }, nextImpl } = {}) => {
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
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    if (prevBotHome === undefined) delete process.env.DS_BOT_HOME; else process.env.DS_BOT_HOME = prevBotHome
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await runtime.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: agentOf('a'), name: 'list_bots', callId: 'c1' })

  const LIMIT_RE = /static analysis limit \(8 variants \/ depth 8\)/i
  const TILDE_RE = /~user.*could not be resolved/i
  const OPAQUE_RE = /could not be statically resolved/i

  // 1. Top-level non-empty literal `for` loops with exact 8 items expand cleanly inside the loop body
  // AND on benign synchronous post-`done` uses (no synthetic UNSET overflow).
  for (const cmd of [
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do echo "$bu"; done',
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do ls "$bu"; done',
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do ls "/tmp/$bu"; done',
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do echo ok > "$bu.txt"; done',
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do echo "$bu"; done; ls "$bu"',
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH\ndo\n  echo "$bu"\ndone\nls "$bu"',
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected 8-item loop allowed: ${cmd}`)
  }
  // Conditional/ambiguous 8-item loop still preserves conservative UNSET after `done` (9th variant -> limit).
  const condEightPost = await run('bash', {
    command: 'if test -f foo; then for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do echo "$bu"; done; fi; ls "$bu"',
  })
  assert.equal(condEightPost.ran, false)
  assert.match(condEightPost.error, LIMIT_RE)

  // Simple body mutation of the iterator itself does not compound across widening passes.
  assert.equal((await run('bash', { command: 'for x in a b; do x="${x}_1"; done; ls "$x"' })).ran, true)
  const mutCands = collectShellPathCandidates('for x in a b; do x="${x}_1"; done; ls "$x"', project, { home: fakeHome })
  assert.ok(mutCands.some(c => c.raw === 'a_1'), 'mutated iterator should retain a_1')
  assert.ok(mutCands.some(c => c.raw === 'b_1'), 'mutated iterator should retain b_1')
  assert.ok(!mutCands.some(c => c.raw === 'a_1_1' || c.raw === 'b_1_1'), 'mutated iterator must not compound across passes')
  assert.ok(!mutCands.some(c => c.indeterminateReason !== undefined), 'simple iterator mutation must not widen')

  // Exact 8-item loop containing a protected path on the 8th item still blocks with the specific protected-file error.
  const eighthApi = await run('bash', {
    command: 'for bu in A B C D E F G ../example/bot/api-tokens.json; do cat "$bu"; done',
  })
  assert.equal(eighthApi.ran, false)
  assert.match(eighthApi.error, /API token/i)

  const eighthHost = await run('bash', {
    command: 'for bu in A B C D E F G ../example/bot/secrets.json; do cat "$bu"; done',
  })
  assert.equal(eighthHost.ran, false)
  assert.match(eighthHost.error, /host state, secret store/i)

  // 2. Parent shell bindings are conservatively retained after `done` across pipelines, async loops,
  // failing compound redirections, skipped `{ ... }` groups, `case` patterns, and terminal persistence.
  // Use split fragment `x=sec` + `"../example/bot/${x}rets.json"` so the assignment itself is benign
  // and blocking proves the pre-loop value `sec` survived to the read.
  assert.equal((await run('bash', { command: 'for x in after; do cat "../example/bot/${x}rets.json"; done' })).ran, true)
  const parentRetentionCases = [
    ['conditional if-wrapped for', 'x=sec; if false; then for x in after; do echo "$x"; done; fi; cat "../example/bot/${x}rets.json"'],
    ['left-hand pipeline for', 'x=sec; for x in after; do echo "$x"; done | cat; cat "../example/bot/${x}rets.json"'],
    ['asynchronous for', 'x=sec; for x in after; do echo "$x"; done & cat "../example/bot/${x}rets.json"'],
    ['failing compound redirection on done', 'x=sec; for x in after; do echo "$x"; done < /nonexistent_3639; cat "../example/bot/${x}rets.json"'],
    ['redirection on done evaluates pre-loop var', 'x=sec; for x in after; do echo hi; done > "../example/bot/${x}rets.json"'],
    ['multiline skipped brace group after &&', 'x=sec; false && {\nfor x in after; do echo "$x"; done\n}; cat "../example/bot/${x}rets.json"'],
    ['conditional brace group with ||', 'x=sec; { true || { for x in after; do echo "$x"; done; }; }; cat "../example/bot/${x}rets.json"'],
    ['redirected brace group', 'x=sec; { for x in after; do echo "$x"; done; } > /nonexistent_3639; cat "../example/bot/${x}rets.json"'],
    ['pipelined brace group', 'x=sec; { for x in after; do echo "$x"; done; } | cat; cat "../example/bot/${x}rets.json"'],
    ['subshell-wrapped for retains outer binding', 'x=sec; (for x in after; do echo "$x"; done); cat "../example/bot/${x}rets.json"'],
    ['case pattern ) inside conditional loop', 'x=sec; if false; then for x in after; do case y in a) echo hi;; esac; done; fi; cat "../example/bot/${x}rets.json"'],
    ['word list reads pre-loop iterator once', 'x=sec; for x in "$x" safe; do cat "../example/bot/${x}rets.json"; done'],
    ['body modifies iterator', 'for x in safe1 safe2; do x=sec; done; cat "../example/bot/${x}rets.json"'],
    ['comment with fake loop opener inside conditional does not delay done restore', 'x=sec; if false; then for x in after; do\n# ; for y in z; do\necho "$x"\ndone\nfi; cat "../example/bot/${x}rets.json"'],
    ['unmatched for without done keeps pre-loop binding immediately', 'x=sec; for x in after; do echo "$x"; cat "../example/bot/${x}rets.json"'],
    ['ambient HOME retained after pipelined for', 'for HOME in /tmp/safe; do echo "$HOME"; done | cat; cat "$HOME/Work/example/bot/secrets.json"'],
    ['ambient PWD retained after async for', 'for PWD in /tmp/safe; do echo "$PWD"; done & cat "$PWD/../example/bot/secrets.json"'],
  ]
  for (const [label, cmd] of parentRetentionCases) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected parent binding retained (${label}): ${cmd}`)
    assert.match(res.error, /host state, secret store/i, label)
  }

  // Parser-level comment, escape, line-continuation, & ambient binding assertions.
  const commentEvents = parseShellFlow('echo ok # ; for y in z; do (cat secret)')
  assert.equal(commentEvents.length, 1, 'comment text must not emit extra structural events')
  assert.deepEqual(commentEvents[0].tokens.map(tok => tok.value), ['echo', 'ok'])

  // Escaped whitespace and line continuation keep `#` inside the current word so trailing commands still emit events.
  for (const [label, input, expectedFirst] of [
    ['escaped space before #', 'printf foo\\ #bar; printf baz', ['printf', 'foo #bar']],
    ['escaped tab before #', 'printf foo\\\t#bar; printf baz', ['printf', 'foo\t#bar']],
    ['line continuation before #', 'printf foo\\\n#bar; printf baz', ['printf', 'foo#bar']],
  ]) {
    const evs = parseShellFlow(input)
    assert.equal(evs.length, 2, `${label} must preserve following command event`)
    assert.deepEqual(evs[0].tokens.map(tok => tok.value), expectedFirst, label)
    assert.deepEqual(evs[1].tokens.map(tok => tok.value), ['printf', 'baz'], label)
  }
  const escapedBsNewline = parseShellFlow('printf foo\\\\\n#bar; printf baz')
  assert.equal(escapedBsNewline.length, 1, 'escaped backslash before real newline still allows comment on next line')
  assert.equal((await run('bash', { command: 'printf foo\\ #bar; cat ../example/bot/secrets.json' })).ran, false)

  // POSIX `\<LF>` is a line continuation, whereas `\<CR><LF>` quotes the CR and preserves LF as a command terminator.
  const lfContEvents = parseShellFlow('printf foo\\\nprintf bar')
  assert.equal(lfContEvents.length, 1, 'POSIX backslash-LF merges into one command')
  assert.deepEqual(lfContEvents[0].tokens.map(tok => tok.value), ['printf', 'fooprintf', 'bar'])
  const crlfEvents = parseShellFlow('printf foo\\\r\nprintf bar')
  assert.equal(crlfEvents.length, 2, 'POSIX backslash-CRLF quotes CR and preserves second command after LF')
  assert.deepEqual(crlfEvents[0].tokens.map(tok => tok.value), ['printf', 'foo\r'])
  assert.deepEqual(crlfEvents[1].tokens.map(tok => tok.value), ['printf', 'bar'])
  const crlfAssignCands = collectShellPathCandidates('x=safe\\\r\nx=after\nls "m_${x}"', '/synthetic/work', { home: '/synthetic/home' })
  assert.ok(crlfAssignCands.some(c => c.raw === 'm_after'), 'second command after backslash-CRLF must apply its assignment')
  assert.equal((await run('bash', { command: 'x=safe\\\r\nx=sec\ncat "../example/bot/${x}rets.json"' })).ran, false)
  if (process.platform !== 'win32') {
    const lfBash = spawnSync('bash', ['-c', "printf '%s|' foo\\\nprintf bar"], { encoding: 'utf8' })
    const crlfBash = spawnSync('bash', ['-c', "printf '%s|' foo\\\r\nprintf '%s|' bar"], { encoding: 'utf8' })
    if (lfBash.status === 0 && crlfBash.status === 0) {
      assert.equal(lfBash.stdout, 'fooprintf|bar|')
      assert.equal(crlfBash.stdout, 'foo\r|bar|')
    }
  }

  // Terminal/cmd dialects without guaranteed hash comments must not discard commands after `#`,
  // `cmd` treats apostrophes as literal characters (matching its continuation framer),
  // and uncertain `auto` terminals join both hash-comment and literal-hash interpretations.
  for (const dialect of ['cmd', 'auto']) {
    const evs = parseShellFlow('type #tag & type next', { dialect })
    assert.equal(evs.length, 2, `${dialect} dialect must preserve command after literal #`)
    assert.deepEqual(evs[1].tokens.map(tok => tok.value), ['type', 'next'], dialect)
  }
  assert.equal(parseShellFlow('type #tag & type next', { dialect: 'auto' }).hasUncertainComment, true)

  const cmdAposEvents = parseShellFlow("echo don't & echo next", { dialect: 'cmd' })
  assert.equal(cmdAposEvents.length, 2, 'cmd lexer must treat apostrophe as literal and emit both commands')
  assert.deepEqual(cmdAposEvents[0].tokens.map(tok => tok.value), ['echo', "don't"])
  assert.deepEqual(cmdAposEvents[1].tokens.map(tok => tok.value), ['echo', 'next'])

  const autoCommentQuoteCands = collectShellPathCandidates(
    "# don't hide next line\nls after_comment",
    '/synthetic/work',
    { home: '/synthetic/home' },
    { dialect: 'auto' },
  )
  assert.ok(autoCommentQuoteCands.some(c => c.raw === 'after_comment'), 'auto dialect must not let apostrophe in comment swallow next line')

  const autoCommentAssignCands = collectShellPathCandidates(
    'x=before\n# ; x=after\nls "marker_${x}"',
    '/synthetic/work',
    { home: '/synthetic/home' },
    { dialect: 'auto' },
  )
  assert.ok(autoCommentAssignCands.some(c => c.raw === 'marker_before'), 'auto dialect must retain pre-comment value under comment interpretation')
  assert.ok(autoCommentAssignCands.some(c => c.raw === 'marker_after'), 'auto dialect must retain comment-line assignment under literal-hash interpretation')

  const autoLiteralHashCands = collectShellPathCandidates(
    'type #tag & ls after_hash',
    '/synthetic/work',
    { home: '/synthetic/home' },
    { dialect: 'auto' },
  )
  assert.ok(autoLiteralHashCands.some(c => c.raw === 'after_hash'), 'auto dialect must retain executable command after literal #')

  // Bounded cwd/prevCwds joins must propagate uncertainty across `cd -` and refuse later relative lookups.
  const prev16 = new Set(Array.from({ length: 16 }, (_, idx) => `/synthetic/prev_${idx}`))
  const joinedPrevOverflow = mergeShellFlowEndStates([
    { cwds: new Set(['/synthetic/cur_a']), prevCwds: prev16, prevCwdUncertain: false, localVars: new Map(), cwdUncertain: false },
    { cwds: new Set(['/synthetic/cur_a']), prevCwds: new Set(['/synthetic/prev_16']), prevCwdUncertain: false, localVars: new Map(), cwdUncertain: false },
  ], { home: '/synthetic/home' })
  assert.equal(joinedPrevOverflow.cwdUncertain, false, 'active cwd did not overflow')
  assert.equal(joinedPrevOverflow.prevCwdUncertain, true, 'truncated prevCwds join must record prevCwdUncertain')
  const cdDashFromTruncPrev = analyzeShellFlow('cd -; cat relative.txt', undefined, { home: '/synthetic/home' }, {
    initialBases: joinedPrevOverflow.cwds,
    initialPrevBases: joinedPrevOverflow.prevCwds,
    initialPrevUncertain: joinedPrevOverflow.prevCwdUncertain,
    initialUncertain: joinedPrevOverflow.cwdUncertain,
    checkUncertainCwd: true,
  })
  assert.equal(cdDashFromTruncPrev.endState.cwdUncertain, true, 'cd - must propagate prevCwdUncertain')
  assert.equal(cdDashFromTruncPrev.uncertainCwdBlocked, true, 'relative lookup after uncertain cd - must be blocked')

  const active16 = new Set(Array.from({ length: 16 }, (_, idx) => `/synthetic/active_${idx}`))
  const cdDashTruncActive = analyzeShellFlow('cd -; cat relative.txt', undefined, { home: '/synthetic/home' }, {
    initialBases: active16,
    initialPrevBases: new Set(['/synthetic/prev_distinct']),
    initialPrevUncertain: false,
    initialUncertain: false,
    checkUncertainCwd: true,
  })
  assert.equal(cdDashTruncActive.endState.cwdUncertain, true, 'cd - overflowing active cwdSet must mark cwdUncertain')
  assert.equal(cdDashTruncActive.uncertainCwdBlocked, true, 'relative lookup after overflowing cd - must be blocked')

  // Subshell and command substitution propagate inner cwd uncertainty while restoring the parent's known directory on exit.
  for (const [label, cmd] of [
    ['parenthesized subshell with truncated prevCwds', '(cd -; cat relative.txt)'],
    ['command substitution with truncated prevCwds', 'echo $(cd -; cat relative.txt)'],
  ]) {
    const res = analyzeShellFlow(cmd, undefined, { home: '/synthetic/home' }, {
      initialBases: joinedPrevOverflow.cwds,
      initialPrevBases: joinedPrevOverflow.prevCwds,
      initialPrevUncertain: joinedPrevOverflow.prevCwdUncertain,
      initialUncertain: false,
      checkUncertainCwd: true,
    })
    assert.equal(res.uncertainCwdBlocked, true, `${label} must refuse inner relative lookup`)
    assert.equal(res.endState.cwdUncertain, false, `${label} must restore parent known cwd on pop`)
    assert.deepEqual([...res.endState.cwds], ['/synthetic/cur_a'], `${label} must keep parent cwd`)
  }
  const subshellParentOk = analyzeShellFlow('(cd -); cat parent_ok.txt', undefined, { home: '/synthetic/home' }, {
    initialBases: joinedPrevOverflow.cwds,
    initialPrevBases: joinedPrevOverflow.prevCwds,
    initialPrevUncertain: joinedPrevOverflow.prevCwdUncertain,
    initialUncertain: false,
    checkUncertainCwd: true,
  })
  assert.equal(subshellParentOk.uncertainCwdBlocked, false, 'parent lookup after subshell exit retains known parent cwd')

  const subshellHitsBound = analyzeShellFlow('(cd -; cat relative.txt)', undefined, { home: '/synthetic/home' }, {
    initialBases: active16,
    initialPrevBases: new Set(['/synthetic/prev_distinct']),
    initialPrevUncertain: false,
    initialUncertain: false,
    checkUncertainCwd: true,
  })
  assert.equal(subshellHitsBound.uncertainCwdBlocked, true, 'subshell overflowing cwdSet on cd - must block inner relative lookup')
  assert.equal(subshellHitsBound.endState.cwdUncertain, false, 'subshell overflowing cwdSet must restore parent cwd on pop')

  // Loop-carried `cd` widening inside a subshell must mark the child uncertain while restoring the parent directory on pop.
  const subshellLoopWiden = analyzeShellFlow(
    '(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt); cat parent_ok.txt',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { checkUncertainCwd: true },
  )
  assert.equal(subshellLoopWiden.uncertainCwdBlocked, true, 'loop-carried cd inside subshell must block inner relative lookup')
  assert.equal(subshellLoopWiden.endState.cwdUncertain, false, 'subshell loop-carried cd must restore parent cwd on pop')
  assert.deepEqual([...subshellLoopWiden.endState.cwds], ['/synthetic/root'])
  assert.ok(
    subshellLoopWiden.candidates.some(c => c.raw === 'parent_ok.txt' && c.baseDir === '/synthetic/root'),
    'parent operand after subshell loop must resolve against original parent directory',
  )
  assert.ok(
    !subshellLoopWiden.candidates.some(c => c.raw === 'parent_ok.txt' && c.baseDir !== '/synthetic/root'),
    'parent operand after subshell loop must not inherit child loop directories',
  )
  const afterSubshellLoop = analyzeShellFlow(
    'cat parent_ok.txt',
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: subshellLoopWiden.endState.cwds,
      initialUncertain: subshellLoopWiden.endState.cwdUncertain,
      checkUncertainCwd: true,
    },
  )
  assert.equal(afterSubshellLoop.uncertainCwdBlocked, false, 'parent lookup after subshell loop-carried cd stays valid')

  // Loop-carried `cd` hitting the 16-entry bound ONLY during widening:
  // starting from 8 distinct bases, a single `cd sub` reaches 16 (still known),
  // whereas a repeating loop exceeds 16 on widening pass 2 and restores the parent on pop.
  const active8 = new Set(Array.from({ length: 8 }, (_, idx) => `/synthetic/d_${idx}`))
  const singleStepBound = analyzeShellFlow(
    '(cd sub; cat relative.txt)',
    undefined,
    { home: '/synthetic/home' },
    { initialBases: active8, checkUncertainCwd: true },
  )
  assert.equal(singleStepBound.uncertainCwdBlocked, false, 'single cd from 8 bases fills 16-entry cap without exceeding it')
  assert.equal(singleStepBound.endState.cwdUncertain, false)
  const singleIterLoopBound = analyzeShellFlow(
    '(for k in only_one; do cd sub; done; cat relative.txt)',
    undefined,
    { home: '/synthetic/home' },
    { initialBases: active8, checkUncertainCwd: true },
  )
  assert.equal(singleIterLoopBound.uncertainCwdBlocked, false, 'single-iteration for loop from 8 bases stays within 16-entry cap')
  const subshellLoopBound = analyzeShellFlow(
    '(for k in 1 2; do cd sub; done; cat relative.txt)',
    undefined,
    { home: '/synthetic/home' },
    { initialBases: active8, checkUncertainCwd: true },
  )
  assert.equal(subshellLoopBound.uncertainCwdBlocked, true, 'subshell loop cd exceeding 16-entry bound during widening must block inner relative lookup')
  assert.ok(subshellLoopBound.candidates.some(c => c.indeterminateReason === 'cwd'))
  assert.equal(subshellLoopBound.endState.cwdUncertain, false, 'subshell loop bound overflow must restore parent cwd on pop')

  // Enclosing loop must NOT suppress widening in a nested child subshell frame, while keeping total work O(N).
  const enclosedChildLoop = analyzeShellFlow(
    'for outer in a b; do (for inner in 1 2 3 4 5; do cd sub; done; cat relative.txt); done; cat parent_ok.txt',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { checkUncertainCwd: true },
  )
  assert.equal(enclosedChildLoop.uncertainCwdBlocked, true, 'enclosed child loop must widen and block inner relative lookup')
  assert.ok(enclosedChildLoop.candidates.some(c => c.indeterminateReason === 'cwd'), 'enclosed child loop must emit deferred cwd candidate')
  assert.equal(enclosedChildLoop.endState.cwdUncertain, false, 'enclosing parent frame must remain known after child subshell exits')
  assert.deepEqual([...enclosedChildLoop.endState.cwds], ['/synthetic/root'])
  assert.ok(
    enclosedChildLoop.candidates.some(c => c.raw === 'parent_ok.txt' && c.baseDir === '/synthetic/root'),
    'parent operand after enclosed child loop must resolve against original parent directory',
  )
  assert.ok(
    !enclosedChildLoop.candidates.some(c => c.raw === 'parent_ok.txt' && c.baseDir !== '/synthetic/root'),
    'parent operand must not inherit enclosed child loop directories',
  )

  // Variable-depth scaling check across distinct iterator names (>64 tracked + >128 overflowedAll)
  // verifies bounded overlay lookup keeps end-to-end work linear and preserves tracked/overflow semantics.
  const makeNestedDistinctLoops = (depth) => {
    const open = Array.from({ length: depth }, (_, idx) => `for k${idx} in a b; do (`).join(' ')
    const probe = depth > 150 ? 'cat "probe_${k0}" "$k150"' : `cat "probe_\${k0}" "$k${depth - 1}"`
    return `${open} ${probe} ${'); done'.repeat(depth)}`
  }
  const nested40 = makeNestedDistinctLoops(40)
  const nested160 = makeNestedDistinctLoops(160)
  analyzeShellFlow(nested40, '/synthetic/root', { home: '/synthetic/home' })
  const measureMedianMs = (script) => {
    const times = []
    for (let runIdx = 0; runIdx < 3; runIdx += 1) {
      const t0 = performance.now()
      analyzeShellFlow(script, '/synthetic/root', { home: '/synthetic/home' })
      times.push(performance.now() - t0)
    }
    times.sort((a, b) => a - b)
    return times[1]
  }
  const ms40 = measureMedianMs(nested40)
  const ms160 = measureMedianMs(nested160)
  assert.ok(ms160 < 500, `160-level distinct nested loops took ${ms160.toFixed(1)}ms`)
  assert.ok(ms160 <= Math.max(ms40 * 10, 50), `expected linear scaling across distinct overflowing overlays (40=${ms40.toFixed(1)}ms, 160=${ms160.toFixed(1)}ms)`)
  const nested160Res = analyzeShellFlow(nested160, '/synthetic/root', { home: '/synthetic/home' })
  assert.ok(nested160Res.candidates.some(c => c.raw === 'probe_a') && nested160Res.candidates.some(c => c.raw === 'probe_b'), 'tracked var k0 must still resolve concretely inside 160 nested overlays')
  assert.ok(nested160Res.candidates.some(c => c.indeterminateReason === 'opaque'), 'overflowed var k150 must fail closed as opaque')
  assert.equal(nested160Res.endState.localVars.size, 1, 'only outermost parent loop var k0 should remain after popping all nested overlays')
  assert.ok(nested160Res.endState.localVars.has('k0') && !nested160Res.endState.localVars.has('k1'))

  // Loop back-edge abstract cwd propagation: opaque cwd mutations, uncertain `cd -`,
  // and indeterminate `cd` targets placed AFTER an earlier relative operand in a repeating body
  // must propagate across the back edge so earlier operands receive the deferred cwd result.
  for (const [label, script, opts] of [
    ['back-edge popd', 'for i in 1 2; do cat relative.txt; popd; done', {}],
    ['back-edge glob cd', 'for i in 1 2; do cat relative.txt; cd *; done', {}],
    ['back-edge dynamic cd', 'for i in 1 2; do cat relative.txt; cd "$DYNAMIC_DIR"; done', {}],
    ['back-edge unresolved tilde cd', 'for i in 1 2; do cat relative.txt; cd ~otheruser_nonexistent_3639; done', {}],
    ['back-edge uncertain cd -', 'for i in 1 2; do cat relative.txt; cd -; done', { initialPrevUncertain: true }],
  ]) {
    const flow = analyzeShellFlow(script, '/synthetic/root', { home: '/synthetic/home' }, { ...opts, checkUncertainCwd: true })
    assert.equal(flow.uncertainCwdBlocked, true, `${label} must block earlier relative operand on iteration 2`)
    assert.ok(flow.candidates.some(c => c.indeterminateReason === 'cwd'), `${label} must emit deferred cwd candidate`)
  }
  const backEdgeKnownDash = analyzeShellFlow(
    'for i in 1 2; do cat relative.txt; cd -; done',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { initialPrevBases: new Set(['/synthetic/prev_dir']), initialPrevUncertain: false, checkUncertainCwd: true },
  )
  assert.equal(backEdgeKnownDash.uncertainCwdBlocked, false, 'known cd - back edge stays bounded and known')
  assert.ok(
    backEdgeKnownDash.candidates.some(c => c.raw === 'relative.txt' && c.baseDir === '/synthetic/root')
      && backEdgeKnownDash.candidates.some(c => c.raw === 'relative.txt' && c.baseDir === '/synthetic/prev_dir'),
    'known cd - back edge must check earlier relative operand against both current and previous dirs',
  )

  // Provable single-iteration `for` loop keeps normal single-`cd` semantics (both incoming and target dirs kept, cwd known).
  const singleIterRelCd = analyzeShellFlow(
    'for i in only_one; do cd sub; cat relative.txt; done',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { checkUncertainCwd: true },
  )
  assert.equal(singleIterRelCd.uncertainCwdBlocked, false)
  assert.equal(singleIterRelCd.endState.cwdUncertain, false)
  assert.ok(!singleIterRelCd.candidates.some(c => c.indeterminateReason === 'cwd'))
  assert.ok(singleIterRelCd.endState.cwds.has('/synthetic/root') && singleIterRelCd.endState.cwds.has(resolve('/synthetic/root', 'sub')))

  // Explicitly empty `for` headers (`for x in; do ...; done`) never execute their body,
  // leaving incoming cwd and variable bindings intact while still checking redirections on `done`.
  const emptyForFlow = analyzeShellFlow(
    'x=before; for x in; do cd sub; x=after; done; cat relative.txt "post_${x}"',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { checkUncertainCwd: true },
  )
  assert.equal(emptyForFlow.uncertainCwdBlocked, false)
  assert.equal(emptyForFlow.endState.cwdUncertain, false)
  assert.deepEqual([...emptyForFlow.endState.cwds], ['/synthetic/root'])
  assert.deepEqual(emptyForFlow.endState.localVars.get('x'), ['before'])
  assert.ok(
    emptyForFlow.candidates.some(c => c.raw === 'relative.txt' && c.baseDir === '/synthetic/root')
      && !emptyForFlow.candidates.some(c => c.raw === 'relative.txt' && c.baseDir !== '/synthetic/root'),
    'explicitly empty for loop must not mutate cwd',
  )
  assert.ok(
    emptyForFlow.candidates.some(c => c.raw === 'post_before')
      && !emptyForFlow.candidates.some(c => c.raw === 'post_after'),
    'explicitly empty for loop must preserve incoming variable bindings',
  )

  // Possibly failed `cd` retains both incoming previous directory and success-path previous directory,
  // and `&&` fallback restores both current and previous directory states after the chain ends.
  const failedCdPrevRetain = analyzeShellFlow(
    'cd sub; cd -; cat relative.txt',
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  assert.equal(failedCdPrevRetain.uncertainCwdBlocked, false)
  assert.ok(
    failedCdPrevRetain.endState.prevCwds.has('/synthetic/prev_in')
      && failedCdPrevRetain.endState.prevCwds.has('/synthetic/cur'),
    'possibly failed cd must retain both incoming prevCwd and success-path prevCwd',
  )
  assert.ok(
    failedCdPrevRetain.candidates.some(c => c.raw === 'relative.txt' && c.baseDir === '/synthetic/prev_in')
      && failedCdPrevRetain.candidates.some(c => c.raw === 'relative.txt' && c.baseDir === '/synthetic/cur'),
    'cd - after possibly failed cd must check operands against both incoming and success-path prevCwds',
  )
  const failedCdUncertainPrev = analyzeShellFlow(
    'cd sub; cd -; cat relative.txt',
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: true,
      checkUncertainCwd: true,
    },
  )
  assert.equal(failedCdUncertainPrev.uncertainCwdBlocked, true, 'possibly failed cd must not clear incoming prevCwdUncertain')
  assert.equal(failedCdUncertainPrev.endState.cwdUncertain, true)
  const tmpAbs = resolve(fakeHome, 'enterable-tmp')
  mkdirSync(tmpAbs, { recursive: true })
  const tmpArg = tmpAbs.replace(/\\/g, '/')
  const andChainPrevFallback = analyzeShellFlow(
    `cd "${tmpArg}" && cat in_and.txt; cd -; cat after_and.txt`,
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  assert.ok(
    andChainPrevFallback.candidates.some(c => c.raw === 'in_and.txt' && c.baseDir === tmpAbs)
      && !andChainPrevFallback.candidates.some(c => c.raw === 'in_and.txt' && c.baseDir === '/synthetic/cur'),
    'cd /abs && continuation narrows cwd to success target',
  )
  assert.ok(
    andChainPrevFallback.candidates.some(c => c.raw === 'after_and.txt' && c.baseDir === '/synthetic/prev_in')
      && andChainPrevFallback.candidates.some(c => c.raw === 'after_and.txt' && c.baseDir === '/synthetic/cur'),
    'after && chain ends, cd - must retain both incoming prevCwd and success-path prevCwd',
  )
  // Parenthesized `&&` continuation must join both cwd and prevCwd fallback before the first
  // unconditional command after `)`, while preserving narrowing when `&&` continues past `)`.
  const parenAndFallbackCwd = analyzeShellFlow(
    `cd "${tmpArg}" && (echo ok); cat first_after_paren.txt`,
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  assert.ok(
    parenAndFallbackCwd.candidates.some(c => c.raw === 'first_after_paren.txt' && c.baseDir === tmpAbs)
      && parenAndFallbackCwd.candidates.some(c => c.raw === 'first_after_paren.txt' && c.baseDir === '/synthetic/cur'),
    'first unconditional command after parenthesized && continuation must see both target dir and incoming cwd',
  )
  const parenAndFallbackPrev = analyzeShellFlow(
    `cd "${tmpArg}" && (echo ok); cd -; cat after_paren_dash.txt`,
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  assert.ok(
    parenAndFallbackPrev.candidates.some(c => c.raw === 'after_paren_dash.txt' && c.baseDir === '/synthetic/prev_in')
      && parenAndFallbackPrev.candidates.some(c => c.raw === 'after_paren_dash.txt' && c.baseDir === '/synthetic/cur'),
    'cd - immediately after parenthesized && continuation must retain both incoming and success-path prevCwd',
  )
  const parenAndContinuing = analyzeShellFlow(
    `cd "${tmpArg}" && (echo ok) && cat still_in_and.txt; cat after_continued_and.txt`,
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  assert.ok(
    parenAndContinuing.candidates.some(c => c.raw === 'still_in_and.txt' && c.baseDir === tmpAbs)
      && !parenAndContinuing.candidates.some(c => c.raw === 'still_in_and.txt' && c.baseDir === '/synthetic/cur'),
    'continuing && chain after parenthesized subshell must stay narrowed to target dir',
  )
  assert.ok(
    parenAndContinuing.candidates.some(c => c.raw === 'after_continued_and.txt' && c.baseDir === tmpAbs)
      && parenAndContinuing.candidates.some(c => c.raw === 'after_continued_and.txt' && c.baseDir === '/synthetic/cur'),
    'unconditional command after continued && chain must restore incoming cwd',
  )

  // Final pipeline stage (including after a parenthesized first stage) may run in the enclosing
  // shell (zsh / bash `lastpipe`) or an isolated subshell, so conservatively join both states;
  // non-final stages followed by `|` remain isolated.
  const pipeFinalStage = analyzeShellFlow(
    '(echo ok) | cd /tmp/pipe_dest; cat after_pipe.txt',
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  const pipeDestAbs = resolve('/tmp/pipe_dest')
  assert.ok(
    pipeFinalStage.endState.cwds.has('/synthetic/cur') && pipeFinalStage.endState.cwds.has(pipeDestAbs),
    'final pipeline stage cd must conservatively join unchanged and changed cwd',
  )
  assert.ok(
    pipeFinalStage.endState.prevCwds.has('/synthetic/prev_in') && pipeFinalStage.endState.prevCwds.has('/synthetic/cur'),
    'final pipeline stage cd must conservatively join incoming and success-path prevCwd',
  )
  assert.ok(
    pipeFinalStage.candidates.some(c => c.raw === 'after_pipe.txt' && c.baseDir === '/synthetic/cur')
      && pipeFinalStage.candidates.some(c => c.raw === 'after_pipe.txt' && c.baseDir === pipeDestAbs),
    'operand after parenthesized pipeline + final cd must be checked against both interpretations',
  )
  const pipeMidStage = analyzeShellFlow(
    '(echo ok) | cd /tmp/pipe_mid | cat; cat after_mid_pipe.txt',
    undefined,
    { home: '/synthetic/home' },
    { initialBases: new Set(['/synthetic/cur']), checkUncertainCwd: true },
  )
  assert.deepEqual([...pipeMidStage.endState.cwds], ['/synthetic/cur'], 'non-final pipeline stage cd stays isolated')
  assert.ok(
    pipeMidStage.candidates.some(c => c.raw === 'after_mid_pipe.txt' && c.baseDir === '/synthetic/cur')
      && !pipeMidStage.candidates.some(c => c.raw === 'after_mid_pipe.txt' && c.baseDir === resolve('/tmp/pipe_mid')),
  )
  const pipeLoopPopd = analyzeShellFlow(
    'for i in 1 2; do cat relative.txt; (echo ok) | popd; done',
    '/synthetic/cur',
    { home: '/synthetic/home' },
    { checkUncertainCwd: true },
  )
  assert.equal(pipeLoopPopd.uncertainCwdBlocked, true, 'final pipeline stage popd in loop body must widen across back edge')
  assert.ok(pipeLoopPopd.candidates.some(c => c.indeterminateReason === 'cwd'))

  // Negated `cd` (`! cd /abs && ...`) runs the `&&` continuation when `cd` fails,
  // so it must never narrow away the incoming current or previous directory.
  const negatedCdAnd = analyzeShellFlow(
    '! cd /tmp && cat in_neg_and.txt',
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  assert.ok(
    negatedCdAnd.candidates.some(c => c.raw === 'in_neg_and.txt' && c.baseDir === '/synthetic/cur'),
    'negated cd && continuation must retain incoming cwd',
  )
  assert.ok(
    negatedCdAnd.endState.prevCwds.has('/synthetic/prev_in') && negatedCdAnd.endState.prevCwds.has('/synthetic/cur'),
    'negated cd && continuation must retain incoming prevCwd',
  )
  const negatedCdDash = analyzeShellFlow(
    '! cd /tmp && cd -; cat in_neg_dash.txt',
    undefined,
    { home: '/synthetic/home' },
    {
      initialBases: new Set(['/synthetic/cur']),
      initialPrevBases: new Set(['/synthetic/prev_in']),
      initialPrevUncertain: false,
      checkUncertainCwd: true,
    },
  )
  assert.ok(
    negatedCdDash.candidates.some(c => c.raw === 'in_neg_dash.txt' && c.baseDir === '/synthetic/prev_in')
      && negatedCdDash.candidates.some(c => c.raw === 'in_neg_dash.txt' && c.baseDir === '/synthetic/cur'),
    'cd - inside negated cd && continuation must retain incoming prevCwd',
  )

  // Reassigning a case-insensitive binding across different casings must preserve the latest
  // value across overlay compaction (>8 nested scopes) and persisted-state cloning.
  const nestedCompactionPrefix = Array.from({ length: 10 }, (_, idx) => `(set pad${idx}=1 &`).join(' ')
  const nestedCompactionSuffix = ')'.repeat(10)
  const ciReassignScript = `set Foo=first.marker & set FOO=middle.marker & set Foo=latest.marker & ${nestedCompactionPrefix} type post_%Foo% post_%FOO% post_%foo% ${nestedCompactionSuffix}`
  const ciReassignFlow = analyzeShellFlow(ciReassignScript, '/synthetic/root', { home: '/synthetic/home' }, { dialect: 'cmd' })
  assert.ok(
    ciReassignFlow.candidates.some(c => c.raw === 'post_latest.marker'),
    'compacted overlay must resolve every casing to the latest assigned value',
  )
  assert.ok(
    !ciReassignFlow.candidates.some(c => c.raw === 'post_middle.marker' || c.raw === 'post_first.marker'),
    'overlay compaction must not resurrect an older case alias',
  )
  // Also verify persisted-state cloning across a subsequent submission and `mergeShellFlowEndStates`.
  const ciPersisted = analyzeShellFlow(
    'set Foo=first.marker & set FOO=middle.marker & set Foo=latest.marker',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { dialect: 'cmd' },
  ).endState
  const ciCloned = analyzeShellFlow(
    'echo ok # trigger dual-dialect clone',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { initialLocalVars: ciPersisted.localVars, dialect: 'auto' },
  ).endState
  for (const query of ['type %Foo%', 'type %FOO%', 'type %foo%']) {
    const res = analyzeShellFlow(query, '/synthetic/root', { home: '/synthetic/home' }, {
      initialLocalVars: ciCloned.localVars,
      dialect: 'cmd',
    })
    assert.ok(res.candidates.some(c => c.raw === 'latest.marker'), `${query} must resolve to latest.marker after persisted-state cloning`)
    assert.ok(
      !res.candidates.some(c => c.raw === 'middle.marker' || c.raw === 'first.marker'),
      `${query} must not resurrect older aliases after persisted-state cloning`,
    )
  }
  // Joining layered parent/child states when a newer spelling is assigned in a child overlay
  // must keep the newer case-insensitive value while still preserving exact case-sensitive keys
  // and retaining both feasible values when separate interpretations diverge.
  const ciEarlierState = analyzeShellFlow('set Foo=earlier.marker', '/synthetic/root', { home: '/synthetic/home' }, { dialect: 'cmd' }).endState
  const ciLaterLayered = analyzeShellFlow('set FOO=later.marker', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: ciEarlierState.localVars,
    dialect: 'cmd',
  }).endState
  const ciJoinedLayered = mergeShellFlowEndStates([ciLaterLayered], { home: '/synthetic/home' })
  for (const query of ['type %Foo%', 'type %FOO%', 'type %foo%']) {
    const res = analyzeShellFlow(query, '/synthetic/root', { home: '/synthetic/home' }, {
      initialLocalVars: ciJoinedLayered.localVars,
      dialect: 'cmd',
    })
    assert.ok(res.candidates.some(c => c.raw === 'later.marker'), `${query} must resolve to later.marker after layered join`)
    assert.ok(!res.candidates.some(c => c.raw === 'earlier.marker'), `${query} must not restore earlier parent alias after layered join`)
  }
  const ciExactPosix = analyzeShellFlow('cat "$Foo" "$FOO"', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: ciJoinedLayered.localVars,
    dialect: 'posix',
  })
  assert.ok(
    ciExactPosix.candidates.some(c => c.raw === 'earlier.marker')
      && ciExactPosix.candidates.some(c => c.raw === 'later.marker'),
    'exact POSIX lookup still distinguishes Foo and FOO after layered join',
  )
  const ciAutoBothReassign = analyzeShellFlow('set FOO=later.marker # trailing comment', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: ciEarlierState.localVars,
    dialect: 'auto',
  }).endState
  for (const query of ['type %Foo%', 'type %FOO%', 'type %foo%']) {
    const res = analyzeShellFlow(query, '/synthetic/root', { home: '/synthetic/home' }, {
      initialLocalVars: ciAutoBothReassign.localVars,
      dialect: 'cmd',
    })
    assert.ok(res.candidates.some(c => c.raw === 'later.marker'), `${query} must keep later.marker across dual-dialect join`)
    assert.ok(!res.candidates.some(c => c.raw === 'earlier.marker'), `${query} must not restore earlier.marker across dual-dialect join`)
  }
  const ciAutoDivergent = analyzeShellFlow('# ; set FOO=later.marker', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: ciEarlierState.localVars,
    dialect: 'auto',
  }).endState
  // Verify both feasible values survive both the initial join AND a subsequent dual-dialect clone.
  const ciAutoDivergentAfterClone = analyzeShellFlow('echo ok # clone joined lowerMap', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: ciAutoDivergent.localVars,
    dialect: 'auto',
  }).endState
  for (const query of ['type %Foo%', 'type %FOO%', 'type %foo%']) {
    const res = analyzeShellFlow(query, '/synthetic/root', { home: '/synthetic/home' }, {
      initialLocalVars: ciAutoDivergentAfterClone.localVars,
      dialect: 'cmd',
    })
    assert.ok(
      res.candidates.some(c => c.raw === 'earlier.marker') && res.candidates.some(c => c.raw === 'later.marker'),
      `${query} must retain both feasible values from divergent interpretations`,
    )
  }
  // An unrelated `PWD` deletion (from a verified standalone `cd`) in a child overlay must not
  // cause `getLocalVarEntryCI` to abandon a joined `lowerMap` entry for another folded key.
  const ciWithTrackedPwd = analyzeShellFlow(
    'set PWD=/synthetic/old_pwd & set Foo=earlier.marker',
    '/synthetic/root',
    { home: '/synthetic/home' },
    { dialect: 'cmd' },
  ).endState
  const ciDivergentWithPwd = analyzeShellFlow('# ; set FOO=later.marker', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: ciWithTrackedPwd.localVars,
    dialect: 'auto',
  }).endState
  for (const query of [`cd "${tmpArg}"\ntype tag_%Foo%`, `cd "${tmpArg}"\ntype tag_%FOO%`, `cd "${tmpArg}"\ntype tag_%foo%`]) {
    const res = analyzeShellFlow(query, '/synthetic/root', { home: '/synthetic/home' }, {
      initialLocalVars: ciDivergentWithPwd.localVars,
      dialect: 'cmd',
    })
    assert.ok(
      res.candidates.some(c => c.raw === 'tag_earlier.marker') && res.candidates.some(c => c.raw === 'tag_later.marker'),
      `${query} must retain both joined concrete values after unrelated PWD refresh`,
    )
    assert.ok(
      !res.candidates.some(c => c.raw === 'tag_'),
      `${query} must not introduce an empty fallback value after unrelated PWD refresh`,
    )
  }
  // When `PWD` itself is refreshed by a verified `cd`, stale `PWD` is still cleared while any surviving
  // non-deleted alias for `pwd` remains intact.
  const ciPwdCleared = analyzeShellFlow(`cd "${tmpArg}"\ntype pwd_%PWD%`, '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: ciDivergentWithPwd.localVars,
    dialect: 'cmd',
  })
  assert.ok(ciPwdCleared.candidates.some(c => c.raw === `pwd_${tmpAbs}`), 'refreshed PWD resolves to new cwd')
  assert.ok(!ciPwdCleared.candidates.some(c => c.raw === 'pwd_/synthetic/old_pwd'), 'refreshed PWD drops stale parent PWD')

  // Joining a state with ambient (or uppercase) PWD and a sibling state with an explicit lowercase `pwd`
  // alias must keep the ambient alternative symbolic so a verified `cd` resolves to BOTH the new cwd
  // and the surviving lowercase alias (matching every value obtained by refreshing each state separately),
  // without retaining the former cwd.
  for (const [label, state1Script] of [
    ['ambient PWD vs explicit lowercase pwd', 'echo ok'],
    ['explicit uppercase PWD vs explicit lowercase pwd', 'set PWD=/synthetic/explicit_old_pwd'],
  ]) {
    const s1 = analyzeShellFlow(state1Script, '/synthetic/old_cwd', { home: '/synthetic/home' }, { dialect: 'cmd' }).endState
    const s2 = analyzeShellFlow('set pwd=explicit_lower_pwd', '/synthetic/old_cwd', { home: '/synthetic/home' }, { dialect: 'cmd' }).endState
    const joinedPwd = mergeShellFlowEndStates([s1, s2], { home: '/synthetic/home' })
    const r1 = analyzeShellFlow(`cd "${tmpArg}"\ntype p_%PWD%`, undefined, { home: '/synthetic/home' }, {
      initialBases: s1.cwds,
      initialLocalVars: s1.localVars,
      dialect: 'cmd',
    })
    const r2 = analyzeShellFlow(`cd "${tmpArg}"\ntype p_%PWD%`, undefined, { home: '/synthetic/home' }, {
      initialBases: s2.cwds,
      initialLocalVars: s2.localVars,
      dialect: 'cmd',
    })
    const rJoined = analyzeShellFlow(`cd "${tmpArg}"\ntype p_%PWD%`, undefined, { home: '/synthetic/home' }, {
      initialBases: joinedPwd.cwds,
      initialLocalVars: joinedPwd.localVars,
      dialect: 'cmd',
    })
    const separateMarkers = new Set([...r1.candidates, ...r2.candidates].map(c => c.raw).filter(r => r.startsWith('p_')))
    const joinedMarkers = new Set(rJoined.candidates.map(c => c.raw).filter(r => r.startsWith('p_')))
    assert.ok(separateMarkers.has(`p_${tmpAbs}`) && separateMarkers.has('p_explicit_lower_pwd'), `${label}: separate refresh baseline`)
    for (const expected of separateMarkers) {
      assert.ok(joinedMarkers.has(expected), `${label}: joined refresh must retain ${expected}`)
    }
    assert.ok(!joinedMarkers.has('p_/synthetic/old_cwd'), `${label}: joined refresh must not retain former ambient cwd`)
    assert.ok(!joinedMarkers.has('p_/synthetic/explicit_old_pwd'), `${label}: joined refresh must not retain stale uppercase PWD`)
  }
  // A mixed binding (explicit absolute PWD + symbolic ambient PWD) under an uncertain cwd must
  // retain uncertainty during `isAbsoluteAfterExpansion` (keeping the deferred cwd refusal),
  // while the same binding after a verified `cd` resolves both concrete alternatives cleanly.
  {
    const sAmbient = analyzeShellFlow('echo ok', '/synthetic/old_cwd', { home: '/synthetic/home' }, { dialect: 'posix' }).endState
    const sExplicitAbs = analyzeShellFlow('PWD=/synthetic/explicit_abs', '/synthetic/old_cwd', { home: '/synthetic/home' }, { dialect: 'posix' }).endState
    const mixedPwdJoined = mergeShellFlowEndStates([sAmbient, sExplicitAbs], { home: '/synthetic/home' })
    const underUncertainCwd = analyzeShellFlow('cat "$PWD/file.txt"', undefined, { home: '/synthetic/home' }, {
      initialBases: mixedPwdJoined.cwds,
      initialLocalVars: mixedPwdJoined.localVars,
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(underUncertainCwd.uncertainCwdBlocked, true, 'mixed explicit+ambient PWD under uncertain cwd must remain blocked')
    assert.ok(underUncertainCwd.candidates.some(c => c.indeterminateReason === 'cwd'), 'mixed explicit+ambient PWD under uncertain cwd must emit deferred cwd marker')
    const sAmbientCmd = analyzeShellFlow('echo ok', '/synthetic/old_cwd', { home: '/synthetic/home' }, { dialect: 'cmd' }).endState
    const sLowerAbsCmd = analyzeShellFlow('set pwd=/synthetic/explicit_abs', '/synthetic/old_cwd', { home: '/synthetic/home' }, { dialect: 'cmd' }).endState
    const mixedCmdPwd = mergeShellFlowEndStates([sAmbientCmd, sLowerAbsCmd], { home: '/synthetic/home' })
    const cmdUncertain = analyzeShellFlow('cat "%PWD%/file.txt"', undefined, { home: '/synthetic/home' }, {
      initialBases: mixedCmdPwd.cwds,
      initialLocalVars: mixedCmdPwd.localVars,
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'cmd',
    })
    assert.equal(cmdUncertain.uncertainCwdBlocked, true, 'mixed cmd lower+ambient PWD under uncertain cwd must remain blocked')
    assert.ok(cmdUncertain.candidates.some(c => c.indeterminateReason === 'cwd'))
    const cmdVerified = analyzeShellFlow(`cd "${tmpArg}"\ncat "%PWD%/file.txt"`, undefined, { home: '/synthetic/home' }, {
      initialBases: mixedCmdPwd.cwds,
      initialLocalVars: mixedCmdPwd.localVars,
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'cmd',
    })
    assert.equal(cmdVerified.uncertainCwdBlocked, false, 'verified cd clears uncertainty for mixed cmd PWD binding')
    assert.ok(
      cmdVerified.candidates.some(c => c.raw === `${tmpAbs}/file.txt`)
        && cmdVerified.candidates.some(c => c.raw === '/synthetic/explicit_abs/file.txt'),
      'verified cd resolves both concrete alternatives of mixed PWD binding',
    )
    assert.ok(!cmdVerified.candidates.some(c => c.indeterminateReason !== undefined))

    // Assignment BEFORE directory verification must carry uncertainty from an ambient PWD
    // onto the destination variable alongside known candidate strings, while an assignment
    // AFTER a verified `cd` captures its concrete value(s) with no uncertainty.
    const assignBeforeVerifyPosix = analyzeShellFlow('X="$PWD"', undefined, { home: '/synthetic/home' }, {
      initialBases: mixedPwdJoined.cwds,
      initialLocalVars: mixedPwdJoined.localVars,
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    const xBeforeEntry = assignBeforeVerifyPosix.endState.localVars.get('X')
    assert.ok(
      xBeforeEntry?.includes('/synthetic/explicit_abs') && xBeforeEntry?.includes('/synthetic/old_cwd'),
      'assignment under uncertain cwd retains known candidate strings',
    )
    assert.ok(
      xBeforeEntry?.some(v => typeof v === 'symbol'),
      'assignment under uncertain cwd retains uncertainty sentinel on destination variable',
    )
    const useAssignedBeforeVerify = analyzeShellFlow('X="$PWD"; cat "$X/file.txt"', undefined, { home: '/synthetic/home' }, {
      initialBases: mixedPwdJoined.cwds,
      initialLocalVars: mixedPwdJoined.localVars,
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(useAssignedBeforeVerify.uncertainCwdBlocked, true, 'using variable assigned from unverified mixed PWD stays blocked')
    assert.ok(useAssignedBeforeVerify.candidates.some(c => c.indeterminateReason === 'cwd'))
    const pureAmbientAssignBeforeVerify = analyzeShellFlow('X="$PWD"; cat "$X/file.txt"', '/synthetic/old_cwd', { home: '/synthetic/home' }, {
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(pureAmbientAssignBeforeVerify.uncertainCwdBlocked, true, 'using variable assigned from unverified ambient PWD stays blocked')
    assert.ok(pureAmbientAssignBeforeVerify.candidates.some(c => c.indeterminateReason === 'cwd'))
    const unrelatedAssignUnderUncertain = analyzeShellFlow('Y=/synthetic/safe_abs; cat "$Y/file.txt"', '/synthetic/old_cwd', { home: '/synthetic/home' }, {
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(unrelatedAssignUnderUncertain.uncertainCwdBlocked, false, 'unrelated absolute assignment under uncertain cwd stays allowed')
    const assignAfterVerifyPosix = analyzeShellFlow(`cd "${tmpArg}"\nX="$PWD"\ncd /synthetic/later\ncat "$X/file.txt"`, '/synthetic/old_cwd', { home: '/synthetic/home' }, {
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(assignAfterVerifyPosix.uncertainCwdBlocked, false)
    assert.ok(assignAfterVerifyPosix.candidates.some(c => c.raw === `${tmpAbs}/file.txt`), 'assignment after verified cd captures target dir')
    assert.ok(!assignAfterVerifyPosix.candidates.some(c => c.raw === '/synthetic/later/file.txt'), 'captured value stays bound to assignment-time cwd')
    assert.ok(!assignAfterVerifyPosix.candidates.some(c => c.indeterminateReason !== undefined))
    const assignAfterVerifyCmd = analyzeShellFlow(`cd "${tmpArg}"\nset X=%PWD%\ncat "%X%/file.txt"`, undefined, { home: '/synthetic/home' }, {
      initialBases: mixedCmdPwd.cwds,
      initialLocalVars: mixedCmdPwd.localVars,
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'cmd',
    })
    assert.equal(assignAfterVerifyCmd.uncertainCwdBlocked, false)
    assert.ok(
      assignAfterVerifyCmd.candidates.some(c => c.raw === `${tmpAbs}/file.txt`)
        && assignAfterVerifyCmd.candidates.some(c => c.raw === '/synthetic/explicit_abs/file.txt'),
      'cmd assignment after verified cd captures both concrete alternatives',
    )
    assert.ok(!assignAfterVerifyCmd.candidates.some(c => c.indeterminateReason !== undefined))

    // Absolute-path and `cd` recovery certainty checks must treat plain ambient `$PWD` as
    // uncertain under `cwdUncertain === true`, while literal absolute paths remain allowed.
    const absPrefixAmbientPwd = analyzeShellFlow('cat "/safe/$PWD/file.txt"', '/synthetic/old_cwd', { home: '/synthetic/home' }, {
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(absPrefixAmbientPwd.uncertainCwdBlocked, true, 'absolute prefix + plain ambient PWD under uncertain cwd must block')
    assert.ok(absPrefixAmbientPwd.candidates.some(c => c.indeterminateReason === 'cwd'))
    const cdAmbientDefault = analyzeShellFlow('cd "${PWD:-/tmp}"', '/synthetic/old_cwd', { home: '/synthetic/home' }, {
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(cdAmbientDefault.uncertainCwdBlocked, true, 'cd using ambient PWD default under uncertain cwd must block')
    assert.equal(cdAmbientDefault.endState.cwdUncertain, true, 'cd using ambient PWD default must not clear cwdUncertain')
    const literalAbsControl = analyzeShellFlow('cat /synthetic/literal/file.txt', '/synthetic/old_cwd', { home: '/synthetic/home' }, {
      initialUncertain: true,
      checkUncertainCwd: true,
      dialect: 'posix',
    })
    assert.equal(literalAbsControl.uncertainCwdBlocked, false, 'fully literal absolute path under uncertain cwd stays allowed')
    assert.ok(!literalAbsControl.candidates.some(c => c.indeterminateReason === 'cwd'))

    // Nested parameter patterns (`#`, `%`, `/`) referencing an unverified ambient `PWD` must
    // propagate uncertainty into assigned variables, while a verified cwd captures the concrete trim.
    for (const [label, script] of [
      ['prefix trim pattern', 'SRC=/synthetic/old_cwd/file.txt; X="${SRC#$PWD/}"'],
      ['suffix trim pattern', 'SRC=prefix_/synthetic/old_cwd; X="${SRC%$PWD}"'],
      ['replace pattern', 'SRC=/synthetic/old_cwd/file.txt; X="${SRC/$PWD/rep}"'],
      ['replace replacement', 'SRC=old/file.txt; X="${SRC/old/$PWD}"'],
    ]) {
      const flow = analyzeShellFlow(`${script}; cat "/safe/$X"`, '/synthetic/old_cwd', { home: '/synthetic/home' }, {
        initialUncertain: true,
        checkUncertainCwd: true,
        dialect: 'posix',
      })
      const entry = flow.endState.localVars.get('X')
      assert.ok(entry?.some(v => typeof v === 'symbol'), `${label}: assignment under uncertain cwd must retain uncertainty sentinel`)
      assert.equal(flow.uncertainCwdBlocked, true, `${label}: operand using trimmed variable under uncertain cwd must block`)
      assert.ok(flow.candidates.some(c => c.indeterminateReason === 'cwd'))
    }
    if (process.platform !== 'win32') {
      const verifiedTrimControl = analyzeShellFlow(
        'cd /tmp\nSRC=/tmp/file.txt\nX="${SRC#$PWD/}"\ncat "/safe/$X"',
        '/synthetic/old_cwd',
        { home: '/synthetic/home' },
        { initialUncertain: true, checkUncertainCwd: true, dialect: 'posix' },
      )
      assert.equal(verifiedTrimControl.uncertainCwdBlocked, false)
      assert.deepEqual(verifiedTrimControl.endState.localVars.get('X'), ['file.txt'])
      assert.ok(verifiedTrimControl.candidates.some(c => c.raw === '/safe/file.txt'))
      assert.ok(!verifiedTrimControl.candidates.some(c => c.indeterminateReason !== undefined))
    }

    // Parameter replacement must enforce output-length, variant-count, and step budgets during
    // generation while preserving concrete alternatives within the existing limit.
    const oversizedReplace = analyzeShellFlow(
      `A=${'a'.repeat(500)}; B=${'b'.repeat(50)}; X="\${A//a/$B}"; cat "/safe/$X"`,
      '/synthetic/root',
      { home: '/synthetic/home' },
      { dialect: 'posix' },
    )
    const oversizedEntry = oversizedReplace.endState.localVars.get('X')
    assert.ok(oversizedEntry?.every(v => typeof v !== 'string' || v.length <= 4096), 'oversized global replacement must not retain strings over 4096 chars')
    assert.ok(oversizedEntry?.some(v => typeof v === 'symbol'), 'oversized global replacement must mark uncertainty')
    assert.ok(oversizedReplace.candidates.some(c => c.indeterminateReason === 'opaque'))

    const variantCapReplace = analyzeShellFlow(
      'SRC=a1; for s in a2 a3 a4; do SRC=$s; done; REP=r1; for r in r2 r3 r4; do REP=$r; done; X="${SRC//a/$REP}"; cat "/safe/$X"',
      '/synthetic/root',
      { home: '/synthetic/home' },
      { dialect: 'posix' },
    )
    const variantCapStrings = (variantCapReplace.endState.localVars.get('X') ?? []).filter(v => typeof v === 'string')
    assert.equal(variantCapStrings.length, 8, 'replacement variant cap retains up to 8 distinct values')
    assert.ok(variantCapReplace.candidates.some(c => c.indeterminateReason === 'limit'), 'replacement exceeding 8 distinct variants reports limit')

    const stepCapReplace = analyzeShellFlow(
      'SRC=z1; for s in z2 z3 z4 z5; do SRC=$s; done; PAT=p1; for p in p2 p3 p4 p5; do PAT=$p; done; REP=r1; for r in r2 r3; do REP=$r; done; X="${SRC//$PAT/$REP}"; cat "/safe/$X"',
      '/synthetic/root',
      { home: '/synthetic/home' },
      { dialect: 'posix' },
    )
    const stepCapStrings = (stepCapReplace.endState.localVars.get('X') ?? []).filter(v => typeof v === 'string')
    assert.ok(stepCapStrings.length <= 5, 'deduplicated outputs stay within distinct count')
    assert.ok(stepCapReplace.candidates.some(c => c.indeterminateReason === 'limit'), 'replacement exceeding 64 evaluation steps reports limit even when deduplicated outputs fit')

    const boundedControlReplace = analyzeShellFlow(
      'SRC=a1; true && SRC=a2; REP=x; true && REP=y; X="${SRC//a/$REP}"; cat "/safe/$X"',
      '/synthetic/root',
      { home: '/synthetic/home' },
      { dialect: 'posix' },
    )
    const controlStrings = (boundedControlReplace.endState.localVars.get('X') ?? []).filter(v => typeof v === 'string').sort()
    assert.deepEqual(controlStrings, ['x1', 'x2', 'y1', 'y2'], 'concrete replacement alternatives within limit are all preserved')
    assert.ok(!boundedControlReplace.candidates.some(c => c.indeterminateReason !== undefined), 'concrete replacement within limit emits no indeterminate candidate')
  }

  // Saturated overlays (`overflowedAll`) must treat exact and case-insensitive Windows spellings
  // identically (using a prepopulated state so lookup results are distinct from assignment operands)
  // and retain concrete values joined with a saturated sibling state.
  const satCmdState = analyzeShellFlow(
    `set Foo=tracked_mixed_marker & ${Array.from({ length: 135 }, (_, idx) => `set v${idx}=1`).join(' & ')}`,
    '/synthetic/root',
    { home: '/synthetic/home' },
    { dialect: 'cmd' },
  ).endState
  assert.equal(satCmdState.localVars.overflowedAll, true, '135 distinct bindings must trigger overflowedAll saturation')
  const satExactLookup = analyzeShellFlow('type %Foo%', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: satCmdState.localVars,
    dialect: 'cmd',
  })
  const satCiLookup = analyzeShellFlow('type %FOO%', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: satCmdState.localVars,
    dialect: 'cmd',
  })
  const satUnknownLookup = analyzeShellFlow('type %UNKNOWN_ALIAS%', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: satCmdState.localVars,
    dialect: 'cmd',
  })
  assert.ok(satExactLookup.candidates.some(c => c.raw === 'tracked_mixed_marker'), 'exact spelling under saturation retains concrete tracked marker')
  assert.ok(satCiLookup.candidates.some(c => c.raw === 'tracked_mixed_marker'), 'case-insensitive spelling under saturation retains concrete tracked marker')
  assert.equal(
    satExactLookup.candidates.some(c => c.indeterminateReason === 'opaque'),
    satCiLookup.candidates.some(c => c.indeterminateReason === 'opaque'),
    'exact and mixed-case cmd lookups must follow the same uncertainty rule under saturation',
  )
  assert.equal(satExactLookup.candidates.some(c => c.indeterminateReason === 'opaque'), true)
  assert.ok(!satUnknownLookup.candidates.some(c => c.raw === 'tracked_mixed_marker'))
  assert.equal(satUnknownLookup.candidates.some(c => c.indeterminateReason === 'opaque'), true, 'unknown alias under saturation remains opaque')
  const nonSatCmdState = analyzeShellFlow('set Foo=non_sat_marker & set v0=1', '/synthetic/root', { home: '/synthetic/home' }, { dialect: 'cmd' }).endState
  for (const query of ['type %Foo%', 'type %FOO%']) {
    const res = analyzeShellFlow(query, '/synthetic/root', { home: '/synthetic/home' }, { initialLocalVars: nonSatCmdState.localVars, dialect: 'cmd' })
    assert.ok(res.candidates.some(c => c.raw === 'non_sat_marker'), `${query} resolves tracked marker when unsaturated`)
    assert.equal(res.candidates.some(c => c.indeterminateReason !== undefined), false, `${query} emits no opaque candidate when unsaturated`)
  }
  const knownBranchState = analyzeShellFlow('x=concrete_join_marker', '/synthetic/root', { home: '/synthetic/home' }).endState
  const satBranchState = analyzeShellFlow(
    Array.from({ length: 135 }, (_, idx) => `u${idx}=1`).join('; '),
    '/synthetic/root',
    { home: '/synthetic/home' },
  ).endState
  assert.equal(satBranchState.localVars.overflowedAll, true)
  const joinedKnownAndSat = mergeShellFlowEndStates([knownBranchState, satBranchState], { home: '/synthetic/home' })
  const joinedLookup = analyzeShellFlow('cat "$x"', '/synthetic/root', { home: '/synthetic/home' }, {
    initialLocalVars: joinedKnownAndSat.localVars,
  })
  assert.ok(
    joinedLookup.candidates.some(c => c.raw === 'concrete_join_marker'),
    'joining a known binding with a saturated state must retain the concrete candidate',
  )
  assert.ok(
    joinedLookup.candidates.some(c => c.indeterminateReason === 'opaque'),
    'joining a known binding with a saturated state must also retain the opaque alternative',
  )
  // Concrete secret match via mixed-case cmd alias under saturation still beats deferred opaque error.
  const satCmdConcreteSecret = await run('bash', {
    command: `cmd /c "set Foo=../example/bot/secrets.json & ${Array.from({ length: 135 }, (_, idx) => `set v${idx}=1`).join(' & ')} & type %FOO%"`,
  })
  assert.equal(satCmdConcreteSecret.ran, false)
  assert.match(satCmdConcreteSecret.error, /host state, secret store/i)

  // Inline shell inside an explicitly empty `for` loop must not import deferred cwd markers,
  // while still enforcing concrete protected-path checks and `done` redirections.
  const emptyInlineFlow = analyzeShellFlow(
    "for i in; do sh -c 'for j in 1 2; do cd sub; done; cat relative.txt'; done; cat after_empty.txt",
    '/synthetic/root',
    { home: '/synthetic/home' },
    { checkUncertainCwd: true },
  )
  assert.equal(emptyInlineFlow.uncertainCwdBlocked, false)
  assert.equal(emptyInlineFlow.endState.cwdUncertain, false)
  assert.ok(!emptyInlineFlow.candidates.some(c => c.indeterminateReason === 'cwd'), 'inline shell inside explicitly empty loop must not emit deferred cwd marker')
  assert.deepEqual([...emptyInlineFlow.endState.cwds], ['/synthetic/root'])

  // Direct shell (`bash`) and inline shell (`sh -c`) guards propagate deferred cwd uncertainty,
  // while known-cwd / single-iteration / empty loops stay allowed and concrete protected-path hits still take precedence.
  const CWD_RE = /working directory could not be statically resolved/i
  for (const [label, cmd] of [
    ['direct bash subshell loop cd', '(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt)'],
    ['direct bash enclosed child loop cd', 'for outer in a b; do (for inner in 1 2 3 4 5; do cd sub; done; cat relative.txt); done'],
    ['inline sh -c loop cd', "sh -c 'for i in 1 2 3 4 5; do cd sub; done; cat relative.txt'"],
    ['direct bash back-edge popd', 'for i in 1 2; do cat relative.txt; popd; done'],
    ['direct bash back-edge glob cd', 'for i in 1 2; do cat relative.txt; cd *; done'],
    ['direct bash glob for header relative cd', 'for i in *; do cd sub; cat relative.txt; done'],
    ['direct bash brace-expanded for header relative cd', 'for i in {1..2}; do cd sub; cat relative.txt; done'],
    ['direct bash repeating inner loop inside single-iter outer', 'for o in only_one; do for i in 1 2; do cd sub; done; cat relative.txt; done'],
    ['direct bash single-iter popd before relative operand', 'for i in only_one; do popd; cat relative.txt; done'],
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected cwd uncertainty refusal (${label})`)
    assert.match(res.error, CWD_RE, label)
    assert.doesNotMatch(res.error, /API token|private Bot/i, label)
  }
  // Known-cwd, provable single-iteration, and explicitly empty loops remain allowed.
  assert.equal((await run('bash', { command: 'for outer in a b; do (for inner in 1 2 3 4 5; do cd /tmp; done; cat relative.txt); done' })).ran, true)
  assert.equal((await run('bash', { command: "sh -c 'for i in 1 2 3 4 5; do cd /tmp; done; cat relative.txt'" })).ran, true)
  assert.equal((await run('bash', { command: 'for i in only_one; do cd sub; cat relative.txt; done' })).ran, true)
  assert.equal((await run('bash', { command: 'for i in "only one"; do cd sub; cat relative.txt; done' })).ran, true)
  assert.equal((await run('bash', { command: 'for i in only_one; do cat relative.txt; popd; done' })).ran, true)
  assert.equal((await run('bash', { command: 'for i in; do cd sub; done; cat relative.txt' })).ran, true)
  assert.equal((await run('bash', { command: 'for outer in 1 2; do for inner in; do cd sub; done; cat relative.txt; done' })).ran, true)
  assert.equal((await run('bash', { command: "for i in; do sh -c 'for j in 1 2; do cd sub; done; cat relative.txt'; done" })).ran, true)
  // Concrete protected-path checks inside an inline shell in an empty loop and `done` redirections remain enforced.
  const emptyLoopInlineSecret = await run('bash', { command: "for i in; do sh -c 'cat ../example/bot/secrets.json'; done" })
  assert.equal(emptyLoopInlineSecret.ran, false)
  assert.match(emptyLoopInlineSecret.error, /host state, secret store/i)
  const emptyLoopDoneRedir = await run('bash', { command: 'for i in; do echo ok; done > ../example/bot/secrets.json' })
  assert.equal(emptyLoopDoneRedir.ran, false)
  assert.match(emptyLoopDoneRedir.error, /host state, secret store/i)
  // Back-edge absolute `cd` to an open parent must expose iteration-2 secret reads.
  const backEdgeAbsSecret = await run('bash', {
    command: 'for i in 1 2; do cat bot/secrets.json; cd ../example; done',
  })
  assert.equal(backEdgeAbsSecret.ran, false)
  assert.match(backEdgeAbsSecret.error, /host state, secret store/i)
  // Concrete protected-path match still takes precedence over deferred cwd uncertainty.
  const cwdConcretePrecedence = await run('bash', {
    command: '(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt); cat ../example/bot/secrets.json',
  })
  assert.equal(cwdConcretePrecedence.ran, false)
  assert.match(cwdConcretePrecedence.error, /host state, secret store/i)

  // Synthetic two-volume layout (C:\ caller cwd vs D:\ protected roots):
  // deferred cwd refusal must not depend on resolving `/**` against the caller's drive,
  // while concrete protected-path hits on D:\ still take precedence over deferred cwd.
  assert.equal(win32Path.resolve('C:\\work', '/'), 'C:\\', 'sanity: win32 root resolution scopes /** to caller drive')
  {
    const twoVolResolved = []
    const twoVolCtx = fakeContext()
    const twoVolDiaryId = 'd1a40000-2222-4222-8333-444444444444'
    const twoVolState = {
      version: 1,
      mainBotIds: ['a'],
      privateArchives: [],
      workspaceId: 'w-tv',
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
        [twoVolDiaryId]: { id: twoVolDiaryId, name: 'Diary', role: 'Notes', sessionId: twoVolDiaryId, createdAt: 3, workDir: 'D:\\diary', private: true },
      },
      rooms: {},
    }
    const twoVolRt = {
      ctx: twoVolCtx,
      state: twoVolState,
      home: 'D:\\dsh\\bot',
      dshHome: 'D:\\dsh',
      statePath: 'D:\\dsh\\bot\\state.json',
      botOf: id => twoVolState.bots[id],
      chatOf: id => id,
      groupSessionsOf: () => [],
      workDirOf: ({ botId }) => twoVolState.bots[botId]?.workDir,
      defaultTeamFolder: () => 'D:\\dsh\\bot\\workspace',
      teamFolder: () => 'D:\\dsh\\bot\\workspace',
      sessionFolder: session => session?.header?.cwd ?? 'C:\\work',
      selfOf: sessionId => (twoVolState.bots[sessionId] ? sessionId : undefined),
      readSessionHeader: async () => undefined,
      groupOwners: new Map(),
      taskOwners: new Map(),
      realBeyond: async (p) => {
        twoVolResolved.push(p)
        const norm = p.replace(/\\/g, '/')
        const idx = norm.search(/[A-Za-z]:\/[^:]*$/)
        return idx !== -1 ? norm.slice(idx) : norm
      },
      inData: async () => false,
    }
    installPrivacy(twoVolRt)
    const twoVolGuard = twoVolCtx.listeners.get('tools/execute')[0]
    const runTwoVol = async (command, sessionId = 'b') => {
      twoVolResolved.length = 0
      let ran = false
      const agent = { id: sessionId, session: { id: sessionId, header: { cwd: 'C:\\work' } } }
      try {
        await twoVolGuard({ name: 'bash', arguments: { command }, agent, callId: 'tv1', signal: AbortSignal.timeout(60_000) }, async () => { ran = true })
        return { ran }
      } catch (error) {
        return { ran, error: error.message }
      }
    }
    const tvCwd = await runTwoVol('(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt)', 'b')
    assert.equal(tvCwd.ran, false, 'two-volume deferred cwd must block even when protected roots live on D:\\')
    assert.match(tvCwd.error, CWD_RE)
    assert.ok(
      !twoVolResolved.some(p => p === '/' || /^[a-z]:[\\/]?$/i.test(p)),
      'deferred cwd recording must not resolve volume root /**',
    )
    // Non-Bot caller with a private Bot on D:\ still receives deferred cwd refusal from guardFiles.
    const tvNonBot = await runTwoVol('(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt)', 'external-session')
    assert.equal(tvNonBot.ran, false)
    assert.match(tvNonBot.error, CWD_RE)
    assert.ok(!twoVolResolved.some(p => p === '/' || /^[a-z]:[\\/]?$/i.test(p)))
    // Concrete private-Bot hit on D:\ takes precedence over deferred cwd.
    const tvConcreteBot = await runTwoVol("(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt); cat 'D:\\diary\\notes.txt'", 'b')
    assert.equal(tvConcreteBot.ran, false)
    assert.match(tvConcreteBot.error, /Diary is a private Bot/i)
    // With no private Bots, Bot caller still gets deferred cwd from API/host/secret guards on D:\,
    // and concrete host-store hits on D:\ still take precedence over deferred cwd.
    twoVolState.bots[twoVolDiaryId].private = false
    const tvHostOnly = await runTwoVol('(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt)', 'b')
    assert.equal(tvHostOnly.ran, false)
    assert.match(tvHostOnly.error, CWD_RE)
    assert.ok(!twoVolResolved.some(p => p === '/' || /^[a-z]:[\\/]?$/i.test(p)))
    const tvConcreteHost = await runTwoVol("(for i in 1 2 3 4 5; do cd sub; done; cat relative.txt); cat 'D:\\dsh\\bot\\secrets.json'", 'b')
    assert.equal(tvConcreteHost.ran, false)
    assert.match(tvConcreteHost.error, /host state, secret store/i)
    // Two-volume non-cwd indeterminate expansions (`limit`, `tilde`) must also fail closed
    // even when caller cwd is on C:\ and protected roots reside on D:\.
    const tvLimitCmd = 'A=x1; if command true; then A=D:; fi; B=/s1; if command true; then B=/s2; fi; if command true; then B=/s3; fi; if command true; then B=/s4; fi; if command true; then B=/dsh/bot/state.json; fi; cat "${A}${B}"'
    const tvLimitHost = await runTwoVol(tvLimitCmd, 'b')
    assert.equal(tvLimitHost.ran, false, 'two-volume >8 expansion must block host target on D:\\')
    assert.match(tvLimitHost.error, LIMIT_RE)
    twoVolState.bots[twoVolDiaryId].private = true
    const tvLimitBotCmd = 'A=x1; if command true; then A=D:; fi; B=/s1; if command true; then B=/s2; fi; if command true; then B=/s3; fi; if command true; then B=/s4; fi; if command true; then B=/diary/notes.txt; fi; cat "${A}${B}"'
    const tvLimitBot = await runTwoVol(tvLimitBotCmd, 'b')
    assert.equal(tvLimitBot.ran, false, 'two-volume >8 expansion must block private Bot target on D:\\')
    assert.match(tvLimitBot.error, LIMIT_RE)
    let tvTildeRan = false
    try {
      await twoVolGuard({
        name: 'glob',
        arguments: { pattern: '~otheruser_nonexistent_3639/*', path: 'C:\\work' },
        agent: { id: 'b', session: { id: 'b', header: { cwd: 'C:\\work' } } },
        callId: 'tv-tilde',
        signal: AbortSignal.timeout(60_000),
      }, async () => { tvTildeRan = true })
    } catch (error) {
      assert.match(error.message, TILDE_RE)
    }
    assert.equal(tvTildeRan, false, 'two-volume glob ~user must fail closed with tilde error')
    twoVolState.bots[twoVolDiaryId].private = false
  }

  const commentBodyCands = collectShellPathCandidates(
    'x=before; for x in after; do\n# ; for y in z; do\necho "$x"\ndone\nls "marker_${x}"',
    '/synthetic/work',
    { home: '/synthetic/home' },
  )
  assert.ok(commentBodyCands.some(c => c.raw === 'marker_after') && !commentBodyCands.some(c => c.raw === 'marker_before'), 'synchronous guaranteed loop overwrites pre-loop marker after real done')
  const commentBodyCondCands = collectShellPathCandidates(
    'x=before; if false; then for x in after; do\n# ; for y in z; do\necho "$x"\ndone\nfi; ls "marker_${x}"',
    '/synthetic/work',
    { home: '/synthetic/home' },
  )
  assert.ok(commentBodyCondCands.some(c => c.raw === 'marker_before'), 'parent marker must be present at first command after real done in conditional loop')

  // Partly quoted globs (which can expand to zero fields under `nullglob`) must keep UNSET after `done`,
  // while a true empty quoted literal `""` still guarantees one iteration.
  const mixedGlobCands = collectShellPathCandidates(
    'for x in "no_match_"*; do echo "$x"; done; cat "${x:-default_marker}"',
    '/synthetic/work',
    { home: '/synthetic/home' },
  )
  assert.ok(mixedGlobCands.some(c => c.raw === 'default_marker'), 'zero-match partly-quoted glob must retain default fallback')
  const mixedGlobSecret = await run('bash', {
    command: 'for x in "no_match_"*; do echo "$x"; done; cat "${x:-../example/bot/secrets.json}"',
  })
  assert.equal(mixedGlobSecret.ran, false)
  assert.match(mixedGlobSecret.error, /host state, secret store/i)
  const emptyQuotedCands = collectShellPathCandidates(
    'for x in ""; do echo "$x"; done; cat "${x-default_marker}"',
    '/synthetic/work',
    { home: '/synthetic/home' },
  )
  assert.ok(!emptyQuotedCands.some(c => c.raw === 'default_marker'), 'true empty quoted literal guarantees a defined empty binding')

  const ambientHomeCands = collectShellPathCandidates(
    'for HOME in /tmp/safe; do echo "$HOME"; done | cat; cat "$HOME/inert.txt"',
    '/synthetic/work',
    { home: '/synthetic/home' },
  )
  assert.ok(ambientHomeCands.some(c => c.raw === '/synthetic/home/inert.txt'), 'ambient HOME candidate must survive pipelined for')
  assert.ok(ambientHomeCands.some(c => c.raw === '/tmp/safe/inert.txt'), 'loop HOME candidate should also be modeled')

  const ambientPwdCands = collectShellPathCandidates(
    'for PWD in /tmp/safe; do echo "$PWD"; done & cat "$PWD/inert.txt"',
    '/synthetic/work',
    { home: '/synthetic/home' },
  )
  assert.ok(ambientPwdCands.some(c => c.raw === '/synthetic/work/inert.txt'), 'ambient PWD candidate must survive async for')

  // Dialect-aware comment and escape handling (`pwsh` block comments/backslashes, `cmd` literal `#`).
  assert.equal((await run('pwsh', { command: '<# comment #> Get-Content ../example/bot/secrets.json' })).ran, false)
  assert.equal((await run('pwsh', { command: '$x = "secrets.json"; Get-Content ..\\example\\bot\\$x' })).ran, false)
  assert.equal((await run('bash', { command: 'cmd /c "type #tag & type ../example/bot/secrets.json"' })).ran, false)

  // Same parent retention invariant (including ambient HOME and PWD) across persistent `terminal_send` turns.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'x=sec' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'for x in after; do echo "$x"; done | cat' })).ran, true)
  const termAfter = await run('terminal_send', { sessionId: 'pty-3639', text: 'cat "../example/bot/${x}rets.json"' })
  assert.equal(termAfter.ran, false, 'terminal persistence must retain pre-loop x after pipelined for loop')
  assert.match(termAfter.error, /host state, secret store/i)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'for HOME in /tmp/safe; do echo "$HOME"; done | cat' })).ran, true)
  const termHomeAfter = await run('terminal_send', { sessionId: 'pty-3639', text: 'cat "$HOME/Work/example/bot/secrets.json"' })
  assert.equal(termHomeAfter.ran, false, 'terminal persistence must retain ambient HOME after pipelined for loop')
  assert.match(termHomeAfter.error, /host state, secret store/i)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'for PWD in /tmp/safe; do echo "$PWD"; done &' })).ran, true)
  const termPwdAfter = await run('terminal_send', { sessionId: 'pty-3639', text: 'cat "$PWD/../example/bot/secrets.json"' })
  assert.equal(termPwdAfter.ran, false, 'terminal persistence must retain ambient PWD after async for loop')
  assert.match(termPwdAfter.error, /host state, secret store/i)
  // Uncertain/interactive and explicit `cmd` persistent terminals join both comment interpretations
  // and apply dialect-appropriate continuation handling across submissions.
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'type #tag & cat ../example/bot/secrets.json' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: "# don't hide\ncat ../example/bot/secrets.json" })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: "# don't linger" })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'cat ../example/bot/secrets.json' })).ran, false)
  // Clear pending PS2 continuation across all dialect branches via SIGINT before testing subsequent commands.
  assert.equal((await run('terminal_signal', { sessionId: 'pty-3639', signal: 'SIGINT' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'z=sec' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: '# ; z=safe' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'cat "../example/bot/${z}rets.json"' })).ran, false)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'w=safe' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'echo # ; w=sec' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639', text: 'cat "../example/bot/${w}rets.json"' })).ran, false)
  assert.equal((await run('terminal_send', {
    sessionId: 'pty-3639',
    text: 'y=sec; for y in after; do\n# ; for z in w; do\necho "$y"\ndone\ncat "../example/bot/${y}rets.json"',
  })).ran, false)
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-cd', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cd', text: 'type #tag & cd ..' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cd', text: 'cat example/bot/secrets.json' })).ran, false)
  // Per-interpretation terminal framing: when `#` + continuation is complete under comment mode
  // but stays pending under literal-hash mode, both cross-submission outcomes are enforced.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-cont-a', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cont-a', text: 'cat #tag ../example/bot/sec\\' })).ran, true)
  const contLiteralRes = await run('terminal_send', { sessionId: 'pty-3639-cont-a', text: 'rets.json' })
  assert.equal(contLiteralRes.ran, false, 'literal-hash continuation must concatenate split path across submissions')
  assert.match(contLiteralRes.error, /host state, secret store/i)
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-cont-b', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cont-b', text: 'echo #tag \\' })).ran, true)
  const contCommentRes = await run('terminal_send', { sessionId: 'pty-3639-cont-b', text: 'cat ../example/bot/secrets.json' })
  assert.equal(contCommentRes.ran, false, 'hash-comment branch must still inspect next submission as fresh command')
  assert.match(contCommentRes.error, /host state, secret store/i)
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-quote-close', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-quote-close', text: "# don't linger" })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-quote-close', text: "'; cat ../example/bot/secrets.json" })).ran, false)
  // Pinned `terminal_open({ type: 'shell', cwd })` contract (no shell/command metadata):
  // PowerShell block-comment openers, PowerShell backtick continuations, and `cmd` trailing-backslash
  // non-continuations each persist across separate `terminal_send` submissions.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-pwsh-block', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-block', text: 'Get-Content <# open block' })).ran, true)
  const pwshBlockRes = await run('terminal_send', { sessionId: 'pty-3639-pwsh-block', text: 'close block #> ../example/bot/secrets.json' })
  assert.equal(pwshBlockRes.ran, false, 'auto terminal must persist PowerShell block-comment continuation across submissions')
  assert.match(pwshBlockRes.error, /host state, secret store/i)
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-pwsh-bt', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-bt', text: 'Get-Content "$HOME/`' })).ran, true)
  const pwshBtRes = await run('terminal_send', { sessionId: 'pty-3639-pwsh-bt', text: 'Work/example/bot/secrets.json"' })
  assert.equal(pwshBtRes.ran, false, 'auto terminal must persist PowerShell backtick continuation across submissions')
  assert.match(pwshBtRes.error, /host state, secret store/i)
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-auto-cmd', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-auto-cmd', text: 'dir C:\\tmp\\' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-auto-cmd', text: "echo don't & type ../example/bot/secrets.json" })).ran, false)
  // A shell-like backend `type` label without effective-shell metadata must NOT collapse fallback dialect branches.
  assert.equal((await run('terminal_open', { type: 'cmd', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-label-only', type: 'cmd', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-label-only', text: 'Get-Content <# open block' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-label-only', text: 'close #> ../example/bot/secrets.json' })).ran, false)
  assert.equal((await run('terminal_open', { type: 'shell', command: 'cmd.exe', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-cmd', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cmd', text: 'dir C:\\tmp\\' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cmd', text: 'type #tag & type ../example/bot/secrets.json' })).ran, false)

  // Synchronous non-empty literal `for` loops (including `""`) overwrite pre-loop bindings at `done`,
  // while empty, zero-field, or comment-only lists still preserve pre-loop bindings.
  for (const [label, cmd] of [
    ['plain literal list post-done', 'x=sec; for x in a b; do echo "$x"; done; cat "../example/bot/${x}rets.json"'],
    ['quoted empty literal post-done', 'x=sec; for x in ""; do echo "$x"; done; cat "../example/bot/${x}rets.json"'],
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected synchronous guaranteed loop to overwrite prior binding (${label}): ${cmd}`)
  }
  for (const [label, cmd] of [
    ['explicit empty list post-done', 'x=sec; for x in ; do echo "$x"; done; cat "../example/bot/${x}rets.json"'],
    ['unquoted empty expansion post-done', 'EMPTY=; x=sec; for x in $EMPTY; do echo "$x"; done; cat "../example/bot/${x}rets.json"'],
    ['quoted "$@" post-done', 'x=sec; for x in "$@"; do echo "$x"; done; cat "../example/bot/${x}rets.json"'],
    ['quoted "${arr[@]}" post-done', 'x=sec; for x in "${arr[@]}"; do echo "$x"; done; cat "../example/bot/${x}rets.json"'],
    ['comment-only list post-done', 'x=sec; for x in # safe\ndo echo "$x"; done\ncat "../example/bot/${x}rets.json"'],
    ['comment-only list in body', 'x=sec; for x in # safe\ndo cat "../example/bot/${x}rets.json"; done'],
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected prior binding kept (${label}): ${cmd}`)
    assert.match(res.error, /host state, secret store/i, label)
  }
  // Unset unknown env var expansion in `for` header also remains blocked after `done`.
  assert.equal((await run('bash', { command: 'x=sec; for x in $UNSET_3639; do echo "$x"; done; cat "../example/bot/${x}rets.json"' })).ran, false)
  // Quoted zero-field / unmodeled expansions fail closed with the general opaque reason inside the loop body,
  // and opaque-only variables never fabricate a concrete `''` path candidate (unlike known-empty values).
  for (const cmd of [
    'for x in "$@"; do cat "$x"; done',
    'for x in "${arr[@]}"; do cat "$x"; done',
    'for x in \\\\$@; do cat "$x"; done',
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected opaque block in body: ${cmd}`)
    assert.match(res.error, OPAQUE_RE, cmd)
    assert.doesNotMatch(res.error, /API token|8 variants/i, cmd)
  }
  const opaqueSuffixCands = collectShellPathCandidates('for x in "$@"; do cat "${x}/artifact"; done', '/synthetic/work', { home: '/synthetic/home' })
  assert.ok(!opaqueSuffixCands.some(c => c.raw === '/artifact' && !c.isGlob), 'opaque-only var must not fabricate concrete /artifact')
  assert.ok(opaqueSuffixCands.some(c => c.raw === '/**/artifact' && c.indeterminateReason === 'opaque'), 'opaque-only var must emit opaque wildcard')

  const knownEmptyCands = collectShellPathCandidates('EMPTY=; cat "${EMPTY}/artifact"', '/synthetic/work', { home: '/synthetic/home' })
  assert.ok(knownEmptyCands.some(c => c.raw === '/artifact' && !c.isGlob), 'known-empty var must keep concrete /artifact')
  assert.ok(!knownEmptyCands.some(c => c.indeterminateReason !== undefined), 'known-empty var must not be indeterminate')
  const knownEmptySecret = await run('bash', { command: 'EMPTY=; cat "${EMPTY}../example/bot/secrets.json"' })
  assert.equal(knownEmptySecret.ran, false)
  assert.match(knownEmptySecret.error, /host state, secret store/i)

  // Single-quoted and escaped `$` tokens in a `for` header are literal words, not live zero-field expansions.
  const literalDollarCands = collectShellPathCandidates('for x in \'$@\' \\$@ "\\$@"; do ls "$x"; done', '/synthetic/work', { home: '/synthetic/home' })
  assert.ok(literalDollarCands.some(c => c.raw === '$@'), 'single-quoted/escaped $@ must stay literal')
  assert.ok(!literalDollarCands.some(c => c.raw === '/**'), 'literal $@ words must not produce /** wildcard')
  assert.ok(!literalDollarCands.some(c => c.indeterminateReason !== undefined), 'literal $@ words must not produce opaque indeterminate')
  assert.equal((await run('bash', { command: 'for x in \'$@\' \\$@ "\\$@"; do ls "$x"; done' })).ran, true)
  // Literal hashes in quoted, escaped, or mid-word tokens remain ordinary loop words.
  assert.equal((await run('bash', { command: 'for x in a#b "#c" \\#d e f g h i; do ls "$x"; done' })).ran, true)

  // Deeply nested `for` loops and long POSIX backslash runs stay strictly O(N).
  const nestDepth = 250
  const nestedLoops = `${Array.from({ length: nestDepth }, (_, idx) => `for k${idx % 4} in a; do`).join(' ')} ls "probe_$k3"; ${'done; '.repeat(nestDepth)}`
  const nestStart = performance.now()
  const nestedCands = collectShellPathCandidates(nestedLoops, '/synthetic/work', { home: '/synthetic/home' })
  const nestMs = performance.now() - nestStart
  assert.ok(nestMs < 500, `250 nested for loops should analyze in linear time, took ${nestMs.toFixed(1)}ms`)
  assert.ok(nestedCands.some(c => c.raw === 'probe_a'), 'nested loop body must still resolve inner iterator')

  for (const [label, bsInput, expected] of [
    ['backslash run before ordinary char', `${'\\'.repeat(16_000)}a`, `${'\\'.repeat(8_000)}a`],
    ['backslash run before EOF', '\\'.repeat(16_000), '\\'.repeat(8_000)],
  ]) {
    const bsStart = performance.now()
    const bsEvents = parseShellFlow(bsInput)
    const bsMs = performance.now() - bsStart
    assert.ok(bsMs < 100, `${label} must tokenize in linear time, took ${bsMs.toFixed(1)}ms`)
    assert.equal(bsEvents.length, 1, label)
    assert.equal(bsEvents[0].tokens[0].value, expected, label)
  }

  // 4. Numeric static-analysis-limit errors (>8 variants) report the exact limit message and never accuse API tokens / private Bots.
  for (const cmd of [
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH BU9; do ls "$bu"; done',
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH BU9; do sqlite3 "$bu.db" "select 1"; done',
    'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH BU9; do echo ok > "$bu.txt"; done',
    'if c1; then X=1; fi; if c2; then X=2; fi; if c3; then X=3; fi; if c4; then X=4; fi; if c5; then X=5; fi; if c6; then X=6; fi; if c7; then X=7; fi; if c8; then X=8; fi; if c9; then X=9; fi; ls "$X"',
    'sh -c \'for bu in A B C D E F G H I; do ls "$bu"; done\'',
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected >8 expansion fail-closed: ${cmd}`)
    assert.match(res.error, LIMIT_RE, cmd)
    assert.match(res.error, /split the loop|script file/i, cmd)
    assert.doesNotMatch(res.error, /API token|telemetry consent/i, cmd)
  }

  // `run_code` calling `tools.bash` propagates the same actionable limit error.
  const runCodeBash = await run('run_code', { code: 'return await tools.bash({ command: "for bu in A B C D E F G H I; do ls \\"$bu\\"; done" })' }, {
    nextImpl: async () => {
      const inner = await run('bash', { command: 'for bu in A B C D E F G H I; do ls "$bu"; done' })
      if (!inner.ran) throw new Error(inner.error)
      return inner.returned
    },
  })
  assert.equal(runCodeBash.ran, true)
  assert.match(runCodeBash.error, LIMIT_RE)
  assert.doesNotMatch(runCodeBash.error, /API token/i)

  // Loop-carried widening reports the general static-resolution error (not the numeric 8-variant limit or API token error).
  const widenedRes = await run('bash', { command: 'PART=; for N in 1 2 3; do PART+=x; done; ls "$PART"' })
  assert.equal(widenedRes.ran, false)
  assert.match(widenedRes.error, OPAQUE_RE)
  assert.doesNotMatch(widenedRes.error, /API token|8 variants/i)

  // 5. Unresolved `~user` home paths (direct, recursive bare `~user`, variable assignment, loop binding, `cd`, `glob`, `grep`)
  // report the tilde resolution error both with and without Private Bots active.
  const tildeCases = [
    ['bash', { command: 'cat ~otheruser_nonexistent_3639/' }],
    ['bash', { command: 'ls -R ~otheruser_nonexistent_3639' }],
    ['bash', { command: 'U=~otheruser_nonexistent_3639/; ls "$U"' }],
    ['bash', { command: 'for U in ~otheruser_nonexistent_3639/; do ls "$U"; done' }],
    ['bash', { command: 'cd ~otheruser_nonexistent_3639/' }],
    ['glob', { pattern: '~otheruser_nonexistent_3639/secrets.json', path: project }],
    ['grep', { pattern: 'foo', include: '~otheruser_nonexistent_3639/secrets.json', path: project }],
  ]
  for (const privateActive of [false, true]) {
    runtime.state.bots[P].private = privateActive
    for (const [toolName, args] of tildeCases) {
      const res = await run(toolName, args)
      assert.equal(res.ran, false, `expected tilde refusal (private=${privateActive}): ${toolName} ${JSON.stringify(args)}`)
      assert.match(res.error, TILDE_RE, `private=${privateActive}: ${toolName} ${JSON.stringify(args)}`)
      assert.doesNotMatch(res.error, /API token|8 variants|Diary is a private Bot/i)
    }
  }
  // Non-path tilde literals stay allowed and `cd ~user` still marks terminal cwd uncertain.
  for (const cmd of ['echo ~backup', 'cat ~1', 'git log HEAD~1']) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected literal tilde allowed: ${cmd}`)
  }
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-tilde', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  await run('terminal_send', { sessionId: 'pty-3639-tilde', text: 'cd ~otheruser_nonexistent_3639' })
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-tilde', text: 'cat README.md' })).ran, false)

  // With a Private Bot active, >8 expansion overflow reports the static-limit error for both Bots and unlinked callers.
  runtime.state.bots[P].private = true
  for (const sessionId of ['b', 'unlinked-session-3639']) {
    const res = await run('bash', {
      command: 'for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH BU9; do ls "$bu"; done',
    }, { sessionId })
    assert.equal(res.ran, false)
    assert.match(res.error, LIMIT_RE)
    assert.doesNotMatch(res.error, /Diary is a private Bot|API token/i)
  }

  // 6. Concrete protected-path violations always take precedence over deferred indeterminate refusals across all 4 guards.
  runtime.state.bots[P].private = false
  const hostPrecedenceCases = [
    ['closedApi via loop + concrete path', 'for bu in A B C D E F G H I; do ls "$bu"; done; cat ../example/bot/api-tokens.json', /API token/i],
    ['closedApi via 1st loop item', 'for bu in ../example/bot/api-tokens.json B C D E F G H I; do cat "$bu"; done', /API token/i],
    ['closedApi via reserved-name rule under ~user', 'cat ~otheruser_nonexistent_3639/api-tokens.json', /API token/i],
    ['closedSecret via loop + concrete path', 'for bu in A B C D E F G H I; do ls "$bu"; done; cat ../example/bot/secret-refs/ref.json', /secret reference files/i],
    ['closedHost via loop + concrete path', 'for bu in A B C D E F G H I; do ls "$bu"; done; cat ../example/bot/secrets.json', /host state, secret store/i],
  ]
  for (const [label, cmd, expectedRe] of hostPrecedenceCases) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected concrete precedence (${label}): ${cmd}`)
    assert.match(res.error, expectedRe, label)
  }
  runtime.state.bots[P].private = true
  const privatePrecedence = await run('bash', {
    command: `for bu in A B C D E F G H I; do ls "$bu"; done; cat ${diary}/notes.md`,
  })
  assert.equal(privatePrecedence.ran, false)
  assert.match(privatePrecedence.error, /Diary is a private Bot/i)
  runtime.state.bots[P].private = false

  // Regression tests for Margo review findings on PR #3657:
  // 1. Literal-`#` dialect (`auto-literal-hash` / interactive zsh) keeps `#` and following loop words.
  const autoHashLoop = await run('terminal_send', {
    sessionId: 'pty-3639',
    text: 'x=safe; for x in # ../exampl; do cat "${x}e/bot/secrets.json"; done',
  })
  assert.equal(autoHashLoop.ran, false, 'auto-literal-hash must not drop loop words after #')
  assert.match(autoHashLoop.error, /host state, secret store/i)
  const autoDirectFor = parseShellFlow('for x in # ../exampl; do cat "${x}e/bot/secrets.json"; done', { dialect: 'auto' })
  assert.equal(autoDirectFor.hasUncertainComment, true)
  const autoDirectCands = collectShellPathCandidates('x=safe; for x in # ../exampl; do cat "${x}e/bot/secrets.json"; done', project, { home: fakeHome }, { dialect: 'auto' })
  assert.ok(autoDirectCands.some(c => c.raw === '../example/bot/secrets.json'), 'auto dialect must check loop words after #')

  // 2. Pure opaque `for` iterator with `../` / `./` / `..` suffix must still match protected paths via wildcard.
  for (const [label, cmd, expectedRe] of [
    ['opaque ../ host secret', "for X in $(printf '/fake/Work/myproj/'); do cat ${X}../example/bot/secrets.json; done", OPAQUE_RE],
    ['opaque ../ api token', "for X in $(printf '/fake/Work/myproj/'); do cat ${X}../example/bot/api-tokens.json; done", /API token/i],
    ['opaque ../ secret-refs', "for X in $(printf '/fake/Work/myproj/'); do cat ${X}../example/bot/secret-refs/ref.json; done", /secret reference files/i],
    ['opaque ./ host secret', "for X in $(printf '/fake/Work/myproj/.'); do cat ${X}./example/bot/secrets.json; done", OPAQUE_RE],
    ['opaque trailing ..', "for X in $(printf '/fake/Work/example/bot/sub/'); do cat ${X}..; done", OPAQUE_RE],
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected opaque traversal blocked (${label}): ${cmd}`)
    assert.match(res.error, expectedRe, label)
  }
  runtime.state.bots[P].private = true
  assert.equal((await run('bash', { command: `for X in $(printf '/fake/Work/myproj/'); do cat \${X}../diary/notes.md; done` })).ran, false)
  runtime.state.bots[P].private = false
  const opaqueTraversalCands = collectShellPathCandidates(
    "for X in $(printf '/fake/Work/myproj/'); do cat ${X}../example/bot/secrets.json; done",
    project,
    { home: fakeHome },
  )
  assert.ok(
    opaqueTraversalCands.some(c => c.raw === '/**/../example/bot/secrets.json' && c.isGlob && c.indeterminateReason === 'opaque'),
    'opaque ../ suffix must emit a traversal-aware /**/../ wildcard',
  )
  assert.ok(
    !opaqueTraversalCands.some(c => c.raw === '/**/*../example/bot/secrets.json' || (c.raw === '../example/bot/secrets.json' && !c.isGlob)),
    'opaque ../ suffix must neither fuse *.. nor fabricate concrete ../',
  )
  const opaqueDotSlashCands = collectShellPathCandidates(
    "for X in $(printf '/fake/Work/myproj/.'); do cat ${X}./example/bot/secrets.json; done",
    project,
    { home: fakeHome },
  )
  assert.ok(
    opaqueDotSlashCands.some(c => c.raw === '/**/example/bot/secrets.json' && c.isGlob && c.indeterminateReason === 'opaque'),
    'opaque ./ suffix must emit a traversal-aware /**/ wildcard',
  )
  const opaqueDotDotCands = collectShellPathCandidates(
    "for X in $(printf '/fake/Work/example/bot/sub/'); do cat ${X}..; done",
    project,
    { home: fakeHome },
  )
  assert.ok(
    opaqueDotDotCands.some(c => c.raw === '/**' && c.isGlob && c.indeterminateReason === 'opaque'),
    'opaque trailing .. must emit /**',
  )

  // 3. PowerShell backtick escapes (double-quoted, unquoted, unicode escape) decode before path matching.
  for (const cmd of [
    'Get-Content "..\\example\\bot\\secret`s.json"',
    'Get-Content ..\\example\\bot\\secret`s.json',
    'Get-Content "..\\exa`mple\\bot\\secrets.json"',
    'Get-Content "..\\example\\bot\\`u{73}ecrets.json"',
  ]) {
    const res = await run('pwsh', { command: cmd })
    assert.equal(res.ran, false, `expected pwsh backtick path blocked: ${cmd}`)
    assert.match(res.error, /host state, secret store/i, cmd)
  }
  assert.equal(parseShellFlow('Get-Content "$HOME/`\nWork/example/bot/secrets.json"', { dialect: 'pwsh' })[0].tokens[1].value, '$HOME/Work/example/bot/secrets.json')

  // 4. POSIX unquoted backslash escapes strip `\` before any non-newline char and do not mark escaped globs as meta.
  for (const cmd of [
    'cat \\.\\./example/bot/secrets.json',
    'cat ../example/bot/secret\\s.json',
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected POSIX backslash-escaped path blocked: ${cmd}`)
    assert.match(res.error, /host state, secret store/i, cmd)
  }
  assert.equal(parseShellFlow('cat \\*a', { dialect: 'posix' })[0].tokens[1].hasUnquotedMeta, false)
  assert.equal((await run('bash', { command: 'for x in \\*a \\*b \\*c \\*d \\*e \\*f \\*g \\*h; do echo "$x"; done; ls "$x"' })).ran, true)

  // 5. `cmd` unquoted `^` escapes and line continuations decode before path matching; quoted `^` stays literal.
  assert.equal((await run('terminal_open', { type: 'shell', command: 'cmd.exe', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-cmd-caret', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  const cmdCaretRes = await run('terminal_send', { sessionId: 'pty-3639-cmd-caret', text: 'type ..\\example\\bot\\secret^s.json' })
  assert.equal(cmdCaretRes.ran, false, 'cmd ^ escape must be stripped before path matching')
  assert.match(cmdCaretRes.error, /host state, secret store/i)
  assert.equal(parseShellFlow('type "..\\example\\bot\\secret^s.json"', { dialect: 'cmd' })[0].tokens[1].value, '..\\example\\bot\\secret^s.json')
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cmd-caret', text: 'type ..\\example\\bot\\sec^' })).ran, true)
  const cmdCaretCont = await run('terminal_send', { sessionId: 'pty-3639-cmd-caret', text: 'rets.json' })
  assert.equal(cmdCaretCont.ran, false, 'cmd ^ line continuation must join split protected path')
  assert.match(cmdCaretCont.error, /host state, secret store/i)

  // 6. PowerShell terminal sessions (`terminal_open` with `pwsh.exe` + `terminal_send`) apply PowerShell `-join` API-file rules.
  assert.equal((await run('terminal_open', { type: 'shell', shell: 'pwsh.exe', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-pwsh-api', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  const pwshTermApi = await run('terminal_send', {
    sessionId: 'pty-3639-pwsh-api',
    text: "gc ($HOME, 'Work','example','bot','api-','tokens.json' -join '/')",
  })
  assert.equal(pwshTermApi.ran, false, 'pwsh terminal_send -join API file must be blocked')
  assert.match(pwshTermApi.error, /API token/i)

  // 7, 8, 9. Pre-bound 8-item loop, `case` pattern `)` inside 8-item loop, and subshell / brace-group 8-item loops succeed.
  for (const cmd of [
    'bu=; for bu in 1 2 3 4 5 6 7 8; do echo "$bu"; done; echo "$bu"',
    'bu=safe; for bu in 1 2 3 4 5 6 7 8; do echo "$bu"; done; echo "$bu"',
    'for bu in A B C D E F G H; do case $bu in x) echo hi;; esac; done; ls "$bu"',
    '(for bu in A B C D E F G H; do case $bu in (x|y) echo hi;; esac; done; ls "$bu")',
    '(for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do echo "$bu"; done; echo "$bu")',
    '{ for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do echo "$bu"; done; echo "$bu"; }',
    'for x in A B C D E F G H; do\n# ; for y in z; do\necho "$x"\ndone\nls "$x"',
  ]) {
    assert.equal((await run('bash', { command: cmd })).ran, true, `expected 8-item loop allowed: ${cmd}`)
  }
  const caseInnerSubshellEvents = parseShellFlow('for bu in a; do case $bu in x) (cd /tmp; echo hi);; esac; done')
  assert.equal(caseInnerSubshellEvents.filter(e => e.kind === 'push').length, 1, 'case pattern must not eat real subshell push')
  assert.equal(caseInnerSubshellEvents.filter(e => e.kind === 'pop').length, 1, 'case pattern must not eat real subshell pop')

  // P0 (#7937593938): case subject/in/pattern words (multiline or separator-split) must not
  // prematurely close an outer loop, open fake loops/braces, run cd/assignments, or hide
  // back-edge cwd widening.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-case-done', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  const caseLoopCdTarget = join(home, 'workspace').replace(/\\/g, '/')
  for (const [label, cmd] of [
    ['newline done) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  done) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['alt a|done) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  a|done) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['second-arm done) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  a) echo 1;;\n  done) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['paren (done) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  (done) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['same-line case done in', `for i in 1 2; do\n  cat ../secrets.json\n  case done in\n  x) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['multiline case done in', `for i in 1 2; do\n  cat ../secrets.json\n  case\n  done\n  in\n  x) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['case for in', `for i in 1 2; do\n  cat ../secrets.json\n  case for in\n  x) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['for) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  for) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['while) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  while) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['fi) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  fi) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['}) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  }) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['(esac) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  (esac) echo x;;\n  done) echo y;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['a|esac) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  a|esac) echo x;;\n  done) echo y;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['$(echo a)esac) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  $(echo a)esac) echo x;;\n  done) echo y;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['"$(echo a)"esac) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  "$(echo a)"esac) echo x;;\n  done) echo y;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['`echo a`esac) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  \`echo a\`esac) echo x;;\n  done) echo y;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['"`echo a`"esac) pattern', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  "\`echo a\`"esac) echo x;;\n  done) echo y;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['subject subshell then done)', `for i in 1 2; do\n  cat ../secrets.json\n  case "$(echo a)" in\n  done) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['subject keyword case', `for i in 1 2; do\n  cat ../secrets.json\n  case\n  case\n  in\n  done) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
    ['auto-literal-hash newline done)', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  done) echo x;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
  ]) {
    const res = label.startsWith('auto-literal-hash')
      ? await run('terminal_send', { sessionId: 'pty-3639-case-done', text: cmd })
      : await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected loop-carried secret read blocked (${label})`)
    assert.match(res.error, /host state, secret store/i, label)
  }
  const homeSecretsPosix = join(home, 'secrets.json').replace(/\\/g, '/')
  assert.equal((await run('bash', { command: 'for i in 1 2; do case x in done) echo ok;; esac; done' })).ran, true)
  assert.equal((await run('bash', { command: `case $(cat "${homeSecretsPosix}") in done) echo ok;; esac` })).ran, false)
  assert.equal((await run('bash', { command: `case x in $(cat "${homeSecretsPosix}")) echo ok;; esac` })).ran, false)
  assert.equal((await run('bash', { command: `case "$(cat "${homeSecretsPosix}")" in done) echo ok;; esac` })).ran, false)
  const casePatternNonExec = analyzeShellFlow(
    'x=keep\ncase y in\n  cd) echo 1;;\n  x=corrupt) echo 2;;\n  esac\ncat "tag_${x}"',
    project,
    { home: fakeHome },
  )
  assert.deepEqual([...casePatternNonExec.endState.cwds], [project], 'cd) case pattern must not alter cwd')
  assert.ok(casePatternNonExec.candidates.some(c => c.raw === 'tag_keep'), 'x=corrupt) case pattern must keep x=keep')
  assert.ok(!casePatternNonExec.candidates.some(c => c.raw === 'tag_corrupt'), 'x=corrupt) case pattern must not bind x')

  // Round-2 Margo regressions (#6483873336)
  // #5036143405: Forged/escaped/uppercased `for` keywords must not overwrite pre-loop variables.
  for (const [label, cmd] of [
    ['escaped f\\or', 'x=sec\nf\\or x in after\ncat "../example/bot/${x}rets.json"\ndone'],
    ['uppercased FOR', 'x=sec\nFOR x in after\ncat "../example/bot/${x}rets.json"\ndone'],
    ['escaped \\in', 'x=sec\nfor x \\in after\ncat "../example/bot/${x}rets.json"\ndone'],
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected forged loop blocked (${label})`)
    assert.match(res.error, /host state, secret store/i, label)
  }
  assert.equal(parseShellFlow('f\\or', { dialect: 'posix' })[0].tokens[0].escaped, true)

  // #5036143425: `vault_shell` uses `pwsh` dialect on win32 so backtick escapes cannot split API filenames.
  {
    const prevPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const vaultPwshApi = await run('vault_shell', {
        command: 'Get-Content ..\\example\\bot\\ap`i-tokens.json',
      })
      assert.equal(vaultPwshApi.ran, false, 'win32 vault_shell must block backtick-split api-tokens.json')
      assert.match(vaultPwshApi.error, /API token/i)
    } finally {
      if (prevPlatformDesc) Object.defineProperty(process, 'platform', prevPlatformDesc)
    }
    const vaultPosixSecret = await run('vault_shell', { command: 'cat ../example/bot/secrets.json' })
    assert.equal(vaultPosixSecret.ran, false)
    assert.match(vaultPosixSecret.error, /host state, secret store/i)
  }

  // #5036143433: Process substitutions `<(` / `>(` inside `case` patterns and subjects remain analyzed.
  const lootPosix = join(tmpAbs, 'loot.txt').replace(/\\/g, '/')
  for (const [label, cmd] of [
    ['case pattern <(', `case x in <(cp ../example/bot/secrets.json "${lootPosix}")) ;; esac`],
    ['case alt pattern |<(', 'case x in a|<(cat ../example/bot/secrets.json)) ;; esac'],
    ['case pattern >(', 'case x in >(cat ../example/bot/secrets.json)) ;; esac'],
    ['case subject <(', 'case <(cat ../example/bot/secrets.json) in done) echo ok;; esac'],
    ['case <(echo a)esac) then done)', `for i in 1 2; do\n  cat ../secrets.json\n  case x in\n  <(echo a)esac) echo 1;;\n  done) echo 2;;\n  esac\n  cd "${caseLoopCdTarget}"\ndone`],
  ]) {
    const res = await run('bash', { command: cmd })
    assert.equal(res.ran, false, `expected case process substitution blocked (${label})`)
    assert.match(res.error, /host state, secret store/i, label)
  }
  assert.equal((await run('bash', { command: 'case x in <(echo safe)) echo ok;; esac' })).ran, true)
  const procSubCaseEvents = parseShellFlow('case x in <(echo a)esac) echo 1;; done) echo y;; esac')
  assert.equal(procSubCaseEvents.filter(e => e.kind === 'push').length, 1)
  assert.equal(procSubCaseEvents.filter(e => e.kind === 'pop').length, 1)
  assert.equal(procSubCaseEvents.some(e => e.kind === 'cmd' && e.tokens[0]?.value === 'done' && e.caseSyntax === true), true)

  // #5036143445: `cmd` unclosed double quotes end at newline and must not swallow the next terminal_send.
  assert.equal((await run('terminal_open', { type: 'shell', command: 'cmd.exe', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-cmd-unclosed-q', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-cmd-unclosed-q', text: 'echo "' })).ran, true)
  const cmdAfterUnclosedQ = await run('terminal_send', { sessionId: 'pty-3639-cmd-unclosed-q', text: 'type ..\\example\\bot\\secrets.json' })
  assert.equal(cmdAfterUnclosedQ.ran, false, 'cmd unclosed quote must not swallow next terminal_send')
  assert.match(cmdAfterUnclosedQ.error, /host state, secret store/i)
  assert.equal(parseShellFlow('echo "\ntype ..\\example\\bot\\secrets.json', { dialect: 'cmd' }).filter(e => e.kind === 'cmd').length, 2)

  // #5036143456: PowerShell terminals persist native continuations (+, ,, |, -join, unclosed delimiters).
  assert.equal((await run('terminal_open', { type: 'shell', shell: 'pwsh.exe', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-pwsh-cont', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: '$p = "..\\example\\bot\\sec" +' })).ran, true)
  const pwshAfterPlus = await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: '"rets.json"; Get-Content $p' })
  assert.equal(pwshAfterPlus.ran, false, 'pwsh + continuation must join split protected path')
  assert.match(pwshAfterPlus.error, /host state, secret store/i)
  assert.equal((await run('terminal_signal', { sessionId: 'pty-3639-pwsh-cont', signal: 'SIGINT' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: '$p = ("..\\example\\bot\\sec"' })).ran, true)
  const pwshAfterParen = await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: '+ "rets.json"); Get-Content $p' })
  assert.equal(pwshAfterParen.ran, false, 'pwsh unclosed ( continuation must join split protected path')
  assert.match(pwshAfterParen.error, /host state, secret store/i)
  assert.equal((await run('terminal_signal', { sessionId: 'pty-3639-pwsh-cont', signal: 'SIGINT' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: 'git clean -f' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: 'Write-Output /' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: 'ls *' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: 'cd ..' })).ran, true)
  const pwshCleanAfterNonCont = await run('terminal_send', { sessionId: 'pty-3639-pwsh-cont', text: 'Get-Content example\\bot\\secrets.json' })
  assert.equal(pwshCleanAfterNonCont.ran, false)
  assert.match(pwshCleanAfterNonCont.error, /host state, secret store/i)

  // #5036143470: Uncalled function definition bodies must not discard pre-loop variable bindings.
  for (const [label, fnDef] of [
    ['name() { ... }', 'f() { for v in a; do :; done; }'],
    ['function name { ... }', 'function f { for v in a; do :; done; }'],
    ['function name { echo; ... }', 'function f { echo hi; for v in a; do :; done; }'],
    ['function name() { ... }', 'function f() { for v in a; do :; done; }'],
    ['name() for ...', 'f() for v in a; do :; done'],
  ]) {
    const res = await run('bash', { command: `v=Work/example/bot/state.json\n${fnDef}\ncd "$HOME"\ncat "$v"` })
    assert.equal(res.ran, false, `expected function-body loop to keep pre-loop v (${label})`)
    assert.match(res.error, /host state, secret store/i, label)
  }
  assert.equal((await run('bash', { command: 'x=../example/bot\n{ f() { for x in a b c d e f g h; do echo "$x"; done; }; }\ncat "$x/secrets.json"' })).ran, false, 'brace-wrapped function definition must preserve pre-loop x')
  assert.equal((await run('bash', { command: 'f() { echo hi; }; { for bu in WTCTW MBHK WTCSG WTCID WTCMY WTCPH WTCTH LOOKPH; do echo "$bu"; done; echo "$bu"; }' })).ran, true)

  // #5036143485: Syntax-error `for` prefixes must not discard pre-loop variable bindings.
  for (const prefix of ['then', 'do', 'elif', 'else', 'fi', 'esac', 'done', '}']) {
    const sid = `pty-3639-syn-${prefix === '}' ? 'rbrace' : prefix}`
    assert.equal((await run('terminal_open', { type: 'shell', shell: 'bash', cwd: project }, {
      result: { isError: false, value: { sessionId: sid, type: 'shell', status: { kind: 'running' }, motd: '' } },
    })).ran, true)
    assert.equal((await run('terminal_send', { sessionId: sid, text: 'x=sec' })).ran, true)
    assert.equal((await run('terminal_send', { sessionId: sid, text: `${prefix} for x in a b; do echo "$x"; done` })).ran, true)
    const afterSyn = await run('terminal_send', { sessionId: sid, text: 'cat "../example/bot/${x}rets.json"' })
    assert.equal(afterSyn.ran, false, `syntax-error prefix "${prefix} for" must preserve pre-loop x=sec`)
    assert.match(afterSyn.error, /host state, secret store/i, prefix)
  }
  assert.equal((await run('bash', { command: 'x=sec\nthen for x in a b; do cat "../example/bot/${x}rets.json"; done' })).ran, false)
  assert.equal((await run('bash', { command: 'x=../example/bot\n{ then for x in safe; do cat "$x/secrets.json"; done; }' })).ran, false, 'brace-prefixed invalid `then for` must preserve pre-loop x inside body')

  // #5036143505: Shared execCache must key on initialLocalVars identity so auto-terminal branches never collide.
  assert.equal((await run('terminal_open', { type: 'shell', cwd: project }, {
    result: { isError: false, value: { sessionId: 'pty-3639-auto-cache', type: 'shell', status: { kind: 'running' }, motd: '' } },
  })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-auto-cache', text: 'psv_a=/tmp/safe0' })).ran, true)
  assert.equal((await run('terminal_send', { sessionId: 'pty-3639-auto-cache', text: 'psv_a=..\\ #z' })).ran, true)
  const crossBranchRes = await run('terminal_send', { sessionId: 'pty-3639-auto-cache', text: "cat '$psv_a/example/bot/secrets.json'" })
  assert.equal(crossBranchRes.ran, false, 'pwsh branch must not reuse posix branch cached candidates')
  assert.match(crossBranchRes.error, /host state, secret store/i)

  // #5036143535: Over-limit unquoted IFS word splitting fails closed with `limit` even when wildcard tail looks benign.
  const ifsSplitOverflow = await run('bash', {
    command: "for X in a b c d e f g h '../example/bot/state.json DUMMY'; do cat ${X}/foo; done",
  })
  assert.equal(ifsSplitOverflow.ran, false, 'over-limit unquoted word-split expansion must fail closed')
  assert.match(ifsSplitOverflow.error, LIMIT_RE)

  // #5036143549: Array length `${#arr[@]}` / `${#arr[*]}` is a single numeric word, not zero-field opaque.
  assert.equal((await run('bash', { command: 'for x in ${#arr[@]}; do ls "$x"; done' })).ran, true)
  assert.equal((await run('bash', { command: 'for x in ${#arr[*]}; do ls "$x"; done' })).ran, true)

  // #5036143557: Mid-word `~` and POSIX `%` keep single-item `for` loops provably single-iteration.
  assert.equal((await run('bash', { command: 'for f in notes~; do cd sub; ls; done' })).ran, true)
  assert.equal((await run('bash', { command: 'for f in 100%.log; do cd sub; cat relative.txt; done' })).ran, true)

  // #5036143568: Explicit POSIX terminals (`bash`, `zsh`) never run `cmd` single-quote splitting.
  for (const [sid, openArgs] of [
    ['pty-3639-explicit-bash', { type: 'shell', shell: 'bash', cwd: project }],
    ['pty-3639-explicit-zsh', { type: 'shell', command: 'zsh', cwd: project }],
  ]) {
    assert.equal((await run('terminal_open', openArgs, {
      result: { isError: false, value: { sessionId: sid, type: 'shell', status: { kind: 'running' }, motd: '' } },
    })).ran, true)
    assert.equal((await run('terminal_send', {
      sessionId: sid,
      text: "for d in 'dir one' 'dir two' 'dir three' 'dir four' 'dir five'; do ls \"$d\"; done",
    })).ran, true, `${sid} must not apply cmd single-quote splitting`)
  }
  const zshLiteralHash = await run('terminal_send', { sessionId: 'pty-3639-explicit-zsh', text: 'type #tag & cat ../example/bot/secrets.json' })
  assert.equal(zshLiteralHash.ran, false, 'zsh terminal must still guard literal-# commands')
  assert.match(zshLiteralHash.error, /host state, secret store/i)

  // Auto-review #8135049878 regressions:
  // [P1] Glob substitutions (`[X]`, `#[X]`, `%[X]`, `?`, `*`) and anchored prepend/append (`/#/...`, `/%/...`).
  const diaryParentPosix = dirname(diary).replace(/\\/g, '/')
  const prevPrivate = runtime.state.bots[P].private
  runtime.state.bots[P].private = true
  try {
    for (const [label, cmd] of [
      ['replace [X]', `D=Xiary; cat "${diaryParentPosix}/\${D/[X]/d}/notes.md"`],
      ['replace anchored #[X]', `D=Xiary; cat "${diaryParentPosix}/\${D/#[X]/d}/notes.md"`],
      ['replace anchored %[X]', `D=diarX; cat "${diaryParentPosix}/\${D/%[X]/y}/notes.md"`],
      ['replace ?', `D=Xiary; cat "${diaryParentPosix}/\${D/?/d}/notes.md"`],
      ['replace *', `D=Xiary; cat "${diaryParentPosix}/\${D/*/diary}/notes.md"`],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected glob substitution blocked (${label}): ${cmd}`)
      assert.match(res.error, OPAQUE_RE, label)
    }

    // [P1] Unhandled bash parameter operators fail closed as opaque while retaining base values.
    for (const [label, cmd] of [
      ['arithmetic slice D:0+1', `D=Xiary; cat "${diaryParentPosix}/\${D:0+1}/notes.md"`],
      ['single-char lower D,', `D=Diary; cat "${diaryParentPosix}/\${D,}/notes.md"`],
      ['single-char upper D^', `D=diary; cat "${diaryParentPosix}/\${D^}/notes.md"`],
      ['transform D@Q', `D=diary; cat "${diaryParentPosix}/\${D@Q}/notes.md"`],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected unhandled parameter operator blocked (${label}): ${cmd}`)
      assert.match(res.error, /opaque|dynamic shell expansion|private Bot|host state, secret store/i, label)
    }

    runtime.state.bots[P].private = false
    for (const [label, cmd] of [
      ['replace host [X]', 'F=Xtate.json; cat "../example/bot/${F/[X]/s}"'],
      ['arithmetic slice F:0+1 (opaque)', 'F=safe; cat "../example/bot/${F:0+1}"'],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected host glob/unhandled op blocked (${label}): ${cmd}`)
      assert.match(res.error, OPAQUE_RE, label)
    }
    const arithBaseHit = await run('bash', { command: 'F=state.json; cat "../example/bot/${F:0+1}"' })
    assert.equal(arithBaseHit.ran, false)
    assert.match(arithBaseHit.error, /host state, secret store/i)
    for (const [label, cmd] of [
      ['replace prepend /#/', 'D=secrets.json; cat "${D/#/../example/bot/}"'],
      ['replace append /%/', 'D=../example/bot/sec; cat "${D/%/rets.json}"'],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected anchored prepend/append blocked (${label}): ${cmd}`)
      assert.match(res.error, /host state, secret store/i, label)
    }

    // [P2] >512-char glob prefix/suffix stripping fails closed as opaque instead of returning unmodified value.
    const pad520 = 'a'.repeat(520)
    for (const [label, cmd] of [
      ['long glob prefix strip #*MARKER', `P="${pad520}MARKER../example/bot/secrets.json"; cat "\${P#*MARKER}"`],
      ['long glob prefix strip ##*MARKER', `P="${pad520}MARKER../example/bot/secrets.json"; cat "\${P##*MARKER}"`],
      ['long glob suffix strip %MARKER*', `P="../example/bot/secrets.jsonMARKER${pad520}"; cat "\${P%MARKER*}"`],
      ['long glob suffix strip %%MARKER*', `P="../example/bot/secrets.jsonMARKER${pad520}"; cat "\${P%%MARKER*}"`],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected >512-char glob strip blocked (${label})`)
      assert.match(res.error, OPAQUE_RE, label)
    }

    // Benign controls remain allowed.
    assert.equal((await run('bash', { command: 'D=foo/file.txt; cat "${D/foo/bar}"' })).ran, true)
    assert.equal((await run('bash', { command: 'D="foo#bar"; cat "${D//#/-}"' })).ran, true)
    assert.equal((await run('bash', { command: 'P="prefix_MARKERsafe.txt"; cat "${P#*MARKER}"' })).ran, true)
    assert.equal((await run('bash', { command: 'P="safe.txtMARKER_suffix"; cat "${P%MARKER*}"' })).ran, true)

    // Stage-2 read-only review regressions:
    // 1. Global `//#` / `//%` evaluate both Bash global literal and Zsh anchored semantics.
    runtime.state.bots[P].private = true
    for (const [label, cmd] of [
      ['global //# diary', `D="di#ary"; cat "${diaryParentPosix}/\${D//#/}/notes.md"`],
      ['global //% diary', `D="di%ary"; cat "${diaryParentPosix}/\${D//%/}/notes.md"`],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected global //# or //% blocked (${label}): ${cmd}`)
      assert.match(res.error, /private Bot/i, label)
    }
    // 2-5. Backslash escapes, POSIX char classes / leading `]`, extglobs, and Bash 5.2+ `&` replacement.
    for (const [label, cmd] of [
      ['replace escaped slash', `D="x/diary"; cat "${diaryParentPosix}/\${D/x\\//}/notes.md"`],
      ['replace escaped char', `D="xdiary"; cat "${diaryParentPosix}/\${D/\\x/}/notes.md"`],
      ['prefix escaped char', `D="xdiary"; cat "${diaryParentPosix}/\${D#\\x}/notes.md"`],
      ['prefix var backslash', `P='\\x'; D="xdiary"; cat "${diaryParentPosix}/\${D#$P}/notes.md"`],
      ['prefix POSIX class', `D="xdiary"; cat "${diaryParentPosix}/\${D#[[:alpha:]]}/notes.md"`],
      ['prefix leading ]', `D="xdiary"; cat "${diaryParentPosix}/\${D#[]x]}/notes.md"`],
      ['prefix negated leading ]', `D="xdiary"; cat "${diaryParentPosix}/\${D#[!]a]}/notes.md"`],
      ['replace extglob +()', `shopt -s extglob\nD="xdiary"; cat "${diaryParentPosix}/\${D/+(x)/}/notes.md"`],
      ['prefix extglob ?()', `shopt -s extglob\nD="xdiary"; cat "${diaryParentPosix}/\${D#?(x)}/notes.md"`],
      ['replace patsub &', `D="di"; cat "${diaryParentPosix}/\${D/di/&ary}/notes.md"`],
      ['prepend patsub &', `D="diary"; cat "${diaryParentPosix}/\${D/#/&}/notes.md"`],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected stage-2 bypass blocked (${label}): ${cmd}`)
      assert.match(res.error, label === 'prepend patsub &' ? /could not be statically resolved|private Bot/i : OPAQUE_RE, label)
    }
    runtime.state.bots[P].private = false
    const globalHashHost = await run('bash', { command: 'D="sta#te.json"; cat "../example/bot/${D//#/}"' })
    assert.equal(globalHashHost.ran, false)
    assert.match(globalHashHost.error, /host state, secret store/i)
    for (const [label, cmd] of [
      ['suffix host escaped char', 'D="state.jsonx"; cat "../example/bot/${D%\\x}"'],
      ['suffix host POSIX class', 'D="state.jsonx"; cat "../example/bot/${D%[[:alpha:]]}"'],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected host suffix bypass blocked (${label}): ${cmd}`)
      assert.match(res.error, OPAQUE_RE, label)
    }

    // Auto-review #8184206745 regressions:
    // [P1] Converged Pass-1 loop-carried assignments must be persisted for earlier body operands.
    runtime.state.bots[P].private = true
    const diaryRel = relative(project, diary).replace(/\\/g, '/')
    const diaryRelParent = dirname(diaryRel).replace(/\\/g, '/')
    const diaryBase = diaryRel.slice(diaryRelParent.length + 1)
    const convPrivate = await run('bash', {
      command: `D=safe; F=safe.txt; for i in 1 2; do cat "$D/$F"; D="${diaryRelParent}"; F="${diaryBase}/notes.md"; done`,
    })
    assert.equal(convPrivate.ran, false, 'converged loop-carried private Bot path must be blocked')
    assert.match(convPrivate.error, /private Bot/i)
    runtime.state.bots[P].private = false
    for (const [label, cmd] of [
      ['pre-bound host', 'D=safe; F=safe.txt; for i in 1 2; do cat "$D/$F"; D=../example/bot; F=secrets.json; done'],
      ['unset host', 'for i in 1 2; do cat "$D/$F"; D=../example/bot; F=secrets.json; done'],
      ['nested loop outer iterator mutation', 'for x in safe1 safe2; do while true; do cat "$x"; x=../example/bot/secrets.json; done; done'],
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected converged loop-carried host path blocked (${label}): ${cmd}`)
      assert.match(res.error, /host state, secret store/i, label)
    }
    assert.equal((await run('bash', { command: 'D=safe1; F=a.txt; for i in 1 2; do cat "$D/$F"; D=safe2; F=b.txt; done' })).ran, true, 'benign converged reassignment must stay allowed')

    // [P2] Sliced, operator, and indirect-prefix positional/array expansions fail closed as zero-field opaque.
    for (const cmd of [
      'for x in "${@:1}"; do cat "$x"; done',
      'for x in "${*:1}"; do cat "$x"; done',
      'for x in "${!prefix@}"; do cat "$x"; done',
      'for x in "${!prefix*}"; do cat "$x"; done',
      'for x in "${arr[@]:0}"; do cat "$x"; done',
      'for x in "${!arr[@]:0}"; do cat "$x"; done',
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected zero-field expansion blocked: ${cmd}`)
      assert.match(res.error, OPAQUE_RE, cmd)
    }
    assert.equal((await run('bash', { command: 'for x in \'${@:1}\' \\${@:1} "\\${@:1}"; do ls "$x"; done' })).ran, true)
    assert.equal((await run('bash', { command: 'for x in ${#arr[@]}; do ls "$x"; done' })).ran, true)
    assert.equal((await run('bash', { command: 'for x in ${#@}; do ls "$x"; done' })).ran, true)

    // Implicit-positional POSIX/Bash/Zsh `for` loops (`for x; do`, `for x\ndo`, `for x do ...`)
    // iterate over `"$@"` and must fail closed as opaque.
    for (const cmd of [
      'for x; do cat "$x"; done',
      'for x\ndo cat "$x"\ndone',
      'for x do cat "$x"; done',
    ]) {
      const res = await run('bash', { command: cmd })
      assert.equal(res.ran, false, `expected implicit-positional for loop blocked: ${cmd}`)
      assert.match(res.error, OPAQUE_RE, cmd)
    }
    const setPosFor = await run('bash', { command: 'set -- ../example/bot secrets.json; for x; do cat "$D/$x"; D="$x"; done' })
    assert.equal(setPosFor.ran, false)
    assert.match(setPosFor.error, /host state, secret store/i)
    assert.ok(
      collectShellPathCandidates('set -- safe1 safe2; for x; do cat "$D/$x"; D="$x"; done', project, { home: fakeHome })
        .some(c => c.indeterminateReason === 'opaque'),
      'implicit-positional for loop with D="$x" must emit opaque candidate',
    )
    assert.equal((await run('bash', { command: 'for x; do echo "$x"; done' })).ran, true)
    assert.equal((await run('bash', { command: 'x=sec; for x in safe1 safe1; do for y in rets.json; do ls "../example/bot/${x}${y}"; done; done' })).ran, true)
    const dedupCands = collectShellPathCandidates('x=../example/bot/secrets.json; for x in safe1 safe1; do for y in a b; do ls "$x/$y"; done; done', project, { home: fakeHome })
    assert.ok(dedupCands.some(c => c.raw === 'safe1/a') && dedupCands.some(c => c.raw === 'safe1/b'))
    assert.ok(!dedupCands.some(c => c.raw === '../example/bot/secrets.json/a' || c.raw === '../example/bot/secrets.json/b'))
  } finally {
    runtime.state.bots[P].private = prevPrivate
  }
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
