import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { SOURCE_KIND } from '../src/host/constants.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block.text ?? '').join('\n') : String(content ?? ''))
const assistantText = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })

async function waitFor(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

function makeSeed(overrides = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Coordinator', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Reviewer', role: 'Code Review', sessionId: 'b', model: 'mock/review-1', permission: 'workspace-write', workDir: '/tmp/reviewer-ws', createdAt: 2 },
      c: { id: 'c', name: 'Helper', role: 'Worker', sessionId: 'c', createdAt: 3 },
    },
    rooms: {
      r1: { id: 'r1', name: 'DevGroup', mode: 'admin', admin: 'a', members: ['a', 'b'], sessions: { a: 'ra', b: 'rb' }, log: [], seq: 0 },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
    ...overrides,
  }
}

async function startHost(seed = makeSeed(), options = {}) {
  const reuseHome = options.reuseHome === true && typeof options.home === 'string' && options.home !== ''
  const home = reuseHome ? options.home : mkdtempSync(join(tmpdir(), 'ds-bot-fresh-delegation-'))
  if (!reuseHome) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  // Honor Cordis `{ prepend: true }` ordering so pre-step middleware tests match production.
  const origOn = ctx.on
  ctx.on = (name, listener, onOptions) => {
    if (onOptions?.prepend === true) {
      ctx.calls.push(`on ${name} (prepend)`)
      ctx.listeners.set(name, [listener, ...(ctx.listeners.get(name) ?? [])])
      return () => {}
    }
    return origOn(name, listener, onOptions)
  }
  const agents = new Map()
  const createdSessions = []
  const archivedSessions = []
  const unarchivedSessions = []
  const selectedModels = []
  const permissionWrites = []
  const closedLocalAgents = []
  const forgottenLocalAgents = []
  const persistedSessions = options.persistedSessions ?? new Map()
  let nextCreated = options.nextCreatedStart ?? persistedSessions.size

  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      const registeredTools = new Map()
      const deniedTools = new Set()
      agents.set(sessionId, {
        session: { id: sessionId, header: { cwd: '/tmp/reviewer-ws' }, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        calls,
        registeredTools,
        deniedTools,
        status: 'idle',
        ctx: {
          fiber: { uid: 1, disposed: false },
          effect: () => () => {},
          tools: {
            register(def) {
              registeredTools.set(def.name, def)
              return () => registeredTools.delete(def.name)
            },
            restrict({ deny = [] } = {}) {
              for (const name of deny) deniedTools.add(name)
              return () => { for (const name of deny) deniedTools.delete(name) }
            },
          },
        },
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }

  const archivedSet = options.archivedSet ?? new Set()
  const permissionPresets = {
    catalog: () => ({
      defaultPreset: 'workspace-write',
      options: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'full-access', name: 'Full access' },
      ],
    }),
    resolve: name => name,
    set(session, preset) { permissionWrites.push({ sessionId: session.id, preset }) },
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async path => ({ id: `ws:${path}`, path }),
      create: async path => ({ id: `ws:${path}`, path }),
      get archivedSessionIds() { return [...archivedSet] },
      archiveSession: async (sid, opts) => {
        archivedSet.add(sid)
        archivedSessions.push({ sid, opts })
      },
      unarchiveSession: async (sid) => {
        archivedSet.delete(sid)
        unarchivedSessions.push(sid)
      },
    },
    sessionController: {
      create: async (opts) => {
        const sessionId = `fresh-s${++nextCreated}`
        createdSessions.push({ sessionId, opts })
        persistedSessions.set(sessionId, { sessionId, title: '', updatedAt: Date.now() })
        return { sessionId }
      },
      list: async () => ({
        items: [...persistedSessions.values()]
          .filter(item => !archivedSet.has(item.sessionId))
          .map(item => ({
            sessionId: item.sessionId,
            updatedAt: item.updatedAt,
            running: false,
            blank: false,
            projections: { values: { title: item.title } },
          })),
      }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async (req) => { selectedModels.push(req) },
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: {
      rename: async (session, title) => {
        const entry = persistedSessions.get(session?.id) ?? { sessionId: session?.id, updatedAt: Date.now() }
        entry.title = String(title ?? '')
        entry.updatedAt = Date.now()
        if (session?.id) persistedSessions.set(session.id, entry)
      },
      get: (session) => {
        const entry = persistedSessions.get(session?.id)
        return entry?.title ? { title: entry.title } : undefined
      },
    },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentOf(id).session },
  })
  ctx.get = key => (key === 'agents' ? agents : key === 'permissionPresets' ? permissionPresets : undefined)

  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (fetchOptions) => {
    route = fetchOptions
    return register(fetchOptions)
  }

  const rt = createRuntime(ctx, { home })
  const origCloseLocal = rt.closeLocalAgentSession
  const origForgetLocal = rt.forgetLocalAgentSession
  rt.closeLocalAgentSession = async (sid, reason) => {
    closedLocalAgents.push({ sid, reason })
    return origCloseLocal?.(sid, reason)
  }
  rt.forgetLocalAgentSession = (sid) => {
    forgottenLocalAgents.push(sid)
    return origForgetLocal?.(sid)
  }
  await rt.load()

  let seq = 0
  const emit = (id, type, data, extra) => {
    const agent = agentOf(id)
    if (type === 'turn/start') agent.status = 'running'
    if (type === 'turn/end') agent.status = 'idle'
    if (type === 'user/message') agent.session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agent.session.deriveMessages().push({ ...data.message, role: 'assistant' })
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), ...exec })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const guardCheck = (name, sessionId, args = {}) => {
    for (const fn of ctx.guards ?? []) {
      const verdict = fn({ name, arguments: args, agent: agentOf(sessionId) })
      if (verdict !== undefined) return verdict
    }
    return undefined
  }
  const stop = async ({ keepHome = false } = {}) => {
    await ctx.dispose()
    if (!keepHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return {
    rt, ctx, home, agents, agentOf, emit, tool, call, guardCheck, stop,
    createdSessions, archivedSessions, unarchivedSessions, selectedModels, permissionWrites,
    closedLocalAgents, forgottenLocalAgents, archivedSet, persistedSessions, permissionPresets,
  }
}

test('delegate_work defaults to fresh: false and preserves existing continuous main-chat delivery', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  const receipt = await host.tool('delegate_work', { to: 'Reviewer', goal: 'Check PR #100 in continuous chat' }, 'a')
  assert.match(receipt, /Delegated work #W1 to Reviewer\./)
  assert.doesNotMatch(receipt, /fresh isolated context/)
  assert.equal(host.createdSessions.length, 0, 'fresh: false must not create an isolated session')

  const mainCalls = host.agentOf('b').calls.filter(([kind]) => kind === 'followup')
  assert.equal(mainCalls.length, 1, 'target main chat receives the delegated work')
  assert.match(textOf(mainCalls[0][1].content), /Check PR #100 in continuous chat/)
})

test('delegate_work({ fresh: true }) isolates context, survives save/indexSessions, enforces tool isolation, returns result, and auto-archives', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // Seed prior history on Reviewer's continuous main chat.
  host.agentOf('b').session.deriveMessages().push(
    { role: 'user', content: [{ type: 'text', text: 'Secret prior main chat topic' }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: 'Previous main chat reply' }] },
  )

  const receipt = await host.tool('delegate_work', {
    to: 'Reviewer',
    goal: 'Audit authentication middleware for race conditions',
    fresh: true,
  }, 'a')
  assert.match(receipt, /Delegated work #W1 to Reviewer in a fresh isolated context\./)
  assert.equal(host.createdSessions.length, 1)

  const freshSid = host.createdSessions[0].sessionId
  assert.notEqual(freshSid, 'b')

  // Reviewer's continuous main chat is completely untouched and no legacy bot.tasks[] is created.
  assert.equal(host.agentOf('b').calls.length, 0, 'target main chat must receive zero deliveries')
  assert.equal(host.rt.botOf('b').sessionId, 'b')
  assert.equal(host.rt.botOf('b').tasks, undefined, 'must not revive legacy bot.tasks[]')
  assert.equal(host.rt.botOf('b').segments, undefined)
  const stateView = (await host.call('state', {})).value
  const reviewerView = stateView.bots.find(bot => bot.id === 'b')
  assert.equal(reviewerView.sessionId, 'b')
  assert.equal(reviewerView.tasks, undefined)

  // Fresh session inherits permissions and receives the delegated work message.
  assert.ok(host.permissionWrites.some(entry => entry.sessionId === freshSid && entry.preset === 'workspace-write'))
  const freshFollowups = host.agentOf(freshSid).calls.filter(([kind]) => kind === 'followup')
  assert.equal(freshFollowups.length, 1)
  const msg = freshFollowups[0][1]
  assert.match(textOf(msg.content), /Audit authentication middleware for race conditions/)
  assert.equal(host.agentOf(freshSid).session.deriveMessages().length, 0, 'fresh session starts empty with no main-chat messages')

  // Ownership survives rt.save() -> store.js:indexSessions() -> syncScopedTools().
  assert.equal(host.rt.isBotSession(freshSid), true)
  assert.equal(host.rt.selfOf(freshSid), 'b')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), true)
  await host.rt.save()
  assert.equal(host.rt.isBotSession(freshSid), true, 'fresh session ownership must survive indexSessions()')
  assert.equal(host.rt.selfOf(freshSid), 'b')

  // Tool isolation: ask_back stays available; interactive user cards, schedules, and read_own_chat are hidden & guarded.
  const hiddenTeam = host.rt.hiddenTeamToolsFor(freshSid)
  const hiddenSession = host.rt.hiddenSessionTools(freshSid)
  assert.equal(hiddenTeam.has('ask_back'), false, 'ask_back must stay available in fresh delegation')
  assert.equal(hiddenTeam.has('bot_recall'), false, 'bot_recall must stay available to inherit memory')
  for (const name of ['read_own_chat', 'ask_user', 'show_view', 'request_secret', 'request_connector', 'browser_handoff', 'prepare_ds_bot_issue', 'open_canvas', 'open_reader', 'group_schedule_create']) {
    assert.equal(hiddenTeam.has(name), true, `${name} must be hidden from fresh delegation`)
    assert.ok(host.guardCheck(name, freshSid), `${name} must be refused by tools.guard`)
  }
  for (const name of ['plugin_manager', 'schedule_create', 'schedule_edit', 'mail_send', 'computer_handoff']) {
    assert.equal(hiddenSession.has(name), true, `${name} must be hidden from fresh delegation`)
    assert.ok(host.guardCheck(name, freshSid), `${name} must be refused by tools.guard`)
  }

  // Run the isolated turn on freshSid and verify foreground activity/workView stay clean.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: msg.content, source: msg.source })
  assert.equal(host.rt.taskOwners.get(freshSid)?.fresh, true)
  assert.equal(host.rt.taskOwners.get(freshSid)?.taskId, undefined, 'fresh session must never fabricate a legacy taskId')
  assert.equal(host.rt.activityView().b, undefined, 'fresh delegation must not clobber target Bot sidebar activity')
  assert.equal(host.rt.workView().b, undefined, 'fresh delegation must not clobber target Bot sidebar workView')
  host.emit(freshSid, 'assistant/message', assistantText('Found 0 P0 issues and 1 P1 locking gap in auth.js.'))
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Caller (Chief) receives the returned result, and freshSid auto-archives cleanly.
  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)), 'fresh session must auto-archive on settlement')
  assert.ok(await waitFor(() => host.agentOf('a').calls.some(([kind, m]) => kind === 'followup' && /Found 0 P0 issues/.test(textOf(m.content)))), 'caller must receive returned result')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), false)
  assert.equal(host.rt.isBotSession(freshSid), false)
  assert.equal(host.rt.taskOwners.has(freshSid), false)
  assert.equal(host.rt.state.exchangeTurns?.[freshSid], undefined, 'retired fresh session must not leave exchangeTurns residue')
  assert.equal(host.unarchivedSessions.includes(freshSid), false, 'keepCurrent must never unarchive a retired fresh session')
  assert.ok(host.closedLocalAgents.some(item => item.sid === freshSid))
  assert.ok(host.forgottenLocalAgents.includes(freshSid))
  assert.equal(host.agentOf('b').calls.length, 0, 'target main chat stays untouched through full lifecycle')
})

