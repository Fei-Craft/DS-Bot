import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { CATALOG_PACK_TOOLS, GROUP_ONLY_TOOLS, TEAM_TOOLS, VAULT_SHELL_TOOL, WORKER_TOOLS } from '../src/host/constants.js'
import { botBrowserToolDefs as botBrowserTools } from '../src/host/browser-plugins.js'
import { fakeContext } from './fake-ctx.js'
import { installAgentForks } from '../src/client/agent-fork.js'

const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve() }

// Enough of the dsh services for the roster and the agents module; tool restrict
// calls and archived Sessions are recorded for the assertions.
let rt
function start(team, { config = {}, lock } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-agents-'))
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (lock !== undefined) writeFileSync(join(home, 'state.lock'), JSON.stringify(lock))
  const ctx = fakeContext()
  const workspaces = new Map()
  const created = []
  const archived = []
  const failArchive = { on: false }
  // Session id -> the id a WorkspaceUnknownSessionError names (usually itself):
  // the Session a third-party manager permanently deleted.
  const missing = new Map()
  const restricted = []
  const scoped = []
  const renamed = []
  let sessions = 0
  ctx.tools.schemas = () => [...TEAM_TOOLS, 'read', 'write'].map(name => ({ name }))
  Object.assign(ctx, {
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async (sessionId) => {
        if (missing.has(sessionId)) {
          throw Object.assign(
            new Error(`cannot archive session '${missing.get(sessionId)}': live sessions and session persistence hold no such session`),
            { name: 'WorkspaceUnknownSessionError', sessionId: missing.get(sessionId) },
          )
        }
        if (failArchive.on) throw new Error('session is running')
        archived.push(sessionId)
      },
    },
    sessionController: {
      create: async (options) => {
        created.push(options)
        return { sessionId: `s${++sessions}` }
      },
      resolveAgent: async (sessionId) => {
        const agent = {
          session: { id: sessionId },
          ctx: {
            tools: {
              register: (tool) => { scoped.push({ sessionId, name: tool.name }); return () => {} },
              restrict: (filter) => { restricted.push({ sessionId, filter }); return () => {} },
            },
            effect: execute => execute(),
          },
          followup() {},
        }
        return { agent }
      },
      selectModel: async () => {},
    },
    sessionTitle: { rename: async (session, title) => { renamed.push({ id: session.id, title }) } },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, {
    home,
    // Provide a guaranteed-existing path so built-in Bot Browser passes the
    // local-executable check on headless CI/Colab hosts without Chromium installed.
    browserExecutablePath: process.execPath,
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const createdAgents = payload => (ctx.listeners.get('agent/created') ?? []).map(listener => listener(payload))
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, stop, home, created, archived, failArchive, missing, restricted, scoped, renamed, createdAgents, ctx, rt }
}

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 2,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('agent-open recovers on disk, preferring a surviving session before creating one', async (t) => {
  const { call, stop, ctx, home, created } = start({
    ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['survivor', 'missing'], createdAt: 1 } },
  })
  t.after(stop)
  const survivor = join(home, 'survivor.json')
  writeFileSync(survivor, JSON.stringify({ header: { id: 'survivor', cwd: home } }))
  const stat = async (id) => {
    try {
      return JSON.parse(readFileSync(join(home, `${id}.json`), 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return undefined
    }
  }
  const get = ctx.get
  ctx.get = name => name === 'sessionPersistence' ? {
    stat,
    open: async (id, access) => {
      assert.equal(access, 'read')
      if (await stat(id)) return { close: async () => {} }
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  } : get(name)
  await call('state', {})
  const before = created.length
  const open = sessionId => call('agent-open', { agentId: 'a1', sessionId })
  assert.deepEqual((await open('missing')).value, { sessionId: 'survivor' })
  assert.equal(created.length, before)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ['survivor'])

  unlinkSync(survivor)
  const result = await Promise.all([open('survivor'), open('survivor')])
  const next = result[0].value?.sessionId
  assert.ok(next, JSON.stringify(result[0]))
  assert.equal(result[1].value?.sessionId, next)
  assert.equal(created.length, before + 1)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, [next])
})

async function startAgentOpen(t, persistence) {
  const fixture = start({
    ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['old'], createdAt: 1 } },
  })
  t.after(fixture.stop)
  // Install the persistence mock after initial state() so background chat-tail
  // revision probes for Bot m1 do not mix into DSH Agent lookup assertions.
  await fixture.call('state', {})
  await flush()
  const get = fixture.ctx.get
  fixture.ctx.get = name => name === 'sessionPersistence' ? persistence : get(name)
  return fixture
}

