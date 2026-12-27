import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, isAbsolute } from 'node:path'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { SandboxPolicyService, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { createRuntime } from '../index.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {
    r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'gb' } },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

class SessionProjectionsStub extends Service {
  constructor(ctx) {
    super(ctx, 'sessionProjections')
  }

  register(definition) {
    return {
      stateOf: (session) => {
        let state = definition.init(session.header, 0)
        for (const event of session.snapshotEvents()) state = definition.apply(state, event)
        return state
      },
    }
  }
}

const chain = (listeners, last) => listeners.reduceRight((next, listener) => arg => listener(arg, () => next(arg)), last)

function canonicalDir(dir) {
  try {
    return realpathSync.native(dir)
  } catch {
    return dir
  }
}

const INITIAL_ENV = Object.freeze({
  TMPDIR: process.env.TMPDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  DSH_HOME: process.env.DSH_HOME,
})
const INITIAL_TMPDIR = canonicalDir(tmpdir())

function restoreInitialEnv() {
  for (const [key, value] of Object.entries(INITIAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function isWithin(target, base) {
  const rel = relative(base, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

// `dsh-sandbox` treats `/tmp` and `os.tmpdir()` as ambient writable roots under
// `workspace-write`. Pick the first writable base directory outside `/tmp` and
// point `TMPDIR`/`TEMP`/`TMP` at a dedicated empty child so `project`/`shared`/
// `elsewhere` are truly fenced on every OS and inside `/tmp`-rooted lab runners.
function createFencedRoot() {
  const slashTmp = canonicalDir('/tmp')
  const candidates = [
    INITIAL_TMPDIR,
    ...(process.platform === 'win32' ? [] : [canonicalDir('/var/tmp')]),
    canonicalDir(dirname(import.meta.dirname)),
    canonicalDir(process.cwd()),
  ]
  let root
  for (const base of new Set(candidates)) {
    if (!base || isWithin(base, slashTmp)) continue
    try {
      root = realpathSync.native(mkdtempSync(join(base, '.ds-bot-writable-roots-')))
      break
    } catch {}
  }
  assert.ok(root, 'could not create a fenced test root outside /tmp')
  const platformTmp = join(root, 'platform-tmp')
  mkdirSync(platformTmp, { recursive: true })
  process.env.TMPDIR = platformTmp
  process.env.TEMP = platformTmp
  process.env.TMP = platformTmp
  return { root }
}

function makeSession(id, cwd) {
  const events = []
  return {
    id,
    seq: 0,
    header: { cwd },
    append(type, data) {
      events.push({ type, data })
    },
    snapshotEvents: () => [...events],
    requestHeader: () => undefined,
    deriveMessages: () => [],
  }
}

async function startSandboxTeam({ mode = 'workspace-write', legacyPolicy = false, injectPolicy = false, team: saved = TEAM } = {}) {
  const { root } = createFencedRoot()
  const dsh = join(root, 'dsh')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'project')
  const shared = join(root, 'shared')
  const elsewhere = join(root, 'elsewhere')
  for (const dir of [team, project, shared, elsewhere]) mkdirSync(dir, { recursive: true })
  assert.equal(isWithin(project, canonicalDir('/tmp')), false, 'project must lie outside /tmp')
  assert.equal(isWithin(project, canonicalDir(tmpdir())), false, 'project must lie outside os.tmpdir()')
  writeFileSync(join(home, 'state.json'), JSON.stringify(saved))

  process.env.DSH_HOME = dsh

  const host = new Context()
  await host.plugin(SessionProjectionsStub)
  await host.plugin(SandboxPolicyService, { mode, workspaceRoot: team })
  await host.plugin(SandboxedFileSystem, { cwd: team })

  const realSandboxPolicy = host.get('sandboxPolicy')
  const sandboxPolicy = legacyPolicy
    ? { defaultMode: realSandboxPolicy.defaultMode, resolve: request => realSandboxPolicy.resolve(request) }
    : realSandboxPolicy
  const fs = host.get('fs')

  const approvalRequests = []
  const approval = {
    async request(request) {
      approvalRequests.push(request)
      return 'rejected'
    },
  }

  const created = []
  const cwds = new Map()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const session = makeSession(sessionId, cwds.get(sessionId) ?? team)
      agents.set(sessionId, {
        id: sessionId,
        session,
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

  const agentsService = {
    get: id => agents.get(id),
    list: () => [...agents.values()],
  }

  const ctx = fakeContext({
    services: { fs, ...(injectPolicy ? {} : { sandboxPolicy }), approval, agents: agentsService },
  })
  const injectedDisposers = []
  if (injectPolicy) {
    ctx.inject = (deps, callback) => {
      if (!Array.isArray(deps) || !deps.includes('sandboxPolicy')) return () => {}
      const scopeDisposers = []
      const scope = {
        sandboxPolicy,
        get: name => (name === 'sandboxPolicy' ? sandboxPolicy : ctx.get(name)),
        on(name, listener, options) {
          ctx.on(name, listener, options)
          const remove = () => {
            const list = ctx.listeners.get(name)
            if (list) ctx.listeners.set(name, list.filter(fn => fn !== listener))
          }
          scopeDisposers.push(remove)
          return remove
        },
        effect(execute) {
          const dispose = execute()
          if (typeof dispose === 'function') scopeDisposers.push(dispose)
        },
      }
      callback(scope)
      const disposeScope = () => {
        for (const dispose of scopeDisposers.splice(0).reverse()) dispose()
      }
      injectedDisposers.push(disposeScope)
      return disposeScope
    }
  }
  const disposeInjectedScopes = () => {
    for (const dispose of injectedDisposers.splice(0).reverse()) dispose()
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: `w-${registry.size + 1}`, path, title: 'DS Bot' }
        registry.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async (options) => {
        const sessionId = `s${created.length + 1}`
        created.push(options)
        cwds.set(sessionId, options.cwd ?? registry.get(options.workspaceId)?.path)
        return { sessionId }
      },
      prompt: async () => ({ accepted: true }),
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

  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), name, callId: 'c1' })

  // Trigger initial state load so owner indexes are populated.
  await tool('list_bots', {}, 'a')

  const emitCreated = async (sessionId) => {
    await ctx.emitAsync('agent/created', { agent: agentOf(sessionId) })
  }

  const runPreStep = async (sessionId) => {
    const agent = agentOf(sessionId)
    const payload = { agent, messages: [], step: 1, signal: AbortSignal.timeout(60_000) }
    return chain(ctx.listeners.get('agent/pre-step') ?? [], async () => ({ kind: 'enter', messages: [] }))(payload)
  }

  // Runs the full `tools/execute` chain without `sandbox_permissions`, then resolves the
  // session's real standing sandbox policy and invokes `SandboxedFileSystem` directly —
  // matching first-attempt `dsh-tool-fs` (`write` / `edit` / `apply_patch`) execution.
  const runFirstAttemptFileTool = async (sessionId, { name, filePath, content, oldString, newString, patchInput }) => {
    const agent = agentOf(sessionId)
    const args = name === 'write'
      ? { file_path: filePath, content }
      : name === 'edit'
        ? { file_path: filePath, old_string: oldString, new_string: newString }
        : { input: patchInput }
    const exec = { name, arguments: args, callId: `call-${name}-${Date.now()}`, agent }
    return chain(ctx.listeners.get('tools/execute') ?? [], async () => {
      const policy = sandboxPolicy.resolve({ session: agent.session })
      const resolveOpts = { cwd: agent.session.header.cwd }
      if (name === 'write') {
        const target = await fs.resolve(filePath, resolveOpts)
        return fs.writeText(target, content, undefined, undefined, policy)
      }
      if (name === 'edit') {
        const target = await fs.resolve(filePath, resolveOpts)
        return fs.editText(target, { oldString, newString }, undefined, undefined, policy)
      }
      if (name === 'apply_patch') {
        const [operation] = parsePatch(patchInput)
        const target = await fs.resolve(operation.path, resolveOpts)
        return fs.patchText(target, operation.hunks, undefined, undefined, policy)
      }
      throw new Error(`unsupported test tool: ${name}`)
    })(exec)
  }

  // Runs the legacy escalation path (`sandbox_permissions: 'danger-full-access'` -> `approval/request`).
  const runEscalatedWriteCall = (sessionId, { name = 'write', args, reason = 'escalate sandbox to danger-full-access: extra folder' } = {}) => {
    const exec = {
      name,
      arguments: { ...args, sandbox_permissions: 'danger-full-access', justification: 'extra folder' },
      callId: `call-esc-${name}`,
      agent: agentOf(sessionId),
    }
    const ask = chain([...(ctx.listeners.get('approval/request') ?? [])].reverse(), request => approval.request(request))
    return chain(ctx.listeners.get('tools/execute') ?? [], () => ask({ agent: exec.agent, toolName: name, callId: exec.callId, reason }))(exec)
  }

  let stopPromise
  const stop = () => {
    if (stopPromise !== undefined) return stopPromise
    stopPromise = (async () => {
      try {
        disposeInjectedScopes()
        await ctx.dispose()
        await host.fiber.dispose()
      } finally {
        restoreInitialEnv()
        rmSync(root, { recursive: true, force: true, maxRetries: 5 })
      }
    })()
    return stopPromise
  }

  return {
    rt,
    ctx,
    root,
    dsh,
    home,
    team,
    project,
    shared,
    elsewhere,
    fs,
    sandboxPolicy,
    approvalRequests,
    agents,
    agentOf,
    call,
    tool,
    emitCreated,
    runPreStep,
    runFirstAttemptFileTool,
    runEscalatedWriteCall,
    disposeInjectedScopes,
    stop,
  }
}

test('workspace-write registers extraDirs as writable roots so write, edit, and apply_patch succeed on first attempt without approval', async (t) => {
  const env = await startSandboxTeam()
  t.after(env.stop)

  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)
  await env.emitCreated('b')
  await env.runPreStep('b')

  const filePath = join(env.project, 'notes.txt')
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath, content: 'line1\nline2\n' })
  assert.equal(readFileSync(filePath, 'utf8'), 'line1\nline2\n')

  await env.runFirstAttemptFileTool('b', { name: 'edit', filePath, oldString: 'line1', newString: 'line1-edited' })
  assert.equal(readFileSync(filePath, 'utf8'), 'line1-edited\nline2\n')

  const patchInput = `*** Begin Patch\n*** Update File: ${filePath}\n@@\n-line2\n+line2-patched\n*** End Patch`
  await env.runFirstAttemptFileTool('b', { name: 'apply_patch', patchInput })
  assert.equal(readFileSync(filePath, 'utf8'), 'line1-edited\nline2-patched\n')

  assert.equal(env.approvalRequests.length, 0)
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, [env.project])

  // Unconfigured folders and Bots without extraDirs stay fenced.
  await assert.rejects(
    () => env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.elsewhere, 'denied.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
  await assert.rejects(
    () => env.runFirstAttemptFileTool('a', { name: 'write', filePath: join(env.project, 'main-denied.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
})

test('group and task extraDirs follow room scope, narrow when room.workDir is set, and revoke immediately when cleared', async (t) => {
  const env = await startSandboxTeam()
  t.after(env.stop)

  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)
  assert.equal((await env.call('update-room', { id: 'r1', extraDirs: [env.shared] })).ok, true)
  await env.emitCreated('b')
  await env.emitCreated('gb')

  // Group member session gets both bot.extraDirs and room.extraDirs; direct chat only gets bot.extraDirs.
  await env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.project, 'from-group.txt'), content: 'ok' })
  await env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.shared, 'from-group.txt'), content: 'ok' })
  await assert.rejects(
    () => env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.shared, 'from-direct.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )

  // Group background task session inherits the room scope too.
  const taskSessionId = 'group-task-b'
  env.rt.chatOwners.set(taskSessionId, 'b')
  env.rt.taskOwners.set(taskSessionId, { botId: 'b', taskId: 'task-1', roomId: 'r1' })
  await env.emitCreated(taskSessionId)
  await env.runFirstAttemptFileTool(taskSessionId, { name: 'write', filePath: join(env.project, 'from-task.txt'), content: 'ok' })
  await env.runFirstAttemptFileTool(taskSessionId, { name: 'write', filePath: join(env.shared, 'from-task.txt'), content: 'ok' })

  // Setting room.workDir narrows group/task scope to room.extraDirs only.
  const away = join(env.root, 'away')
  mkdirSync(away)
  assert.equal((await env.call('update-room', { id: 'r1', workDir: away })).ok, true)
  env.rt.chatOwners.set(taskSessionId, 'b')
  env.rt.taskOwners.set(taskSessionId, { botId: 'b', taskId: 'task-1', roomId: 'r1' })
  await assert.rejects(
    () => env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.project, 'narrowed.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
  await assert.rejects(
    () => env.runFirstAttemptFileTool(taskSessionId, { name: 'write', filePath: join(env.project, 'narrowed-task.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
  await env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.shared, 'still-allowed.txt'), content: 'ok' })

  // Revoking extraDirs immediately unregisters writable roots and restores sandbox denial.
  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [] })).ok, true)
  assert.equal((await env.call('update-room', { id: 'r1', extraDirs: [] })).ok, true)
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, undefined)
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('gb').session }).additionalWritableRoots, undefined)
  await assert.rejects(
    () => env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'revoked.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
  await assert.rejects(
    () => env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.shared, 'revoked.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
})

