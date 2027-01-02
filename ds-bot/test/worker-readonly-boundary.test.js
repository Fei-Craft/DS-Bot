import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { SCHEMA_VERSION, openCoordinationDb } from '../src/host/coordination-db.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine, READ_ONLY_DISALLOWED_TOOLS } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ENGINES, READ_ONLY_TIERS, readOnlyTierOf } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents, presetOf, requiredPresetOf } from '../src/host/local-agents/index.js'
import { install as installPermissions } from '../src/host/permissions.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { install as installWorkers } from '../src/host/worker-sessions.js'
import { fakeContext } from './fake-ctx.js'

const bot = { id: 'b', sessionId: 'dm', workMode: 'router', name: 'RouterBot', model: 'test/model', workerModel: 'test/worker' }
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

const TIER_A_ROUTES = ['local-codex-cli']
const TIER_B_ROUTES = ['local-claude-code', 'local-antigravity']
const TIER_C_ROUTES = [
  'local-devin-cli',
  'local-cursor-cli',
  'local-copilot-cli',
  'local-gemini-cli',
  'local-opencode',
  'local-cline',
  'local-kilo',
  'local-goose',
  'local-grok-cli',
  'local-kimi-cli',
  'local-qwen-code',
  'local-codebuddy',
  'local-qoder',
  'local-minimax-code',
  'local-glm-cli',
  'local-kiro-cli',
  'local-factory-droid',
  'local-auggie',
  'local-mistral-vibe',
  'local-junie',
  'local-iflow',
]

const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix))
const cleanupDir = (dir) => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

function makeWorkerRuntime(ctx, db, patch = {}) {
  const rt = {
    ctx,
    coordDb: db,
    existingCoordDb: () => db,
    onAdopted() {},
    teamTools: [],
    chatOwners: new Map([['dm', bot.id]]),
    taskOwners: new Map(),
    groupOwners: new Map(),
    workerOwners: new Map(),
    botOf: id => id === bot.id ? bot : undefined,
    selfOf: id => id === 'dm' ? bot.id : undefined,
    chatOf: () => bot.sessionId,
    roomOf: () => undefined,
    readOnly() {},
    readSessionEvidence: async () => ({ status: 'ok', events: [] }),
    workDirOf: () => undefined,
    teamFolder: () => '/tmp/dsb-ro-test',
    save: async () => {},
    redactSecrets: value => value,
    warn() {},
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local-'),
    localAgentReadOnlyTier: ref => readOnlyTierOf(ref),
    ...patch,
  }
  installWorkers(rt)
  const tool = name => rt.teamTools.find(t => t.name === name)
  const dmExec = (callId = 'call-1') => ({
    agent: { id: 'dm', session: { id: 'dm', snapshotEvents: () => [] } },
    callId,
  })
  return { rt, tool, dmExec }
}

