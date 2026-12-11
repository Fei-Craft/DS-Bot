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
    canonicalDir(tmpdir()),
    canonicalDir(dirname(import.meta.dirname)),
    canonicalDir(process.cwd()),
    ...(process.platform === 'win32' ? [] : [canonicalDir('/var/tmp')]),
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
  const savedEnv = {
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
  }
  process.env.TMPDIR = platformTmp
  process.env.TEMP = platformTmp
  process.env.TMP = platformTmp
  return {
    root,
    restoreEnv() {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    },
  }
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

async function startSandboxTeam({ mode = 'workspace-write', legacyPolicy = false, team: saved = TEAM } = {}) {
  const { root, restoreEnv } = createFencedRoot()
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

  const previousHome = process.env.DSH_HOME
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
    services: { fs, sandboxPolicy, approval, agents: agentsService },
  })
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

  const stop = async () => {
    await ctx.dispose()
    await host.fiber.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    restoreEnv()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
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
    agentOf,
    call,
    tool,
    emitCreated,
    runPreStep,
    runFirstAttemptFileTool,
    runEscalatedWriteCall,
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