test('delegate_work({ fresh: true }) supports ask_back -> answer_work -> completion on the same isolated session', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Verify schema migration rollback', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  // Turn 1 on freshSid calls ask_back and yields.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })
  const askRes = await host.tool('ask_back', { question: 'Should rollback drop the staging table?' }, freshSid)
  assert.match(askRes, /Sent your question on work #W1 to Chief/)
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'yielded' } })

  // Wait a tick: freshSid MUST stay active and NOT archived while waiting for answer_work.
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(host.archivedSessions.length, 0, 'fresh session must not archive while waiting on ask_back')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), true)
  assert.equal(host.rt.isBotSession(freshSid), true)

  // Chief receives the ask_back wake on its own chat, answers it, and closes its turn.
  assert.ok(await waitFor(() => host.agentOf('a').calls.some(([kind, m]) => kind === 'followup' && /Should rollback drop the staging table/.test(textOf(m.content)))), 'caller must receive ask_back question')
  const askWakeMsg = host.agentOf('a').calls.find(([kind, m]) => kind === 'followup' && /Should rollback drop the staging table/.test(textOf(m.content)))[1]
  host.emit('a', 'turn/start', { turn: 1 })
  host.emit('a', 'user/message', { content: askWakeMsg.content, source: askWakeMsg.source })
  const ansRes = await host.tool('answer_work', { work_id: 'W1', answer: 'Yes, drop the staging table.' }, 'a')
  assert.match(ansRes, /Answered Reviewer on work #W1/)
  host.emit('a', 'assistant/message', assistantText('[PASS]'))
  host.emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(host.agentOf('b').calls.length, 0, 'answer_work must not deliver to Reviewer main chat')
  const answerFollowups = host.agentOf(freshSid).calls.filter(([kind]) => kind === 'followup')
  assert.equal(answerFollowups.length, 2, 'answer_work must deliver to the isolated fresh session')
  const ansMsg = answerFollowups[1][1]
  assert.match(textOf(ansMsg.content), /Yes, drop the staging table/)

  // Turn 2 on freshSid finishes the work.
  host.emit(freshSid, 'turn/start', { turn: 2 })
  host.emit(freshSid, 'user/message', { content: ansMsg.content, source: ansMsg.source })
  host.emit(freshSid, 'assistant/message', assistantText('Verified rollback drops staging table cleanly.'))
  host.emit(freshSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.ok(await waitFor(() => host.agentOf('a').calls.some(([kind, m]) => kind === 'followup' && /Verified rollback drops staging table/.test(textOf(m.content)))))
})