test('deleted, non-directory, or symlink-swapped extraDirs are pruned before execution so main workspace writes never throw SANDBOX_INVALID_ROOT', async (t) => {
  const env = await startSandboxTeam()
  t.after(env.stop)

  const removable = join(env.root, 'removable')
  const replaceable = join(env.root, 'replaceable')
  mkdirSync(removable)
  mkdirSync(replaceable)

  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project, removable, replaceable] })).ok, true)
  await env.emitCreated('b')
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(removable, 'before-delete.txt'), content: 'ok' })
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(replaceable, 'before-swap.txt'), content: 'ok' })

  // Delete one extraDir and turn another into a regular file; main workspace and surviving extraDir must keep working.
  rmSync(removable, { recursive: true, force: true })
  rmSync(replaceable, { recursive: true, force: true })
  writeFileSync(replaceable, 'not-a-directory')

  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.team, 'workspace-ok.txt'), content: 'alive' })
  assert.equal(readFileSync(join(env.team, 'workspace-ok.txt'), 'utf8'), 'alive')
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'surviving.txt'), content: 'still-ok' })
  assert.equal(readFileSync(join(env.project, 'surviving.txt'), 'utf8'), 'still-ok')
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, [env.project])

  // Replacing an extraDir with a symlink to an outside folder must prune the grant instead of poisoning or escalating.
  if (process.platform !== 'win32') {
    rmSync(env.project, { recursive: true, force: true })
    symlinkSync(env.elsewhere, env.project, 'dir')
    await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.team, 'workspace-after-symlink.txt'), content: 'safe' })
    assert.equal(readFileSync(join(env.team, 'workspace-after-symlink.txt'), 'utf8'), 'safe')
    assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, undefined)
    await assert.rejects(
      () => env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'escape.txt'), content: 'no' }),
      { code: 'FS_SANDBOX_DENIED' },
    )
  }
})