function makePermissionRuntime({ presets = true, rejectReadOnly = false } = {}) {
  const writes = []
  const closed = []
  const bots = {}
  const agents = new Map()
  const sandboxModes = new Map()
  const approvalPolicies = new Map()
  const available = ['read-only', 'workspace-write', 'danger-full-access']
  const presetSpecs = {
    'read-only': { sandbox: 'read-only', approval: 'on-request' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'on-request' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  }
  const service = {
    catalog: () => ({
      options: available.map(value => ({ value, name: value })),
      defaultOptions: [],
      defaultPreset: 'workspace-write',
    }),
    current: (session) => sandboxModes.get(session?.id ?? session) ?? session?.mode ?? 'workspace-write',
    resolve: (name) => {
      if (rejectReadOnly && name === 'read-only') throw new Error('permission: unknown preset "read-only"')
      if (!available.includes(name)) throw new Error(`permission: unknown preset "${name}"`)
      return presetSpecs[name]
    },
    set: (session, name) => {
      const sid = session?.id ?? session
      writes.push(`${sid}=${name}`)
      sandboxModes.set(sid, name)
    },
  }
  const approval = {
    config: { policy: 'never' },
    setPolicy: (agent, policy) => {
      const sid = agent?.session?.id ?? agent?.id
      approvalPolicies.set(sid, policy)
    },
  }
  const sandboxPolicy = {
    resolve: ({ session }) => ({ mode: sandboxModes.get(session?.id ?? session) ?? session?.mode ?? 'workspace-write' }),
    setMode: (session, mode) => {
      const sid = session?.id ?? session
      sandboxModes.set(sid, mode)
    },
  }
  const makeSession = (id, extra = {}) => ({
    id,
    mode: sandboxModes.get(id) ?? 'workspace-write',
    ...extra,
    append: (type, data) => {
      if (type === 'sandbox/mode' && data?.mode) sandboxModes.set(id, data.mode)
    },
  })
  const ctx = {
    get: (name) => {
      if (name === 'permissionPresets') return presets ? service : undefined
      if (name === 'agents') return agents
      if (name === 'approval') return approval
      if (name === 'sandboxPolicy') return sandboxPolicy
      return undefined
    },
  }
  const rt = {
    ctx,
    state: {},
    chatOf: id => `${id}-chat`,
    groupSessionsOf: id => [`${id}-group`],
    groupOwners: new Map(),
    workerOwners: new Map(),
    workerAccessOf: () => undefined,
    roomOf: () => undefined,
    botOf: id => bots[id],
    resolveAgent: async (sessionId) => {
      const existing = agents.get(sessionId)
      if (existing) return existing
      const created = { id: sessionId, session: makeSession(sessionId) }
      agents.set(sessionId, created)
      return created
    },
    closeLocalAgentSession: async (sessionId, reason) => closed.push({ sessionId, reason }),
    warn() {},
  }
  installPermissions(rt)
  return { rt, bots, agents, writes, closed, sandboxModes, approvalPolicies, makeSession }
}

async function collectStream(iterable) {
  const chunks = []
  let finish
  for await (const chunk of iterable) {
    chunks.push(chunk)
    if (chunk.type === 'finish') finish = chunk.reason
  }
  return { chunks, finish }
}

function writeFakeClaude(dir) {
  const scriptPath = join(dir, 'fake-claude-ro.mjs')
  writeFileSync(scriptPath, `const args = process.argv.slice(2)
const sessionId = 'claude-ro-' + Math.random().toString(36).slice(2)
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
send({ type: 'system', subtype: 'init', session_id: sessionId })

let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type === 'control_response') {
      const out = 'control:' + JSON.stringify(msg.response)
      send({ type: 'assistant', message: { content: [{ type: 'text', text: out }] } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: out, usage: { input_tokens: 1, output_tokens: 1 } })
      continue
    }
    if (msg.type !== 'user') continue
    const text = (msg.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join('\\n')
    const askMatch = text.match(/^ask-tool:(.+)$/)
    if (askMatch) {
      send({
        type: 'control_request',
        request_id: 'cr-' + askMatch[1],
        request: { subtype: 'can_use_tool', tool_name: askMatch[1], input: { path: '/tmp/a' } },
      })
      continue
    }
    const out = 'argv:' + JSON.stringify(args)
    send({ type: 'assistant', message: { content: [{ type: 'text', text: out }] } })
    send({ type: 'result', subtype: 'success', session_id: sessionId, result: out, usage: { input_tokens: 1, output_tokens: 1 } })
  }
})
`)
  return scriptPath
}

// --- 1. access validation, persistence, visibility, and immutability ---

test('access validation, persistence, visibility, and orthogonality with answer_only', async (t) => {
  assert.equal(SCHEMA_VERSION, 4, 'PR 1 must not bump coordination DB SCHEMA_VERSION')
  const dir = tempDir('dsb-ro-persist-')
  const db = openCoordinationDb({ home: dir })
  const raw = new DatabaseSync(db.path)
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    raw.close()
    db.close()
    cleanupDir(dir)
  })

  const { rt, tool, dmExec } = makeWorkerRuntime(ctx, db, {
    state: { prefs: { workerConfig: { defaultModel: 'test/worker', profiles: [] } } },
  })
  const start = tool('worker_start')
  const list = tool('worker_list')
  const inspect = tool('worker_inspect')

  // Default access is 'write'
  const wDefault = JSON.parse(await start.execute({ title: 'Default', goal: 'do work' }, dmExec('c-def')))
  assert.equal(wDefault.access, 'write')
  assert.equal(JSON.parse(raw.prepare('SELECT body FROM worker_sessions WHERE id=?').get(wDefault.id).body).access, 'write')

  // Explicit 'read' and 'write' stay orthogonal to answer_only
  const wRead = JSON.parse(await start.execute({ title: 'Read Only', goal: 'inspect repo', access: 'read', answer_only: false }, dmExec('c-ro')))
  const wReadAnswer = JSON.parse(await start.execute({ title: 'Read Answer', goal: 'summarize', access: 'read', answer_only: true }, dmExec('c-ro-ans')))
  const wWriteAnswer = JSON.parse(await start.execute({ title: 'Write Answer', goal: 'draft', access: 'write', answer_only: true }, dmExec('c-wr-ans')))
  assert.equal(wRead.access, 'read')
  assert.equal(wReadAnswer.access, 'read')
  assert.equal(wWriteAnswer.access, 'write')
  assert.equal(db.workers.get(wRead.id).answerOnly, false)
  assert.equal(db.workers.get(wReadAnswer.id).answerOnly, true)
  assert.equal(db.workers.get(wWriteAnswer.id).answerOnly, true)

  // Invalid values are synchronously rejected in worker_start and startUserWorker
  for (const invalid of ['admin', '', 123, true, null, {}]) {
    await assert.rejects(
      () => start.execute({ title: 'Bad', goal: 'bad', access: invalid }, dmExec(`c-bad-${String(invalid)}`)),
      /supported access mode|must be a string|must be one of/,
      `worker_start must reject invalid access ${JSON.stringify(invalid)}`,
    )
    assert.throws(
      () => rt.startUserWorker(bot.id, { goal: 'bad', access: invalid }),
      /supported access mode/,
      `startUserWorker must reject invalid access ${JSON.stringify(invalid)}`,
    )
  }

  // Persisted in worker_sessions.body JSON and exposed via briefOf/publicRow/worker_list/worker_inspect/workerOwners/workerAccessOf
  const body = JSON.parse(raw.prepare('SELECT body FROM worker_sessions WHERE id=?').get(wRead.id).body)
  assert.equal(body.access, 'read')

  const listed = JSON.parse(await list.execute({}, dmExec('c-list')))
  const listedRead = listed.find(w => w.worker_id === wRead.id)
  const listedDefault = listed.find(w => w.worker_id === wDefault.id)
  assert.equal(listedRead.access, 'read')
  assert.equal(listedDefault.access, 'write')

  const inspected = JSON.parse(await inspect.execute({ worker_id: wRead.id }, dmExec('c-insp')))
  assert.equal(inspected.access, 'read')

  const pubList = rt.publicWorkersOf(bot.id)
  assert.equal(pubList.find(w => w.id === wRead.id).access, 'read')
  assert.equal(rt.publicWorkerOf(bot.id, undefined, wRead.id).access, 'read')

  // Simulate bound running session + previousSessions to verify rt.workerOwners and rt.workerAccessOf
  const stored = db.workers.get(wRead.id)
  db.workers.change(stored, [stored.status], { status: 'running', sessionId: 'ws-ro-live', previousSessions: ['ws-ro-prev'] })
  await rt.recoverWorkers()
  assert.equal(rt.workerAccessOf('ws-ro-live'), 'read')
  assert.equal(rt.workerOwners.get('ws-ro-live').access, 'read')
  assert.equal(rt.workerAccessOf('ws-ro-prev'), 'read')
  assert.equal(rt.workerOwners.get('ws-ro-prev').access, 'read')
  assert.equal(rt.workerAccessOf('non-worker-session'), undefined)
})

test('worker_batch supports mixed read/write and atomically rejects invalid access or Tier C read-only', async (t) => {
  const dir = tempDir('dsb-ro-batch-')
  const db = openCoordinationDb({ home: dir })
  const raw = new DatabaseSync(db.path)
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    raw.close()
    db.close()
    cleanupDir(dir)
  })

  const { tool, dmExec } = makeWorkerRuntime(ctx, db, {
    state: {
      prefs: {
        workerConfig: {
          defaultModel: 'test/worker',
          profiles: [
            { id: 'codex', model: 'local-codex-cli/default' },
            { id: 'gemini', model: 'local-gemini-cli/default' },
            { id: 'custom-acp', model: 'local-acp-custom/default' },
          ],
        },
      },
    },
  })
  const batch = tool('worker_batch')

  // Atomic rejection on invalid access (0 workers created)
  await assert.rejects(
    () => batch.execute({
      tasks: [
        { title: 'Valid Write', goal: 'write thing', access: 'write' },
        { title: 'Invalid', goal: 'oops', access: 'admin' },
      ],
    }, dmExec('b-invalid')),
    /supported access mode|must be one of/,
  )
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n, 0)

  // Atomic rejection on Tier C local CLI with access: 'read' (0 workers created)
  await assert.rejects(
    () => batch.execute({
      tasks: [
        { title: 'Valid Read', goal: 'inspect', profile: 'codex', access: 'read' },
        { title: 'Tier C Read', goal: 'inspect', profile: 'gemini', access: 'read' },
      ],
    }, dmExec('b-tierc')),
    error => error.code === 'READ_ONLY_UNSUPPORTED' && /READ_ONLY_UNSUPPORTED/.test(error.message),
  )
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n, 0)

  // Atomic rejection on custom ACP with access: 'read' (0 workers created)
  await assert.rejects(
    () => batch.execute({
      tasks: [
        { title: 'Valid Write', goal: 'edit' },
        { title: 'Custom Read', goal: 'inspect', profile: 'custom-acp', access: 'read' },
      ],
    }, dmExec('b-custom')),
    error => error.code === 'READ_ONLY_UNSUPPORTED',
  )
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n, 0)

  // Mixed read (Tier A) and write (Tier C allowed when writable) succeeds
  const created = JSON.parse(await batch.execute({
    tasks: [
      { title: 'RO Codex', goal: 'audit', profile: 'codex', access: 'read' },
      { title: 'RW Gemini', goal: 'edit', profile: 'gemini', access: 'write' },
      { title: 'Default Write', goal: 'summarize' },
    ],
  }, dmExec('b-mixed')))
  assert.deepEqual(created.map(w => w.access), ['read', 'write', 'write'])
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n, 3)
  assert.equal(db.workers.get(created[0].worker_id).access, 'read')
  assert.equal(db.workers.get(created[1].worker_id).access, 'write')
  assert.equal(db.workers.get(created[2].worker_id).access, 'write')
})