for (const secondCanAbort of [true, false]) {
  test(`R2 agent-open keeps the shared lookup alive for another ${secondCanAbort ? 'cancellable' : 'uncancellable'} caller`, async (t) => {
    const disk = Promise.withResolvers()
    let activeSignal
    let reads = 0
    const { rt } = await startAgentOpen(t, {
      stat: async (_id, { signal }) => {
        activeSignal = signal
        reads += 1
        await disk.promise
        signal?.throwIfAborted()
        return { header: { id: 'old' } }
      },
    })
    const first = new AbortController()
    const second = secondCanAbort ? new AbortController() : undefined
    const firstResult = rt.openAgentSession('a1', 'old', first.signal).catch(error => error)
    const secondResult = rt.openAgentSession('a1', 'old', second?.signal).catch(error => error)
    first.abort()
    const early = await Promise.race([firstResult, new Promise(resolve => setImmediate(resolve, 'pending'))])
    const wasAborted = activeSignal?.aborted
    disk.resolve()
    assert.equal(early, first.signal.reason)
    assert.equal(wasAborted, false)
    assert.deepEqual(await secondResult, { sessionId: 'old' })
    assert.equal(reads, 1)
  })
}

test('R2 agent-open stops lookup and writes when the last caller aborts', async (t) => {
  const disk = Promise.withResolvers()
  let activeSignal
  let opens = 0
  const { rt, home, created } = await startAgentOpen(t, {
    stat: async (_id, { signal }) => { activeSignal = signal; return disk.promise },
    open: async () => { opens += 1; return { close: async () => {} } },
  })
  const first = new AbortController()
  const second = new AbortController()
  const firstResult = rt.openAgentSession('a1', 'old', first.signal).catch(error => error)
  const secondResult = rt.openAgentSession('a1', 'old', second.signal).catch(error => error)
  await flush()
  first.abort()
  const abortedWhileSecondActive = activeSignal.aborted
  second.abort()
  const abortedAfterBothLeft = activeSignal.aborted
  disk.resolve(undefined)
  await Promise.all([firstResult, secondResult])
  assert.equal(abortedWhileSecondActive, false)
  assert.equal(abortedAfterBothLeft, true)
  assert.equal(await firstResult, first.signal.reason)
  assert.equal(await secondResult, second.signal.reason)
  assert.equal(opens, 0)
  assert.equal(created.length, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ['old'])
})

test('R2 agent-open rejects an already-aborted caller without joining its lookup', async (t) => {
  const disk = Promise.withResolvers()
  let reads = 0
  const { rt } = await startAgentOpen(t, {
    stat: async (id) => { reads += 1; await disk.promise; return { header: { id } } },
  })
  const active = rt.openAgentSession('a1', 'old')
  const stopped = AbortSignal.abort(new Error('request already closed'))
  const rejected = rt.openAgentSession('a1', 'old', stopped).catch(error => error)
  const early = await Promise.race([rejected, new Promise(resolve => setImmediate(resolve, 'pending'))])
  disk.resolve()
  assert.equal(early, stopped.reason)
  assert.deepEqual(await active, { sessionId: 'old' })
  assert.equal(reads, 1)
})