test('read-only sessions, guarded data dirs, private Bots, privateClash dirs, and local-agent Bots never gain writable roots, and agent/disposed cleans up', async (t) => {
  const env = await startSandboxTeam()
  t.after(env.stop)

  // 1. Read-only mode still denies extraDirs even when registered.
  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)
  await env.emitCreated('b')
  setSandboxMode(env.agentOf('b').session, 'read-only')
  await assert.rejects(
    () => env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'ro.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
  setSandboxMode(env.agentOf('b').session, 'workspace-write')

  // 2. Guarded data directories (e.g. from tampered state) are never registered.
  env.rt.botOf('b').extraDirs = [env.project, env.dsh, env.home]
  await env.runPreStep('b')
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, [env.project])
  await assert.rejects(
    () => env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.dsh, 'tamper.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )

  // 3. A private Bot and a folder clashing with another private Bot's workDir never register writable roots.
  const privateDir = join(env.root, 'private-vault')
  mkdirSync(privateDir)
  const createdPrivate = await env.call('create-bot', { name: 'Vault', workDir: privateDir })
  assert.equal(createdPrivate.ok, true)
  const privateBotId = createdPrivate.value.id
  assert.equal((await env.call('update-bot', { id: privateBotId, private: true })).ok, true)
  const privateSessionId = env.rt.botOf(privateBotId).sessionId

  // Tamper private Bot extraDirs and another Bot's extraDirs overlapping privateDir.
  env.rt.botOf(privateBotId).extraDirs = [env.project]
  await env.emitCreated(privateSessionId)
  await env.runPreStep(privateSessionId)
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf(privateSessionId).session }).additionalWritableRoots, undefined)

  env.rt.botOf('b').extraDirs = [env.project, privateDir]
  await env.runPreStep('b')
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, [env.project])
  await assert.rejects(
    () => env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(privateDir, 'leak.txt'), content: 'no' }),
    /private Bot/,
  )
  const privateTarget = await env.fs.resolve(join(privateDir, 'leak.txt'), { cwd: env.team })
  await assert.rejects(
    () => env.fs.writeText(privateTarget, 'no', undefined, undefined, env.sandboxPolicy.resolve({ session: env.agentOf('b').session })),
    { code: 'FS_SANDBOX_DENIED' },
  )

  // 4. Local-agent Bots never register writable roots and clear any prior grants on switch.
  const origEngineOfBot = env.rt.engineOfBot
  env.rt.engineOfBot = bot => (bot?.id === 'b' ? 'local-codex-cli' : 'model')
  await env.runPreStep('b')
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, undefined)
  env.rt.engineOfBot = origEngineOfBot

  // 5. Normal Bot re-registers and agent/disposed removes all registered roots.
  env.rt.botOf('b').extraDirs = [env.project]
  await env.runPreStep('b')
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, [env.project])
  env.ctx.emit('agent/disposed', { agent: env.agentOf('b') })
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, undefined)
})