test('cancel_work on a fresh: true delegation aborts, auto-archives, and leaves zero cancel note in target main chat', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Long audit task to cancel', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })

  const cancelRes = await host.tool('cancel_work', { target: 'W1', reason: 'Superseded by new PR' }, 'a')
  assert.match(cancelRes, /Cancelled #W1 silently/)

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.ok(host.agentOf(freshSid).calls.some(([kind]) => kind === 'cancel'), 'in-flight fresh turn must be cancelled')
  assert.equal(host.agentOf('b').calls.length, 0, 'target main chat must receive zero cancel notes')
  const fg = host.rt.coordDb.getForegroundWork('b')
  const fgInbox = fg ? host.rt.coordDb.listInbox(fg.workId, { unreadOnly: true }) : []
  assert.equal(fgInbox.length, 0, 'target foreground inbox must not receive a cancel note for a fresh work')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), false)
})

test('fresh: true terminal failure auto-archives session and cleans up bot.failures and bot.blocked', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Task that hits fatal error', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'INPUT_CONTENT_BLOCKED', message: 'Blocked content' } } })

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.equal(host.rt.botOf('b').failures?.[freshSid], undefined, 'fresh session failure must not linger on bot.failures')
  assert.equal(host.rt.botOf('b').blocked, undefined, 'fresh session blocking error must not linger on bot.blocked')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), false)
  assert.equal(host.rt.taskOwners.has(freshSid), false)
})

test('fresh: true runs concurrently without blocking on target Bot active main-chat turn', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // Target Bot main chat is actively running a user turn.
  host.emit('b', 'turn/start', { turn: 1 })
  host.emit('b', 'user/message', { content: [{ type: 'text', text: 'Busy main task' }], source: { kind: 'user' } })

  const receipt = await host.tool('delegate_work', { to: 'Reviewer', goal: 'Parallel fresh audit', fresh: true }, 'a')
  assert.match(receipt, /fresh isolated context/)
  const freshSid = host.createdSessions[0].sessionId
  const freshFollowups = host.agentOf(freshSid).calls.filter(([kind]) => kind === 'followup')
  assert.equal(freshFollowups.length, 1, 'fresh delegation must dispatch immediately onto its own session')
  assert.equal(host.agentOf('b').calls.length, 0, 'busy main chat must remain undisturbed')
})