test('R2 agent-open checks the Session added while its initial lookup was pending', async (t) => {
  const disk = Promise.withResolvers()
  const checked = []
  const { call, rt, home, created } = await startAgentOpen(t, {
    stat: async (id) => {
      checked.push(id)
      return id === 'old' ? disk.promise : { header: { id } }
    },
    open: async (id) => {
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  })
  const opening = rt.openAgentSession('a1', 'old')
  await flush()
  assert.deepEqual(checked, ['old'])
  const added = (await call('agent-session', { agentId: 'a1' })).value.sessionId
  disk.resolve(undefined)
  assert.deepEqual(await opening, { sessionId: added })
  assert.deepEqual(checked, ['old', added])
  assert.equal(created.length, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, [added])
})

test('R3 agent-open waits for an aborted create to settle, archives the orphan, and retries cleanly', async (t) => {
  const firstStarted = Promise.withResolvers()
  const secondStarted = Promise.withResolvers()
  const firstCreate = Promise.withResolvers()
  const secondCreate = Promise.withResolvers()
  let createCalls = 0
  const { rt, home, ctx, archived } = await startAgentOpen(t, {
    stat: async () => undefined,
    open: async (id) => {
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  })
  ctx.sessionController.create = async () => {
    createCalls += 1
    if (createCalls === 1) {
      firstStarted.resolve()
      return firstCreate.promise
    }
    secondStarted.resolve()
    return secondCreate.promise
  }
  const c1 = new AbortController()
  const p1 = rt.openAgentSession('a1', 'old', c1.signal).catch(error => error)
  await firstStarted.promise
  assert.equal(createCalls, 1)
  c1.abort(new Error('first caller cancelled'))
  const early = await Promise.race([p1, new Promise(resolve => setImmediate(resolve, 'pending'))])
  assert.equal(early, c1.signal.reason)
  const p2 = rt.openAgentSession('a1', 'old')
  await flush()
  assert.equal(createCalls, 1, 'retry must wait for the aborted create to settle')
  firstCreate.resolve({ sessionId: 'orphan-1' })
  await secondStarted.promise
  assert.equal(createCalls, 2)
  assert.deepEqual(archived, ['orphan-1'])
  secondCreate.resolve({ sessionId: 'live-2' })
  assert.deepEqual(await p2, { sessionId: 'live-2', created: true })
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ['live-2'])
})

test('R3 concurrent agent-session reuses an in-flight agent-open replacement', async (t) => {
  const createStarted = Promise.withResolvers()
  const pendingCreate = Promise.withResolvers()
  let createCalls = 0
  const { call, rt, home, ctx, archived } = await startAgentOpen(t, {
    stat: async () => undefined,
    open: async (id) => {
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  })
  ctx.sessionController.create = async () => {
    createCalls += 1
    createStarted.resolve()
    return pendingCreate.promise
  }
  const opening = rt.openAgentSession('a1', 'old')
  await createStarted.promise
  assert.equal(createCalls, 1)
  const creating = call('agent-session', { agentId: 'a1' })
  await flush()
  assert.equal(createCalls, 1, 'agent-session must not start a second create while open replacement is in flight')
  pendingCreate.resolve({ sessionId: 'shared-1' })
  const [opened, created] = await Promise.all([opening, creating])
  assert.deepEqual(opened, { sessionId: 'shared-1', created: true })
  assert.deepEqual(created.value, { sessionId: 'shared-1' })
  assert.deepEqual(archived, [])
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ['shared-1'])
})

test('R3 agent-session creates a fresh session if the in-flight agent-open replacement it waited on aborts', async (t) => {
  const firstStarted = Promise.withResolvers()
  const secondStarted = Promise.withResolvers()
  const firstCreate = Promise.withResolvers()
  const secondCreate = Promise.withResolvers()
  let createCalls = 0
  const { call, rt, home, ctx, archived } = await startAgentOpen(t, {
    stat: async () => undefined,
    open: async (id) => {
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  })
  ctx.sessionController.create = async () => {
    createCalls += 1
    if (createCalls === 1) {
      firstStarted.resolve()
      return firstCreate.promise
    }
    secondStarted.resolve()
    return secondCreate.promise
  }
  const c1 = new AbortController()
  const opening = rt.openAgentSession('a1', 'old', c1.signal).catch(error => error)
  await firstStarted.promise
  const creating = call('agent-session', { agentId: 'a1' })
  await flush()
  c1.abort(new Error('open cancelled'))
  firstCreate.resolve({ sessionId: 'aborted-1' })
  await secondStarted.promise
  assert.equal(await opening, c1.signal.reason)
  assert.deepEqual(archived, ['aborted-1'])
  assert.equal(createCalls, 2)
  secondCreate.resolve({ sessionId: 'fresh-2' })
  assert.deepEqual((await creating).value, { sessionId: 'fresh-2' })
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ['old', 'fresh-2'])
})

test('R3 remove-agent during createManagedSession archives the created session instead of leaking it', async (t) => {
  const createStarted = Promise.withResolvers()
  const pendingCreate = Promise.withResolvers()
  const { call, rt, home, ctx, archived } = await startAgentOpen(t, {
    stat: async () => undefined,
    open: async (id) => {
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  })
  ctx.sessionController.create = async () => {
    createStarted.resolve()
    return pendingCreate.promise
  }
  const opening = rt.openAgentSession('a1', 'old').catch(error => error)
  await createStarted.promise
  assert.equal((await call('remove-agent', { agentId: 'a1' })).ok, true)
  pendingCreate.resolve({ sessionId: 'orphan-after-remove' })
  const error = await opening
  assert.match(error.message, /Unknown DSH Agent/)
  assert.ok(archived.includes('orphan-after-remove'))
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents, {})
})

test('remove-agent archives a replacement completed during the old session archive', async (t) => {
  const started = Promise.withResolvers()
  const create = Promise.withResolvers()
  const archiving = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { rt, ctx, archived, home } = await startAgentOpen(t, {
    stat: async () => undefined,
    open: async id => { throw Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError', sessionId: id }) },
  })
  ctx.sessionController.create = () => { started.resolve(); return create.promise }
  ctx.workspaceRegistry.archiveSession = async id => {
    if (id === 'old') {
      archiving.resolve()
      await finish.promise
    }
    archived.push(id)
  }
  const opening = rt.openAgentSession('a1', 'old').catch(error => error)
  await started.promise
  const removing = rt.removeAgent('a1')
  await archiving.promise
  create.resolve({ sessionId: 'new' })
  const outcome = await opening
  finish.resolve()
  await removing
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents, {})
  assert.ok(archived.includes('new'))
  assert.match(outcome.message, /Unknown DSH Agent/)
})

test('remove-agent owns a replacement already included in its archive snapshot', async (t) => {
  const saving = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { rt, archived } = await startAgentOpen(t, {
    stat: async () => undefined,
    open: async id => { throw Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError', sessionId: id }) },
  })
  const save = rt.save
  t.mock.method(rt, 'save', async (...args) => {
    await save(...args)
    if (rt.agentOf('s1') !== undefined) {
      saving.resolve()
      await finish.promise
    }
  })
  const opening = rt.openAgentSession('a1', 'old').catch(error => error)
  await saving.promise
  await rt.removeAgent('a1')
  finish.resolve()
  const outcome = await opening
  assert.deepEqual(archived, ['old', 's1'])
  assert.match(outcome.message, /Unknown DSH Agent/)
})

test('R3 shared agent-open honors a newer preferredId from a later caller', async (t) => {
  const diskA = Promise.withResolvers()
  const checked = []
  const fixture = start({
    ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['a', 'b'], createdAt: 1 } },
  })
  t.after(fixture.stop)
  await fixture.call('state', {})
  await flush()
  const get = fixture.ctx.get
  fixture.ctx.get = name => name === 'sessionPersistence' ? {
    stat: async (id) => {
      checked.push(id)
      if (id === 'a') return diskA.promise
      if (id === 'b') return { header: { id: 'b' } }
      return undefined
    },
    open: async (id) => {
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  } : get(name)
  const first = fixture.rt.openAgentSession('a1', 'a')
  await flush()
  const second = fixture.rt.openAgentSession('a1', 'b')
  diskA.resolve({ header: { id: 'a' } })
  assert.deepEqual(await Promise.all([first, second]), [{ sessionId: 'b' }, { sessionId: 'b' }])
  assert.deepEqual(checked, ['a', 'b'])
})

test('R3 shared agent-open falls back to the verified survivor when a newer preferredId is missing', async (t) => {
  const diskA = Promise.withResolvers()
  const checked = []
  const fixture = start({
    ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['a', 'b'], createdAt: 1 } },
  })
  t.after(fixture.stop)
  await fixture.call('state', {})
  await flush()
  const get = fixture.ctx.get
  fixture.ctx.get = name => name === 'sessionPersistence' ? {
    stat: async (id) => {
      checked.push(id)
      if (id === 'a') return diskA.promise
      return undefined
    },
    open: async (id) => {
      throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id })
    },
  } : get(name)
  const first = fixture.rt.openAgentSession('a1', 'a')
  await flush()
  const second = fixture.rt.openAgentSession('a1', 'b')
  diskA.resolve({ header: { id: 'a' } })
  assert.deepEqual(await Promise.all([first, second]), [{ sessionId: 'a' }, { sessionId: 'a' }])
  assert.deepEqual(checked, ['a', 'b'])
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.home, 'state.json'), 'utf8')).agents.a1.sessions, ['a'])
})