test('bot-extra-folders prompt distinguishes direct file tools from Windows shell limits when registerWritableRoot exists, while legacy hosts keep escalation fallback', async (t) => {
  const modern = await startSandboxTeam({ legacyPolicy: false })
  t.after(modern.stop)

  assert.equal((await modern.call('update-bot', { id: 'b', extraDirs: [modern.project] })).ok, true)
  const modernText = modern.ctx.sections.get('bot-extra-folders').text({ agent: modern.agentOf('b') })
  assert.ok(modernText.startsWith('## Your extra folders\n'), modernText)
  assert.ok(modernText.includes(`\n- ${modern.project}\n`), modernText)
  // Modern host: file tools work directly without waiting for a denial + danger-full-access retry.
  assert.equal(modernText.includes('When the sandbox denies'), false, modernText)
  assert.equal(modernText.includes('sandbox_permissions'), false, modernText)
  assert.match(modernText, /write|edit|apply_patch|file tools/i)
  // Modern host: clearly notes Windows / PowerShell shell commands do not inherit extra folders.
  assert.match(modernText, /windows|pwsh|powershell/i)
  assert.match(modernText, /shell|command|process|pwsh|powershell/i)

  // Stop `modern` before starting `legacy` so global env vars and temp roots never nest.
  await modern.stop()

  // Legacy host without sandboxPolicy.registerWritableRoot preserves fallback auto-approval & legacy prompt copy.
  const legacy = await startSandboxTeam({ legacyPolicy: true })
  t.after(legacy.stop)

  assert.equal((await legacy.call('update-bot', { id: 'b', extraDirs: [legacy.project] })).ok, true)
  const legacyText = legacy.ctx.sections.get('bot-extra-folders').text({ agent: legacy.agentOf('b') })
  assert.ok(legacyText.startsWith('## Your extra folders\n'), legacyText)
  assert.ok(legacyText.includes(`\n- ${legacy.project}\n`), legacyText)
  assert.match(legacyText, /sandbox_permissions/)
  assert.equal(
    await legacy.runEscalatedWriteCall('b', { args: { file_path: join(legacy.project, 'legacy.txt'), content: 'ok' } }),
    'allowed-once',
  )
  assert.equal(legacy.approvalRequests.length, 0)
})