test('fresh: true validation, request_id conflict, wait-cycle refusal, and rollback create zero leaked sessions', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // 1. deliver_to: 'user' + fresh: true refused
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Say hi', deliver_to: 'user', fresh: true }, 'a'),
    /cannot be combined with deliver_to "user"/,
  )
  // 2. group chat + fresh: true refused
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Review in group', fresh: true }, 'ra'),
    /in a group chat, leave fresh false/,
  )
  // 3. non-boolean fresh refused
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Invalid type', fresh: 'true' }, 'a'),
    /"?fresh"? must be a boolean/,
  )
  assert.equal(host.createdSessions.length, 0)

  // 4. request_id conflict when fresh differs
  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Dedup test task', fresh: false, request_id: 'req-fresh-1' }, 'a')
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Dedup test task', fresh: true, request_id: 'req-fresh-1' }, 'a'),
    /already used for a different request/,
  )
  assert.equal(host.createdSessions.length, 0)

  // 5. wait-cycle refusal happens BEFORE opening a fresh session
  const workToReviewer = host.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.ok(workToReviewer)
  host.emit('b', 'turn/start', { turn: 1 })
  host.emit('b', 'user/message', {
    content: [{ type: 'text', text: '[Work #W1 from Chief]\nDedup test task' }],
    source: { kind: SOURCE_KIND, role: 'request', coordWorkId: workToReviewer.workId, exchangeId: workToReviewer.workId, senderSessionId: 'a' },
  })
  const cycleMsg = await host.tool('delegate_work', { to: 'Chief', goal: 'Cycle back with fresh', fresh: true }, 'b')
  assert.match(cycleMsg, /waiting for the result of the work you are doing/)
  assert.equal(host.createdSessions.length, 0, 'wait-cycle refusal must not create any fresh session')

  // 6. rollback archives newly created fresh session if recordPairExchange throws
  const origRecord = host.rt.recordPairExchange
  host.rt.recordPairExchange = async () => { throw new Error('simulated pair-log failure') }
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Helper', goal: 'Rollback fresh test', fresh: true }, 'a'),
    /simulated pair-log failure/,
  )
  host.rt.recordPairExchange = origRecord
  assert.equal(host.createdSessions.length, 1)
  const rolledBackSid = host.createdSessions[0].sessionId
  assert.ok(host.archivedSessions.some(item => item.sid === rolledBackSid), 'failed fresh dispatch must roll back and archive session')
  assert.equal(host.rt.isFreshDelegationSession(rolledBackSid), false)
  assert.equal(host.rt.coordDb.listWorks({ botId: 'c', activeOnly: true }).filter(w => w.kind === 'task').length, 0)
})

test('reconcileFreshDelegations restores active fresh ownership and archives orphaned terminal fresh sessions after restart', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  const db = host.rt.coordDb
  db.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
  db.ensureForegroundWork({ botId: 'b', sessionId: 'b' })

  // Active fresh work surviving a restart (e.g. mid-ask_back)
  db.createWork({
    workId: 'w-active-fresh',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:w-active-fresh',
    status: 'waiting',
    sessionId: 'orphan-active-fresh',
    meta: { fresh: true, freshSessionId: 'orphan-active-fresh' },
  })
  // Terminal fresh work whose session was not archived before crash
  db.createWork({
    workId: 'w-done-fresh',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:w-done-fresh',
    status: 'done',
    sessionId: 'orphan-done-fresh',
    meta: { fresh: true, freshSessionId: 'orphan-done-fresh' },
  })
  // Defensive guard: a corrupted work pointing at bot's foreground chat must NEVER archive 'b'
  db.createWork({
    workId: 'w-corrupt-fg',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:w-corrupt-fg',
    status: 'done',
    sessionId: 'b',
    meta: { fresh: true },
  })

  await host.rt.reconcileFreshDelegations()

  assert.equal(host.rt.isFreshDelegationSession('orphan-active-fresh'), true)
  assert.equal(host.rt.isBotSession('orphan-active-fresh'), true)
  assert.equal(host.rt.selfOf('orphan-active-fresh'), 'b')
  assert.ok(host.archivedSessions.some(item => item.sid === 'orphan-done-fresh'), 'unarchived terminal fresh session must be archived on reconcile')
  assert.equal(host.archivedSessions.some(item => item.sid === 'b'), false, 'bot main chat must never be archived by reconcile')
})