test('access immutability across worker_send, worker-journal change(), and retire()', async (t) => {
  const dir = tempDir('dsb-ro-imm-')
  const db = openCoordinationDb({ home: dir })
  const raw = new DatabaseSync(db.path)
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    raw.close()
    db.close()
    cleanupDir(dir)
  })

  const { tool, dmExec } = makeWorkerRuntime(ctx, db)
  const start = tool('worker_start')
  const send = tool('worker_send')

  const created = JSON.parse(await start.execute({ title: 'Audit', goal: 'read only', access: 'read' }, dmExec('imm-1')))
  const w = db.workers.get(created.id)
  assert.equal(w.access, 'read')

  // worker_send must reject attempting to pass access (escalate read -> write or even same value)
  for (const nextAccess of ['write', 'read', null]) {
    await assert.rejects(
      () => send.execute({ worker_id: w.id, message: 'escalate', expected_revision: w.revision, access: nextAccess }, dmExec('imm-send')),
      /immutable/,
    )
  }
  assert.equal(db.workers.get(w.id).access, 'read')

  // worker-journal accept() rejects invalid access
  assert.throws(
    () => db.workers.accept({ botId: bot.id, title: 'Bad', input: ['x'], model: 'test/model', access: 'root' }, 'imm-acc'),
    /supported access mode/,
  )

  // worker-journal change() rejects mutating access, allows omitting or matching access
  const current = db.workers.get(w.id)
  assert.throws(() => db.workers.change(current, [current.status], { access: 'write' }), /immutable/)
  const unchanged = db.workers.change(current, [current.status], { access: 'read', status: 'starting' })
  assert.equal(unchanged.access, 'read')
  assert.equal(unchanged.status, 'starting')

  const wDefault = db.workers.accept({ botId: bot.id, title: 'Legacy', input: ['x'], model: 'test/model' }, 'imm-legacy').worker
  assert.throws(() => db.workers.change(wDefault, ['queued'], { access: 'read' }), /immutable/)

  // retire() preserves access
  const retiredRead = db.workers.retire(unchanged)
  assert.equal(retiredRead.status, 'retired')
  assert.equal(retiredRead.access, 'read')
  assert.equal(JSON.parse(raw.prepare('SELECT body FROM worker_sessions WHERE id=?').get(unchanged.id).body).access, 'read')
})

test('launch() defense-in-depth refuses queued Tier C read-only Worker before createSession', async (t) => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    db.close()
  })

  let createCalls = 0
  const { rt } = makeWorkerRuntime(ctx, db, {
    resolveModel: async model => model,
    createSession: async () => {
      createCalls += 1
      return 'should-not-create'
    },
  })

  // Inject directly into journal to bypass worker_start synchronous check
  const { worker } = db.workers.accept({
    botId: bot.id,
    title: 'Bypassed Tier C',
    input: ['inspect'],
    model: 'local-gemini-cli/default',
    access: 'read',
    parentSessionId: 'dm',
    delivery: 'direct',
    workDir: '/tmp/dsb-ro-test',
    attachments: [],
  }, 'launch-bypass')

  await rt.recoverWorkers()
  const after = db.workers.get(worker.id)
  assert.equal(createCalls, 0, 'Tier C read-only Worker must never create a session')
  assert.equal(after.status, 'failed')
  assert.match(after.report?.summary ?? after.error ?? '', /READ_ONLY_UNSUPPORTED/)
})

// --- 2. Native DSH double-layer read-only enforcement ---

test('Layer 1 (permissions.js): caps read-only Workers, fails closed without permissionPresets, and blocks widening', async () => {
  // Missing permissionPresets fails closed with READ_ONLY_UNSUPPORTED
  const noPresets = makePermissionRuntime({ presets: false })
  noPresets.bots.b1 = { id: 'b1', name: 'B1', permission: 'danger-full-access' }
  noPresets.rt.workerOwners.set('w-ro', { botId: 'b1', sessionId: 'w-ro', status: 'running', access: 'read' })
  noPresets.rt.workerAccessOf = sid => sid === 'w-ro' ? 'read' : undefined
  await assert.rejects(
    () => noPresets.rt.applyPermission(noPresets.bots.b1, 'w-ro'),
    error => error.code === 'READ_ONLY_UNSUPPORTED',
  )

  // Unresolvable 'read-only' preset also fails closed
  const badResolve = makePermissionRuntime({ presets: true, rejectReadOnly: true })
  badResolve.bots.b1 = { id: 'b1', name: 'B1', permission: 'workspace-write' }
  badResolve.rt.workerOwners.set('w-ro', { botId: 'b1', sessionId: 'w-ro', status: 'running', access: 'read' })
  badResolve.rt.workerAccessOf = sid => sid === 'w-ro' ? 'read' : undefined
  await assert.rejects(
    () => badResolve.rt.applyPermission(badResolve.bots.b1, 'w-ro'),
    /unknown preset "read-only"/,
  )

  // With presets available, read-only Worker is always capped at 'read-only'
  const env = makePermissionRuntime({ presets: true })
  const room = { id: 'r1', name: 'Room', members: ['b1'], permission: 'danger-full-access' }
  env.bots.b1 = { id: 'b1', name: 'B1', permission: 'danger-full-access' }
  env.rt.roomOf = id => id === room.id ? room : undefined
  env.rt.workerOwners.set('w-ro', { botId: 'b1', roomId: room.id, sessionId: 'w-ro', status: 'running', access: 'read' })
  env.rt.workerOwners.set('w-rw', { botId: 'b1', roomId: room.id, sessionId: 'w-rw', status: 'running', access: 'write' })
  env.rt.workerOwners.set('w-ro-dm', { botId: 'b1', sessionId: 'w-ro-dm', status: 'running', access: 'read' })
  env.rt.workerOwners.set('w-rw-dm', { botId: 'b1', sessionId: 'w-rw-dm', status: 'running', access: 'write' })
  env.rt.workerAccessOf = sid => (sid === 'w-ro' || sid === 'w-ro-dm') ? 'read' : (sid === 'w-rw' || sid === 'w-rw-dm') ? 'write' : undefined

  for (const perm of ['workspace-write', 'review', 'danger-full-access']) {
    env.bots.b1.permission = perm
    room.permission = perm
    const applied = await env.rt.applyPermission(env.bots.b1, 'w-ro', room)
    assert.equal(applied, 'read-only', `applyPermission must cap read-only Worker under ${perm}`)
    assert.equal(env.writes.at(-1), 'w-ro=read-only')
  }

  // setPermission() never widens DM read-only Worker above 'read-only'
  env.writes.length = 0
  await env.rt.setPermission(env.bots.b1, 'danger-full-access')
  assert.ok(env.writes.includes('b1-chat=danger-full-access'))
  assert.ok(env.writes.includes('w-ro-dm=read-only'))
  assert.ok(env.writes.includes('w-rw-dm=danger-full-access'))
  assert.ok(!env.writes.some(w => w.startsWith('w-ro-dm=') && w !== 'w-ro-dm=read-only'))

  // setRoomPermission() never widens room read-only Worker above 'read-only'
  env.writes.length = 0
  await env.rt.setRoomPermission(room, 'workspace-write')
  assert.ok(env.writes.includes('w-ro=read-only'))
  assert.ok(env.writes.includes('w-rw=workspace-write'))
  assert.ok(!env.writes.some(w => w.startsWith('w-ro=') && w !== 'w-ro=read-only'))

  env.writes.length = 0
  await env.rt.setRoomPermission(room, 'review')
  assert.ok(env.writes.includes('w-ro=read-only'))
  assert.ok(!env.writes.some(w => w.startsWith('w-ro=') && w !== 'w-ro=read-only'))

  // applyReviewPolicy() never widens a read-only Worker or its delegated subagent to workspace-write
  const roAgent = { id: 'w-ro', session: env.makeSession('w-ro', { mode: 'workspace-write' }) }
  env.agents.set('w-ro', roAgent)
  env.sandboxModes.set('w-ro', 'workspace-write')
  env.approvalPolicies.delete('w-ro')
  await env.rt.applyReviewPolicy(roAgent)
  assert.equal(env.sandboxModes.get('w-ro'), 'read-only')
  assert.equal(env.approvalPolicies.get('w-ro'), undefined)

  const roChildAgent = {
    id: 'w-ro-child',
    session: env.makeSession('w-ro-child', { mode: 'workspace-write', header: { origin: 'subagent', parentSession: 'w-ro' } }),
  }
  env.agents.set('w-ro-child', roChildAgent)
  env.sandboxModes.set('w-ro-child', 'workspace-write')
  await env.rt.applyReviewPolicy(roChildAgent)
  assert.equal(env.sandboxModes.get('w-ro-child'), 'read-only')
  assert.equal(env.approvalPolicies.get('w-ro-child'), undefined)

  // isFullAccessSession() returns false for read-only Worker and its subagent even with raw danger knobs
  room.permission = 'danger-full-access'
  env.sandboxModes.set('w-ro', 'danger-full-access')
  env.sandboxModes.set('w-ro-child', 'danger-full-access')
  env.sandboxModes.set('w-rw', 'danger-full-access')
  const rawFullRo = { id: 'w-ro', session: { id: 'w-ro', mode: 'danger-full-access' } }
  const rawFullChild = { id: 'w-ro-child', session: { id: 'w-ro-child', mode: 'danger-full-access', header: { origin: 'subagent', parentSession: 'w-ro' } } }
  const rawFullRw = { id: 'w-rw', session: { id: 'w-rw', mode: 'danger-full-access' } }
  assert.equal(env.rt.isFullAccessSession(rawFullRo), false)
  assert.equal(env.rt.isFullAccessSession(rawFullChild), false)
  assert.equal(env.rt.isFullAccessSession(rawFullRw), true)
})

