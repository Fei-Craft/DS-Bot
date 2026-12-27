// Regression tests for #4800 / #3895:
// Shared MCP servers and runtime skills do not cross the local-agent CLI bridge,
// so capabilities.js must skip mounting/preparing them on local-agent Bot sessions,
// prune existing mounts and statuses cleanly when switching native -> local agent
// without erasing saved user config, and resume mounting when switching back.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { fakeContext } from './fake-ctx.js'

const makeHome = (state) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cap-local-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  return home
}

const stateOnDisk = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))

const mcp = (name, { approved = true, transport = 'stdio' } = {}) => (
  transport === 'streamable-http'
    ? { name, kind: 'mcp', description: 'HTTP MCP', transport, url: `https://${name}.example.test/mcp`, headers: {}, approved: true, createdBy: null, createdAt: 1, updatedAt: 1 }
    : { name, kind: 'mcp', description: 'Stdio MCP', transport: 'stdio', command: 'node', args: [], env: {}, approved, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
)

const skill = (name, content = 'Follow instructions.') => ({
  name,
  kind: 'skill',
  description: 'Shared skill',
  content,
  createdBy: null,
  createdAt: 1,
  updatedAt: 1,
})

const created = env => env.ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')

function testAgent(id, mounts, skillsBySession, { awaitMount = async () => {} } = {}) {
  const disposers = []
  const skills = new Map()
  skillsBySession.set(id, skills)
  const agentCtx = {
    extend(meta) { return Object.assign(Object.create(this), meta) },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    plugin(plugin, config) {
      const record = { plugin, config, sessionId: id, disposed: false }
      mounts.push(record)
      if (plugin.inject?.includes('skills')) {
        const c = {
          skills: { register(entry) { skills.set(entry.name, entry); return () => skills.delete(entry.name) } },
          effect: execute => { record.cleanup = execute() },
        }
        plugin.apply(c)
      }
      return {
        await: () => awaitMount(record),
        dispose: () => { record.disposed = true; record.cleanup?.() },
      }
    },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
  return { id, session: { id }, status: 'idle', ctx: agentCtx }
}

const baseState = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', model: 'deepseek/deepseek-chat', capabilities: [], packs: [], createdAt: 1 },
    local: { id: 'local', sessionId: 'local', name: 'LocalCodex', model: 'local-codex-cli/gpt-5', capabilities: [], packs: [], createdAt: 2 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', model: 'deepseek/deepseek-chat', capabilities: [], packs: [], createdAt: 3 },
  },
  rooms: {
    room: {
      id: 'room',
      members: ['chief', 'local', 'worker'],
      sessions: { chief: 'room-chief', local: 'room-local', worker: 'room-worker' },
      admin: 'chief',
      mode: 'everyone',
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  capabilities: {
    items: {
      echo: mcp('echo'),
      remote: mcp('remote', { transport: 'streamable-http' }),
      pending: mcp('pending', { approved: false }),
      guide: skill('guide'),
      bundle: { name: 'bundle', kind: 'pack', description: 'Toolkit', items: ['echo', 'guide'], createdBy: null, createdAt: 1, updatedAt: 1 },
    },
  },
  revision: 1,
})

async function setup({ state = baseState(), beforeLoad, loader: customLoader } = {}) {
  const home = makeHome(state)
  const mounts = []
  const skills = new Map()
  const mcpPlugin = { name: 'mcp-client', apply() {} }
  const loader = customLoader?.(mcpPlugin) ?? { import: async () => ({ default: mcpPlugin }), unwrapExports: exports => exports.default }
  const ctx = fakeContext({ services: { loader } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  rt.resolveAgent = async sessionId => ({ session: { id: sessionId } })
  beforeLoad?.({ ctx, rt, mounts, skills, mcpPlugin })
  await rt.load()
  return {
    home,
    ctx,
    rt,
    mounts,
    skills,
    mcpPlugin,
    async dispose() {
      await ctx.dispose()
      await rt.scheduleCapabilitiesReconcile()
      await new Promise(resolve => setImmediate(resolve))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('local-agent Bot sessions skip MCP/skill mounting across startup, ensureCapabilities, agent/created, reconcile, attach, and usePack', async (t) => {
  const state = baseState()
  state.bots.chief.capabilities = ['echo', 'guide']
  state.bots.local.capabilities = ['echo', 'remote', 'pending', 'bundle']
  state.bots.local.packs = ['verified-work']

  const resolved = []
  const preparing = []
  const agents = new Map()

  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      // Keep startup cold except for already-live chief and local so prewarm exercises both.
      const liveChief = testAgent('chief', mounts, skills)
      const liveLocal = testAgent('local', mounts, skills)
      agents.set('chief', liveChief)
      agents.set('local', liveLocal)
      ctx.agents = { get: id => agents.get(id) }
      rt.beginPreparing = (sessionId) => {
        preparing.push(sessionId)
        return () => {}
      }
      rt.resolveAgent = async (sessionId) => {
        resolved.push(sessionId)
        if (!agents.has(sessionId)) agents.set(sessionId, testAgent(sessionId, mounts, skills))
        return agents.get(sessionId)
      }
    },
  })
  t.after(() => env.dispose())

  // Let startup prewarm settle.
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.reconcileCapabilities()

  // Native Bot prewarmed cleanly; local-agent Bot had zero mounts and zero statuses.
  assert.deepEqual(
    env.mounts.map(m => m.sessionId),
    ['chief', 'chief'],
    'only the native Bot mounts its skill and MCP at startup',
  )
  assert.equal(env.skills.get('chief').has('guide'), true)
  assert.equal(env.skills.get('local').size, 0)
  assert.equal(env.rt.capabilityStatusesView().chief.echo?.state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().chief.guide?.state, 'ready')
  assert.deepEqual(env.rt.capabilityStatusesView().local, {})

  // Cold local-agent group session: ensureCapabilities({ visible: true }) must not resolveAgent, beginPreparing, or mount.
  resolved.length = 0
  preparing.length = 0
  assert.equal(env.rt.capabilitiesReady('room-local'), true)
  await env.rt.ensureCapabilities('room-local', { visible: true })
  assert.deepEqual(resolved, [], 'ensureCapabilities must not resolveAgent for a local-agent session')
  assert.deepEqual(preparing, [], 'ensureCapabilities must not trigger beginPreparing for a local-agent session')

  // beginVisibleCapabilities + agent/created on local-agent session also skips prepare/mount completely.
  const endVisible = env.rt.beginVisibleCapabilities('room-local')
  const roomLocal = testAgent('room-local', env.mounts, env.skills)
  await created(env)({ agent: roomLocal })
  endVisible()
  assert.deepEqual(preparing, [])
  assert.equal(env.mounts.filter(m => m.sessionId === 'room-local').length, 0)
  assert.equal(env.skills.get('room-local').size, 0)
  assert.deepEqual(env.rt.capabilityStatusesView().local, {})

  // Reconcile continues to skip both private and group local-agent sessions.
  await env.rt.reconcileCapabilities()
  assert.equal(env.mounts.filter(m => m.sessionId === 'local' || m.sessionId === 'room-local').length, 0)
  assert.deepEqual(env.rt.capabilityStatusesView().local, {})

  // usePack on a local-agent Bot explains unavailability without resolving or loading packs.
  resolved.length = 0
  const packMsg = await env.rt.usePack('room-local', 'verified-work')
  assert.match(packMsg, /unavailable on local-agent Bots/)
  assert.deepEqual(resolved, [], 'usePack must not resolveAgent for a local-agent Bot')
  assert.equal(env.rt.hasLoadedPacks('room-local'), false)
  assert.equal(env.skills.get('room-local').size, 0)

  // Empty -> non-empty attachment on a local-agent Bot persists config without resolving sessions.
  env.rt.state.bots.local.capabilities = []
  await env.rt.save()
  resolved.length = 0
  await env.rt.changeCapabilityAttachment('attach', { name: 'echo', bot: 'LocalCodex' }, 'chief')
  assert.deepEqual(env.rt.state.bots.local.capabilities, ['echo'])
  assert.deepEqual(resolved, [], 'attaching to a local-agent Bot must not cold-resolve its sessions')
})

test('switching a Bot from native model to local agent prunes live mounts and clears statuses while preserving state.json config', async (t) => {
  const state = baseState()
  state.bots.worker.capabilities = ['echo', 'guide', 'pending']
  state.bots.worker.packs = ['verified-work']

  const env = await setup({ state })
  t.after(() => env.dispose())

  const workerAgent = testAgent('worker', env.mounts, env.skills)
  const roomWorkerAgent = testAgent('room-worker', env.mounts, env.skills)
  env.rt.resolveAgent = async id => ({ worker: workerAgent, 'room-worker': roomWorkerAgent })[id]

  await created(env)({ agent: workerAgent })
  await created(env)({ agent: roomWorkerAgent })
  assert.match(await env.rt.usePack('worker', 'verified-work'), /prove-it-works: ready/)

  // Sanity check native mode before switching.
  assert.equal(env.rt.capabilityStatusesView().worker.echo?.state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().worker.guide?.state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().worker.pending?.state, 'needs-approval')
  assert.equal(env.skills.get('worker').has('guide'), true)
  assert.equal(env.skills.get('worker').has('prove-it-works'), true)
  assert.equal(env.skills.get('room-worker').has('guide'), true)
  assert.equal(env.rt.hasLoadedPacks('worker'), true)
  const activeBeforeSwitch = env.mounts.filter(m => !m.disposed)
  assert.ok(activeBeforeSwitch.length > 0)

  // Switch run mode: native model -> local agent (model changes while appliedModel still lags behind).
  env.rt.state.bots.worker.appliedModel = 'deepseek/deepseek-chat'
  env.rt.state.bots.worker.model = 'local-codex-cli/gpt-5'
  await env.rt.save()
  await env.rt.scheduleCapabilitiesReconcile()

  // All prior mounts across own chat and group chat are disposed, statuses cleared, loaded packs cleared.
  assert.equal(activeBeforeSwitch.every(m => m.disposed), true, 'every prior live mount must be disposed on switch to local agent')
  assert.equal(env.skills.get('worker').size, 0)
  assert.equal(env.skills.get('room-worker').size, 0)
  assert.deepEqual(env.rt.capabilityStatusesView().worker, {}, 'statuses must be cleared cleanly')
  assert.equal(env.rt.hasLoadedPacks('worker'), false)
  assert.equal(env.rt.loadedPacksOf('worker').size, 0)
  assert.equal(env.rt.capabilitiesReady('worker'), true)
  assert.equal(env.rt.capabilitiesReady('room-worker'), true)

  // User config in memory and on disk is preserved untouched.
  assert.deepEqual(env.rt.state.bots.worker.capabilities, ['echo', 'guide', 'pending'])
  assert.deepEqual(env.rt.state.bots.worker.packs, ['verified-work'])
  const persisted = stateOnDisk(env.home)
  assert.deepEqual(persisted.bots.worker.capabilities, ['echo', 'guide', 'pending'])
  assert.deepEqual(persisted.bots.worker.packs, ['verified-work'])
})

test('ensureCapabilities prunes stale mounts immediately when a Bot switched to local agent in memory before reconcile ran', async (t) => {
  const state = baseState()
  state.bots.worker.capabilities = ['echo', 'guide']

  const resolved = []
  const preparing = []
  const env = await setup({
    state,
    beforeLoad: ({ rt }) => {
      rt.beginPreparing = (sessionId) => {
        preparing.push(sessionId)
        return () => {}
      }
    },
  })
  t.after(() => env.dispose())

  const workerAgent = testAgent('worker', env.mounts, env.skills)
  await created(env)({ agent: workerAgent })
  assert.equal(env.rt.capabilityStatusesView().worker.echo?.state, 'ready')
  assert.equal(env.skills.get('worker').has('guide'), true)

  // Mutate run mode in memory without calling save/reconcile yet.
  env.rt.state.bots.worker.model = 'local-claude-code/claude-sonnet-4-5'
  // capabilitiesReady sees stale mounts and returns false so caller runs ensureCapabilities.
  assert.equal(env.rt.capabilitiesReady('worker'), false)

  env.rt.resolveAgent = async (sessionId) => {
    resolved.push(sessionId)
    return workerAgent
  }
  await env.rt.ensureCapabilities('worker', { visible: true })

  assert.deepEqual(resolved, [], 'ensureCapabilities must prune tracked agent without calling resolveAgent')
  assert.deepEqual(preparing, [], 'ensureCapabilities must not trigger beginPreparing')
  assert.equal(env.mounts.every(m => m.disposed), true)
  assert.equal(env.skills.get('worker').size, 0)
  assert.deepEqual(env.rt.capabilityStatusesView().worker, {})
  assert.equal(env.rt.capabilitiesReady('worker'), true)
})

test('an in-flight MCP mount that finishes or fails after switching to local agent is disposed without publishing stale status', async (t) => {
  for (const outcome of ['resolve', 'reject']) {
    await t.test(outcome, async (t) => {
      const state = baseState()
      state.bots.worker.capabilities = ['echo']
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const env = await setup({ state })
      t.after(async () => { release.resolve(); await env.dispose() })

      const workerAgent = testAgent('worker', env.mounts, env.skills, {
        awaitMount: async () => {
          entered.resolve()
          await release.promise
          if (outcome === 'reject') throw new Error('late handshake failure')
        },
      })
      const creation = created(env)({ agent: workerAgent })
      await entered.promise
      assert.equal(env.rt.capabilityStatusesView().worker.echo?.state, 'connecting')

      // Switch to local agent while the handshake is still in flight (without calling reconcile first).
      env.rt.state.bots.worker.model = 'local-codex-cli/gpt-5'
      release.resolve()
      await creation

      assert.equal(env.mounts.every(m => m.disposed), true, 'late mount must be disposed immediately')
      assert.deepEqual(env.rt.capabilityStatusesView().worker, {}, 'late mount must not publish ready or error status')
    })
  }
})

test('switching to local agent settles an actively hung ensureCapabilities wait immediately instead of waiting for timeout', async (t) => {
  const state = baseState()
  state.bots.worker.capabilities = ['echo']
  const entered = Promise.withResolvers()
  const neverSettles = new Promise(() => {})
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 30_000
      const workerAgent = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await neverSettles
        },
      })
      rt.resolveAgent = async () => workerAgent
    },
  })
  t.after(() => env.dispose())

  const ensurePromise = env.rt.ensureCapabilities('worker', { visible: true })
  await entered.promise
  assert.equal(env.rt.capabilityStatusesView().worker.echo?.state, 'connecting')

  // Switch to local agent and save -> reconcile prunes the hung mount and releases the waiter promptly.
  env.rt.state.bots.worker.model = 'local-codex-cli/gpt-5'
  await env.rt.save()

  let timer
  const settledPromptly = await Promise.race([
    ensurePromise.then(() => true),
    new Promise(resolve => { timer = setTimeout(resolve, 1_000, false) }),
  ])
  clearTimeout(timer)
  assert.equal(settledPromptly, true, 'switching to local agent must release hung ensureCapabilities waiter promptly')
  assert.equal(env.mounts.every(m => m.disposed), true)
  assert.deepEqual(env.rt.capabilityStatusesView().worker, {})
  assert.equal(env.rt.capabilitiesReady('worker'), true)
})