test('agent-open preserves session records on header corruption and storage errors', async (t) => {
  const ids = ['bad-header', 'storage-error']
  const { call, stop, ctx, home, created } = start({
    ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ids, createdAt: 1 } },
  })
  t.after(stop)
  const get = ctx.get
  ctx.get = name => name === 'sessionPersistence' ? {
    stat: async (id) => {
      if (id === 'storage-error') throw Object.assign(new Error('disk read failed'), { code: 'EIO' })
      return undefined
    },
    open: async () => { throw Object.assign(new Error('malformed Session header'), { name: 'SessionPersistenceCorruptionError' }) },
  } : get(name)
  await call('state', {})
  const before = created.length
  for (const id of ids) assert.equal((await call('agent-open', { agentId: 'a1', sessionId: id })).ok, false)
  assert.equal(created.length, before)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ids)
})

test('agent-open can select a healthy session on a read-only host', async (t) => {
  const { call, stop, ctx, home, created } = start(
    { ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['on-disk'], createdAt: 1 } } },
    { lock: { pid: process.ppid, host: hostname(), token: 'other' } },
  )
  t.after(stop)
  const get = ctx.get
  let available = true
  ctx.get = name => name === 'sessionPersistence' ? {
    stat: async id => available ? { header: { id, cwd: home } } : undefined,
    open: async (id) => { throw Object.assign(new Error('Stored session not found'), { name: 'SessionPersistenceNotFoundError', sessionId: id }) },
  } : get(name)
  assert.deepEqual((await call('agent-open', { agentId: 'a1' })).value, { sessionId: 'on-disk' })
  available = false
  assert.equal((await call('agent-open', { agentId: 'a1' })).ok, false)
  assert.equal(created.length, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ['on-disk'])
})

test('add-agent creates one record with a first Session in the DS Bot workspace', async (t) => {
  const { call, stop, created } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  assert.equal(agent.name, 'DSH Agent')
  assert.equal(agent.sessions.length, 1)
  const view = (await call('state', {})).value
  assert.deepEqual(view.agents.map(entry => entry.id), [agent.id])
  // The Session was created in the workspace the Bots live in.
  const workspaceId = view.workspaceId
  assert.equal(created.at(-1).workspaceId, workspaceId)
})