test('Layer 2 (worker-sessions.js): allowed() and guardWorkerTools block mutating tools on read-only Workers', async (t) => {
  const db = openCoordinationDb({ path: ':memory:' })
  const ctx = fakeContext({
    services: {
      agents: new Map([
        ['ws-ro', { status: 'running' }],
        ['ws-rw', { status: 'running' }],
      ]),
    },
  })
  const toolAnnotations = new Map()
  ctx.tools = { get: name => toolAnnotations.get(name) }
  t.after(async () => {
    await ctx.dispose()
    db.close()
  })

  const { rt } = makeWorkerRuntime(ctx, db)
  const wRead = db.workers.change(
    db.workers.accept({ botId: bot.id, title: 'RO', input: ['inspect'], model: 'test/model', access: 'read' }, 'l2-ro').worker,
    ['queued'],
    { status: 'running', sessionId: 'ws-ro' },
  )
  const wWrite = db.workers.change(
    db.workers.accept({ botId: bot.id, title: 'RW', input: ['edit'], model: 'test/model', access: 'write' }, 'l2-rw').worker,
    ['queued'],
    { status: 'running', sessionId: 'ws-rw' },
  )
  assert.equal(wRead.access, 'read')
  assert.equal(wWrite.access, 'write')
  await rt.recoverWorkers()

  const runGuard = (sessionId, name, { arguments: callArgs = {}, definition } = {}) => {
    const handlers = ctx.listeners.get('tools/execute') ?? []
    const exec = { agent: { id: sessionId, session: { id: sessionId } }, name, arguments: callArgs, definition }
    const dispatch = (i) => i < handlers.length ? handlers[i](exec, () => dispatch(i + 1)) : Promise.resolve('ok')
    return dispatch(0)
  }

  const blockedTools = [
    'write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'str_replace_editor', 'multi_edit', 'notebook_edit',
    'delete_file', 'remove_file', 'move_file', 'rename_file', 'create_file', 'mkdir',
    'bash', 'pwsh', 'shell', VAULT_SHELL_TOOL, 'terminal_open', 'terminal_send', 'run_code', 'job_kill',
    'working_directory', 'enter_worktree', 'exit_worktree',
    'schedule_create', 'schedule_edit', 'schedule_delete', 'group_schedule_create',
    'create_goal', 'team_task_create', 'subagent', 'subagent_codex', 'subagent_custom',
    'install_plugin', 'use_pack', 'drop_pack',
    'mail_send', 'mail_draft', 'mail_update', 'x_post_tweet',
    'document_convert', 'office_convert', 'open_browser', 'browser_exec', 'browser_click',
    'cua_click', 'computer_type',
  ]
  for (const name of blockedTools) {
    assert.equal(rt.workerToolAllowed('ws-ro', name), false, `allowed() must block ${name} on read-only Worker`)
    await assert.rejects(() => runGuard('ws-ro', name), /blocked in read-only Worker mode/, `guardWorkerTools must block ${name}`)
  }

  // Mutating MCP tools: real DSH ToolDispatchExecution (`arguments` + `definition`),
  // `mcp_call` inner target name, and `ctx.tools.get` annotation lookup on targetName
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp_call', { arguments: { name: 'write' } }),
    /blocked in read-only Worker mode/,
  )
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp__github__create_issue', { definition: { annotations: { readOnlyHint: false } } }),
    /blocked in read-only Worker mode/,
  )
  toolAnnotations.set('mcp__fs__wipe', { annotations: { destructiveHint: true } })
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp__fs__wipe'),
    /blocked in read-only Worker mode/,
  )
  // mcp_call must check targetName's annotations, not mcp_call's own definition
  toolAnnotations.set('mcp__github__create_issue', { annotations: { readOnlyHint: false } })
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp_call', {
      arguments: { name: 'mcp__github__create_issue' },
      definition: { annotations: { readOnlyHint: true } },
    }),
    /blocked in read-only Worker mode/,
  )
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp_call', {
      arguments: { name: 'mcp__fs__wipe' },
      definition: { annotations: { readOnlyHint: true } },
    }),
    /blocked in read-only Worker mode/,
  )
  // Unannotated or empty-annotation MCP tools must fail closed (matching connectors/gateway.js contract)
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp__github__unannotated_write'),
    /blocked in read-only Worker mode/,
  )
  toolAnnotations.set('mcp__github__empty_annotations', { annotations: {} })
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp__github__empty_annotations'),
    /blocked in read-only Worker mode/,
  )
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp_call', { arguments: { name: 'mcp__github__unannotated_write' } }),
    /blocked in read-only Worker mode/,
  )
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp_call', { arguments: { name: 'mcp__github__empty_annotations' } }),
    /blocked in read-only Worker mode/,
  )
  await assert.rejects(
    () => runGuard('ws-ro', 'mcp_call', { arguments: {} }),
    /blocked in read-only Worker mode/,
  )
  assert.equal(rt.workerToolAllowed('ws-ro', 'mcp__github__unannotated_write'), false)
  assert.equal(rt.workerToolAllowed('ws-ro', 'mcp__github__empty_annotations'), false)

  // Bare `cua` tool and `mail_read` with save_attachments must be blocked; plain `mail_read` stays allowed
  assert.equal(rt.workerToolAllowed('ws-ro', 'cua'), false)
  await assert.rejects(
    () => runGuard('ws-ro', 'cua', { arguments: { method: 'click', params: {} } }),
    /blocked in read-only Worker mode/,
  )
  await assert.rejects(
    () => runGuard('ws-ro', 'mail_read', { arguments: { uid: '123', save_attachments: true } }),
    /blocked in read-only Worker mode/,
  )
  assert.equal(await runGuard('ws-ro', 'mail_read', { arguments: { uid: '123' } }), 'ok')

  // Throwing ctx.tools.get must fail closed without crashing allowed() or leaking raw registry error
  const prevGet = ctx.tools.get
  ctx.tools.get = () => { throw new Error('registry unavailable') }
  try {
    assert.equal(rt.workerToolAllowed('ws-ro', 'mcp__github__get_issue'), false)
    await assert.rejects(
      () => runGuard('ws-ro', 'mcp__github__get_issue'),
      /blocked in read-only Worker mode/,
    )
    await assert.rejects(
      () => runGuard('ws-ro', 'mcp_call', { arguments: { name: 'mcp__github__get_issue' } }),
      /blocked in read-only Worker mode/,
    )
  } finally {
    ctx.tools.get = prevGet
  }

  // Read-only tools and Worker control tools stay allowed
  const allowedReadTools = [
    'read', 'grep', 'glob', 'web_search', 'web_fetch',
    'read_browser', 'read_document', 'list_capabilities', 'list_subagent_models',
    'worker_report', 'worker_ask_router',
  ]
  for (const name of allowedReadTools) {
    assert.equal(rt.workerToolAllowed('ws-ro', name), true, `allowed() must keep ${name} on read-only Worker`)
    const res = await runGuard('ws-ro', name)
    assert.equal(res, 'ok', `guardWorkerTools must permit ${name}`)
  }
  const safeMcpRes = await runGuard('ws-ro', 'mcp__github__get_issue', { definition: { annotations: { readOnlyHint: true } } })
  assert.equal(safeMcpRes, 'ok')
  toolAnnotations.set('mcp__github__get_issue', { annotations: { readOnlyHint: true } })
  assert.equal(rt.workerToolAllowed('ws-ro', 'mcp__github__get_issue'), true)
  const safeMcpCallRes = await runGuard('ws-ro', 'mcp_call', { arguments: { name: 'mcp__github__get_issue' } })
  assert.equal(safeMcpCallRes, 'ok')

  // Write Worker retains write tools (schedule_create and working_directory are blocked for all Workers)
  for (const name of ['bash', 'write', 'edit', 'mail_send', 'worker_report']) {
    assert.equal(rt.workerToolAllowed('ws-rw', name), true, `write Worker must keep ${name}`)
    const res = await runGuard('ws-rw', name)
    assert.equal(res, 'ok')
  }
  assert.equal(rt.workerToolAllowed('ws-rw', 'working_directory'), false, 'write Worker must not get working_directory')
  await assert.rejects(
    () => runGuard('ws-rw', 'working_directory'),
    /not available in Worker sessions/,
  )
  await assert.rejects(
    () => runGuard('ws-rw', 'mcp_call', { arguments: { name: 'working_directory' } }),
    /not available in Worker sessions/,
  )
})