test('archived group segments, deleted-room tasks, and rt.onSessionReleased drop writable roots without fallback escalation or blocking reuse', async (t) => {
  const env = await startSandboxTeam()
  t.after(env.stop)

  const away = join(env.root, 'away-group')
  mkdirSync(away)
  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)
  env.rt.state.rooms.r1.workDir = away
  env.rt.state.rooms.r1.extraDirs = [env.shared]
  await env.rt.save()
  await env.emitCreated('b')
  await env.emitCreated('gb')

  // Active group member with room.workDir gets room.extraDirs only.
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('gb').session }).additionalWritableRoots, [env.shared])

  // 1. Archiving a group member segment into pastOwners (removed from groupOwners via real indexSessions)
  //    must release roots and never fall back to bot.extraDirs via rt.selfOf().
  delete env.rt.state.rooms.r1.sessions.b
  env.rt.state.rooms.r1.segments = { b: [{ sessionId: 'gb' }] }
  await env.rt.save()
  assert.equal(env.rt.groupOwners.has('gb'), false)
  assert.equal(env.rt.pastOwners.get('gb')?.botId, 'b')
  assert.equal(env.rt.selfOf('gb'), 'b')
  await env.runPreStep('gb')
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('gb').session }).additionalWritableRoots, undefined)
  await assert.rejects(
    () => env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.project, 'past-escalated.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
  await assert.rejects(
    () => env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.shared, 'past-shared.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )

  // 2. A group task whose room was deleted (roomId !== undefined && rt.roomOf(roomId) === undefined)
  //    must release roots immediately instead of falling back to private-chat bot.extraDirs.
  const orphanTask = 'orphan-room-task'
  env.rt.chatOwners.set(orphanTask, 'b')
  env.rt.taskOwners.set(orphanTask, { botId: 'b', taskId: 'task-orphan', roomId: 'r1' })
  await env.emitCreated(orphanTask)
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf(orphanTask).session }).additionalWritableRoots, [env.shared])
  delete env.rt.state.rooms.r1
  await env.runPreStep(orphanTask)
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf(orphanTask).session }).additionalWritableRoots, undefined)
  await assert.rejects(
    () => env.runFirstAttemptFileTool(orphanTask, { name: 'write', filePath: join(env.project, 'deleted-room-escalated.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )
  await assert.rejects(
    () => env.runFirstAttemptFileTool(orphanTask, { name: 'write', filePath: join(env.shared, 'deleted-room-shared.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )

  // 3. rt.onSessionReleased immediately releases handles (with or without a live agent lookup)
  //    without permanently marking the session disposed, so unarchiving/reuse registers again cleanly.
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, [env.project])
  env.rt.chatOwners.delete('b')
  assert.equal(env.rt.releaseSession('b', { reason: 'archived' }), true)
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, undefined)

  // Re-activate and verify reuse works on first attempt.
  env.rt.chatOwners.set('b', 'b')
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'reused-after-release.txt'), content: 'ok' })
  assert.equal(readFileSync(join(env.project, 'reused-after-release.txt'), 'utf8'), 'ok')
  assert.deepEqual(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, [env.project])

  // Release again while agents.get('b') cannot find the agent: trackedSessions fallback by session.id still cleans up.
  const cachedAgent = env.agentOf('b')
  env.agents.delete('b')
  env.rt.chatOwners.delete('b')
  assert.equal(env.rt.releaseSession('b', { reason: 'archived' }), true)
  assert.equal(env.sandboxPolicy.resolve({ session: cachedAgent.session }).additionalWritableRoots, undefined)
})

test('concurrent onSaved shares single-flight sync so tools/execute never races into FS_SANDBOX_DENIED, and unloaded install skips eager rt.load()', async (t) => {
  // 1. Passive install-time and onSaved syncAllLiveAgents() must skip when rt.hasLoaded() is false,
  //    deferring rt.load() until an actual pre-step or tools/execute hook runs.
  let loadCalls = 0
  let loaded = false
  let savedCb
  const plainSession = makeSession('plain-dsh-session', '/tmp')
  const plainAgent = { id: 'plain-dsh-session', session: plainSession }
  const unloadedCtx = fakeContext({
    services: {
      sandboxPolicy: { registerWritableRoot: () => () => {} },
      agents: { list: () => [plainAgent] },
    },
  })
  const unloadedRt = {
    ctx: unloadedCtx,
    hasLoaded: () => loaded,
    load: async () => {
      loadCalls += 1
      loaded = true
    },
    onSaved: (cb) => {
      savedCb = cb
      return () => {}
    },
    onSessionReleased: () => () => {},
    chatOwners: new Map(),
    groupOwners: new Map(),
    taskOwners: new Map(),
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    guarded: async () => false,
    privateClash: async () => false,
  }
  installExtraFolders(unloadedRt)
  savedCb?.()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(loadCalls, 0)
  await chain(unloadedCtx.listeners.get('agent/pre-step') ?? [], async () => ({ kind: 'enter', messages: [] }))({ agent: plainAgent })
  assert.equal(loadCalls, 1)
  await unloadedCtx.dispose()

  // 2. Concurrent rt.onSaved during an in-flight tools/execute sync must not cause tools/execute
  //    to return early before registration finishes.
  const env = await startSandboxTeam()
  t.after(env.stop)

  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)
  // Clear prior roots so tools/execute must register env.project from scratch.
  env.rt.releaseSession('b', { force: true })
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, undefined)

  const defer = () => {
    let resolve
    const promise = new Promise((res) => { resolve = res })
    return { promise, resolve }
  }
  const enteredFirst = defer()
  const releaseFirst = defer()
  const enteredSecond = defer()
  const releaseSecond = defer()

  const origGuarded = env.rt.guarded
  let projectChecks = 0
  env.rt.guarded = async (dir) => {
    if (dir === env.project) {
      projectChecks += 1
      if (projectChecks === 1) {
        enteredFirst.resolve()
        await releaseFirst.promise
      } else if (projectChecks === 2) {
        enteredSecond.resolve()
        await releaseSecond.promise
      }
    }
    return origGuarded(dir)
  }

  let writeSettled = false
  const writePromise = env.runFirstAttemptFileTool('b', {
    name: 'write',
    filePath: join(env.project, 'race-safe.txt'),
    content: 'single-flight',
  }).finally(() => {
    writeSettled = true
  })

  await enteredFirst.promise

  // Trigger rt.onSaved -> syncAllLiveAgents() while tools/execute is awaiting rt.guarded(env.project),
  // also adding env.shared so the dirty follow-up pass must observe and register the latest state.
  env.rt.botOf('b').extraDirs = [env.project, env.shared]
  await env.rt.save()

  // Releasing only the first pass starts the dirty rerun; tools/execute must still wait for it.
  releaseFirst.resolve()
  await enteredSecond.promise
  assert.equal(writeSettled, false)

  releaseSecond.resolve()
  await writePromise
  assert.equal(readFileSync(join(env.project, 'race-safe.txt'), 'utf8'), 'single-flight')
  assert.deepEqual(
    env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots,
    [env.project, env.shared],
  )
  env.rt.guarded = origGuarded
})