test('agent-chat pages the newest Session of the DSH Agent and refuses an unknown one', async (t) => {
  const { call, stop, ctx } = start(TEAM)
  t.after(stop)
  const pages = []
  ctx.sessionController.page = async (query) => { pages.push(query); return { records: [], hasMore: false } }
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  const page = (await call('agent-chat', { agentId: agent.id })).value
  assert.equal(page.sessionId, second.sessionId)
  assert.deepEqual(page.items, [])
  assert.equal(page.cursor, null)
  assert.equal(pages.at(-1).address.sessionId, second.sessionId)
  await call('agent-archive', { agentId: agent.id, sessionId: agent.sessions[0] })
  await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })
  const empty = (await call('agent-chat', { agentId: agent.id })).value
  assert.equal(empty.sessionId, undefined)
  assert.deepEqual(empty.items, [])
  const missing = await call('agent-chat', { agentId: 'nope' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bot/not-found')
})

test('a running DSH Agent shows in the work view, and stop-agent cancels its turn', async (t) => {
  const { call, stop, ctx } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  assert.equal((await call('stop-agent', { agentId: agent.id })).value, false)
  const cancels = []
  rt.resolveAgent = async sessionId => ({ cancel: reason => cancels.push([sessionId, reason.kind]) })
  const emit = async event => { for (const listener of ctx.listeners.get('session/event') ?? []) await listener({ id: agent.sessions[0] }, event) }
  await emit({ type: 'turn/start', time: 5, data: { turn: 1 } })
  assert.equal((await call('state', {})).value.work.agents[agent.id].since, 5)
  assert.equal((await call('stop-agent', { agentId: agent.id })).value, true)
  assert.deepEqual(cancels, [[agent.sessions[0], 'user']])
  await emit({ type: 'turn/end', data: { turn: 1 } })
  assert.deepEqual(rt.agentWorkView(), {})
})

test('a team holds at most one DSH Agent', async (t) => {
  const { call, stop } = start(TEAM)
  t.after(stop)
  await call('state', {})
  assert.equal((await call('add-agent')).ok, true)
  const again = await call('add-agent')
  assert.equal(again.ok, false)
  assert.equal(again.error.message, 'The team already has a DSH Agent')
})

test('agent-session appends Sessions; agent-archive removes one and archives it', async (t) => {
  const { call, stop, archived } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  assert.equal((await call('state', {})).value.agents[0].sessions.length, 2)
  assert.equal((await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })).ok, true)
  const view = (await call('state', {})).value
  assert.deepEqual(view.agents[0].sessions, agent.sessions)
  assert.deepEqual(archived, [second.sessionId])
})

test('a failed archive keeps the Session in the Agent and answers with the error', async (t) => {
  const { call, stop, archived, failArchive } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  failArchive.on = true
  const failed = await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })
  assert.equal(failed.ok, false)
  // The Session stays with the Agent, so the restriction and the retry stay.
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0], second.sessionId])
  assert.deepEqual(archived, [])
  failArchive.on = false
  assert.equal((await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })).ok, true)
})

test('agent-archive clears a Session another plugin deleted outright', async (t) => {
  const { call, stop, archived, missing } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  // The Session body is gone: only its id is left in the Agent's list.
  missing.set(second.sessionId, second.sessionId)
  assert.equal((await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })).ok, true)
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, agent.sessions)
  assert.deepEqual(archived, [], 'nothing was archived: the Session was already gone')
  // A miss that names another Session is not this Session's definite miss.
  const third = (await call('agent-session', { agentId: agent.id })).value
  missing.set(third.sessionId, 'someone-else')
  const failed = await call('agent-archive', { agentId: agent.id, sessionId: third.sessionId })
  assert.equal(failed.ok, false)
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [...agent.sessions, third.sessionId])
})

test('remove-agent drops a Session deleted outright and removes the Agent', async (t) => {
  const { call, stop, archived, missing } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  missing.set(second.sessionId, second.sessionId)
  assert.equal((await call('remove-agent', { agentId: agent.id })).ok, true)
  assert.deepEqual((await call('state', {})).value.agents, [])
  assert.deepEqual(archived, [agent.sessions[0]])
})

test('a permanent-delete notification drops the reference, once, and it stays gone', async (t) => {
  const { call, stop, home, ctx } = start(TEAM)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId })
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, agent.sessions)
  // The same notification again, and one naming no Agent Session, change nothing.
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId })
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: 'not-in-any-agent' })
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, agent.sessions)
  // The reference must not come back on a restart.
  const saved = readFileSync(join(home, 'state.json'), 'utf8')
  await stop()
  const again = start(JSON.parse(saved))
  t.after(again.stop)
  assert.deepEqual((await again.call('state', {})).value.agents[0].sessions, agent.sessions)
})

test('a fire-and-forget delete notice contains a failed save', async (t) => {
  const { call, stop, ctx, rt } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const [sessionId] = agent.sessions
  const failure = new Error('save failed')
  const warn = t.mock.method(ctx.logger, 'warn')
  t.mock.method(rt, 'save', async () => { throw failure })
  ctx.emit('session-manager/session-deleted', { sessionId })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(warn.mock.calls.some(call => call.arguments.includes(failure)))
  assert.equal(rt.agentOf(sessionId)?.id, agent.id)
})