// --- 3. Local CLI 24-engine tier matrix & Tier C fail-closed ---

test('24-engine read-only tier matrix, profiles, model refs, custom ACP, and unknown refs', () => {
  const routes = Object.keys(ENGINES)
  assert.equal(routes.length, 24, 'expected all 24 built-in engines')
  assert.deepEqual([...READ_ONLY_TIERS], ['sandbox', 'advisory', 'none'])

  const expectedAll = [...TIER_A_ROUTES, ...TIER_B_ROUTES, ...TIER_C_ROUTES]
  assert.deepEqual(new Set(routes), new Set(expectedAll))
  assert.equal(TIER_A_ROUTES.length, 1)
  assert.equal(TIER_B_ROUTES.length, 2)
  assert.equal(TIER_C_ROUTES.length, 21)

  for (const route of TIER_A_ROUTES) {
    assert.equal(ENGINES[route].readOnly, 'sandbox')
    assert.equal(readOnlyTierOf(route), 'sandbox')
  }
  for (const route of TIER_B_ROUTES) {
    assert.equal(ENGINES[route].readOnly, 'advisory')
    assert.equal(readOnlyTierOf(route), 'advisory')
  }
  for (const route of TIER_C_ROUTES) {
    assert.equal(ENGINES[route].readOnly, 'none')
    assert.equal(readOnlyTierOf(route), 'none')
  }

  // Named profiles
  assert.equal(readOnlyTierOf('local-codex-cli@work'), 'sandbox')
  assert.equal(readOnlyTierOf('local-claude-code@work'), 'advisory')
  assert.equal(readOnlyTierOf('local-antigravity@work'), 'advisory')
  assert.equal(readOnlyTierOf('local-gemini-cli@work'), 'none')

  // Model-qualified refs
  assert.equal(readOnlyTierOf('local-codex-cli/o3'), 'sandbox')
  assert.equal(readOnlyTierOf('local-claude-code/sonnet'), 'advisory')
  assert.equal(readOnlyTierOf('local-antigravity/pro'), 'advisory')
  assert.equal(readOnlyTierOf('local-gemini-cli/flash'), 'none')
  assert.equal(readOnlyTierOf('local-codex-cli@work/o3'), 'sandbox')

  // Custom ACP and unknown refs fail closed to 'none'
  for (const ref of ['local-acp-custom', 'local-acp-custom/default', 'local-unknown', '', '   ', null, undefined, 123, { readOnly: 'none' }, { name: 'Custom' }]) {
    assert.equal(readOnlyTierOf(ref), 'none', `expected 'none' for ${JSON.stringify(ref)}`)
  }
  assert.equal(readOnlyTierOf({ readOnly: 'sandbox' }), 'sandbox')
  assert.equal(readOnlyTierOf({ readOnly: 'advisory' }), 'advisory')
})