test('fresh: true pre-step strips unread foreground notes so main-chat notes never leak or get acked', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // Queue a silent foreground note for Reviewer's continuous main chat.
  await host.tool('note_bot', { to: 'Reviewer', note: 'Private foreground FYI for Reviewer main chat only' }, 'a')
  const fg = host.rt.coordDb.getForegroundWork('b')
  assert.ok(fg)
  const beforeUnread = host.rt.coordDb.listInbox(fg.workId, { unreadOnly: true })
  assert.equal(beforeUnread.length, 1, 'foreground note must be queued unread before fresh delegation')

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Isolated fresh audit without foreground notes', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const freshMsg = host.agentOf(freshSid).calls.find(([kind]) => kind === 'followup')[1]

  // Run the full agent/pre-step middleware chain (outermost parts.js -> dsh-adapter.js -> terminal).
  const preStepListeners = host.ctx.listeners.get('agent/pre-step') ?? []
  const runPreStepChain = async (payload) => {
    let idx = 0
    const next = async () => {
      if (idx >= preStepListeners.length) return { kind: 'enter', messages: payload.messages }
      const fn = preStepListeners[idx++]
      return fn(payload, next)
    }
    return next()
  }
  const decision = await runPreStepChain({
    agent: host.agentOf(freshSid),
    step: 1,
    messages: [freshMsg],
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(decision.kind, 'enter')
  const joined = decision.messages.map(m => textOf(m?.content)).join('\n')
  assert.match(joined, /Isolated fresh audit without foreground notes/)
  assert.doesNotMatch(joined, /Private foreground FYI for Reviewer main chat only/, 'foreground silent notes must never leak into fresh delegation')

  // Emitting the admitted messages must keep the foreground note unread for Reviewer's main chat.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  for (const m of decision.messages) host.emit(freshSid, 'user/message', { content: m.content, source: m.source })
  host.emit(freshSid, 'assistant/message', assistantText('Clean isolated audit complete.'))
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  const afterUnread = host.rt.coordDb.listInbox(fg.workId, { unreadOnly: true })
  assert.equal(afterUnread.length, 1, 'foreground note must remain unread for Reviewer main chat')
})

test('fresh: true supports nested sub-delegation returning to the fresh session and stop_bot reporting isolated fresh work', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Audit database migrations with Helper', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  // Reviewer runs inside freshSid and delegates sub-work to Helper.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })
  const subReceipt = await host.tool('delegate_work', { to: 'Helper', goal: 'Inspect lock table schema' }, freshSid)
  assert.match(subReceipt, /Delegated work #W2 to Helper/)
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Helper finishes #W2 -> result returns to freshSid (NEVER to Reviewer main chat 'b').
  const helperMsg = host.agentOf('c').calls.find(([kind]) => kind === 'followup')[1]
  host.emit('c', 'turn/start', { turn: 1 })
  host.emit('c', 'user/message', { content: helperMsg.content, source: helperMsg.source })
  host.emit('c', 'assistant/message', assistantText('Lock table uses WAL with busy_timeout=5000.'))
  host.emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.ok(await waitFor(() => host.agentOf(freshSid).calls.some(([kind, m]) => kind === 'followup' && /Lock table uses WAL/.test(textOf(m.content)))), 'sub-work result must return to freshSid')
  assert.equal(host.agentOf('b').calls.length, 0, 'Reviewer main chat must receive zero sub-work replies')

  // Verify stop_bot targeting a Bot running ONLY an isolated fresh work reports the right place and leaves zero stop note on main chat.
  const subReplyMsg = host.agentOf(freshSid).calls.find(([kind, m]) => kind === 'followup' && /Lock table uses WAL/.test(textOf(m.content)))[1]
  host.emit(freshSid, 'turn/start', { turn: 2 })
  host.emit(freshSid, 'user/message', { content: subReplyMsg.content, source: subReplyMsg.source })
  const stopMsg = await host.tool('stop_bot', { bot: 'Reviewer', reason: 'No longer needed' }, 'a')
  assert.match(stopMsg, /an isolated fresh work/, 'stop_bot must report stopping an isolated fresh work')
  assert.match(stopMsg, /stopped and archived/)
  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.equal(host.agentOf('b').calls.length, 0, 'stop_bot on only-fresh work must leave main chat untouched')
})

test('fresh: true fails closed when applyPermission throws: rolls back session and CLI handle without binding or executing work', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  const origSet = host.permissionPresets.set
  host.permissionPresets.set = (session, preset) => {
    if (session?.id?.startsWith('fresh-s')) {
      throw new Error('permission preset write failed')
    }
    return origSet(session, preset)
  }

  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Audit requiring strict workspace-write sandbox', fresh: true }, 'a'),
    /permission preset write failed/,
  )

  assert.equal(host.createdSessions.length, 1, 'session was created before applyPermission failed')
  const rolledBackSid = host.createdSessions[0].sessionId

  // Fail-closed: ownership was not kept, session & local CLI handle were rolled back.
  assert.equal(host.rt.isFreshDelegationSession(rolledBackSid), false)
  assert.equal(host.rt.chatOwners.has(rolledBackSid), false)
  assert.equal(host.rt.taskOwners.has(rolledBackSid), false)
  assert.ok(
    host.archivedSessions.some(item => item.sid === rolledBackSid && item.opts?.stopActivity === true),
    'fresh session must be archived with stopActivity on applyPermission failure',
  )
  assert.ok(
    host.closedLocalAgents.some(item => item.sid === rolledBackSid && item.reason === 'fresh-delegation-rollback'),
    'local CLI handle must be closed on applyPermission rollback',
  )
  assert.ok(
    host.forgottenLocalAgents.includes(rolledBackSid),
    'local CLI handle must be forgotten on applyPermission rollback',
  )

  // Work was never bound to the rolled-back session and never delivered/executed anywhere.
  const allReviewerTasks = host.rt.coordDb.listWorks({ botId: 'b', limit: 50 }).filter(w => w.kind === 'task')
  assert.equal(allReviewerTasks.length, 1)
  assert.equal(allReviewerTasks[0].status, 'stopped', 'work must be stopped on fail-closed rollback')
  assert.equal(allReviewerTasks[0].sessionId ?? null, null, 'work must not remain bound to rolled-back session')
  assert.equal(host.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).filter(w => w.kind === 'task').length, 0)
  assert.equal(host.agentOf(rolledBackSid).calls.length, 0, 'rolled-back session must never receive delegated prompt')
  assert.equal(host.agentOf('b').calls.length, 0, 'target main chat must never receive failed fresh delegation')
})