test('switching a Bot from local agent back to native model mounts capabilities and supports usePack again', async (t) => {
  const state = baseState()
  state.bots.local.capabilities = ['echo', 'guide']
  state.bots.local.packs = ['verified-work']

  let liveLocal
  const env = await setup({
    state,
    beforeLoad: ({ ctx, mounts, skills }) => {
      liveLocal = testAgent('local', mounts, skills)
      const liveMap = new Map([['local', liveLocal]])
      ctx.agents = { get: id => liveMap.get(id) }
    },
  })
  t.after(() => env.dispose())

  // Startup skipped the live local-agent Bot completely.
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.reconcileCapabilities()
  assert.equal(env.mounts.length, 0)
  assert.equal(env.skills.get('local').size, 0)
  assert.deepEqual(env.rt.capabilityStatusesView().local, {})

  // Switch back to native model (appliedModel still holds old local route while model holds native route).
  env.rt.state.bots.local.appliedModel = 'local-codex-cli/gpt-5'
  env.rt.state.bots.local.model = 'deepseek/deepseek-chat'
  await env.rt.save()
  await env.rt.scheduleCapabilitiesReconcile()

  // Live session tracks and mounts immediately via reconcile.
  assert.equal(env.mounts.filter(m => !m.disposed && m.sessionId === 'local').length, 2)
  assert.equal(env.skills.get('local').has('guide'), true)
  assert.equal(env.rt.capabilityStatusesView().local.echo?.state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().local.guide?.state, 'ready')

  // usePack works normally again on native mode.
  env.rt.resolveAgent = async id => (id === 'local' ? liveLocal : testAgent(id, env.mounts, env.skills))
  assert.match(await env.rt.usePack('local', 'verified-work'), /prove-it-works: ready/)
  assert.equal(env.skills.get('local').has('prove-it-works'), true)

  // Cold group session also mounts normally via ensureCapabilities after switching back to native mode.
  await env.rt.ensureCapabilities('room-local', { visible: true })
  assert.equal(env.skills.get('room-local').has('guide'), true)
  assert.equal(env.mounts.some(m => !m.disposed && m.sessionId === 'room-local' && m.config?.serverName === 'echo'), true)
})