test('bot-extra-folders prompt tracks ctx.inject(["sandboxPolicy"]) activation and scope disposal', async (t) => {
  const env = await startSandboxTeam({ injectPolicy: true })
  t.after(env.stop)

  assert.equal(env.ctx.get('sandboxPolicy'), undefined)
  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)

  // Active injected scope: prompt advertises direct file tools even though ctx.get('sandboxPolicy') is undefined.
  const activeText = env.ctx.sections.get('bot-extra-folders').text({ agent: env.agentOf('b') })
  assert.equal(activeText.includes('When the sandbox denies'), false, activeText)
  assert.equal(activeText.includes('sandbox_permissions'), false, activeText)
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'injected-ok.txt'), content: 'ok' })
  assert.equal(readFileSync(join(env.project, 'injected-ok.txt'), 'utf8'), 'ok')

  // Disposing the injected sandboxPolicy scope clears writable roots and falls back to legacy prompt copy.
  env.disposeInjectedScopes()
  assert.equal(env.sandboxPolicy.resolve({ session: env.agentOf('b').session }).additionalWritableRoots, undefined)
  const disposedText = env.ctx.sections.get('bot-extra-folders').text({ agent: env.agentOf('b') })
  assert.match(disposedText, /sandbox_permissions/)
  assert.ok(disposedText.includes('When the sandbox denies'), disposedText)
})