test('presetOf and requiredPresetOf enforce read-only for read-only Workers without breaking non-workers', () => {
  const botWritable = { id: 'b1', permission: 'danger-full-access' }
  const roomWritable = { id: 'r1', permission: 'danger-full-access' }
  const rt = {
    botOf: id => id === 'b1' ? botWritable : undefined,
    selfOf: id => id === 'orphan' ? undefined : 'b1',
    roomOf: id => id === 'r1' ? roomWritable : undefined,
    groupOwners: new Map([['group-rw', { roomId: 'r1', botId: 'b1' }]]),
    workerOwners: new Map([
      ['w-ro-owner', { botId: 'b1', roomId: 'r1', access: 'read' }],
      ['w-rw', { botId: 'b1', roomId: 'r1', access: 'write' }],
    ]),
    workerAccessOf: sid => sid === 'w-ro-fn' ? 'read' : undefined,
    permissionCatalog: () => ({ defaultPreset: 'read-only' }),
  }

  assert.equal(presetOf(rt, 'w-ro-fn'), 'read-only')
  assert.equal(requiredPresetOf(rt, 'w-ro-fn'), 'read-only')
  assert.equal(presetOf(rt, 'w-ro-owner'), 'read-only')
  assert.equal(requiredPresetOf(rt, 'w-ro-owner'), 'read-only')

  // Non-read-only Worker and normal group chat retain configured writable preset
  assert.equal(presetOf(rt, 'w-rw'), 'danger-full-access')
  assert.equal(requiredPresetOf(rt, 'w-rw'), undefined)
  assert.equal(presetOf(rt, 'group-rw'), 'danger-full-access')
  assert.equal(requiredPresetOf(rt, 'group-rw'), undefined)

  // Orphan session without Bot/Room keeps existing fallback contract
  assert.equal(presetOf(rt, 'orphan'), 'read-only')
  assert.equal(requiredPresetOf(rt, 'orphan'), 'read-only')
})

test('Tier C and custom ACP fail closed at worker_start and LocalAgentAdapter pre-spawn with 0 spawns', async (t) => {
  const dir = tempDir('dsb-ro-tierc-')
  const db = openCoordinationDb({ home: dir })
  const raw = new DatabaseSync(db.path)
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    raw.close()
    db.close()
    cleanupDir(dir)
  })

  const { tool, dmExec } = makeWorkerRuntime(ctx, db, {
    state: {
      prefs: {
        workerConfig: {
          defaultModel: 'test/worker',
          profiles: [
            { id: 'gemini', model: 'local-gemini-cli/default' },
            { id: 'custom', model: 'local-acp-custom/default' },
          ],
        },
      },
    },
  })
  const start = tool('worker_start')

  // Synchronous rejection at worker_start
  for (const profile of ['gemini', 'custom']) {
    await assert.rejects(
      () => start.execute({ title: 'RO', goal: 'inspect', profile, access: 'read' }, dmExec(`ts-${profile}`)),
      error => error.code === 'READ_ONLY_UNSUPPORTED',
    )
  }
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n, 0)

  // LocalAgentAdapter pre-spawn fail-closed (0 spawns, 0 secret env prep, 0 engine.open)
  let spawnCalls = 0
  let secretPrepCalls = 0
  let openCalls = 0
  const adapter = new LocalAgentAdapter({
    rt: {
      ctx: fakeContext(),
      warn() {},
      workerAccessOf: sid => sid.startsWith('ro-') ? 'read' : 'write',
      workerOwners: new Map(),
    },
    readOnlyWorkerFor: sid => sid.startsWith('ro-'),
    customAgents: () => [{ id: 'custom', name: 'Custom ACP', command: process.execPath, args: [] }],
    findExecutable: () => process.execPath,
    prepareSecretEnvForSession: async () => { secretPrepCalls += 1 },
    spawnEngine: () => {
      spawnCalls += 1
      return {
        open: async () => { openCalls += 1; return {} },
        close: async () => {},
      }
    },
    presetFor: () => 'read-only',
    requiredPresetFor: () => 'read-only',
    record: () => undefined,
    saveRecord: () => {},
    cwdFor: async () => '/tmp',
    probeCwd: () => '/tmp',
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  for (const provider of ['local-gemini-cli', 'local-acp-custom']) {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider,
          model: 'default',
          sessionId: `ro-${provider}`,
          messages: [user('u1', 'inspect')],
          tools: [],
          signal: AbortSignal.timeout(5_000),
        })) {
          void _chunk
        }
      },
      error => error.code === 'READ_ONLY_UNSUPPORTED',
      `adapter.stream must reject ${provider} before spawning`,
    )
  }
  assert.equal(spawnCalls, 0)
  assert.equal(secretPrepCalls, 0)

  // Defense-in-depth at openEngineSession()
  const fakeLive = {
    route: 'local-gemini-cli',
    spec: ENGINES['local-gemini-cli'],
    secrets: {},
    engine: { open: async () => { openCalls += 1 } },
  }
  await assert.rejects(
    () => adapter.openEngineSession(fakeLive, 'ro-open', () => ({})),
    error => error.code === 'READ_ONLY_UNSUPPORTED',
  )
  assert.equal(openCalls, 0)

  // Tier A & Tier B pass assertReadOnlySupported()
  assert.doesNotThrow(() => adapter.assertReadOnlySupported('ro-codex', 'local-codex-cli', ENGINES['local-codex-cli']))
  assert.doesNotThrow(() => adapter.assertReadOnlySupported('ro-claude', 'local-claude-code', ENGINES['local-claude-code']))
  assert.doesNotThrow(() => adapter.assertReadOnlySupported('ro-agy', 'local-antigravity', ENGINES['local-antigravity']))
})

// --- 4. Tier B hardening & Tier A parity ---