test('appliedModel fallback detects local-agent Bots when bot.model is unset', async (t) => {
  const state = baseState()
  delete state.bots.local.model
  state.bots.local.appliedModel = 'local-codex-cli/gpt-5'
  state.bots.local.capabilities = ['echo', 'guide']

  const resolved = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt }) => {
      ctx.agents = { get: () => undefined }
      rt.resolveAgent = async (sessionId) => {
        resolved.push(sessionId)
        return { session: { id: sessionId } }
      }
    },
  })
  t.after(() => env.dispose())

  await env.rt.load()
  resolved.length = 0
  await env.rt.ensureCapabilities('local', { visible: true })
  assert.deepEqual(resolved, [])
  assert.equal(env.mounts.length, 0)
  assert.deepEqual(env.rt.capabilityStatusesView().local, {})
})

test('capabilities.js is null-safe when isLocalAgentRef / isLocalAgentSession are absent or partially mocked', async (t) => {
  for (const mode of ['neither', 'sessionOnly', 'refOnly']) {
    await t.test(mode, async (t) => {
      const mounts = []
      const skills = new Map()
      const mcpPlugin = { name: 'mcp-client', apply() {} }
      const loader = { import: async () => ({ default: mcpPlugin }), unwrapExports: exports => exports.default }
      const ctx = fakeContext({ services: { loader } })
      const savedListeners = new Set()
      let isLocal = mode !== 'neither'

      const rt = {
        ctx,
        state: {
          version: 1,
          bots: {
            bot1: {
              id: 'bot1',
              sessionId: 'bot1',
              name: 'Bot1',
              model: mode === 'refOnly' ? 'local-codex-cli/gpt-5' : undefined,
              capabilities: ['echo', 'guide'],
              packs: [],
            },
          },
          rooms: {},
          capabilities: { items: { echo: mcp('echo'), guide: skill('guide') } },
          revision: 1,
        },
        load: async () => {},
        loadSecrets: async () => {},
        save: async () => { for (const fn of savedListeners) fn() },
        onSaved: (fn) => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
        readOnly: () => undefined,
        isMain: () => true,
        isBotSession: id => id === 'bot1',
        selfOf: id => (id === 'bot1' ? 'bot1' : undefined),
        botOf: id => rt.state.bots[id],
        chatOf: id => id,
        groupSessionsOf: () => [],
        canUseSecret: () => false,
        secretValue: () => undefined,
        warn: () => {},
        resolveAgent: async () => agent,
      }
      if (mode === 'sessionOnly') rt.isLocalAgentSession = id => id === 'bot1' && isLocal
      if (mode === 'refOnly') rt.isLocalAgentRef = ref => typeof ref === 'string' && ref.startsWith('local-')

      let agent = testAgent('bot1', mounts, skills)
      ctx.agents = { get: () => undefined }
      installCapabilities(rt)
      t.after(async () => { await ctx.dispose() })

      const prepareCap = ctx.listeners.get('agent/created').find(fn => fn.name === 'prepareCapabilities')
      await prepareCap({ agent })

      if (mode === 'neither') {
        // Without local-agent helpers, capabilities mount normally without throwing.
        assert.equal(mounts.length, 2)
        assert.equal(skills.get('bot1').has('guide'), true)
        assert.equal(rt.capabilityStatusesView().bot1.echo?.state, 'ready')
        return
      }

      // Local-agent mode skips mounting cleanly.
      assert.equal(mounts.length, 0)
      assert.equal(skills.get('bot1').size, 0)
      assert.deepEqual(rt.capabilityStatusesView().bot1, {})

      // Flip back to native -> mounts normally.
      if (mode === 'sessionOnly') isLocal = false
      else rt.state.bots.bot1.model = 'deepseek/deepseek-chat'
      await rt.save()
      await rt.scheduleCapabilitiesReconcile()
      assert.equal(mounts.filter(m => !m.disposed).length, 2)
      assert.equal(skills.get('bot1').has('guide'), true)
      assert.equal(rt.capabilityStatusesView().bot1.echo?.state, 'ready')

      // Flip back to local -> prunes cleanly without losing bot.capabilities.
      if (mode === 'sessionOnly') isLocal = true
      else rt.state.bots.bot1.model = 'local-codex-cli/gpt-5'
      await rt.save()
      await rt.scheduleCapabilitiesReconcile()
      assert.equal(mounts.every(m => m.disposed), true)
      assert.equal(skills.get('bot1').size, 0)
      assert.deepEqual(rt.capabilityStatusesView().bot1, {})
      assert.deepEqual(rt.state.bots.bot1.capabilities, ['echo', 'guide'])
    })
  }
})