test('fresh: true crash after session creation before bind is cleaned up idempotently on restart without harming bound fresh works', async (t) => {
  const persistedSessions = new Map()
  const archivedSet = new Set()
  const host1 = await startHost(makeSeed(), { persistedSessions, archivedSet })
  const sharedHome = host1.home
  let host2
  t.after(async () => {
    if (host2) await host2.stop({ keepHome: true }).catch(() => {})
    await host1.stop({ keepHome: true }).catch(() => {})
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5 })
  })

  // 1. Create a normal active bound fresh delegation on Helper that must survive restart untouched.
  await host1.tool('delegate_work', { to: 'Helper', goal: 'Normal bound fresh work surviving restart', fresh: true }, 'a')
  const normalSid = host1.createdSessions[0].sessionId
  const normalWork = host1.rt.coordDb.listWorks({ botId: 'c', activeOnly: true }).find(w => w.kind === 'task')
  assert.ok(normalWork && normalWork.sessionId === normalSid)
  assert.equal(normalWork.meta?.freshPendingBind, undefined, 'bound fresh work must clear freshPendingBind')

  // 2. Simulate a hard host crash right after creating the fresh session & flushing its title,
  //    BEFORE coordDb.rebindSession commits and WITHOUT running any in-memory catch/rollback.
  let enteredCrashWindow
  const crashWindowReached = new Promise(resolve => { enteredCrashWindow = resolve })
  const origApplyPermission = host1.rt.applyPermission
  host1.rt.applyPermission = async (bot, sessionId, room) => {
    if (bot?.id === 'b' && sessionId?.startsWith('fresh-s')) {
      enteredCrashWindow()
      return await new Promise(() => {})
    }
    return origApplyPermission(bot, sessionId, room)
  }

  void host1.tool('delegate_work', { to: 'Reviewer', goal: 'Audit interrupted by crash before bind', fresh: true }, 'a')
  await crashWindowReached

  assert.equal(host1.createdSessions.length, 2)
  const crashedSid = host1.createdSessions[1].sessionId
  const crashedWorkBefore = host1.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.ok(crashedWorkBefore, 'unbound pending fresh work must be persisted before session creation')
  assert.equal(crashedWorkBefore.meta?.fresh, true)
  assert.equal(crashedWorkBefore.meta?.freshPendingBind, true, 'creation intent must be persisted before creating session')
  assert.equal(crashedWorkBefore.sessionId ?? null, null, 'crashed work has no bound sessionId yet')
  assert.match(
    persistedSessions.get(crashedSid)?.title ?? '',
    new RegExp(`^\\[ds-bot:fresh-work:${crashedWorkBefore.workId}\\]`),
    'created session persisted metadata must carry work ownership marker for restart recovery',
  )
  assert.equal(archivedSet.has(crashedSid), false, 'orphan session is not archived before crash')

  // Hard process exit: dispose runtime without resolving the hung call or deleting home.
  await host1.stop({ keepHome: true })

  // 3. Boot a fresh host instance over the same home directory + persisted session store.
  host2 = await startHost(makeSeed(), { home: sharedHome, reuseHome: true, persistedSessions, archivedSet })

  // P1 (#W267): restart recovery of the crashed unbound fresh work MUST notify the caller
  // with a visible unread failure receipt (never silent/read), unblocking parent waits.
  const fgA = host2.rt.coordDb.getForegroundWork('a')
  assert.ok(fgA, 'caller foreground work must exist on restart')
  const unreadBeforeAdopt = host2.rt.coordDb.listInbox(fgA.workId, { unreadOnly: true })
  const restartReceipt = unreadBeforeAdopt.find(m => m.kind === 'result' && m.payload?.replyTo === crashedWorkBefore.workId)
  assert.ok(restartReceipt, 'caller inbox must receive a visible unread result receipt for crashed unbound fresh work')
  assert.equal(restartReceipt.readAt ?? null, null, 'caller failure receipt must remain unread until delivered')
  assert.equal(restartReceipt.acked ?? 0, 0, 'caller failure receipt must not be pre-acked')
  assert.match(String(restartReceipt.payload?.renderedText ?? ''), /did not complete before restart/)

  // Startup adoptLiveWork must NEVER rebind crashed fresh works onto Reviewer's continuous main chat,
  // and delivers the visible restart failure receipt to Chief (caller 'a').
  await host2.rt.adoptLiveWork?.()
  assert.equal(host2.agentOf('b').calls.length, 0, 'startup recovery must never rebind crashed fresh work onto main chat')
  assert.ok(
    host2.agentOf('a').calls.some(([kind, msg]) => kind === 'followup' && /did not complete before restart/.test(textOf(msg?.content))),
    'caller must be woken with the visible restart failure receipt',
  )

  // Also inject a second still-idle unbound crash work whose parent is a waiting task work,
  // verifying reconcileFreshDelegations directly converges it, notifies & wakes the waiting parent.
  const waitingParentId = 'w-waiting-parent-caller'
  const idleCrashWorkId = 'w-idle-unbound-crash'
  const idleCrashSid = 'fresh-orphan-idle'
  persistedSessions.set(idleCrashSid, {
    sessionId: idleCrashSid,
    title: `[ds-bot:fresh-work:${idleCrashWorkId}] Reviewer · Crashed idle`,
    updatedAt: Date.now(),
  })
  host2.rt.coordDb.createWork({
    workId: waitingParentId,
    botId: 'a',
    kind: 'task',
    logicalAddress: `task:${waitingParentId}`,
    status: 'waiting',
    sessionId: 'a',
  })
  host2.rt.coordDb.createWork({
    workId: idleCrashWorkId,
    workRef: 'W99',
    botId: 'b',
    kind: 'task',
    logicalAddress: `task:${idleCrashWorkId}`,
    status: 'idle',
    parentWorkId: waitingParentId,
    meta: { fresh: true, freshPendingBind: true, pendingSessionBind: true },
  })
  host2.rt.coordDb.createCall({
    callId: `c_${idleCrashWorkId}`,
    parentWorkId: waitingParentId,
    childWorkId: idleCrashWorkId,
    callerBotId: 'a',
    calleeBotId: 'b',
    returnAddress: `task:${waitingParentId}`,
  })

  // First reconcile cleans both orphan sessions, closes CLI handles, and converges both unbound works.
  await host2.rt.reconcileFreshDelegations()

  // Waiting parent work must receive visible unread receipt, close its wait, and wake out of `waiting`.
  const parentInbox = host2.rt.coordDb.listInbox(waitingParentId, { unreadOnly: true })
  const parentReceipt = parentInbox.find(m => m.kind === 'result' && m.payload?.replyTo === idleCrashWorkId)
  assert.ok(parentReceipt, 'waiting parent task must receive visible unread failure receipt from reconcile')
  assert.equal(parentReceipt.acked ?? 0, 0)
  assert.match(String(parentReceipt.payload?.renderedText ?? ''), /#W99.*did not complete before restart/)
  assert.equal(host2.rt.coordDb.listWaits({ workId: waitingParentId, status: 'open' }).length, 0, 'parent wait on crashed unbound work must be closed')
  assert.notEqual(host2.rt.coordDb.getWork(waitingParentId).status, 'waiting', 'waiting parent must wake out of waiting state')

  assert.equal(archivedSet.has(crashedSid), true, 'crashed orphan session must be archived on restart reconcile')
  assert.equal(archivedSet.has(idleCrashSid), true, 'still-idle crashed orphan session must be archived on reconcile')
  assert.equal(host2.archivedSessions.filter(item => item.sid === crashedSid && item.opts?.stopActivity === true).length, 1)
  assert.equal(host2.archivedSessions.filter(item => item.sid === idleCrashSid && item.opts?.stopActivity === true).length, 1)
  assert.ok(host2.closedLocalAgents.some(item => item.sid === crashedSid && item.reason === 'fresh-delegation-reconcile'), 'crashed orphan CLI handle must be closed')
  assert.ok(host2.closedLocalAgents.some(item => item.sid === idleCrashSid && item.reason === 'fresh-delegation-reconcile'), 'idle orphan CLI handle must be closed')
  assert.ok(host2.forgottenLocalAgents.includes(crashedSid), 'crashed orphan CLI handle must be forgotten')
  assert.ok(host2.forgottenLocalAgents.includes(idleCrashSid), 'idle orphan CLI handle must be forgotten')
  const crashedCliClosesAfterFirst = host2.closedLocalAgents.filter(item => item.sid === crashedSid).length
  const idleCliClosesAfterFirst = host2.closedLocalAgents.filter(item => item.sid === idleCrashSid).length
  const crashedCliForgetsAfterFirst = host2.forgottenLocalAgents.filter(sid => sid === crashedSid).length
  const idleCliForgetsAfterFirst = host2.forgottenLocalAgents.filter(sid => sid === idleCrashSid).length

  const crashedWorkAfter = host2.rt.coordDb.getWork(crashedWorkBefore.workId)
  assert.equal(crashedWorkAfter.status, 'stopped', 'unbound crashed work must converge to stopped')
  assert.equal(crashedWorkAfter.sessionId ?? null, null, 'unbound crashed work must never bind to main chat')
  assert.equal(crashedWorkAfter.meta?.freshPendingBind, undefined)
  assert.equal(crashedWorkAfter.meta?.pendingSessionBind, undefined)
  assert.equal(crashedWorkAfter.meta?.freshReconciled, true)

  const idleWorkAfter = host2.rt.coordDb.getWork(idleCrashWorkId)
  assert.equal(idleWorkAfter.status, 'stopped', 'still-idle unbound crashed work must converge to stopped')
  assert.equal(idleWorkAfter.meta?.freshPendingBind, undefined)
  assert.equal(idleWorkAfter.meta?.pendingSessionBind, undefined)
  assert.equal(idleWorkAfter.meta?.freshReconciled, true)

  // Normal active bound fresh work on Helper must remain intact and active.
  const normalWorkAfter = host2.rt.coordDb.getWork(normalWork.workId)
  assert.ok(!['done', 'failed', 'stopped'].includes(normalWorkAfter.status), 'normal bound fresh work must stay active')
  assert.equal(normalWorkAfter.sessionId, normalSid)
  assert.equal(archivedSet.has(normalSid), false, 'normal bound fresh session must not be archived')
  assert.equal(host2.rt.isFreshDelegationSession(normalSid), true, 'normal bound fresh ownership must stay restored')
  assert.equal(archivedSet.has('b'), false, 'Reviewer main chat must never be archived')
  assert.equal(host2.agentOf('b').calls.length, 0, 'Reviewer main chat must stay clean')

  // 4. Second reconcile must be strictly idempotent (zero duplicate archive/CLI cleanup calls).
  await host2.rt.reconcileFreshDelegations()
  assert.equal(host2.archivedSessions.filter(item => item.sid === crashedSid).length, 1, 'second reconcile must not re-archive crashedSid')
  assert.equal(host2.archivedSessions.filter(item => item.sid === idleCrashSid).length, 1, 'second reconcile must not re-archive idleCrashSid')
  assert.equal(host2.closedLocalAgents.filter(item => item.sid === crashedSid).length, crashedCliClosesAfterFirst, 'second reconcile must not re-close crashedSid CLI')
  assert.equal(host2.closedLocalAgents.filter(item => item.sid === idleCrashSid).length, idleCliClosesAfterFirst, 'second reconcile must not re-close idleCrashSid CLI')
  assert.equal(host2.forgottenLocalAgents.filter(sid => sid === crashedSid).length, crashedCliForgetsAfterFirst, 'second reconcile must not re-forget crashedSid CLI')
  assert.equal(host2.forgottenLocalAgents.filter(sid => sid === idleCrashSid).length, idleCliForgetsAfterFirst, 'second reconcile must not re-forget idleCrashSid CLI')
  assert.equal(host2.rt.coordDb.getWork(crashedWorkBefore.workId).status, 'stopped')
  assert.equal(host2.rt.coordDb.getWork(idleCrashWorkId).status, 'stopped')
  assert.equal(archivedSet.has(normalSid), false)
})