test('idle-unload agent/disposed on a reusable Session lets a new Agent re-register writable roots while blocking stale old-agent sync', async (t) => {
  const env = await startSandboxTeam()
  t.after(env.stop)

  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)
  await env.emitCreated('b')
  const session = env.agentOf('b').session
  const firstAgent = env.agentOf('b')
  assert.deepEqual(env.sandboxPolicy.resolve({ session }).additionalWritableRoots, [env.project])

  // 1. Sequential idle-unload then resume with a NEW Agent object sharing the same live Session.
  env.ctx.emit('agent/disposed', { agent: firstAgent })
  assert.equal(env.sandboxPolicy.resolve({ session }).additionalWritableRoots, undefined, 'agent/disposed must release old handles synchronously')

  const resumedAgent = { ...firstAgent }
  assert.equal(resumedAgent.session, session, 'agents.resume reuses the exact same Session object')
  env.agents.set('b', resumedAgent)
  await env.ctx.emitAsync('agent/created', { agent: resumedAgent })
  assert.deepEqual(env.sandboxPolicy.resolve({ session }).additionalWritableRoots, [env.project], 'new Agent on resumed Session must re-register writable roots')
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'after-idle-unload.txt'), content: 'resumed' })
  assert.equal(readFileSync(join(env.project, 'after-idle-unload.txt'), 'utf8'), 'resumed')

  // 2. In-flight old-agent sync paused inside rt.guarded, then agent/disposed fires and a new Agent registers on the same Session:
  //    releasing the old gate later must not overwrite, dispose, or pollute the new Agent's roots.
  env.ctx.emit('agent/disposed', { agent: resumedAgent })
  assert.equal(env.sandboxPolicy.resolve({ session }).additionalWritableRoots, undefined)

  const origGuarded = env.rt.guarded.bind(env.rt)
  let gateArmed = true
  let gateEntered = false
  let releaseGate = null
  env.rt.guarded = async (dir, ...rest) => {
    if (gateArmed && dir === env.project) {
      gateArmed = false
      gateEntered = true
      await new Promise(resolve => { releaseGate = resolve })
    }
    return origGuarded(dir, ...rest)
  }
  t.after(() => { env.rt.guarded = origGuarded })

  const staleAgent = { ...firstAgent }
  const staleSyncPromise = env.ctx.emitAsync('agent/created', { agent: staleAgent })
  const deadline = Date.now() + 2_000
  while (!gateEntered && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(gateEntered, true, 'old-agent sync must enter guarded() gate')

  env.ctx.emit('agent/disposed', { agent: staleAgent })
  const newestAgent = { ...firstAgent }
  env.agents.set('b', newestAgent)
  await env.ctx.emitAsync('agent/created', { agent: newestAgent })
  assert.deepEqual(env.sandboxPolicy.resolve({ session }).additionalWritableRoots, [env.project])

  releaseGate()
  await staleSyncPromise
  await new Promise(resolve => setTimeout(resolve, 20))
  env.rt.guarded = origGuarded

  assert.deepEqual(env.sandboxPolicy.resolve({ session }).additionalWritableRoots, [env.project], 'late old-agent sync after dispose must not clobber new Agent roots')
  await env.runFirstAttemptFileTool('b', { name: 'write', filePath: join(env.project, 'after-late-stale-sync.txt'), content: 'fresh' })
  assert.equal(readFileSync(join(env.project, 'after-late-stale-sync.txt'), 'utf8'), 'fresh')
})