test('reconcile prunes preserved loaded packs for cold idle-unloaded sessions switched to local agent', async (t) => {
  const state = baseState()
  state.bots.worker.packs = ['verified-work']
  let idleUnloading = false
  const env = await setup({
    state,
    beforeLoad: ({ rt }) => {
      rt.isIdleUnloading = id => id === 'worker' && idleUnloading
    },
  })
  t.after(() => env.dispose())

  const workerAgent = testAgent('worker', env.mounts, env.skills)
  env.rt.resolveAgent = async () => workerAgent
  await created(env)({ agent: workerAgent })
  assert.match(await env.rt.usePack('worker', 'verified-work'), /prove-it-works: ready/)
  assert.equal(env.rt.hasLoadedPacks('worker'), true)

  // Idle-unload detaches the Agent while preserving loaded packs.
  idleUnloading = true
  workerAgent.ctx.dispose()
  idleUnloading = false
  assert.equal(env.rt.hasLoadedPacks('worker'), true)

  // Switch the cold Bot to local agent and save -> reconcile must clear stale loaded packs.
  env.rt.state.bots.worker.model = 'local-codex-cli/gpt-5'
  await env.rt.save()
  await env.rt.scheduleCapabilitiesReconcile()

  assert.equal(env.rt.hasLoadedPacks('worker'), false)
  assert.equal(env.rt.loadedPacksOf('worker').size, 0)
  assert.equal(env.rt.capabilitiesReady('worker'), true)
  assert.deepEqual(env.rt.state.bots.worker.packs, ['verified-work'])
})