test('reconcileFreshDelegations vs concurrent bind race: never archives concurrently bound session and rejects bind after reconcile claim', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  const db = host.rt.coordDb
  db.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
  db.ensureForegroundWork({ botId: 'b', sessionId: 'b' })

  // Case A: work starts unbound in reconcile's initial snapshot, but completes binding
  // concurrently WHILE reconcile is awaiting async sessionController.list().
  const raceWorkId = 'w-concurrent-bind-wins'
  const raceSid = 'fresh-race-bound-s1'
  host.persistedSessions.set(raceSid, {
    sessionId: raceSid,
    title: `[ds-bot:fresh-work:${raceWorkId}] Reviewer · Concurrent bind`,
    updatedAt: Date.now(),
  })
  db.createWork({
    workId: raceWorkId,
    botId: 'b',
    kind: 'task',
    logicalAddress: `task:${raceWorkId}`,
    status: 'idle',
    meta: { fresh: true, freshPendingBind: true, pendingSessionBind: true },
  })

  const origList = host.ctx.sessionController.list
  let boundDuringScan = false
  host.ctx.sessionController.list = async (...args) => {
    const res = await origList(...args)
    if (!boundDuringScan) {
      boundDuringScan = true
      // Simulate concurrent bind committing BEFORE reconcile finishes scanning sessions.
      db.transaction(() => {
        db.updateWorkMeta(raceWorkId, (meta) => {
          const next = { ...meta, fresh: true, freshSessionId: raceSid }
          delete next.freshPendingBind
          return next
        })
        db.rebindSession(raceWorkId, raceSid, {
          enqueue: true,
          clearPendingBind: true,
          reason: 'fresh_session_bound',
        })
      })
    }
    return res
  }

  await host.rt.reconcileFreshDelegations()
  host.ctx.sessionController.list = origList

  assert.equal(boundDuringScan, true, 'concurrent bind must have executed during async session discovery')
  assert.equal(host.archivedSet.has(raceSid), false, 'reconcile must NEVER archive a session that bound concurrently during scan')
  assert.equal(host.archivedSessions.some(item => item.sid === raceSid), false)
  const raceWorkAfter = db.getWork(raceWorkId)
  assert.equal(raceWorkAfter.status, 'queued', 'concurrently bound work must NOT be stopped by stale-snapshot reconcile')
  assert.equal(raceWorkAfter.sessionId, raceSid)
  assert.equal(host.rt.isFreshDelegationSession(raceSid), true, 'reconcile must preserve and restore ownership for concurrently bound session')

  // Case B: reconcile claims cleanup ownership (`freshReconciling: true`) BEFORE tools.js
  // enters its bind transaction -> bind transaction must reject and roll back the newly created session.
  let claimedWorkId
  const origOpenFresh = host.rt.openFreshDelegationSession
  host.rt.openFreshDelegationSession = async (bot, opts) => {
    const opened = await origOpenFresh(bot, opts)
    claimedWorkId = opts?.workId
    // Simulate reconciler atomically claiming cleanup right before tools.js's bind transaction runs.
    db.updateWorkMeta(claimedWorkId, meta => ({ ...meta, freshReconciling: true }))
    return opened
  }

  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Bind loses to reconcile claim', fresh: true }, 'a'),
    /already claimed or reconciled/,
  )
  host.rt.openFreshDelegationSession = origOpenFresh

  assert.ok(claimedWorkId, 'workId must have been created before claim')
  const rejectedSid = host.createdSessions.at(-1).sessionId
  assert.equal(host.archivedSet.has(rejectedSid), true, 'rejected concurrent fresh session must be archived via rollback')
  assert.equal(host.rt.isFreshDelegationSession(rejectedSid), false)
  assert.equal(host.rt.chatOwners.has(rejectedSid), false)
  assert.equal(host.rt.taskOwners.has(rejectedSid), false)
  assert.ok(host.closedLocalAgents.some(item => item.sid === rejectedSid && item.reason === 'fresh-delegation-rollback'))
  assert.equal(host.agentOf(rejectedSid).calls.length, 0, 'rolled-back session must never execute')
  const claimedWork = db.getWork(claimedWorkId)
  assert.equal(claimedWork.sessionId ?? null, null, 'rejected bind must NOT bind sessionId to claimed work')
  assert.equal(claimedWork.meta?.freshReconciling, true, 'rejected bind rollback must preserve reconciler claim marker')
})