test('archived group segments, switching segments, and deleted-room tasks omit extra-folder prompts and reject danger-full-access retries', async (t) => {
  const env = await startSandboxTeam()
  t.after(env.stop)

  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [env.project] })).ok, true)
  env.rt.state.rooms.r1.extraDirs = [env.shared]
  await env.rt.save()
  await env.emitCreated('gb')

  const sectionText = (id) => env.ctx.sections.get('bot-extra-folders').text({ agent: env.agentOf(id) })
  // Run real tools/execute (populating escalating map) and dispatch only through extra-folders'
  // own approval/request listener with a sentinel next so real UI approval cards are never opened.
  const runExtraFoldersGate = (sessionId, targetPath) => {
    const agent = env.agentOf(sessionId)
    const exec = {
      name: 'write',
      arguments: { file_path: targetPath, content: 'x', sandbox_permissions: 'danger-full-access', justification: 'extra folder' },
      callId: `call-esc-${sessionId}-${Math.random().toString(36).slice(2)}`,
      agent,
    }
    const efListener = (env.ctx.listeners.get('approval/request') ?? []).find(fn => String(fn).includes('escalating.get(callKey('))
    assert.ok(efListener, 'extra-folders approval/request listener must be registered')
    return chain(env.ctx.listeners.get('tools/execute') ?? [], () =>
      efListener({ agent, toolName: 'write', callId: exec.callId, reason: 'escalate sandbox to danger-full-access: extra folder' }, async () => 'delegated-to-approver'))(exec)
  }

  assert.match(sectionText('gb'), /## Your extra folders/)
  assert.ok(sectionText('gb').includes(env.shared))
  assert.ok(sectionText('b').includes(env.project))
  assert.equal(await runExtraFoldersGate('b', join(env.project, 'active-allowed.txt')), 'allowed-once', 'positive control: active session inside bot.extraDirs auto-allows escalation')

  // 1. Archive group segment 'gb' into pastOwners (removed from groupOwners; rt.selfOf still resolves to 'b').
  delete env.rt.state.rooms.r1.sessions.b
  env.rt.state.rooms.r1.segments = { b: [{ sessionId: 'gb' }] }
  await env.rt.save()
  assert.equal(env.rt.pastOwners.get('gb')?.botId, 'b')
  assert.equal(env.rt.selfOf('gb'), 'b')

  assert.equal(sectionText('gb'), '', 'archived segment prompt must not advertise group or bot extra folders')
  const escBotDir = await runExtraFoldersGate('gb', join(env.project, 'archived-low-esc.txt'))
  const escRoomDir = await runExtraFoldersGate('gb', join(env.shared, 'archived-room-esc.txt'))
  assert.equal(escBotDir, 'delegated-to-approver', 'archived segment danger-full-access retry into bot.extraDirs must not be auto-approved')
  assert.equal(escRoomDir, 'delegated-to-approver', 'archived segment danger-full-access retry into room.extraDirs must not be auto-approved')
  await assert.rejects(
    () => env.runFirstAttemptFileTool('gb', { name: 'write', filePath: join(env.project, 'archived-first-attempt.txt'), content: 'no' }),
    { code: 'FS_SANDBOX_DENIED' },
  )

  // 2. Deleted room on a task session (roomId !== undefined && room === undefined): no bot.extraDirs fallback prompt or auto-allow.
  const orphanTask = 'orphan-prompt-task'
  env.rt.chatOwners.set(orphanTask, 'b')
  env.rt.taskOwners.set(orphanTask, { botId: 'b', taskId: 'task-orphan-prompt', roomId: 'r1' })
  delete env.rt.state.rooms.r1
  assert.equal(sectionText(orphanTask), '', 'deleted-room task session prompt must not fall back to bot.extraDirs')
  const escOrphan = await runExtraFoldersGate(orphanTask, join(env.project, 'orphan-low-esc.txt'))
  assert.equal(escOrphan, 'delegated-to-approver', 'deleted-room task escalation into bot.extraDirs must not be auto-approved via past/chat fallback')

  // 3. Segment mid-switch: prompt and covered() both align to inactive ownership (empty prompt, not auto-allowed).
  const prevSwitching = env.rt.state.switching
  env.rt.state.switching = { ...(prevSwitching ?? {}), b: { to: 'b-next' } }
  try {
    assert.equal(sectionText('b'), '', 'switching segment prompt must be empty')
    const escSwitch = await runExtraFoldersGate('b', join(env.project, 'switching-low-esc.txt'))
    assert.equal(escSwitch, 'delegated-to-approver')
  } finally {
    if (prevSwitching === undefined) delete env.rt.state.switching
    else env.rt.state.switching = prevSwitching
  }
  assert.ok(sectionText('b').includes(env.project), 'active Bot prompt restores once switching ends')
})