test('switching to local agent while loadMcpPlugin is pending clears connecting status and capabilitiesReady reflects inflight work', async (t) => {
  const state = baseState()
  state.bots.worker.capabilities = ['echo']
  const loaderEntered = Promise.withResolvers()
  const releaseLoader = Promise.withResolvers()
  const env = await setup({
    state,
    loader: (mcpPlugin) => ({
      import: async () => {
        loaderEntered.resolve()
        await releaseLoader.promise
        return { default: mcpPlugin }
      },
      unwrapExports: exports => exports.default,
    }),
    beforeLoad: ({ ctx }) => {
      // Prevent startup prewarm from consuming loaderEntered before our controlled agent/created call.
      ctx.agents = { get: () => undefined }
    },
  })
  t.after(async () => { releaseLoader.resolve(); await env.dispose() })

  const workerAgent = testAgent('worker', env.mounts, env.skills)
  const creation = created(env)({ agent: workerAgent })
  await loaderEntered.promise
  assert.equal(env.rt.capabilityStatusesView().worker.echo?.state, 'connecting')

  // Mutate run mode in memory before loadMcpPlugin resolves (no reconcile yet).
  env.rt.state.bots.worker.model = 'local-codex-cli/gpt-5'
  assert.equal(env.rt.capabilitiesReady('worker'), false, 'inflight mount / active prepare must keep capabilitiesReady false until cleared')

  releaseLoader.resolve()
  await creation

  assert.equal(env.mounts.length, 0, 'MCP fiber must not mount after switching during loadMcpPlugin')
  assert.deepEqual(env.rt.capabilityStatusesView().worker, {}, 'connecting status must be cleared on early return after loadMcpPlugin')
  assert.equal(env.rt.capabilitiesReady('worker'), true)
})

test('usePack returns unavailable message when Bot switches to local agent while resolveAgent is pending', async (t) => {
  const state = baseState()
  state.bots.worker.packs = ['verified-work']
  const env = await setup({ state })
  t.after(() => env.dispose())

  const workerAgent = testAgent('worker', env.mounts, env.skills)
  env.rt.resolveAgent = async () => {
    // Switch run mode while resolveAgent is in flight.
    env.rt.state.bots.worker.model = 'local-codex-cli/gpt-5'
    return workerAgent
  }

  const result = await env.rt.usePack('worker', 'verified-work')
  assert.match(result, /unavailable on local-agent Bots/)
  assert.equal(env.rt.hasLoadedPacks('worker'), false)
  assert.equal(env.skills.get('worker').size, 0)
  assert.deepEqual(env.rt.capabilityStatusesView().worker, {})
})