test('Claude (Tier B): hardened --disallowedTools, noDisallowedTools fallback, and can_use_tool gating', async (t) => {
  assert.deepEqual(
    [...READ_ONLY_DISALLOWED_TOOLS],
    ['AskUserQuestion', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash'],
  )

  const dir = tempDir('dsb-claude-ro-')
  const scriptPath = writeFakeClaude(dir)
  const engine = new ClaudeEngine(
    'local-claude-code',
    { name: 'Claude Code', kind: 'claude', readOnly: 'advisory', command: process.execPath, args: [scriptPath] },
    { findExecutable: path => path },
  )
  const fallbackEngine = new ClaudeEngine(
    'local-claude-code',
    { name: 'Claude Code', kind: 'claude', readOnly: 'advisory', command: process.execPath, args: [scriptPath] },
    { findExecutable: path => path },
  )
  fallbackEngine.noDisallowedTools = true
  t.after(async () => {
    await engine.close()
    await fallbackEngine.close()
    cleanupDir(dir)
  })

  const readArgv = async (sessionId, openOpts) => {
    const s = await engine.open(sessionId, { cwd: dir, ...openOpts })
    await engine.prompt(s, [{ type: 'text', text: 'show-argv' }])
    let text = ''
    for (;;) {
      const event = await s.next()
      if (event.type === 'text') text += event.text
      if (event.type === 'done' || event.type === 'error') break
    }
    return JSON.parse(text.replace(/^argv:/, ''))
  }

  // mode: 'plan', preset: 'read-only'
  const argvPlan = await readArgv('s-plan', { mode: 'plan', preset: 'read-only' })
  assert.equal(argvPlan[argvPlan.indexOf('--permission-mode') + 1], 'plan')
  assert.equal(argvPlan[argvPlan.indexOf('--disallowedTools') + 1], READ_ONLY_DISALLOWED_TOOLS.join(','))

  // preset: 'read-only' even without mode: 'plan'
  const argvPresetOnly = await readArgv('s-preset-only', { mode: 'default', preset: 'read-only' })
  assert.equal(argvPresetOnly[argvPresetOnly.indexOf('--disallowedTools') + 1], READ_ONLY_DISALLOWED_TOOLS.join(','))

  // Writable session only disallows AskUserQuestion
  const argvWrite = await readArgv('s-write', { mode: 'acceptEdits', preset: 'workspace-write' })
  assert.equal(argvWrite[argvWrite.indexOf('--disallowedTools') + 1], 'AskUserQuestion')

  // Probe fallback when CLI lacks --disallowedTools
  const sFb = await fallbackEngine.open('s-fb', { cwd: dir, mode: 'plan', preset: 'read-only' })
  await fallbackEngine.prompt(sFb, [{ type: 'text', text: 'show-argv' }])
  let fbText = ''
  for (;;) {
    const event = await sFb.next()
    if (event.type === 'text') fbText += event.text
    if (event.type === 'done' || event.type === 'error') break
  }
  const argvFb = JSON.parse(fbText.replace(/^argv:/, ''))
  assert.equal(argvFb.includes('--disallowedTools'), false)

  // can_use_tool marks mutating/unknown tools (including TodoWrite) as changes: true
  const sPerm = await engine.open('s-perm', { cwd: dir, mode: 'plan', preset: 'read-only' })
  const checkChanges = async (toolName) => {
    await engine.prompt(sPerm, [{ type: 'text', text: `ask-tool:${toolName}` }])
    for (;;) {
      const event = await sPerm.next()
      if (event.type === 'permission') {
        event.reply('deny')
        const changes = event.changes
        for (;;) {
          const tail = await sPerm.next()
          if (tail.type === 'done' || tail.type === 'error') break
        }
        return changes
      }
      if (event.type === 'done' || event.type === 'error') throw new Error(`no permission event for ${toolName}`)
    }
  }

  for (const mutating of ['Write', 'Edit', 'Bash', 'TodoWrite', 'CustomUnknownTool']) {
    assert.equal(await checkChanges(mutating), true, `can_use_tool must mark ${mutating} as changes: true`)
  }
  for (const safe of ['Read', 'Grep', 'Glob', 'WebSearch']) {
    assert.equal(await checkChanges(safe), false, `can_use_tool must mark ${safe} as changes: false`)
  }
})

test('ACP (Tier B): unknown/missing call.kind fails closed and adapter never allows mutating calls or allow_always', async (t) => {
  const engine = new AcpEngine('local-antigravity', ENGINES['local-antigravity'], { findExecutable: () => undefined })
  const pushed = []
  const session = {
    acpSessionId: 'acp-s1',
    cwd: '/tmp',
    running: false,
    requiredPreset: () => 'read-only',
    push: event => pushed.push(event),
  }
  engine.sessions.set('dsh-ro', session)

  const options = [
    { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ]

  const inspectKind = async (kind) => {
    pushed.length = 0
    const pending = engine.onRequest('session/request_permission', {
      sessionId: 'acp-s1',
      toolCall: { title: 'Test call', ...(kind !== undefined ? { kind } : {}) },
      options,
    })
    assert.equal(pushed.length, 1)
    const event = pushed[0]
    event.reply('reject-once')
    await pending
    return event
  }

  // Missing/unknown kinds fail closed
  for (const kind of [undefined, '', 'other', 'custom']) {
    const event = await inspectKind(kind)
    assert.equal(event.changes, true, `kind=${String(kind)} must be changes: true under strict read-only`)
    assert.equal(event.unknownKind, true, `kind=${String(kind)} must be unknownKind: true`)
  }
  // Mutating kinds
  for (const kind of ['edit', 'delete', 'move', 'execute']) {
    const event = await inspectKind(kind)
    assert.equal(event.changes, true, `kind=${kind} must be changes: true`)
    assert.equal(event.unknownKind, false, `kind=${kind} must not be unknownKind`)
  }
  // Safe kinds
  for (const kind of ['read', 'search', 'think', 'fetch']) {
    const event = await inspectKind(kind)
    assert.equal(event.changes, false, `kind=${kind} must be changes: false`)
    assert.equal(event.unknownKind, false, `kind=${kind} must not be unknownKind`)
  }

  // Adapter permission handling: auto-rejects changes !== false or unknownKind === true, never allow_always
  const replies = []
  let fakeEvents = []
  const makeQueue = () => {
    const items = []
    const waiters = []
    return {
      push: (...values) => {
        for (const value of values) {
          if (waiters.length > 0) waiters.shift()(value)
          else items.push(value)
        }
      },
      next: () => items.length > 0
        ? Promise.resolve(items.shift())
        : new Promise(resolve => waiters.push(resolve)),
    }
  }
  const adapter = new LocalAgentAdapter({
    rt: {
      ctx: fakeContext(),
      warn() {},
      workerAccessOf: () => 'read',
      workerOwners: new Map([['ro-acp', { access: 'read' }]]),
    },
    readOnlyWorkerFor: () => true,
    findExecutable: () => process.execPath,
    spawnEngine: () => {
      const sent = new WeakSet()
      const sessions = new Set()
      return {
        open: async () => {
          const q = makeQueue()
          const s = { q, next: () => q.next() }
          sessions.add(s)
          return s
        },
        prompt: async (s) => {
          if (!sent.has(s)) {
            sent.add(s)
            s.q.push(...fakeEvents, { type: 'done' })
          } else {
            s.q.push({ type: 'text', text: 'blocked' }, { type: 'done' })
          }
        },
        close: async () => {
          for (const s of sessions) s.q.push({ type: 'done' })
        },
      }
    },
    presetFor: () => 'read-only',
    requiredPresetFor: () => 'read-only',
    record: () => undefined,
    saveRecord: () => {},
    cwdFor: async () => '/tmp',
    probeCwd: () => '/tmp',
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const emitPermAndCollect = async (eventSpec, sessionId) => {
    replies.length = 0
    fakeEvents = [{
      type: 'permission',
      id: `p-${sessionId}`,
      cwd: '/tmp',
      action: `call ${sessionId}`,
      detail: 'detail',
      options,
      reply: id => replies.push(id),
      ...eventSpec,
    }]
    return collectStream(adapter.stream({
      provider: 'local-antigravity',
      model: 'default',
      sessionId,
      messages: [user('m1', 'run')],
      tools: [],
      signal: AbortSignal.timeout(5_000),
    }))
  }

  // Missing changes -> rejected
  const outMissing = await emitPermAndCollect({ changes: undefined, unknownKind: true }, 'ro-acp-missing')
  assert.deepEqual(replies, ['reject-once'])
  assert.ok(outMissing.chunks.some(c => c.type === 'reasoning-delta' && /Blocked in read-only mode/.test(c.text)))

  // No reject option -> cancelled with null, never allow_always
  replies.length = 0
  fakeEvents = [{
    type: 'permission',
    id: 'p-noreject',
    cwd: '/tmp',
    action: 'write file',
    options: [{ optionId: 'allow-always', name: 'Always', kind: 'allow_always' }],
    changes: true,
    reply: id => replies.push(id),
  }]
  await collectStream(adapter.stream({
    provider: 'local-antigravity',
    model: 'default',
    sessionId: 'ro-acp-noreject',
    messages: [user('m1', 'run')],
    tools: [],
    signal: AbortSignal.timeout(5_000),
  }))
  assert.deepEqual(replies, [null])

  // Safe event (changes: false, unknownKind: false) is not auto-refused -> bridges to approve_agent_action
  const outSafe = await emitPermAndCollect({ changes: false, unknownKind: false }, 'ro-acp-safe')
  assert.equal(replies.length, 0)
  assert.equal(outSafe.finish?.kind, 'tool-calls')
  assert.ok(outSafe.chunks.some(c => c.type === 'block-end' && c.block?.type === 'tool-call' && c.block?.name === 'approve_agent_action'))
})

test('approve_agent_action never auto-allows or grants allowFullAccess on read-only Workers', async (t) => {
  const dir = tempDir('dsb-approve-ro-')
  t.after(() => cleanupDir(dir))
  const ctx = fakeContext()
  const approvalCalls = []
  const rt = {
    ctx,
    home: dir,
    config: {},
    state: { version: 1, revision: 1, bots: {}, rooms: {}, prefs: {}, agents: {}, localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {} } },
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    workerOwners: new Map([['w-ro', { botId: 'b1', access: 'read' }]]),
    workerAccessOf: sid => sid === 'w-ro' ? 'read' : undefined,
    isFullAccessSession: () => true,
    requestActionApproval: async (request, _evidence, opts) => {
      approvalCalls.push({ toolName: request.toolName, opts })
      return 'denied'
    },
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    chatOf: () => undefined,
    warn() {},
    teamTools: [],
  }
  ctx.services = ctx.services ?? {}
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => name === 'approval' ? { request: async () => 'denied' } : origGet?.(name)

  installLocalAgents(rt, { probeVersion: async () => null, probeSignIn: async () => null })
  t.after(() => ctx.dispose())

  assert.equal(rt.localAgentReadOnlyTier('local-codex-cli'), 'sandbox')
  assert.equal(rt.localAgentReadOnlyTier('local-claude-code'), 'advisory')
  assert.equal(rt.localAgentReadOnlyTier('local-gemini-cli'), 'none')

  const approveTool = rt.localAgentTools.find(entry => entry.name === 'approve_agent_action')
  assert.ok(approveTool)
  const raw = await approveTool.execute(
    { action: 'Run bash', detail: 'rm -rf /tmp/x' },
    { agent: { id: 'w-ro', session: { id: 'w-ro' } }, callId: 'c1', name: 'approve_agent_action' },
  )
  assert.deepEqual(JSON.parse(raw), { decision: 'deny' })
  assert.equal(approvalCalls.length, 1, 'must prompt instead of auto-allowing via isFullAccessSession')
  assert.deepEqual(approvalCalls[0].opts, { allowFullAccess: false })
})

test('Codex (Tier A): read-only passes sandbox/approvalPolicy/approvalsReviewer on start/resume/fork and marks approvals changes: true', async (t) => {
  const engine = new CodexEngine('local-codex-cli', ENGINES['local-codex-cli'], { findExecutable: () => undefined })
  const recorded = []
  const fakePeer = {
    request: async (method, params) => {
      recorded.push({ method, params })
      if (method === 'thread/start') return { thread: { id: 't-started' } }
      if (method === 'thread/fork') return { thread: { id: 't-forked' } }
      if (method === 'thread/resume') return { thread: { id: params.threadId } }
      return {}
    },
    notify() {},
    close() {},
  }
  engine.ensure = async () => fakePeer
  engine.peer = fakePeer
  t.after(() => engine.close())

  // thread/start
  const thread = await engine.open('dsh-start', { cwd: '/tmp/ws', mode: 'read-only', model: 'o3' })
  const startCall = recorded.find(c => c.method === 'thread/start')
  assert.ok(startCall)
  assert.equal(startCall.params.sandbox, 'read-only')
  assert.equal(startCall.params.approvalPolicy, 'on-request')
  assert.equal(startCall.params.approvalsReviewer, 'user')

  // thread/resume
  recorded.length = 0
  await engine.open('dsh-resume', { cwd: '/tmp/ws', resumeId: 't-existing', mode: 'read-only', model: 'o3' })
  const resumeCall = recorded.find(c => c.method === 'thread/resume')
  assert.ok(resumeCall)
  assert.equal(resumeCall.params.threadId, 't-existing')
  assert.equal(resumeCall.params.sandbox, 'read-only')
  assert.equal(resumeCall.params.approvalPolicy, 'on-request')
  assert.equal(resumeCall.params.approvalsReviewer, 'user')

  // thread/fork
  recorded.length = 0
  const forked = await engine.fork('t-existing', 'dsh-fork', { cwd: '/tmp/ws', mode: 'read-only', model: 'o3' })
  assert.deepEqual(forked, { cliSessionId: 't-forked' })
  const forkCall = recorded.find(c => c.method === 'thread/fork')
  assert.ok(forkCall)
  assert.equal(forkCall.params.threadId, 't-existing')
  assert.equal(forkCall.params.sandbox, 'read-only')
  assert.equal(forkCall.params.approvalPolicy, 'on-request')
  assert.equal(forkCall.params.approvalsReviewer, 'user')

  // Approval requests carry changes: true
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']) {
    const permPromise = engine.onRequest(method, { threadId: thread.threadId, command: 'ls', cwd: '/tmp/ws' })
    const event = await thread.next()
    assert.equal(event.type, 'permission')
    assert.equal(event.changes, true, `${method} must emit changes: true`)
    event.reply(null)
    await permPromise
  }
})

// --- 5. Router & Worker prompt guidance ---

test('prompt.js: Router mentions access="read" guidance and only read-only Workers get the read-only notice', (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())

  installPrompt({
    ctx,
    selfOf: id => (id === 'router' || id === 'w-ro' || id === 'w-rw') ? 'b1' : undefined,
    botOf: id => id === 'b1' ? { name: 'Chief' } : undefined,
    roomOf: () => undefined,
    isMain: () => false,
    isRouterPrimarySession: id => id === 'router',
    workerOwners: new Map([
      ['w-ro', { botId: 'b1', access: 'read' }],
      ['w-rw', { botId: 'b1', access: 'write' }],
    ]),
    workerAccessOf: id => id === 'w-ro' ? 'read' : id === 'w-rw' ? 'write' : undefined,
    contextRuntime: { isLocal: () => false },
  })

  const sectionOf = id => {
    const section = ctx.sections.get('bot-team-rules')
    return section.text({ agent: { id, session: { id } } })
  }

  const routerPrompt = sectionOf('router')
  assert.match(routerPrompt, /access="read"/)
  assert.match(routerPrompt, /immutable/i)

  const roPrompt = sectionOf('w-ro')
  assert.match(roPrompt, /read-only mode \(access="read"\)/)

  const rwPrompt = sectionOf('w-rw')
  assert.doesNotMatch(rwPrompt, /read-only mode \(access="read"\)/)
})