test('a failed delete notice save warns and keeps the reference and its Agent index for a retry', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { call, stop, home, ctx, rt } = start(TEAM)
  t.after(async () => { chmodSync(home, 0o700); await stop() })
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  assert.equal(rt.agentOf(second.sessionId)?.id, agent.id)
  // A write that cannot land, as when the disk is full or the team moved to another
  // host. The save rebuilds the Agent index before it writes, so the failure leaves
  // the Session unindexed unless the listener rebuilds it with the reference.
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(args)
  chmodSync(home, 0o500)
  try {
    await ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId })
    assert.ok(warnings.some(([message, error]) => /deleted DSH Agent session/.test(message)
      && /EACCES|EPERM|permission denied/i.test(String(error))))
  } finally {
    chmodSync(home, 0o700)
  }
  // The reference is back in the list, and windows still see it as the Agent's own.
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0], second.sessionId])
  assert.equal(rt.agentOf(second.sessionId)?.id, agent.id)
  // Once a write can land, the same notice clears the reference and its index entry.
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId })
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0]])
  assert.equal(rt.agentOf(second.sessionId), undefined)
})

test('a read-only host ignores both unrelated and owned delete notices', async (t) => {
  // Another dsh host holds state.lock before this host even starts or loads state.json.
  const { call, stop, ctx, rt } = start(
    { ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['s1'], createdAt: 1 } } },
    { lock: { pid: process.ppid, host: hostname(), token: 'other' } },
  )
  t.after(stop)
  // Deleting an unrelated non-Agent Session must not throw a read-only error.
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: 'not-in-any-agent' })
  assert.equal(typeof rt.readOnly(), 'string')
  // A notification must not reject the deletion or attempt to persist a change.
  const save = t.mock.method(rt, 'save')
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: 's1' })
  assert.equal(save.mock.callCount(), 0)
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, ['s1'])
  assert.equal(rt.agentOf('s1')?.id, 'a1')
})

test('agent-rename retitles an owned Session and refuses others', async (t) => {
  const { call, stop, renamed } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  assert.equal((await call('agent-rename', { agentId: agent.id, sessionId: agent.sessions[0], title: '  Scratch  ' })).ok, true)
  assert.deepEqual(renamed.at(-1), { id: agent.sessions[0], title: 'Scratch' })
  assert.equal((await call('agent-rename', { agentId: agent.id, sessionId: agent.sessions[0], title: '   ' })).ok, false)
  // A Bot's Session cannot be renamed through the agent endpoint.
  assert.equal((await call('agent-rename', { agentId: agent.id, sessionId: 'm1', title: 'x' })).ok, false)
})

test('remove-agent keeps the Agent with the Sessions it could not archive', async (t) => {
  const { call, stop, archived, failArchive } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  failArchive.on = true
  const failed = await call('remove-agent', { agentId: agent.id })
  assert.equal(failed.ok, false)
  // Nothing archived, so the Agent stays whole; the retry then removes it.
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0], second.sessionId])
  assert.deepEqual(archived, [])
  failArchive.on = false
  assert.equal((await call('remove-agent', { agentId: agent.id })).ok, true)
  assert.equal((await call('state', {})).value.agents.length, 0)
})

test('remove-agent archives every Session and drops the record', async (t) => {
  const { call, stop, archived } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  assert.equal((await call('remove-agent', { agentId: agent.id })).ok, true)
  assert.deepEqual((await call('state', {})).value.agents, [])
  assert.deepEqual([...archived].sort(), [agent.sessions[0], second.sessionId].sort())
})

test('agents survive a state reload', async (t) => {
  const { call, stop, home } = start(TEAM)
  await call('state', {})
  const agent = (await call('add-agent')).value
  // Restart on the saved file: the agent record is adopted, not lost.
  const saved = readFileSync(join(home, 'state.json'), 'utf8')
  await stop()
  const again = start(JSON.parse(saved))
  t.after(again.stop)
  const view = (await again.call('state', {})).value
  assert.deepEqual(view.agents.map(entry => entry.id), [agent.id])
})

test('a fork without a parent is adopted through the Bot API and survives a restart', async (t) => {
  const env = start(TEAM)
  let fix
  let again
  t.after(async () => { await fix?.dispose(); await again?.stop() })
  await env.call('state', {})
  const agent = (await env.call('add-agent')).value
  let view = (await env.call('state', {})).value
  const sessions = {
    list: { getSnapshot: () => ({ byId: { fork: { id: 'fork', blank: false } } }) },
    fork: async (options) => { options.onCreated?.('fork'); return 'fork' },
  }
  fix = installAgentForks({
    sessions, pending: new Map(),
    ownerOf: id => view.agents.find(entry => entry.sessions.includes(id))?.id,
    hasAgent: id => view.agents.some(entry => entry.id === id),
    ready: async () => {},
    adopt: async (agentId, sessionId) => {
      const response = await env.call('agent-adopt', { agentId, sessionId })
      assert.equal(response.ok, true)
    },
    refresh: async () => { view = (await env.call('state', {})).value },
    report: error => { throw error },
  })
  assert.equal(await sessions.fork({ sessionId: agent.sessions[0] }), 'fork')
  assert.ok(view.agents[0].sessions.includes('fork'))
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.ok(saved.agents[agent.id].sessions.includes('fork'))
  await fix.dispose()
  await env.stop()
  again = start(saved)
  const restarted = (await again.call('state', {})).value
  assert.ok(restarted.agents[0].sessions.includes('fork'))
})