test('fresh: true fails closed when ctx.sessions.flush fails or returns false', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  const origFlush = host.ctx.sessions.flush

  // Sub-case 1: flush throws I/O error
  host.ctx.sessions.flush = async (session) => {
    if (session?.id?.startsWith('fresh-s')) throw new Error('disk full during metadata flush')
    return origFlush(session)
  }
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Flush error test', fresh: true }, 'a'),
    /disk full during metadata flush/,
  )
  const failedFlushSid1 = host.createdSessions[0].sessionId
  assert.equal(host.archivedSet.has(failedFlushSid1), true, 'session must be archived on flush throw')
  assert.equal(host.rt.isFreshDelegationSession(failedFlushSid1), false)
  assert.ok(host.closedLocalAgents.some(item => item.sid === failedFlushSid1 && item.reason === 'fresh-delegation-rollback'))
  assert.equal(host.agentOf(failedFlushSid1).calls.length, 0)
  assert.equal(host.agentOf('b').calls.length, 0)

  // Sub-case 2: flush resolves to false (unflushed / non-durable)
  host.ctx.sessions.flush = async (session) => {
    if (session?.id?.startsWith('fresh-s')) return false
    return origFlush(session)
  }
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Flush false test', fresh: true }, 'a'),
    /Failed to persist metadata for fresh delegation session/,
  )
  const failedFlushSid2 = host.createdSessions[1].sessionId
  assert.equal(host.archivedSet.has(failedFlushSid2), true, 'session must be archived when flush returns false')
  assert.equal(host.rt.isFreshDelegationSession(failedFlushSid2), false)
  assert.ok(host.closedLocalAgents.some(item => item.sid === failedFlushSid2 && item.reason === 'fresh-delegation-rollback'))
  assert.equal(host.agentOf(failedFlushSid2).calls.length, 0)
  assert.equal(host.agentOf('b').calls.length, 0)
  assert.equal(host.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).filter(w => w.kind === 'task').length, 0)
})