test('a corrupt agents field resets instead of crashing the view', async (t) => {
  const { call, stop } = start({ ...TEAM, agents: 'junk' })
  t.after(stop)
  const view = (await call('state', {})).value
  assert.deepEqual(view.agents, [])
})

test('TEAM_TOOLS names exactly the tools ds-bot defines for Bot sessions', async (t) => {
  // read_browser exists only in the Desktop profile; the flag stands in for it.
  // browserPlugin: false isolates core team tools from the default Bot Browser plugin tools.
  const { stop } = start(TEAM, { config: { browser: true, browserPlugin: false } })
  t.after(stop)
  assert.deepEqual(rt.teamTools.map(d => d.name).sort(), [...TEAM_TOOLS].filter(name => name !== 'read_document').sort())
})

test('agent-session honors a known workspace and falls back to the team workspace', async (t) => {
  const { call, stop, created, ctx } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  // An unknown workspace id falls back; a real one is used as given.
  await call('agent-session', { agentId: agent.id, workspaceId: 'nope' })
  assert.equal(created.at(-1).workspaceId, (await call('state', {})).value.workspaceId)
  const other = await ctx.workspaceRegistry.create('/tmp/elsewhere')
  await call('agent-session', { agentId: agent.id, workspaceId: other.id })
  assert.equal(created.at(-1).workspaceId, other.id)
})

test('agent-adopt takes an unowned Session and refuses team-owned ones', async (t) => {
  const { call, stop, restricted, scoped } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  // A plain root Session (the workspace picker's blank, or a fork) joins the Agent.
  const adopted = (await call('agent-adopt', { agentId: agent.id, sessionId: 'fresh' })).value
  assert.equal(adopted.sessionId, 'fresh')
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [...agent.sessions, 'fresh'])
  // The team tools live on Bot scopes only, so the adopted Session needs no mask.
  assert.equal(restricted.length, 0)
  assert.equal(scoped.some(entry => entry.sessionId === 'fresh'), false)
  // Adopting again is a no-op.
  assert.equal((await call('agent-adopt', { agentId: agent.id, sessionId: 'fresh' })).ok, true)
  // A Bot's Session and an unknown Agent are refused.
  assert.equal((await call('agent-adopt', { agentId: agent.id, sessionId: 'm1' })).ok, false)
  assert.equal((await call('agent-adopt', { agentId: 'none', sessionId: 'fresh2' })).error.message, 'Unknown DSH Agent')
})

test('a Bot Session gets the team tools in its own scope; a DSH Agent Session gets none', async (t) => {
  const { call, stop, restricted, scoped, createdAgents } = start(TEAM)
  t.after(stop)
  await call('state', {})
  // A Bot resolving its agent gets every team tool scoped to it and no mask.
  createdAgents({
    agent: {
      session: { id: 'm1' },
      ctx: {
        tools: {
          register: tool => { scoped.push({ sessionId: 'm1', name: tool.name }) },
          restrict: filter => { restricted.push({ sessionId: 'm1', filter }) },
        },
        effect: execute => execute(),
      },
    },
  })
  await flush()
  // Main Bot m1 in a team with no groups and no catalog packs omits group-only tools
  // (keeping create_group), delete_group, group_relay, and catalog pack tools, and
  // receives the default built-in Bot Browser tools in its scope.
  const prunedForGrouplessMain = new Set(['read_browser', 'open_browser', 'read_document', 'group_relay', 'delete_group', 'schedule_script', VAULT_SHELL_TOOL, ...GROUP_ONLY_TOOLS, ...CATALOG_PACK_TOOLS, ...WORKER_TOOLS])
  assert.deepEqual(scoped.filter(entry => entry.sessionId === 'm1').map(entry => entry.name).sort(),
    [...TEAM_TOOLS.filter(name => !prunedForGrouplessMain.has(name)), ...botBrowserTools.map(tool => tool.name)].sort())
  // In non-app (plugin) mode without a desktop pane relay, default Bot Browser runs in
  // an external window and masks only the sidebar read_browser/open_browser tools.
  assert.deepEqual(restricted, [{ sessionId: 'm1', filter: { deny: ['read_browser', 'open_browser'] } }])
  // An Agent Session is a plain dsh conversation: nothing is scoped onto it and
  // nothing is masked, because the team tools never reach the global layer.
  const agent = (await call('add-agent')).value
  createdAgents({
    agent: {
      session: { id: agent.sessions[0] },
      ctx: {
        tools: {
          register: tool => { scoped.push({ sessionId: agent.sessions[0], name: tool.name }) },
          restrict: filter => { restricted.push({ sessionId: agent.sessions[0], filter }) },
        },
        effect: execute => execute(),
      },
    },
  })
  await flush()
  assert.equal(restricted.some(entry => entry.sessionId === agent.sessions[0]), false)
  assert.equal(scoped.some(entry => entry.sessionId === agent.sessions[0]), false)
})

test('session-fork forks a Classic agent session, adopts it into the agent, and agent-session honors explicit workDir', async (t) => {
  const { call, stop, ctx, created } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const sourceId = agent.sessions[0]

  const forkCalls = []
  ctx.sessionController.fork = async (opts) => {
    forkCalls.push(opts)
    return { sessionId: `forked-${forkCalls.length}` }
  }

  const forked = await call('session-fork', { sessionId: sourceId, atSeq: 5 })
  assert.equal(forked.ok, true)
  assert.equal(forked.value.sessionId, 'forked-1')
  assert.equal(forked.value.agentId, agent.id)
  assert.deepEqual(forkCalls[0], { sessionId: sourceId, atSeq: 5 })
  assert.ok((await call('state', {})).value.agents[0].sessions.includes('forked-1'))

  // Refuses forking a Bot session or unknown session.
  assert.equal((await call('session-fork', { sessionId: 'm1' })).ok, false)
  assert.equal((await call('session-fork', { sessionId: 'missing' })).ok, false)

  // Explicit workDir on agent-session registers or reuses a workspace at that folder.
  const customDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-classic-custom-dir-')))
  t.after(() => rmSync(customDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const withDir = await call('agent-session', { agentId: agent.id, workDir: customDir })
  assert.equal(withDir.ok, true)
  const lastCreated = created.at(-1)
  const resolvedPath = lastCreated.cwd ?? ctx.workspaceRegistry.get(lastCreated.workspaceId)?.path
  assert.equal(resolvedPath, customDir)
})

test('R4 agent-open skips a DSH Agent session archived outside DS Bot', async (t) => {
  const { call, stop, ctx, home, created } = start({
    ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['survivor', 'archived'], createdAt: 1 } },
  })
  t.after(stop)
  ctx.workspaceRegistry.archivedSessionIds = new Set(['archived'])
  await call('state', {})
  const before = created.length
  assert.deepEqual((await call('agent-open', { agentId: 'a1' })).value, { sessionId: 'survivor' })
  assert.equal(created.length, before)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, ['survivor'])
})

test('R4 agent-open creates a replacement when the only DSH Agent session is archived', async (t) => {
  const { call, stop, ctx, home, created } = start({
    ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['only'], createdAt: 1 } },
  })
  t.after(stop)
  ctx.workspaceRegistry.archivedSessionIds = new Set(['only'])
  await call('state', {})
  const before = created.length
  const result = await call('agent-open', { agentId: 'a1' })
  assert.ok(result.value?.sessionId)
  assert.notEqual(result.value.sessionId, 'only')
  assert.equal(created.length, before + 1)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents.a1.sessions, [result.value.sessionId])
})

test('R5 agent-open stops when removeAgent starts during a slow session lookup', async (t) => {
  const statGate = Promise.withResolvers()
  const atStat = Promise.withResolvers()
  const archiveGate = Promise.withResolvers()
  const archiveStarted = Promise.withResolvers()
  const fixture = await startAgentOpen(t, {
    stat: async () => { atStat.resolve(); return statGate.promise },
    open: async id => { throw Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError', sessionId: id }) },
  })
  const originalArchive = fixture.ctx.workspaceRegistry.archiveSession
  fixture.ctx.workspaceRegistry.archiveSession = async id => {
    if (id === 'old') { archiveStarted.resolve(); await archiveGate.promise }
    return originalArchive(id)
  }
  const opening = fixture.rt.openAgentSession('a1', 'old').catch(error => error)
  await atStat.promise
  const removal = fixture.rt.removeAgent('a1')
  await archiveStarted.promise
  statGate.resolve({ header: { id: 'old' } })
  const outcome = await opening
  assert.match(outcome.message, /Unknown DSH Agent/)
  archiveGate.resolve()
  await removal
})

test('R5 agent-open re-checks archived state after a slow session stat', async (t) => {
  const statGate = Promise.withResolvers()
  const atStat = Promise.withResolvers()
  const fixture = await startAgentOpen(t, {
    stat: async () => { atStat.resolve(); return statGate.promise },
    open: async id => { throw Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError', sessionId: id }) },
  })
  fixture.ctx.workspaceRegistry.archivedSessionIds = new Set()
  const opening = fixture.rt.openAgentSession('a1', 'old')
  await atStat.promise
  fixture.ctx.workspaceRegistry.archivedSessionIds.add('old')
  statGate.resolve({ header: { id: 'old' } })
  const result = await opening
  assert.equal(result.created, true)
  assert.notEqual(result.sessionId, 'old')
})
